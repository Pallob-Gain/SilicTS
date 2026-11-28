// SilicTS ordinary source libraries: no display or hardware required.
// Project license not selected.
import { createEmitter } from './event-emitter';
import { crc16, decodeFrame, encodeFrame } from './protocol';
import type { Frame } from './protocol';

const check: number[] = [];
const text = '123456789';
for (let index = 0; index < text.length; index++) check.push(text.charCodeAt(index));
console.log('CRC-16/CCITT-FALSE:', crc16(check));

const packets = createEmitter<Frame>();
let deliveries = 0;
let total = 0;
const unsubscribe = packets.on(frame => {
	deliveries++;
	console.log('packet', frame.kind, frame.sequence, frame.payload.join(','));
});
const unwatch = packets.on(frame => {
	for (let index = 0; index < frame.payload.length; index++) total += frame.payload[index];
});

const encoded = encodeFrame(7, 42, [10, 20, 30]);
console.log('encoded:', encoded.join(','));
packets.emit(decodeFrame(encoded));
unsubscribe();
unsubscribe(); // Safe to call more than once.
packets.emit(decodeFrame(encoded));
unwatch();
console.log('deliveries:', deliveries, 'payload sum:', total, 'listeners:', packets.listenerCount());

encoded[4] ^= 1;
try {
	packets.emit(decodeFrame(encoded));
} catch (error) {
	console.log('corrupt frame:', error);
}
