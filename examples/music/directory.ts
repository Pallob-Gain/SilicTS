// SilicTS Music directory window. Project license not selected.
import * as fs from '@silicts/fs/promises';

// Each window covers physical entries, including unsupported files. Even a
// folder full of unrelated files takes one bounded read to show its first page.
export const playlistRows = 10;
export const entriesPerPage = playlistRows - 2;

function audioName(entry: fs.Dirent): string {
	if (!entry.isFile()) return '';
	const lower = entry.name.toLowerCase();
	return lower.endsWith('.mp3') || lower.endsWith('.aac') || lower.endsWith('.wav') ? entry.name : '';
}

export interface Song { index: int; name: string }

export class MusicDirectory {
	private handle: fs.Dir | null = null;
	private position: int = 0;
	// One lookahead entry tells the browser when to disable Next.
	private peek: string | null = null;
	constructor(private path: string) {}

	async close(): Promise<void> {
		const dir = this.handle;
		if (dir !== null) await dir.close();
		this.handle = null;
		this.peek = null;
		this.position = 0;
	}

	// FAT directory cursors are sequential. Replay just the required prefix
	// on a backward jump, without retaining an index of previously seen names.
	private async seek(offset: int): Promise<fs.Dir> {
		if (offset < this.position) await this.close();
		let dir = this.handle;
		if (dir === null) {
			dir = await fs.opendir(this.path);
			this.handle = dir;
		}
		if (this.position < offset && this.peek !== null) {
			this.position++;
			this.peek = null;
		}
		while (this.position < offset) {
			const skip = offset - this.position;
			const batch = await dir.readBatch(skip > 16 ? 16 : skip);
			if (batch.length === 0) break;
			this.position += batch.length;
		}
		return dir;
	}

	hasMore(): boolean { return this.peek !== null; }

	async readPage(page: int): Promise<string[]> {
		if (page < 0) throw new Error('Invalid music page');
		try {
			const dir = await this.seek(page * entriesPerPage);
			const names: string[] = [];
			const first = this.peek;
			if (first !== null) names.push(first);
			this.peek = null;
			const entries = await dir.readBatch(entriesPerPage + 1 - names.length);
			for (const entry of entries) {
				if (names.length === entriesPerPage) {
					this.peek = audioName(entry);
					break;
				}
				names.push(audioName(entry));
			}
			this.position += names.length;
			if (this.peek === null) await this.close();
			return names;
		} catch (error) {
			await this.close();
			throw error;
		}
	}

	// Off-screen playback shares the cursor with the browser. Forward playback
	// advances a single entry at a time. Going back keeps just the last match
	// in the prefix, avoiding a rewind per skipped directory or text file.
	async adjacent(target: int, forward: boolean): Promise<Song | null> {
		try {
			const dir = await this.seek(forward ? target - 1 : 0);
			if (!forward) {
				let last: Song | null = null;
				while (this.position < target) {
					const left = target - this.position;
					const batch = await dir.readBatch(left > 16 ? 16 : left);
					if (batch.length === 0) {
						await this.close();
						break;
					}
					for (const entry of batch) {
						this.position++;
						const name = audioName(entry);
						if (name !== '') last = { index: this.position, name };
					}
				}
				return last;
			}
			while (true) {
				let name = this.peek;
				this.peek = null;
				if (name === null) {
					const entry = await dir.read();
					if (entry === null) {
						await this.close();
						return null;
					}
					name = audioName(entry);
				}
				this.position++;
				if (name !== '') return { index: this.position, name };
			}
		} catch (error) {
			await this.close();
			throw error;
		}
	}
}
