// SilicTS object-layout performance probe. No project license selected.
import { scheduler, timer } from '@silicts/system';
interface Sample { count: u32; gain: f32; active: boolean; tag: u32 }
function fields(n: u32): u32 {
  const value: Sample = { count: 0, gain: 1, active: true, tag: 7 };
  for (let i: u32 = 0; i < n; i++) {
    value.count = value.count + value.tag;
    value.gain = value.gain + 0.25;
    value.active = !value.active;
    if (i % 128 === 0) scheduler.yield();
  }
  console.log('fields-values', value.count, value.gain, value.active);
  return value.count;
}
function construct(n: u32): u32 {
  let sum: u32 = 0;
  for (let i: u32 = 0; i < n; i++) {
    const value: Sample = { count: i, gain: 1.5, active: true, tag: 7 };
    sum = sum + value.count + value.tag;
    if (i % 128 === 0) scheduler.yield();
  }
  return sum;
}
for (let round: u32 = 0; round < 3; round++) {
  const start = timer.getMicroseconds();
  const a = fields(2000);
  const middle = timer.getMicroseconds();
  const b = construct(400);
  console.log('record-probe', round, 'fields-us', middle - start, 'construct-us', timer.getMicroseconds() - middle, 'checksums', a, b);
}
console.log('record-probe-complete');
