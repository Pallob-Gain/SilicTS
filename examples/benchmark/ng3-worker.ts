// SilicTS NG3 fatal worker. Project license not selected.
import { Shared, Thread } from '@silicts/thread';

export function failWorker(): void {
	// Exercise a real worker-side fault after the owner enters its loop.
	const divisor = new Shared<u32>(0);
	const worker = Thread.spawn((): u32 => {
		Thread.sleep(5);
		return u32(7) / divisor.value;
	}, { core: 1 });
}
