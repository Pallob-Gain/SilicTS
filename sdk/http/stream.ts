// SilicTS bounded outbound HTTP streaming without text/JSON collectors.
import { connect } from '../tcp/index';
import { prepare, executeStream } from './client-core';
import type { RequestOptions, ClientStreamResponse } from './client-core';
export type { RequestOptions, Headers, ClientStreamResponse } from './client-core';
export async function requestStream(options: RequestOptions): Promise<ClientStreamResponse> {
	return await executeStream(prepare(options, 80), (host, port, timeoutMs) => connect({ host, port, timeoutMs }));
}
