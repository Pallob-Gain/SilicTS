// SilicTS optional outbound verified HTTPS client. Project license not selected.
import { connect } from '../tls/index';
import { prepare, execute } from '../http/client-core';
import type { RequestOptions as HttpOptions, ClientResponse } from '../http/client-core';
export type { Headers, ClientResponse } from '../http/client-core';
export interface RequestOptions extends HttpOptions { ca: string; serverName?: string }
export async function request(options: RequestOptions): Promise<ClientResponse> {
	const prepared = prepare(options, 443), ca = options.ca, serverName = options.serverName ?? prepared.host;
	if (typeof ca !== 'string' || ca.length === 0 || Buffer.byteLength(ca) > 8192) throw new Error('HTTPS requires bounded explicit PEM trust');
	if (typeof serverName !== 'string' || serverName.length === 0 || serverName.length > 253) throw new Error('Invalid HTTPS server name');
	return await execute(prepared, (host, port, timeoutMs) => connect({ host, port, timeoutMs, ca, serverName }));
}
