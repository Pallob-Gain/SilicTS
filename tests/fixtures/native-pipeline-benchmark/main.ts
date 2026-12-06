// SilicTS native data-path benchmark. No project license selected.
import { scheduler, timer } from '@silicts/system';

interface RecordValue { count: u32; delta: u32; gain: f32 }
function recordWork(iterations: u32): u32 {
  const value: RecordValue = { count: 17, delta: 7, gain: 1 };
  for (let i: u32 = 0; i < iterations; i++) {
    value.count = value.count + value.delta;
    value.gain = value.gain + 0.25;
    if (i % 128 === 0) scheduler.yield();
  }
  return value.count;
}
function packedWork(iterations: u32): u32 {
  const values = new PackedArray<u32>(64);
  for (let i: u32 = 0; i < 64; i++) values[i] = i + 17;
  let result: u32 = 0;
  for (let i: u32 = 0; i < iterations; i++) {
    const index: u32 = i % 64;
    values[index] = values[index] * 3 + 7;
    result += values[index];
    if (i % 128 === 0) scheduler.yield();
  }
  return result;
}
function floatWork(iterations: u32): f32 {
  const values = new PackedArray<f32>(64);
  for (let i: u32 = 0; i < 64; i++) values[i] = f32(i);
  let result: f32 = 0;
  for (let i: u32 = 0; i < iterations; i++) {
    const index: u32 = i % 64;
    values[index] = values[index] * 0.5 + 1;
    result += values[index];
    if (i % 128 === 0) scheduler.yield();
  }
  return result;
}
for (let round: u32 = 0; round < 4; round++) {
  const start = timer.getMicroseconds();
  const record = recordWork(1024);
  const recordsDone = timer.getMicroseconds();
  const packed = packedWork(1024);
  const packedDone = timer.getMicroseconds();
  const floats = floatWork(1024);
  const finished = timer.getMicroseconds();
  console.log('pipeline-probe', round, 'record-us', recordsDone - start,
    'packed-us', packedDone - recordsDone, 'float-us', finished - packedDone,
    'checksums', record, packed, floats);
}
console.log('pipeline-probe-complete');
