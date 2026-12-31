// SilicTS classes, inheritance, accessors, and modern decorators.
// Project license not selected.
import { Meter, ScaledMeter } from './meter';

const first = new Meter();
const second = new ScaledMeter(3);
first.offset = -5; // The accessor decorator clamps this to zero.
console.log('Readings:', first.add(2), second.add(2));
second.offset = 1;
const readLater = second.reader();
console.log('Captured reader:', readLater());
console.log('Instances:', first instanceof Meter, second instanceof Meter, second instanceof ScaledMeter);
console.log('Public fields:', Object.keys(first).length); // Private/accessor storage stays hidden.
