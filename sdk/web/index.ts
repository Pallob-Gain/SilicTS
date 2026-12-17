// SilicTS lightweight routing and middleware. Project license not selected.
import { listen } from '../http/index';
import type { Request, Response, Handler, ListenOptions, Server } from '../http/index';
import { decode } from '../http/encoding';
import type { Fields } from '../http/encoding';
export { HttpError } from '../http/index';
export type { Request, Response } from '../http/index';
export type Next = () => Promise<void>;
export type Middleware = (request: Request, response: Response, next: Next) => Promise<void>;
interface Route { method: string; path: string; handler: Handler }
function match(pattern: string, path: string): Fields | null {
	const expected = pattern.split('/');
	const actual = path.split('/');
	if (expected.length !== actual.length) return null;
	const params: Fields = Object.create(null);
	for (let index = 0; index < expected.length; index++) {
		const segment = expected[index];
		if (segment.startsWith(':') && segment.length > 1) params[segment.slice(1)] = decode(actual[index]);
		else if (segment !== actual[index]) return null;
	}
	return params;
}
export class App {
	private routes: Route[] = [];
	private middleware: Middleware[] = [];
	use(handler: Middleware): this {
		if (this.middleware.length >= 8) throw new Error('At most eight middleware functions are supported');
		this.middleware.push(handler); return this;
	}
	route(method: string, path: string, handler: Handler): this {
		if (this.routes.length >= 64) throw new Error('At most 64 routes are supported');
		if (!path.startsWith('/') || path.length > 512 || path.includes('?')) throw new Error('Invalid route path');
		const route: Route = { method: method.toUpperCase(), path, handler };
		this.routes.push(route); return this;
	}
	get(path: string, handler: Handler): this { return this.route('GET', path, handler); }
	post(path: string, handler: Handler): this { return this.route('POST', path, handler); }
	head(path: string, handler: Handler): this { return this.route('HEAD', path, handler); }
	private async dispatch(request: Request, response: Response): Promise<void> {
		let foundPath = false;
		for (const route of this.routes) {
			const params = match(route.path, request.path);
			if (params === null) continue;
			foundPath = true;
			if (route.method === request.method || (request.method === 'HEAD' && route.method === 'GET')) {
				request.params = params; await route.handler(request, response); return;
			}
		}
		await response.status(foundPath ? 405 : 404).text(foundPath ? 'Method Not Allowed' : 'Not Found');
	}
	private async run(index: int, request: Request, response: Response): Promise<void> {
		if (index >= this.middleware.length) { await this.dispatch(request, response); return; }
		let called = false;
		await this.middleware[index](request, response, async () => {
			if (called) throw new Error('Middleware next() may only be called once');
			called = true; await this.run(index + 1, request, response);
		});
	}
	async handle(request: Request, response: Response): Promise<void> { await this.run(0, request, response); }
	async listen(options: ListenOptions): Promise<Server> {
		const server = await listen(options);
		server.serve(async (request, response) => { await this.handle(request, response); });
		return server;
	}
}
export function createApp(): App { return new App(); }
