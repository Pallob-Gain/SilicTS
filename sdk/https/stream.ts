// SilicTS verified HTTPS streaming without collecting/JSON dependencies.
import { connect } from '../tls/index';
import { prepare, executeStream } from '../http/client-core';
import type { RequestOptions as HttpOptions, ClientStreamResponse } from '../http/client-core';
export type { Headers, ClientStreamResponse } from '../http/client-core';
export interface RequestOptions extends HttpOptions {
	/** Omit for the platform's public roots. A PEM string replaces them for this connection. */
	ca?: string | undefined;
	serverName?: string;
}
/** Streaming-only verified TLS response; never falls back to plaintext. */
export async function requestStream(options: RequestOptions): Promise<ClientStreamResponse> {
	const prepared = prepare(options, 443), ca = options.ca, serverName = options.serverName ?? prepared.host;
	if (ca !== undefined && (typeof ca !== 'string' || ca.length === 0 || Buffer.byteLength(ca) > 8192))
		throw new Error('HTTPS ca must be a nonempty PEM string of at most 8192 bytes');
	if (typeof serverName !== 'string' || serverName.length === 0 || serverName.length > 253) throw new Error('Invalid HTTPS server name');
	return await executeStream(prepared, (host, port, timeoutMs) => connect({ host, port, timeoutMs, ca, serverName }));
}
