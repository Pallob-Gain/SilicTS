// SilicTS example calling an installed C++ library. Project license not yet selected.
import { add, textLength, isPositive, byteValue, loopTest } from '@silicts-libs/native-example';
import {  timer } from "@silicts/system";

console.log('Native sum:', add(17, 25));
console.log('Native string bytes:', textLength('hello'));
console.log('Native predicate:', isPositive(-1));
console.log('Native byte:', byteValue(255));

const start = timer.getMicroseconds();
const result = loopTest(1000000);
console.log('Native loop test:', result);
const end = timer.getMicroseconds();
console.log('Loop test duration (µs):', end - start);
 