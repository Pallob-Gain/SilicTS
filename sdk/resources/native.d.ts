// SilicTS raw resource native contracts. Project license not selected.
import type { ResourceInfo } from './index';
/** Typed metadata for an exact route, or null. */
export declare function info(route: string): ResourceInfo | null;
export declare function read(id: int, offset: int, maximum: int): Buffer;
