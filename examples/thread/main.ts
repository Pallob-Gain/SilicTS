// SilicTS real threads, worker-local async and synchronized data. Project license not yet selected.
import { Mutex, Notify, Shared, Signal, SignalQueue, Thread } from '@silicts/thread';
import { scheduler } from '@silicts/system';

async function channels(): Promise<void> {
	const counter = new Shared<number>(0);
	const mutex = new Mutex();
	const protectedValue = new Shared<number>(0);
	const started = new Notify();
	const latest = new Signal<number>();
	const queue = SignalQueue.create<number>({ capacity: 8 });

	// Each worker owns ordinary locals. Only these explicit handles share storage.
	const producer = Thread.spawn(() => {
		started.notify();
		for (let index = 1; index <= 20; index++) {
			const value = counter.update(previous => previous + 1);
			queue.push(value, 5000);
			latest.signal(value); // A slow reader receives the latest unread value.
			Thread.sleep(2); // Blocks this worker, not the main async scheduler.
		}
		queue.close();
		return counter.value;
	}, { core: 0 });

	const consumer = Thread.spawn(() => {
		started.wait(5000);
		let sum = 0;
		for (let index = 0; index < 20; index++) {
			const value = queue.pop(5000);
			sum += value;
			mutex.withLock(() => { protectedValue.value = value; });
			Thread.yield(); // OS scheduling hint; does not service the main GUI.
		}
		return sum;
	}, { core: 1, priority: Thread.Priority.low });

	// join() is a Promise. Main-thread timers and application events keep running.
	console.log('Producer count:', await producer.join());
	console.log('Consumer sum:', await consumer.join());
	console.log('Latest signal:', latest.wait(0));
	console.log('Protected value:', protectedValue.read());
}

async function workerAsync(): Promise<void> {
	// Run after channels() so at most two application workers coexist on ESP32.
	const worker = Thread.spawn(async () => {
		// This timer and Promise continuation belong to this worker's event loop.
		await new Promise<void>(resolve => setTimeout(resolve, 25));
		return 'Worker-local async completed';
	});
	console.log(await worker.join());
}

async function cancellation(): Promise<void> {
	const worker = Thread.spawn(() => {
		while (!Thread.shouldStop()) Thread.sleep(5);
	});
	await new Promise<void>(resolve => setTimeout(resolve, 10));
	worker.requestStop();
	try { await worker.join(); }
	catch (error) { console.log('Worker cancellation:', error); }
}

console.log('Real-thread example started');
await channels();
await workerAsync();
await cancellation();
// Existing scheduler cooperation is separate from Thread.yield().
scheduler.yield();
console.log('Real-thread example completed');
