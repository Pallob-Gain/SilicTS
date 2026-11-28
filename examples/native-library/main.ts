// SilicTS example calling an installed C++ library. Project license not yet selected.
import { add, textLength, isPositive, byteValue } from '@silicts-libs/native-example';

console.log('Native sum:', add(17, 25));
console.log('Native string bytes:', textLength('hello'));
console.log('Native predicate:', isPositive(-1));
console.log('Native byte:', byteValue(255));
