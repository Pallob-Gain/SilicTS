// SilicTS optional collecting HTTP response; stream entrypoints never import this module.
import { ClientStreamResponse, openResponse } from './client-core';
import type { PreparedRequest, Transport } from './client-core';
import { tryParse } from '../json/index';
import type { JsonValue } from '../json/index';

/** Bounded text/JSON collectors, selected by the full client entrypoint. */
export class ClientResponse extends ClientStreamResponse {
	/** Collect at most 16 KiB of UTF-8 body data; streaming callers should use read. */
	async text(maxBytes = 16384): Promise<string> {
		if (!Number.isFinite(maxBytes) || maxBytes % 1 !== 0 || maxBytes < 0 || maxBytes > 16384) throw new Error('HTTP text limit must be 0..16384 bytes');
		if (this.busy) throw new Error('Await the previous HTTP response read');
		this.busy = true;
		try {
			const output = Buffer.alloc(maxBytes); let length = 0;
			while (true) {
				const chunk = await this.readBody(Math.min(4096, maxBytes - length + 1));
				if (chunk.length === 0) break;
				if (length + chunk.length > maxBytes) throw new Error('HTTP body exceeds text limit');
				chunk.copy(output, length); length += chunk.length;
			}
			const bytes = output.subarray(0, length), text = bytes.toString();
			if (!Buffer.from(text).equals(bytes)) throw new Error('HTTP body is not UTF-8');
			return text;
		} catch (error) { try { await this.close(); } catch (_) {} throw error; }
		finally { this.busy = false; }
	}
	async json(): Promise<JsonValue> {
		const result = tryParse(await this.text());
		if (!result.ok) throw new Error('Invalid HTTP JSON: ' + result.error);
		return result.value;
	}
}

export async function execute(request: PreparedRequest, connect: (host: string, port: number, timeoutMs: number) => Promise<Transport>): Promise<ClientResponse> {
	const opened = await openResponse(request, connect);
	return new ClientResponse(opened.head.status, opened.head.statusText, opened.head.headers, opened.socket, opened.reader, request.deadline, opened.body.mode, opened.body.length);
}
