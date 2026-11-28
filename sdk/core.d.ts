// uVM display-independent API declarations. A project license has not yet been selected.

declare module '@uvm/core' {
	export interface State<T> { value: T }
	export function state(value: number): State<number>;
	export function state(value: string): State<string>;
	export function state(value: boolean): State<boolean>;
	export function state(value: null): State<null>;
	/** @deprecated Use console.log(value). This legacy alias emits one scalar value. */
	export function log(value: number | string | boolean | null): void;
}
