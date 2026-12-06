import { scheduler, timer } from "@silicts/system";

console.log("Loop example running");

const startTime: u64 = timer.getMicroseconds();
console.log("Start time (uS):", startTime);

let count: u32 = 0;
for (let i: u32 = 0; i < 1000000; i++) {
    count++;
    // if (i % 100000 === 0) {
    //     scheduler.yield();
    // }
}

console.log("Elapsed time (uS):", timer.getMicroseconds() - startTime);
console.log("Sum:", count);