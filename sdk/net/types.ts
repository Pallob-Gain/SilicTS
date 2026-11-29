// SilicTS network capabilities. Project license not yet selected.
declare const nativeHandleBrand: unique symbol;
export interface NativeHandle { readonly [nativeHandleBrand]: true }
export interface InterfaceInfo { mode: string; connected: boolean; address: string; ssid: string; simulated: boolean }
export interface AddressInfo { address: string; port: number; remoteAddress?: string; remotePort?: number }
export interface LookupOptions { timeoutMs?: number }
export interface LookupResult { address: string; family: 4 }
