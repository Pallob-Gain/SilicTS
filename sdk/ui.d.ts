// uVM prototype API declarations. A project license has not yet been selected.

declare namespace JSX {
	interface Element { readonly __uvmElement: unique symbol }
	interface ElementChildrenAttribute { children: unknown }
}

declare module '@uvm/ui' {
	export function render(component: () => JSX.Element, options: {
		display: import('@uvm/display').Display;
		/** @deprecated Attach touch with createDisplay({ ..., touch }) instead. Do not specify both. */
		touch?: import('@uvm/touch').Touch;
	}): void;
	export interface State<T> { value: T }
	export function state(value: number): State<number>;
	export function state(value: string): State<string>;
	export function state(value: boolean): State<boolean>;
	export function state(value: null): State<null>;
	/** Use an explicit native type, for example state<u32>(0), to retain its width. */
	export function state<T extends number>(value: T): State<T>;
	/** Scalar literal values accepted by fixed state groups. */
	export type StateScalar = string | number | boolean | null;
	type StateValueOf<T> = T extends string ? string : T extends number ? number : T extends boolean ? boolean : null;
	/**
	 * Fixed-size array of independent scalar states, declared at startup or in a component. The
	 * length is the literal array length (1..64). Each element is one ordinary state.
	 */
	export function stateTuple<const T extends readonly StateScalar[]>(values: T): { -readonly [K in keyof T]: State<StateValueOf<T[K]>> };
	/**
	 * Fixed-shape object of independent scalar states (1..64 literal fields). Each field is one
	 * ordinary state; the object itself exists only at compile time.
	 */
	export function stateObject<const T extends Record<string, StateScalar>>(values: T): { readonly [K in keyof T]: State<StateValueOf<T[K]>> };
	/** Opaque compile-time TrueType asset supplied by a relative .ttf import. */
	export interface FontSource { readonly __silictsFontSource: unique symbol }
	/** One face serves both weights; a distinct bold face falls back to normal. */
	export type FontFamily = FontSource | { normal: FontSource; bold?: FontSource };
	export interface Style {
		flex?: number;
		flexDirection?: 'row' | 'column';
		alignItems?: 'flex-start' | 'center' | 'flex-end' | 'stretch';
		justifyContent?: 'flex-start' | 'center' | 'flex-end';
		backgroundColor?: string;
		color?: string;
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
		borderColor?: string;
		/** View, Text and Button; inherited by descendants of a View. */
		fontWeight?: 'normal' | 'bold';
		/** Text and Button only. */
		textAlign?: 'left' | 'center' | 'right';
	}
	/** Non-root Views may retain their subtree while excluding it from layout/input. */
	export function View(props: { style?: Style; visible?: boolean; children?: unknown }): JSX.Element;
	export function Text(props: { style?: Style; children?: unknown }): JSX.Element;
	export function Button(props: { style?: Style; enabled?: boolean; onClick?: () => void; children?: unknown }): JSX.Element;
	export interface ImageSource { readonly __uvmImageSource: unique symbol }
	export interface ImageStyle {
		/** Integer logical pixels, 1..1024. Omit one axis to preserve source aspect ratio. */
		width?: number;
		height?: number;
		backgroundColor?: string;
	}
	/** Compile a static PNG import into the package; pixels use nearest-neighbor scaling. */
	export function Image(props: { source: ImageSource; fit?: 'contain' | 'cover' | 'stretch'; style?: ImageStyle }): JSX.Element;
	export interface ProgressStyle {
		/** Integer logical pixels, 1..1024. Defaults: bar 160x12, ring 96x96, slider 160x24. */
		width?: number;
		height?: number;
		/** Filled portion. */
		color?: string;
		/** Unfilled track. */
		backgroundColor?: string;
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
