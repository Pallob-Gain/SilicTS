// SilicTS network capabilities. Project license not yet selected.
declare const nativeHandleBrand: unique symbol;
export interface NativeHandle<Kind extends string = string> { readonly [nativeHandleBrand]: Kind }
/** Typed native HTTP metadata; absent dictionary entries read as undefined. */
export interface HttpRequestInfo { method: string; path: string; headers: { [name: string]: string | undefined } }
export interface InterfaceInfo { mode: string; connected: boolean; address: string; ssid: string; simulated: boolean }
export interface AddressInfo { address: string; port: number; remoteAddress?: string; remotePort?: number }
export interface LookupOptions { timeoutMs?: number }
export interface LookupResult { address: string; family: 4 }
