// SilicTS network interface information. Project license not selected.
import { netInfo } from './native';
import type { InterfaceInfo } from './types';
export type { InterfaceInfo, AddressInfo } from './types';
export async function info(): Promise<InterfaceInfo> { return JSON.parse(await netInfo()); }
