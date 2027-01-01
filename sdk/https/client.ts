// SilicTS optional outbound verified HTTPS client. Project license not selected.
import { connect } from '../tls/index';
import { prepare } from '../http/client-core';
import { execute } from '../http/client-response';
import type { ClientResponse } from '../http/client-response';
import type { RequestOptions } from './stream';
export type { Headers, ClientStreamResponse } from '../http/client-core';
export type { ClientResponse } from '../http/client-response';
export type { RequestOptions } from './stream';
// Import /stream directly when collecting helpers are not needed.
export { requestStream } from './stream';
export async function request(options: RequestOptions): Promise<ClientResponse> {
	const prepared = prepare(options, 443), ca = options.ca, serverName = options.serverName ?? prepared.host;
	if (ca !== undefined && (typeof ca !== 'string' || ca.length === 0 || Buffer.byteLength(ca) > 8192))
		throw new Error('HTTPS ca must be a nonempty PEM string of at most 8192 bytes');
	if (typeof serverName !== 'string' || serverName.length === 0 || serverName.length > 253) throw new Error('Invalid HTTPS server name');
	return await execute(prepared, (host, port, timeoutMs) => connect({ host, port, timeoutMs, ca, serverName }));
}
