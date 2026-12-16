// SilicTS Canvas2D source API. Native code owns drawing and persistent pixels.
// Project license not selected.
import * as native from './native';
import type { NativeCanvasHandle, CanvasElement, CanvasRef, CanvasRenderingContext2D,
	CanvasFillRule, CanvasLineCap, CanvasLineJoin } from './types';
export type { CanvasElement, CanvasRef, CanvasRenderingContext2D, CanvasFillRule, CanvasLineCap, CanvasLineJoin } from './types';

interface PaintState {
	fillStyle: string; strokeStyle: string; globalAlpha: number; lineWidth: number;
	lineCap: CanvasLineCap; lineJoin: CanvasLineJoin; miterLimit: number;
}
function defaults(): PaintState {
	return { fillStyle: '#000000', strokeStyle: '#000000', globalAlpha: 1, lineWidth: 1,
		lineCap: 'butt', lineJoin: 'miter', miterLimit: 10 };
}
// Bounded color cache avoids reparsing recurring palette strings per frame.
let palette: Map<string, {rgb: number; alpha: number}> | undefined;
function color(value: string): {rgb: number; alpha: number} {
	const colors = palette ?? (palette = new Map<string, {rgb: number; alpha: number}>());
	const cached = colors.get(value);
	if (cached !== undefined) return cached;
	const parsed = parseColor(value);
	if (colors.size >= 16) colors.clear();
	colors.set(value, parsed);
	return parsed;
}
function parseColor(value: string): { rgb: number; alpha: number } {
	let text = value.trim().toLowerCase();
	if (text === 'transparent') return { rgb: 0, alpha: 0 };
	const named = text === 'black' ? '#000000' : text === 'white' ? '#ffffff'
		: text === 'red' ? '#ff0000' : text === 'green' ? '#008000' : text === 'blue' ? '#0000ff'
		: text === 'yellow' ? '#ffff00' : text === 'cyan' || text === 'aqua' ? '#00ffff'
		: text === 'magenta' || text === 'fuchsia' ? '#ff00ff' : text === 'gray' || text === 'grey' ? '#808080'
		: text === 'orange' ? '#ffa500' : text === 'purple' ? '#800080' : text;
	text = named;
	if (text.startsWith('#')) return hexColor(text.slice(1));
	return rgbColor(text);
}
function hexColor(hex: string): {rgb: number; alpha: number} {
	if (hex.length === 3 || hex.length === 4) {
		let expanded = '';
		for (let index = 0; index < hex.length; index++) expanded += hex[index] + hex[index];
		hex = expanded;
	}
	if (hex.length !== 6 && hex.length !== 8) throw new Error('Canvas color requires #RGB, #RGBA, #RRGGBB or #RRGGBBAA');
	for (let index = 0; index < hex.length; index++) {
		const code = hex.charCodeAt(index);
		if (!((code >= 48 && code <= 57) || (code >= 97 && code <= 102))) throw new Error('Invalid Canvas hexadecimal color');
	}
	return { rgb: parseInt(hex.slice(0, 6), 16), alpha: hex.length === 8 ? parseInt(hex.slice(6), 16) / 255 : 1 };
}
function channel(value: string, maximum: number): number {
	const number = Number(value);
	if (!value.trim() || !Number.isFinite(number) || number < 0 || number > maximum) throw new Error('Invalid Canvas color channel');
	return number;
}
function rgbColor(text: string): {rgb: number; alpha: number} {
	const rgba = text.startsWith('rgba('), rgb = text.startsWith('rgb(');
	if ((rgba || rgb) && text.endsWith(')')) {
		const parts = text.slice(rgba ? 5 : 4, -1).split(',');
		if (parts.length !== (rgba ? 4 : 3)) throw new Error('Invalid Canvas rgb/rgba color');
		const r = channel(parts[0], 255), g = channel(parts[1], 255), b = channel(parts[2], 255);
		const alpha = rgba ? channel(parts[3], 1) : 1;
		return { rgb: Math.round(r) * 65536 + Math.round(g) * 256 + Math.round(b), alpha };
	}
	throw new Error('Unsupported Canvas color; use a hex color or rgb()/rgba()');
}

function ruleFlag(rule: CanvasFillRule): number {
	// The default rule needs one comparison.
	if (rule === 'nonzero') return 0;
	if (rule === 'evenodd') return 1;
	throw new Error('Unsupported Canvas fill rule');
}
// Lazy classes keep an unused import free of native Canvas dependencies.
let construct: ReturnType<typeof factory> | undefined;
function factory() {
	// The colour last sent to a native context and that context. On the board a
	// captured variable costs far less to read than a context property, so a
	// colour that changes pays almost nothing for this check. save leaves the
	// native colours alone; restore and reset record the colours they return to.
	// A new context sends its first colours even when they are the defaults.
	// These live here, not at module level: every module variable takes a
	// register in the program's startup function, which large apps fill.
	let fillSent = '', fillOwner: Context | undefined = undefined;
	let strokeSent = '', strokeOwner: Context | undefined = undefined;
	// Check every public member while keeping the nominal identity private to this SDK.
	class Context {
		private values = defaults();
		private saved: PaintState[] = [];
		constructor(private readonly handle: NativeCanvasHandle, readonly canvas: CanvasElement) {}
		private emit(op: number, a = 0, b = 0, c = 0, d = 0, e = 0, f = 0, g = 0, h = 0, rgb = 0, flags = 0): void {
			native.command(this.handle, op, a, b, c, d, e, f, g, h, rgb, flags);
		}
		// Assigning the colour this context last sent again sends nothing. A
		// changed colour calls the native command directly: on the board the
		// emit method call costs more than the check.
		get fillStyle(): string { return this.values.fillStyle; }
		set fillStyle(value: string) {
			if (value === fillSent && this === fillOwner) return;
			const parsed = color(value); native.command(this.handle, 19, parsed.alpha, 0, 0, 0, 0, 0, 0, 0, parsed.rgb, 0); this.values.fillStyle = value;
			fillSent = value; fillOwner = this;
		}
		get strokeStyle(): string { return this.values.strokeStyle; }
		set strokeStyle(value: string) {
			if (value === strokeSent && this === strokeOwner) return;
			const parsed = color(value); native.command(this.handle, 20, parsed.alpha, 0, 0, 0, 0, 0, 0, 0, parsed.rgb, 0); this.values.strokeStyle = value;
			strokeSent = value; strokeOwner = this;
		}
		get globalAlpha(): number { return this.values.globalAlpha; }
		set globalAlpha(value: number) { this.emit(21, value); this.values.globalAlpha = value; }
		get lineWidth(): number { return this.values.lineWidth; }
		set lineWidth(value: number) { this.emit(22, value); this.values.lineWidth = value; }
		get lineCap(): CanvasLineCap { return this.values.lineCap; }
		set lineCap(value: CanvasLineCap) {
			if (value !== 'butt' && value !== 'round' && value !== 'square') throw new Error('Invalid Canvas lineCap');
			this.emit(23, 0, 0, 0, 0, 0, 0, 0, 0, 0, value === 'butt' ? 0 : value === 'round' ? 1 : 2); this.values.lineCap = value;
		}
		get lineJoin(): CanvasLineJoin { return this.values.lineJoin; }
		set lineJoin(value: CanvasLineJoin) {
			if (value !== 'miter' && value !== 'round' && value !== 'bevel') throw new Error('Invalid Canvas lineJoin');
			this.emit(24, 0, 0, 0, 0, 0, 0, 0, 0, 0, value === 'miter' ? 0 : value === 'round' ? 1 : 2); this.values.lineJoin = value;
		}
		get miterLimit(): number { return this.values.miterLimit; }
		set miterLimit(value: number) { this.emit(25, value); this.values.miterLimit = value; }
		beginPath(): void { this.emit(0); }
		closePath(): void { this.emit(1); }
		moveTo(x: number, y: number): void { this.emit(2, x, y); }
		lineTo(x: number, y: number): void { this.emit(3, x, y); }
		quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void { this.emit(4, cpx, cpy, x, y); }
		bezierCurveTo(cp1x: number, cp1y: number, cp2x: number, cp2y: number, x: number, y: number): void { this.emit(5, cp1x, cp1y, cp2x, cp2y, x, y); }
		rect(x: number, y: number, width: number, height: number): void { this.emit(8, x, y, width, height); }
		stroke(): void { this.emit(10); }
		strokeLines(segments: Float32Array): void {
			native.strokeLines(this.handle, Buffer.from(segments.buffer, segments.byteOffset, segments.byteLength));
		}
		fillRect(x: number, y: number, width: number, height: number): void { this.emit(11, x, y, width, height); }
		strokeRect(x: number, y: number, width: number, height: number): void { this.emit(12, x, y, width, height); }
		clearRect(x: number, y: number, width: number, height: number): void { this.emit(13, x, y, width, height); }
		setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void { this.emit(16, a, b, c, d, e, f); }
		transform(a: number, b: number, c: number, d: number, e: number, f: number): void { this.emit(17, a, b, c, d, e, f); }
		resetTransform(): void { this.emit(18); }
		translate(x: number, y: number): void { this.emit(28, x, y); }
		rotate(angle: number): void { this.emit(29, angle); }
		scale(x: number, y: number): void { this.emit(30, x, y); }

		arc(x: number, y: number, radius: number, startAngle: number, endAngle: number, counterclockwise = false): void {
			this.emit(6, x, y, radius, startAngle, endAngle, 0, 0, 0, 0, counterclockwise ? 1 : 0);
		}
		ellipse(x: number, y: number, radiusX: number, radiusY: number, rotation: number, startAngle: number, endAngle: number, counterclockwise = false): void {
			this.emit(7, x, y, radiusX, radiusY, rotation, startAngle, endAngle, 0, 0, counterclockwise ? 1 : 0);
		}
		fill(rule: CanvasFillRule = 'nonzero'): void { this.emit(9, 0, 0, 0, 0, 0, 0, 0, 0, 0, ruleFlag(rule)); }
		clip(rule: CanvasFillRule = 'nonzero'): void { this.emit(26, 0, 0, 0, 0, 0, 0, 0, 0, 0, ruleFlag(rule)); }
		save(): void { this.emit(14); this.saved.push({ ...this.values }); }
		restore(): void {
			this.emit(15); const saved = this.saved.pop();
			if (saved) { this.values = saved; fillSent = saved.fillStyle; strokeSent = saved.strokeStyle; fillOwner = strokeOwner = this; }
		}
		reset(): void {
			this.emit(27); this.values = defaults(); this.saved = [];
			fillSent = strokeSent = '#000000'; fillOwner = strokeOwner = this;
		}
		isContextLost(): boolean { return !native.mounted(this.handle); }
		roundRect(x: number, y: number, width: number, height: number, radius: number = 0): void {
			if (!Number.isFinite(radius) || radius < 0) throw new Error('Canvas radius must be nonnegative');
			const reverse = (width < 0) !== (height < 0);
			if (width < 0) { x += width; width = -width; }
			if (height < 0) { y += height; height = -height; }
			const r = Math.min(radius, width / 2, height / 2);
			this.moveTo(x + r, y);
			this.roundFirstHalf(x, y, width, height, r, reverse);
			this.roundSecondHalf(x, y, width, height, r, reverse);
			this.closePath();
		}
		private roundFirstHalf(x: number, y: number, width: number, height: number, r: number, reverse: boolean): void {
			if (reverse) {
				this.arc(x + r, y + r, r, -Math.PI / 2, -Math.PI, true);
				this.lineTo(x, y + height - r);
				this.arc(x + r, y + height - r, r, Math.PI, Math.PI / 2, true);
				this.lineTo(x + width - r, y + height);
			} else {
				this.lineTo(x + width - r, y);
				this.arc(x + width - r, y + r, r, -Math.PI / 2, 0);
				this.lineTo(x + width, y + height - r);
				this.arc(x + width - r, y + height - r, r, 0, Math.PI / 2);
			}
		}
		private roundSecondHalf(x: number, y: number, width: number, height: number, r: number, reverse: boolean): void {
			if (reverse) {
				this.arc(x + width - r, y + height - r, r, Math.PI / 2, 0, true);
				this.lineTo(x + width, y + r);
				this.arc(x + width - r, y + r, r, 0, -Math.PI / 2, true);
				this.lineTo(x + r, y);
			} else {
				this.lineTo(x + r, y + height);
				this.arc(x + r, y + height - r, r, Math.PI / 2, Math.PI);
				this.lineTo(x, y + r);
				this.arc(x + r, y + r, r, Math.PI, Math.PI * 1.5);
			}
		}
	}
	class Element implements CanvasElement {
		private context: Context | null = null;
		constructor(private readonly handle: NativeCanvasHandle, readonly width: number, readonly height: number) {}
		getContext(kind: string): Context | null {
			if (kind !== '2d' || !native.mounted(this.handle)) return null;
			const context = this.context ?? (this.context = new Context(this.handle, this));
			return context;
		}
		__mounted(): boolean { return native.mounted(this.handle); }
	}
	class Ref implements CanvasRef {
		private element: Element | null = null;
		get current() { const element = this.element; return element !== null && element.__mounted() ? element : null; }
		// Invoked by generic ref attachment lowering at render publication.
		__attach(widget: number, width: number, height: number): void {
			if (this.element !== null) throw new Error('Canvas ref is already attached');
			this.element = new Element(native.acquire(widget), width, height);
		}
	}
	return () => new Ref();
}
/** Type-only identity from the actual private implementation fields; emits no runtime code. */
export type CanvasContextImplementation = NonNullable<ReturnType<NonNullable<ReturnType<ReturnType<typeof factory>>['current']>['getContext']>>;
/** Declare at module scope, then attach with <Canvas ref={ref} .../>. */
export function createRef(): CanvasRef {
	const create = construct ?? (construct = factory());
	return create();
}
export function createCanvasRef(): CanvasRef { return createRef(); }
