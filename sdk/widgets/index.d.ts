// SilicTS native LVGL widgets. Project license not yet selected.
declare module '@silicts/widgets' {
	import type { Style, Child } from '@silicts/ui';
	/** Native leaf controls use LVGL theme shapes; color selects text/accent. */
	export type WidgetStyle = Pick<Style, 'width' | 'height' | 'flex' | 'fontSize' | 'fontWeight' | 'fontFamily' | 'color'>;
	export type ContainerStyle = Omit<Style, 'borderRadius' | 'borderWidth' | 'borderColor' | 'textAlign'>;
	export interface WidgetProps { style?: WidgetStyle; enabled?: boolean }
	/** Controlled text; keyboard="auto" opens the native keyboard on focus. */
	export function TextInput(props: WidgetProps & { value: string; placeholder?: string; maxLength?: int; password?: boolean; keyboard?: 'auto' | false; onChange?: (value: string) => void }): JSX.Element;
	/** Bind checked to boolean state and assign the new value from onChange. */
	export function Switch(props: WidgetProps & { checked: boolean; onChange?: (checked: boolean) => void }): JSX.Element;
	/** Show a labelled toggle. Update the state that supplies checked in onChange. */
	export function Checkbox(props: WidgetProps & { checked: boolean; label?: string; onChange?: (checked: boolean) => void }): JSX.Element;
	/** Selected is a zero-based option index. Options are a bounded static list. */
	export function Dropdown(props: WidgetProps & { options: string[]; selected: int; onChange?: (selected: int) => void }): JSX.Element;
	/** Value and event payload are Gregorian dates formatted YYYY-MM-DD. */
	export function Calendar(props: WidgetProps & { value: string; minYear?: int; maxYear?: int; onChange?: (date: string) => void }): JSX.Element;
	export interface ChartSeries { name: string; color: string; points: f32[] }
	/** Up to 8 series of 256 points each. Reactive data uses nested array literals of pure scalar expressions. */
	export function Chart(props: { style?: WidgetStyle; variant?: 'line' | 'bar'; minimum?: f32; maximum?: f32; series: ChartSeries[]; data?: f32[][] }): JSX.Element;
	/** Show a scalar value against a range. Set minimum, maximum and an optional label. */
	export function Gauge(props: { style?: WidgetStyle; value: f32; minimum?: f32; maximum?: f32; label?: string }): JSX.Element;
	/** The surface keeps its full dimensions. Children are rendered over each frame. */
	export function Video(props: { ref: import('@silicts/video').VideoRef; width: u16; height: u16; style?: ContainerStyle; children?: Child }): JSX.Element;
	/**
	 * Persistent native drawing surface: attach a createCanvasRef() and draw
	 * through ref.current.getContext("2d"). Children overlay the bitmap.
	 * Ref capacity bounds pending commands (default 256, maximum 1024).
	 * The older retained data mode remains available for compatibility. Its reactive
	 * `data` rows are drawing commands of exactly 8 numbers:
	 * `[op, a, b, c, d, e, color, width]` with `op` 0 = skip, 1 = line
	 * (a,b)-(c,d), 2 = filled rectangle at a,b sized c×d with corner radius e,
	 * 3 = arc centred at a,b with radius c from angle d to e degrees.
	 * Coordinates are logical pixels relative to the Canvas; `color` is
	 * 0xRRGGBB. At most `capacity` (1..64) commands per update.
	 */
	export function Canvas(props: { style?: ContainerStyle; capacity?: int; children?: Child } & ({ ref: import('@silicts/canvas').CanvasRef; width?: u16; height?: u16; data?: never } | { ref?: never; data?: f32[][]; width?: never; height?: never })): JSX.Element;
	/** Keep children in a scrollable viewport. Choose a direction and set the viewport dimensions in style. */
	export function ScrollView(props: { style?: ContainerStyle; direction?: 'vertical' | 'horizontal' | 'both'; children?: Child }): JSX.Element;
	/** Bind selected to a zero-based tab index and store onChange updates in state. */
	export function TabView(props: { style?: ContainerStyle; enabled?: boolean; selected: int; onChange?: (selected: int) => void; children?: Child }): JSX.Element;
	/** A page within a TabView. Its title labels the page selector. */
	export function Tab(props: { title: string; style?: ContainerStyle; children?: Child }): JSX.Element;
}
declare module '@uvm/widgets' { export * from '@silicts/widgets'; }
