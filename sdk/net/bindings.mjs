// SilicTS trusted networking catalog. Project license not selected.
import { fileURLToPath } from 'node:url';
const source = name => fileURLToPath(new URL(name, import.meta.url));
const native = source('./native.d.ts');
const handles = [{ source: source('./types.ts'), type: 'NativeHandle', kind: 'networkHandle' }];
export const SDK_MODULES = Object.freeze({
	'@uvm/net': source('./index.ts'), '@uvm/wifi': source('../wifi/index.ts'),
	'@uvm/tcp': source('../tcp/index.ts'), '@uvm/http': source('../http/index.ts'),
	'@uvm/http/client': source('../http/client.ts'), '@uvm/https/client': source('../https/client.ts'),
	'@uvm/http/stream': source('../http/stream.ts'), '@uvm/https/stream': source('../https/stream.ts'),
	'@uvm/web': source('../web/index.ts'),
	'@uvm/udp': source('../udp/index.ts'), '@uvm/tls': source('../tls/index.ts'),
	'@uvm/sntp': source('../sntp/index.ts'),
	'@uvm/websocket': source('../websocket/index.ts'),
	'@uvm/websocket/client': source('../websocket/client.ts'),
	'@uvm/https': source('../https/index.ts'),
});
// Value results are typed native data (version 2). Wi-Fi start, TLS setup and
// HTTP response headers take typed arguments; their JSON forms are gone.
const definitions = [
	['wifiStart', 'wifi.start', ['string', 'string', 'number', 'string'], 'value', 4],
	['wifiStartAccessPoint', 'wifi.startAccessPoint', ['string', 'string', 'number', 'number'], 'value'],
	['wifiStop', 'wifi.stop', [], 'void'],
	['wifiWait', 'wifi.wait', ['number'], 'value'],
	['netInfo', 'net.info', [], 'value'],
	['netLookup', 'net.lookup', ['string', 'number'], 'string'],
	['tcpListen', 'tcp.listen', ['string', 'number'], 'networkHandle'],
	['tcpAccept', 'tcp.accept', ['networkHandle', 'number'], 'networkHandle'],
	['tcpConnect', 'tcp.connect', ['string', 'number', 'number'], 'networkHandle'],
	['tcpRead', 'tcp.read', ['networkHandle', 'number', 'number'], 'buffer'],
	['tcpWrite', 'tcp.write', ['networkHandle', 'buffer', 'number'], 'number'],
	['tcpClose', 'tcp.close', ['networkHandle'], 'void'],
	['tcpInfo', 'tcp.info', ['networkHandle'], 'value'],
	['httpListen', 'http.listen', ['string', 'number'], 'networkHandle'],
	['httpNext', 'http.next', ['networkHandle', 'number'], 'networkHandle'],
	['httpInfo', 'http.info', ['networkHandle'], 'value'],
	['httpBody', 'http.body', ['networkHandle', 'number', 'number'], 'buffer'],
	['httpRespondStart', 'http.respondStart', ['networkHandle', 'number', 'string'], 'void', 2],
	['httpWrite', 'http.write', ['networkHandle', 'buffer', 'number'], 'number'],
	['httpFinish', 'http.finish', ['networkHandle'], 'void'],
	['httpClose', 'http.close', ['networkHandle'], 'void'],
	['udpBind', 'udp.bind', ['string', 'number'], 'networkHandle'],
	['udpReceive', 'udp.receive', ['networkHandle', 'number', 'number'], 'buffer'],
	['udpSend', 'udp.send', ['networkHandle', 'string', 'number', 'buffer', 'number'], 'number'],
	['udpInfo', 'udp.info', ['networkHandle'], 'value'],
	['udpClose', 'udp.close', ['networkHandle'], 'void'],
	['tlsSetTime', 'tls.setTime', ['number'], 'void'],
	['tlsListen', 'tls.listen', ['string', 'number', 'string', 'string'], 'networkHandle', 2],
	['tlsConnect', 'tls.connect', ['string', 'number', 'string', 'string', 'number'], 'networkHandle', 2],
	['tlsAccept', 'tls.accept', ['networkHandle', 'number'], 'networkHandle'],
	['tlsRead', 'tls.read', ['networkHandle', 'number', 'number'], 'buffer'],
	['tlsWrite', 'tls.write', ['networkHandle', 'buffer', 'number'], 'number'],
	['tlsInfo', 'tls.info', ['networkHandle'], 'value'],
	['tlsClose', 'tls.close', ['networkHandle'], 'void'],
	['tlsHttpListen', 'tls.httpListen', ['string', 'number', 'string', 'string'], 'networkHandle', 2],
	['wsUpgrade', 'ws.upgrade', ['networkHandle', 'string'], 'networkHandle'],
	['wsRead', 'ws.read', ['networkHandle', 'number', 'number'], 'buffer'],
	['wsWrite', 'ws.write', ['networkHandle', 'buffer', 'number'], 'number'],
	['wsClose', 'ws.close', ['networkHandle'], 'void'],
	['tlsConnectDefault', 'tls.connectDefault', ['string', 'number', 'string', 'number'], 'networkHandle'],
];
export const NATIVE_BINDINGS = Object.freeze(definitions.map(([name, id, parameters, result, version]) => ({
	source: native, export: name, id: 'silicts.' + id, version: version ?? (result === 'value' ? 2 : 1),
	parameters, result, asynchronous: true, effect: 'network', handles,
})));
