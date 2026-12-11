// SilicTS native Canvas2D contracts. Project license not selected.
import type { CanvasContextImplementation } from './index';
export interface NativeCanvasHandle { readonly __nativeCanvas: unique symbol }
export type CanvasFillRule = 'nonzero' | 'evenodd';
export type CanvasLineCap = 'butt' | 'round' | 'square';
export type CanvasLineJoin = 'miter' | 'round' | 'bevel';
export interface CanvasRef<T extends CanvasElement = CanvasElement> { readonly current: T | null }
export interface CanvasElement {
	readonly width: number;
	readonly height: number;
	getContext(kind: string): CanvasRenderingContext2D | null;
}
// The real Context class private members prevent structural copies from becoming native contexts.
// Private members disappear from object spread types; a public symbol brand would not.

export interface CanvasRenderingContext2D extends CanvasContextImplementation {
	readonly canvas: CanvasElement;
	fillStyle: string;
	strokeStyle: string;
	globalAlpha: number;
	lineWidth: number;
	lineCap: CanvasLineCap;
	lineJoin: CanvasLineJoin;
	miterLimit: number;
	readonly beginPath: CanvasContextImplementation['beginPath'];
	readonly closePath: CanvasContextImplementation['closePath'];
	readonly moveTo: CanvasContextImplementation['moveTo'];
	readonly lineTo: CanvasContextImplementation['lineTo'];
	readonly quadraticCurveTo: CanvasContextImplementation['quadraticCurveTo'];
	readonly bezierCurveTo: CanvasContextImplementation['bezierCurveTo'];
	readonly arc: CanvasContextImplementation['arc'];
	readonly ellipse: CanvasContextImplementation['ellipse'];
	readonly rect: CanvasContextImplementation['rect'];
	readonly roundRect: CanvasContextImplementation['roundRect'];
	readonly fill: CanvasContextImplementation['fill'];
	readonly stroke: CanvasContextImplementation['stroke'];
	/** SilicTS extension: replace the path with packed x1,y1,x2,y2 line segments and stroke once.
	 * Copies coordinates immediately; current stroke style/transform/clip apply. */
	readonly strokeLines: CanvasContextImplementation['strokeLines'];
	readonly fillRect: CanvasContextImplementation['fillRect'];
	readonly strokeRect: CanvasContextImplementation['strokeRect'];
	readonly clearRect: CanvasContextImplementation['clearRect'];
	readonly save: CanvasContextImplementation['save'];
	readonly restore: CanvasContextImplementation['restore'];
	readonly translate: CanvasContextImplementation['translate'];
	readonly rotate: CanvasContextImplementation['rotate'];
	readonly scale: CanvasContextImplementation['scale'];
	readonly transform: CanvasContextImplementation['transform'];
	readonly setTransform: CanvasContextImplementation['setTransform'];
	readonly resetTransform: CanvasContextImplementation['resetTransform'];
	readonly clip: CanvasContextImplementation['clip'];
	readonly reset: CanvasContextImplementation['reset'];
	isContextLost(): boolean;
}
