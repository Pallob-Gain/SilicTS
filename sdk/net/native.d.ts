// SilicTS trusted async networking declarations. Project license not selected.
import type { NativeHandle, InterfaceInfo, AddressInfo, HttpRequestInfo } from './types';
/** Join a network. powerSave is '' for the default. */
export declare function wifiStart(ssid: string, password: string, timeoutMs: int, powerSave: string): Promise<InterfaceInfo>;
/** Its import alone keeps the Wi-Fi driver's SoftAP in firmware. */
export declare function wifiStartAccessPoint(ssid: string, password: string, channel: int, maxClients: int): Promise<InterfaceInfo>;
export declare function wifiStop(): Promise<void>;
export declare function wifiWait(timeoutMs: int): Promise<InterfaceInfo | null>;
export declare function netInfo(): Promise<InterfaceInfo>;
export declare function netLookup(host: string, timeoutMs: int): Promise<string>;
export declare function tcpListen(host: string, port: int): Promise<NativeHandle>;
export declare function tcpAccept(server: NativeHandle, timeoutMs: int): Promise<NativeHandle>;
export declare function tcpConnect(host: string, port: int, timeoutMs: int): Promise<NativeHandle>;
export declare function tcpRead(socket: NativeHandle, maxBytes: int, timeoutMs: int): Promise<Buffer>;
export declare function tcpWrite(socket: NativeHandle, bytes: Buffer, timeoutMs: int): Promise<int>;
export declare function tcpClose(handle: NativeHandle): Promise<void>;
export declare function tcpInfo(handle: NativeHandle): Promise<AddressInfo>;
export declare function httpListen(host: string, port: int): Promise<NativeHandle<'http-server'>>;
export declare function httpNext(server: NativeHandle<'http-server'>, timeoutMs: int): Promise<NativeHandle<'http-request'>>;
export declare function httpInfo(server: NativeHandle<'http-server'>): Promise<AddressInfo>;
export declare function httpInfo(request: NativeHandle<'http-request'>): Promise<HttpRequestInfo>;
export declare function httpBody(request: NativeHandle<'http-request'>, maxBytes: int, timeoutMs: int): Promise<Buffer>;
/** headerLines holds CRLF-terminated "name: value" lines. */
export declare function httpRespondStart(request: NativeHandle<'http-request'>, status: int, headerLines: string): Promise<void>;
export declare function httpWrite(request: NativeHandle<'http-request'>, bytes: Buffer, timeoutMs: int): Promise<int>;
export declare function httpFinish(request: NativeHandle<'http-request'>): Promise<void>;
export declare function httpClose(handle: NativeHandle<'http-server'> | NativeHandle<'http-request'>): Promise<void>;
export declare function udpBind(host: string, port: int): Promise<NativeHandle>;
export declare function udpReceive(handle: NativeHandle, maxBytes: int, timeoutMs: int): Promise<Buffer>;
export declare function udpSend(handle: NativeHandle, host: string, port: int, bytes: Buffer, timeoutMs: int): Promise<int>;
export declare function udpInfo(handle: NativeHandle): Promise<AddressInfo>;
export declare function udpClose(handle: NativeHandle): Promise<void>;
export declare function tlsSetTime(epochMilliseconds: i64): Promise<void>;
export declare function tlsListen(host: string, port: int, certificate: string, privateKey: string): Promise<NativeHandle>;
/** An empty serverName verifies host. */
export declare function tlsConnect(host: string, port: int, ca: string, serverName: string, timeoutMs: int): Promise<NativeHandle>;
/** Verify using the platform's built-in public roots. */
export declare function tlsConnectDefault(host: string, port: int, serverName: string, timeoutMs: int): Promise<NativeHandle>;
export declare function tlsAccept(handle: NativeHandle, timeoutMs: int): Promise<NativeHandle>;
export declare function tlsRead(handle: NativeHandle, maxBytes: int, timeoutMs: int): Promise<Buffer>;
export declare function tlsWrite(handle: NativeHandle, bytes: Buffer, timeoutMs: int): Promise<int>;
export declare function tlsInfo(handle: NativeHandle): Promise<AddressInfo>;
export declare function tlsClose(handle: NativeHandle): Promise<void>;
export declare function tlsHttpListen(host: string, port: int, certificate: string, privateKey: string): Promise<NativeHandle<'http-server'>>;
export declare function wsUpgrade(request: NativeHandle<'http-request'>, protocol: string): Promise<NativeHandle>;
export declare function wsRead(handle: NativeHandle, maxBytes: int, timeoutMs: int): Promise<Buffer>;
export declare function wsWrite(handle: NativeHandle, bytes: Buffer, timeoutMs: int): Promise<int>;
export declare function wsClose(handle: NativeHandle): Promise<void>;
