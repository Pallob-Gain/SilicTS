// SilicTS native Canvas2D contracts. Project license not selected.
export interface NativeCanvasHandle { readonly __nativeCanvas: unique symbol }
export type CanvasFillRule = 'nonzero' | 'evenodd';
export type CanvasLineCap = 'butt' | 'round' | 'square';
export type CanvasLineJoin = 'miter' | 'round' | 'bevel';
export interface CanvasRef<T extends CanvasElement = CanvasElement> { readonly current: T | null }
export interface CanvasElement {
	readonly width: number;
	readonly height: number;
	getContext(kind: '2d'): CanvasRenderingContext2D | null;
	getContext(kind: string): CanvasRenderingContext2D | null;
}
// Compile-time identity only: prevents structural copies from becoming native contexts.
// Private members disappear from object spread types; a public symbol brand would not.
declare class CanvasContextIdentity { private readonly __canvasContext: never; }
export interface CanvasRenderingContext2D extends CanvasContextIdentity {
	readonly canvas: CanvasElement;
	fillStyle: string;
	strokeStyle: string;
	globalAlpha: number;
	lineWidth: number;
	lineCap: CanvasLineCap;
	lineJoin: CanvasLineJoin;
	miterLimit: number;
	readonly beginPath: () => void;
	readonly closePath: () => void;
	readonly moveTo: (x: number, y: number) => void;
	readonly lineTo: (x: number, y: number) => void;
	readonly quadraticCurveTo: (cpx: number, cpy: number, x: number, y: number) => void;
	readonly bezierCurveTo: (cp1x: number, cp1y: number, cp2x: number, cp2y: number, x: number, y: number) => void;
	readonly arc: (x: number, y: number, radius: number, startAngle: number, endAngle: number, counterclockwise?: boolean) => void;
	readonly ellipse: (x: number, y: number, radiusX: number, radiusY: number, rotation: number, startAngle: number, endAngle: number, counterclockwise?: boolean) => void;
	readonly rect: (x: number, y: number, width: number, height: number) => void;
	readonly roundRect: (x: number, y: number, width: number, height: number, radius?: number) => void;
	readonly fill: (rule?: CanvasFillRule) => void;
	readonly stroke: () => void;
	/** SilicTS extension: replace the path with packed x1,y1,x2,y2 line segments and stroke once.
	 * Copies coordinates immediately; current stroke style/transform/clip apply. */
	readonly strokeLines: (segments: Float32Array) => void;
	readonly fillRect: (x: number, y: number, width: number, height: number) => void;
	readonly strokeRect: (x: number, y: number, width: number, height: number) => void;
	readonly clearRect: (x: number, y: number, width: number, height: number) => void;
	readonly save: () => void;
	readonly restore: () => void;
	readonly translate: (x: number, y: number) => void;
	readonly rotate: (angle: number) => void;
	readonly scale: (x: number, y: number) => void;
	readonly transform: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
	readonly setTransform: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
	readonly resetTransform: () => void;
	readonly clip: (rule?: CanvasFillRule) => void;
	readonly reset: () => void;
	isContextLost(): boolean;
}
