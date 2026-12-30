// SilicTS card-video tools and scratch space. Project license not selected.
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp} from 'node:fs/promises';
import {join, resolve} from 'node:path';

const cache = resolve(import.meta.dirname, '../.cache');
const local = join(cache, 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
export const ffmpegPath = process.env.FFMPEG || (existsSync(local) ? local : 'ffmpeg');

export async function videoWorkspace() {
	const directory = join(cache, 'card-video');
	await mkdir(directory, {recursive: true});
	return mkdtemp(join(directory, 'work-'));
}
