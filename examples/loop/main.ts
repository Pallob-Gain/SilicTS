import { scheduler, timer } from "@silicts/system";

console.log("Loop example running");

const startTime: number = timer.getMicroseconds();
console.log("Start time (uS):", startTime);

let count: number = 0;
for (let i: number = 0; i < 1000000; i++) {
    count++;
    if (i % 100000 === 0) {
        scheduler.yield();
    }
}

console.log("Elapsed time (uS):", timer.getMicroseconds() - startTime);
console.log("Sum:", count);