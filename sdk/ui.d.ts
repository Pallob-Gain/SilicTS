// uVM prototype API declarations. A project license has not yet been selected.

declare namespace JSX {
	interface Element { readonly __uvmElement: unique symbol }
	/** Only display elements and renderable scalar text belong in a UI child tree. */
	type Child = Element | string | number | NativeNumeric | bigint | symbol | boolean | null | undefined | readonly Child[];
	interface ElementChildrenAttribute { children: Child }
}

declare module '@uvm/ui' {
	export function render(component: () => JSX.Element, options: {
		display: import('@uvm/display').Display;
		/** @deprecated Attach touch with createDisplay({ ..., touch }) instead. Do not specify both. */
		touch?: import('@uvm/touch').Touch;
	}): void;
	export type Child = JSX.Child;
	export interface State<T> { value: T }
	export function state(value: number): State<number>;
	export function state(value: string): State<string>;
	export function state(value: boolean): State<boolean>;
	export function state(value: null): State<null>;
	/** Use an explicit native type, for example state<u32>(0), to retain its width. */
	export function state<T extends number | NativeNumeric>(value: T): State<T>;
	/** Scalar literal values accepted by fixed state groups. */
	export type StateScalar = string | number | boolean | null;
	type StateValueOf<T> = T extends string ? string : T extends number ? number : T extends boolean ? boolean : T extends null ? null : never;
	/**
	 * Fixed-size array of independent scalar states, declared at startup or in a component. The
	 * length is the literal array length (1..64), or a constant `new Array(length).fill(initial)`.
	 * Each element is one ordinary state. Prefer
	 * stateTuple(length, initial) or `new Array<string>(length).fill('')` for exact element types.
	 */
	export function stateTuple<const T extends readonly StateScalar[]>(values: T): { -readonly [K in keyof T]: State<StateValueOf<T[K]>> };
	/** Stop at the compiler's limit so invalid lengths reach its range diagnostic. */
	type StateRepeat<T, N extends number, R extends T[] = []> = number extends N ? T[] :
		R['length'] extends N ? R : R['length'] extends 64 ? never : StateRepeat<T, N, [...R, T]>;
	/**
	 * Fixed-size array of `length` independent scalar states that all start at `initial`.
	 * `length` must be a compile-time integer constant from 1 to 64, such as a module-level
	 * `const`, so the result is a tuple of that length.
	 */
	export function stateTuple<const N extends number | usize, const T extends StateScalar>(length: N, initial: T): StateRepeat<State<StateValueOf<T>>, N>;
	/**
	 * Fixed-shape object of independent scalar states (1..64 literal fields). Each field is one
	 * ordinary state; the object itself exists only at compile time.
	 */
	export function stateObject<const T extends { readonly [K in keyof T]: StateScalar }>(values: T): { readonly [K in keyof T]: State<StateValueOf<T[K]>> };
	/** Opaque compile-time TrueType asset supplied by a relative .ttf import. */
	export interface FontSource { readonly __silictsFontSource: unique symbol }
	/** Static face mapping. Omit bold to use the normal face for both weights. */
	export type FontFamily = FontSource | { readonly normal: FontSource; readonly bold?: FontSource };
	/**
	 * A color string (#rgb, #rgba, #rrggbb, #rrggbbaa or a supported name), or a
	 * 0xRRGGBBAA number. Reactive colors must be string literals (also through
	 * `?:`) or numbers; packages store resolved RGBA bytes either way.
	 */
	export type ColorValue = string | number;
	/**
	 * Any property except fontFamily may be reactive, for example
	 * `{ color: on.value ? 'red' : 'white' }`: its binding re-runs when the states it
	 * reads change and updates only that typed property. Enumerated properties accept
	 * literals or strings (an unknown string is a fatal binding error).
	 */
	export interface Style {
		flex?: number;
		flexDirection?: 'row' | 'column';
		alignItems?: 'flex-start' | 'center' | 'flex-end' | 'stretch';
		justifyContent?: 'flex-start' | 'center' | 'flex-end';
		backgroundColor?: ColorValue;
		color?: ColorValue;
		/** Font size in logical display pixels, 0..256 (0 renders as 1), independent of desktop DPI. */
		fontSize?: number;
		/** Static imported face/family, inherited by descendant text and controls. */
		fontFamily?: FontFamily;
		padding?: number;
		gap?: number;
		width?: number;
		height?: number;
		/** Integer corner radius, 0..128; View and Button only. */
		borderRadius?: number;
		/** Integer border thickness, 0..16; View and Button only. */
		borderWidth?: number;
		borderColor?: ColorValue;
		/** View, Text and Button; inherited by descendants of a View. */
		fontWeight?: 'normal' | 'bold';
		/** Text and Button only. */
		textAlign?: 'left' | 'center' | 'right';
	}
	/** Non-root Views may retain their subtree while excluding it from layout/input. */
	export function View(props: { style?: Style; visible?: boolean; children?: Child }): JSX.Element;
	export function Text(props: { style?: Style; children?: Child }): JSX.Element;
	export function Button(props: { style?: Style; enabled?: boolean; onClick?: () => void; children?: Child }): JSX.Element;
	export interface ImageSource { readonly __uvmImageSource: unique symbol }
	export interface ImageStyle {
		/** Integer logical pixels, 1..1024. Omit one axis to preserve source aspect ratio. */
		width?: number;
		height?: number;
		backgroundColor?: ColorValue;
	}
	/** Compile a static PNG import into the package; pixels use nearest-neighbor scaling. */
	export function Image(props: { source: ImageSource; fit?: 'contain' | 'cover' | 'stretch'; style?: ImageStyle }): JSX.Element;
	export interface ProgressStyle {
		/** Integer logical pixels, 1..1024. Defaults: bar 160x12, ring 96x96, slider 160x24. */
		width?: number;
		height?: number;
		/** Filled portion. */
		color?: ColorValue;
		/** Unfilled track. */
		backgroundColor?: ColorValue;
	}
	/** A finite value from 0 through 100. Invalid values cause an application panic. */
	export function Progress(props: { value: number; variant?: 'bar' | 'ring'; style?: ProgressStyle }): JSX.Element;
	/** Horizontal controlled slider, 0..100. Tap/drag emits integer percentages; assign to state in onChange. */
	export function Slider(props: { value: number; enabled?: boolean; onChange?: (value: number) => void; style?: ProgressStyle }): JSX.Element;
}

declare module '*.png' {
	const source: import('@uvm/ui').ImageSource;
	export default source;
}

declare module '*.ttf' {
	const source: import('@uvm/ui').FontSource;
	export default source;
}
