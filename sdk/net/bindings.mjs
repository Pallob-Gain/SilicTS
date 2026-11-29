// SilicTS trusted networking catalog. Project license not selected.
import { fileURLToPath } from 'node:url';
const source = name => fileURLToPath(new URL(name, import.meta.url));
const native = source('./native.d.ts');
const handles = [{ source: source('./types.ts'), type: 'NativeHandle', kind: 'networkHandle' }];
export const SDK_MODULES = Object.freeze({
	'@uvm/net': source('./index.ts'), '@uvm/wifi': source('../wifi/index.ts'),
	'@uvm/tcp': source('../tcp/index.ts'), '@uvm/http': source('../http/index.ts'),
	'@uvm/web': source('../web/index.ts'),
});
const definitions = [
	['wifiStart', 'wifi.start', ['string'], 'string'],
	['wifiStop', 'wifi.stop', [], 'void'],
	['wifiWait', 'wifi.wait', ['number'], 'string'],
	['netInfo', 'net.info', [], 'string'],
	['tcpListen', 'tcp.listen', ['string', 'number'], 'networkHandle'],
	['tcpAccept', 'tcp.accept', ['networkHandle', 'number'], 'networkHandle'],
	['tcpConnect', 'tcp.connect', ['string', 'number', 'number'], 'networkHandle'],
	['tcpRead', 'tcp.read', ['networkHandle', 'number', 'number'], 'buffer'],
	['tcpWrite', 'tcp.write', ['networkHandle', 'buffer', 'number'], 'number'],
	['tcpClose', 'tcp.close', ['networkHandle'], 'void'],
	['tcpInfo', 'tcp.info', ['networkHandle'], 'string'],
	['httpListen', 'http.listen', ['string', 'number'], 'networkHandle'],
	['httpNext', 'http.next', ['networkHandle', 'number'], 'networkHandle'],
	['httpInfo', 'http.info', ['networkHandle'], 'string'],
	['httpBody', 'http.body', ['networkHandle', 'number', 'number'], 'buffer'],
	['httpRespondStart', 'http.respondStart', ['networkHandle', 'number', 'string'], 'void'],
	['httpWrite', 'http.write', ['networkHandle', 'buffer', 'number'], 'number'],
	['httpFinish', 'http.finish', ['networkHandle'], 'void'],
	['httpClose', 'http.close', ['networkHandle'], 'void'],
];
export const NATIVE_BINDINGS = Object.freeze(definitions.map(([name, id, parameters, result]) => ({
	source: native, export: name, id: 'silicts.' + id, version: 1, minimumVersion: 15,
	parameters, result, asynchronous: true, effect: 'network', handles,
})));
