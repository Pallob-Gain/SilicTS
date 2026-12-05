// SilicTS optional outbound HTTP client. Project license not selected.
import { connect } from '../tcp/index';
import { prepare } from './client-core';
import { execute } from './client-response';
import type { RequestOptions } from './client-core';
import type { ClientResponse } from './client-response';
export type { RequestOptions, Headers, ClientStreamResponse } from './client-core';
export type { ClientResponse } from './client-response';
// Use the separate /stream entrypoint to omit collectors and their initialization.
export { requestStream } from './stream';
export async function request(options: RequestOptions): Promise<ClientResponse> {
	return await execute(prepare(options, 80), (host, port, timeoutMs) => connect({ host, port, timeoutMs }));
}
