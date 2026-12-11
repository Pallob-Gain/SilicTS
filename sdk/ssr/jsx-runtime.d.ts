// SilicTS scoped HTML JSX types. Project license not selected.
import type { Template, Child } from './index';

export namespace JSX {
	export type Element = Template;
	export interface ElementChildrenAttribute { children: Child | Child[]; }
	export interface Attributes {
		children?: Child | Child[];
		[key: string]: Child | Child[];
	}
	export interface IntrinsicElements {
		[tag: string]: Attributes;
	}
}
