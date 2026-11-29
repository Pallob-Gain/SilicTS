// SilicTS optional outbound HTTP client. Project license not selected.
import { connect } from '../tcp/index';
import { prepare, execute } from './client-core';
import type { RequestOptions, ClientResponse } from './client-core';
export type { RequestOptions, Headers, ClientResponse } from './client-core';
export async function request(options: RequestOptions): Promise<ClientResponse> {
	return await execute(prepare(options, 80), (host, port, timeoutMs) => connect({ host, port, timeoutMs }));
}
