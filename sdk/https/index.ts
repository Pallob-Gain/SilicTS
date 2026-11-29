// SilicTS optional HTTPS listener. Project license not selected.
import * as native from '../net/native';
import { Server } from '../http/index';
import type { ServerOptions } from '../tls/index';
export type { ServerOptions } from '../tls/index';
export interface ListenOptions extends ServerOptions { host?: string; port: number }
/** TLS wraps the same bounded HTTP request/response and WebSocket upgrade APIs. */
export async function listen(options: ListenOptions): Promise<Server> {
	if (!Number.isFinite(options.port) || options.port % 1 !== 0 || options.port < 0 || options.port > 65535) throw new Error('Invalid HTTPS port');
	return new Server(await native.tlsHttpListen(options.host ?? '0.0.0.0', options.port,
		JSON.stringify({ certificate: options.certificate, privateKey: options.privateKey })));
}
