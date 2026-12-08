// SilicTS real-thread binding catalog. Project license not yet selected.
import { fileURLToPath } from 'node:url';
const source = name => fileURLToPath(new URL(name, import.meta.url));
const native = source('./native.d.ts');
const handles = [{ source: source('./types.ts'), type: 'NativeThreadHandle', kind: 'threadHandle' }];
export const SDK_MODULES = Object.freeze({ '@uvm/thread': source('./index.ts') });
// These declarations have no observable static initialization. Their methods
// must not pull thread support into a program that only imports an unused type.
export const PURE_CLASSES = Object.freeze(['ThreadResult', 'Thread', 'Shared', 'Mutex', 'Notify', 'Signal', 'SignalQueue']
	.map(name => ({ source: source('./index.ts'), export: name, pruneStaticMembers: name === 'Thread' })));
export const CALLBACK_CONTRACTS = Object.freeze([{
	source: source('./index.ts'), type: 'Thread', member: 'spawn', parameter: 0,
	transferableTypes: ['Thread', 'ThreadResult', 'Shared', 'Mutex', 'Notify', 'Signal', 'SignalQueue'],
}]);
const definitions = [
	['spawn', 'spawn', ['callable', 'number', 'number'], 'threadHandle'],
	['join', 'join', ['threadHandle'], 'value'],
	['requestStop', 'requestStop', ['threadHandle'], 'void'],
	['shouldStop', 'shouldStop', [], 'boolean'],
	['sleep', 'sleep', ['number'], 'void'],
	['yieldThread', 'yield', [], 'void'],
	['sharedCreate', 'shared.create', ['value'], 'threadHandle'],
	['sharedRead', 'shared.read', ['threadHandle'], 'value'],
	['sharedWrite', 'shared.write', ['threadHandle', 'value'], 'void'],
	['sharedLock', 'shared.lock', ['threadHandle', 'number'], 'boolean'],
	['sharedUnlock', 'shared.unlock', ['threadHandle'], 'void'],
	['mutexCreate', 'mutex.create', [], 'threadHandle'],
	['mutexLock', 'mutex.lock', ['threadHandle', 'number'], 'boolean'],
	['mutexUnlock', 'mutex.unlock', ['threadHandle'], 'void'],
	['notifyCreate', 'notify.create', [], 'threadHandle'],
	['notify', 'notify.notify', ['threadHandle'], 'void'],
	['notifyWait', 'notify.wait', ['threadHandle', 'number'], 'boolean'],
	['signalCreate', 'signal.create', [], 'threadHandle'],
	['signal', 'signal.signal', ['threadHandle', 'value'], 'void'],
	['signalWait', 'signal.wait', ['threadHandle', 'number'], 'value'],
	['queueCreate', 'queue.create', ['number'], 'threadHandle'],
	['queuePush', 'queue.push', ['threadHandle', 'value', 'number'], 'boolean'],
	['queuePop', 'queue.pop', ['threadHandle', 'number'], 'value'],
	['queueClose', 'queue.close', ['threadHandle'], 'void'],
	['notifyNext', 'notify.next', ['threadHandle'], 'value'],
	['signalNext', 'signal.next', ['threadHandle'], 'value'],
	['queueReceive', 'queue.receive', ['threadHandle'], 'value'],
	['queueSend', 'queue.send', ['threadHandle', 'value'], 'value'],
];
export const NATIVE_BINDINGS = Object.freeze(definitions.map(([name, id, parameters, result]) => ({
	source: native, export: name, id: 'silicts.thread.' + id, version: 1, minimumVersion: 23,
	parameters, result, effect: 'thread', handles,
})));
