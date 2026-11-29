//example thread usage with uVM: creating, managing, and synchronizing threads, handling thread priorities, mutexes locks, Atomic operations, and more
import {
    Mutex,
    Notify,
    Shared,
    Signal,
    SignalQueue,
    Thread,
} from "@silicts/thread";


console.log("Thread example started");

const mutex = new Mutex();
const sharedValue = new Shared<number>(0);
const dataReady = new Signal<boolean>();
const signalQueue = SignalQueue.create<number>();
const notify = new Notify();
let normalValue = 0;

function incrementSharedValue(): void {
    while (true) {
        sharedValue.value++;
        signalQueue.push(sharedValue.value);
        Thread.sleep(100); // sleep for 100 ms before incrementing again
    }
}

function readSharedValue(): number {
    while (true) {
        console.log("Shared value:", sharedValue.value);
        notify.notify();
        Thread.sleep(500); // sleep for 500 ms before reading again
    }
}

Thread.spawn(incrementSharedValue, { core: 0 });
Thread.spawn(readSharedValue, { core: 1, priority: Thread.Priority.low });

Thread.spawn(() => {
    while (true) {
        try {
            notify.wait(); //optional timeout as argument, e.g., notify.wait(1000) for 1 second timeout and if it times out without receiving a notification, it will throw error
            console.log("Notification received");
        } catch (error) {
            console.error("Notification wait timed out or failed:", error);
        }
    }
});

Thread.spawn(() => {
    while (true) {
        try {
            const value = signalQueue.pop(); //optional timeout as argument, e.g., signalQueue.pop(1000) for 1 second timeout and if it times out without receiving a signal, it will throw error
            console.log("Signal received with value:", value);
            mutex.lock();
            //do some works
            normalValue++;

            mutex.unlock();
            console.log("Normal value after increment:", normalValue);
            dataReady.signal(true);

        } catch (error) {
            console.error("Signal wait timed out or failed:", error);
        }
    }
});


Thread.spawn(() => {
    while (true) {
        try {
            dataReady.wait(); //optional timeout as argument, e.g., dataReady.wait(1000) for 1 second timeout and if it times out without receiving a signal, it will throw error
            console.log("Data ready signal received");
            mutex.lock();
            console.log("Normal value when data ready:", normalValue);
            mutex.unlock();
        } catch (error) {
            console.error("Data ready wait timed out or failed:", error);
        }
    }
});

let compute_result=Thread.spawn(() => {
    let count=0;
    for (let i = 0; i < 100000; i++) {
        count++;
        if (count % 10000 === 0) {
            Thread.yield(); // yield the thread to allow other threads to run (not sure if it is better to have scheduler.yield()), or we should replace the scheduler.yield() with Thread.yeild.
        }
    }
    return count;
});

console.log("Compute result:", compute_result.join());