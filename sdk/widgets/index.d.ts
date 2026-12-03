// SilicTS native LVGL widgets. Project license not yet selected.
declare module '@silicts/widgets' {
	import type { Style } from '@silicts/ui';
	/** Native leaf controls use LVGL theme shapes; color selects text/accent. */
	export type WidgetStyle = Pick<Style, 'width' | 'height' | 'flex' | 'fontSize' | 'fontWeight' | 'fontFamily' | 'color'>;
	export type ContainerStyle = Omit<Style, 'borderRadius' | 'borderWidth' | 'borderColor' | 'textAlign'>;
	export interface WidgetProps { style?: WidgetStyle; enabled?: boolean }
	/** Controlled text; keyboard="auto" opens the native keyboard on focus. */
	export function TextInput(props: WidgetProps & { value: string; placeholder?: string; maxLength?: number; password?: boolean; keyboard?: 'auto' | false; onChange?: (value: string) => void }): JSX.Element;
	export function Switch(props: WidgetProps & { checked: boolean; onChange?: (checked: boolean) => void }): JSX.Element;
	export function Checkbox(props: WidgetProps & { checked: boolean; label?: string; onChange?: (checked: boolean) => void }): JSX.Element;
	/** Selected is a zero-based option index. Options are a bounded static list. */
	export function Dropdown(props: WidgetProps & { options: string[]; selected: number; onChange?: (selected: number) => void }): JSX.Element;
	/** Value and event payload are Gregorian dates formatted YYYY-MM-DD. */
	export function Calendar(props: WidgetProps & { value: string; minYear?: number; maxYear?: number; onChange?: (date: string) => void }): JSX.Element;
	export interface ChartSeries { name: string; color: string; points: number[] }
	/** Up to 8 series of 256 points each. Reactive data uses nested array literals of pure scalar expressions. */
	export function Chart(props: { style?: WidgetStyle; variant?: 'line' | 'bar'; minimum?: number; maximum?: number; series: ChartSeries[]; data?: number[][] }): JSX.Element;
	export function Gauge(props: { style?: WidgetStyle; value: number; minimum?: number; maximum?: number; label?: string }): JSX.Element;
	export function ScrollView(props: { style?: ContainerStyle; direction?: 'vertical' | 'horizontal' | 'both'; children?: unknown }): JSX.Element;
	export function TabView(props: { style?: ContainerStyle; enabled?: boolean; selected: number; onChange?: (selected: number) => void; children?: unknown }): JSX.Element;
	export function Tab(props: { title: string; style?: ContainerStyle; children?: unknown }): JSX.Element;
}
declare module '@uvm/widgets' { export * from '@silicts/widgets'; }
