// SilicTS trusted async networking declarations. Project license not selected.
import type { NativeHandle, InterfaceInfo, AddressInfo } from './types';
/** powerSave is '' for the default; access points accept only ''. */
export declare function wifiStart(mode: string, ssid: string, password: string, channel: number, maxClients: number, timeoutMs: number, powerSave: string): Promise<InterfaceInfo>;
export declare function wifiStop(): Promise<void>;
export declare function wifiWait(timeoutMs: number): Promise<InterfaceInfo | null>;
export declare function netInfo(): Promise<InterfaceInfo>;
export declare function netLookup(host: string, timeoutMs: number): Promise<string>;
export declare function tcpListen(host: string, port: number): Promise<NativeHandle>;
export declare function tcpAccept(server: NativeHandle, timeoutMs: number): Promise<NativeHandle>;
export declare function tcpConnect(host: string, port: number, timeoutMs: number): Promise<NativeHandle>;
export declare function tcpRead(socket: NativeHandle, maxBytes: number, timeoutMs: number): Promise<Buffer>;
export declare function tcpWrite(socket: NativeHandle, bytes: Buffer, timeoutMs: number): Promise<number>;
export declare function tcpClose(handle: NativeHandle): Promise<void>;
export declare function tcpInfo(handle: NativeHandle): Promise<AddressInfo>;
export declare function httpListen(host: string, port: number): Promise<NativeHandle>;
export declare function httpNext(server: NativeHandle, timeoutMs: number): Promise<NativeHandle>;
export declare function httpInfo(request: NativeHandle): Promise<any>;
export declare function httpBody(request: NativeHandle, maxBytes: number, timeoutMs: number): Promise<Buffer>;
/** headerLines holds CRLF-terminated "name: value" lines. */
export declare function httpRespondStart(request: NativeHandle, status: number, headerLines: string): Promise<void>;
export declare function httpWrite(request: NativeHandle, bytes: Buffer, timeoutMs: number): Promise<number>;
export declare function httpFinish(request: NativeHandle): Promise<void>;
export declare function httpClose(handle: NativeHandle): Promise<void>;
export declare function udpBind(host: string, port: number): Promise<NativeHandle>;
export declare function udpReceive(handle: NativeHandle, maxBytes: number, timeoutMs: number): Promise<Buffer>;
export declare function udpSend(handle: NativeHandle, host: string, port: number, bytes: Buffer, timeoutMs: number): Promise<number>;
export declare function udpInfo(handle: NativeHandle): Promise<AddressInfo>;
export declare function udpClose(handle: NativeHandle): Promise<void>;
export declare function tlsSetTime(epochMilliseconds: number): Promise<void>;
export declare function tlsListen(host: string, port: number, certificate: string, privateKey: string): Promise<NativeHandle>;
/** An empty serverName verifies host. */
export declare function tlsConnect(host: string, port: number, ca: string, serverName: string, timeoutMs: number): Promise<NativeHandle>;
export declare function tlsAccept(handle: NativeHandle, timeoutMs: number): Promise<NativeHandle>;
export declare function tlsRead(handle: NativeHandle, maxBytes: number, timeoutMs: number): Promise<Buffer>;
export declare function tlsWrite(handle: NativeHandle, bytes: Buffer, timeoutMs: number): Promise<number>;
export declare function tlsInfo(handle: NativeHandle): Promise<AddressInfo>;
export declare function tlsClose(handle: NativeHandle): Promise<void>;
export declare function tlsHttpListen(host: string, port: number, certificate: string, privateKey: string): Promise<NativeHandle>;
export declare function wsUpgrade(request: NativeHandle, protocol: string): Promise<NativeHandle>;
export declare function wsRead(handle: NativeHandle, maxBytes: number, timeoutMs: number): Promise<Buffer>;
export declare function wsWrite(handle: NativeHandle, bytes: Buffer, timeoutMs: number): Promise<number>;
export declare function wsClose(handle: NativeHandle): Promise<void>;
