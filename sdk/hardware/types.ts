// uVM hardware module. Project license not yet selected.

export interface SpiBus {
	readonly __spiBus: unique symbol;
	/** Full-duplex transfer, 1..4096 bytes at 100 kHz..40 MHz. Drive chip select explicitly through GPIO. */
	transfer(data: SerialBuffer | ArrayBuffer | ArrayBufferView, frequencyHz: number, mode: 0 | 1 | 2 | 3): SerialBuffer | null;
}
export interface I2cBus {
	readonly __i2cBus: unique symbol;
	/** Seven-bit address 0x08..0x77. False means NACK/timeout; invalid arguments remain fatal. */
	write(address: number, data: SerialBuffer | ArrayBuffer | ArrayBufferView): boolean;
	/** Read 1..4096 bytes. Null means NACK/timeout or no simulated response. */
	read(address: number, length: number): SerialBuffer | null;
	/** Write then read with a repeated START, without releasing the bus between phases. */
	writeRead(address: number, data: SerialBuffer | ArrayBuffer | ArrayBufferView, length: number): SerialBuffer | null;
}
export type GpioInterruptTrigger = 'rising' | 'falling' | 'both';
export type GpioMode = 'input' | 'input-pullup' | 'input-pulldown' | 'output' | 'output-open-drain';

/** An owned digital pin. Input/output names describe its initial configuration. */
export interface GpioInput {
	readonly __uvmGpio: unique symbol;
	read(): boolean;
	/** Requires a current output mode. In open-drain mode true releases the line. */
	write(value: boolean): void;
	/** Change mode without releasing the pin. A changed mode removes its interrupt; the output latch is preserved. */
	setMode(mode: GpioMode): void;
	/** Current runtime configuration, including an input pull when enabled. */
	getMode(): GpioMode;
	/** Declare an interrupt at entry top level. Callbacks run on the application owner, never inside the ISR. */
	attachInterrupt(handler: (level: boolean) => void, trigger: GpioInterruptTrigger): void;
	/** Disable this pin's interrupt and discard its pending callbacks. Safe to call repeatedly; reset restores declarations. */
	removeInterrupt(): void;
	/** @deprecated Use attachInterrupt(handler, trigger). The trigger here comes from gpio.input({ edge }). */
	onChange(handler: (level: boolean) => void): void;
}
export interface GpioOutput extends GpioInput {}
/** Common handle type for helpers which change a pin's mode at runtime. */
export type GpioPin = GpioInput;
/** Immutable incoming bytes. This is a bounded uVM buffer, not Node's Buffer or a general Uint8Array. */
export interface SerialBuffer {
	readonly __uvmSerialBuffer: unique symbol;
	readonly length: number;
	readonly byteLength: number;
	/** Read a byte; a noninteger or out-of-range index is a runtime error. */
	readonly [index: number]: number;
	/** Decode this chunk as UTF-8 (replacement for invalid bytes), or lowercase hexadecimal. */
	toString(encoding?: 'utf8' | 'hex'): string;
}
export interface Uart {
	/** Legacy polling: consume one received byte, or null. onData consumes its chunk directly. */
	read(): number | null;
	/** Write one byte (integer 0..255), UTF-8 text, or the raw bytes of a buffer/view. */
	write(value: number | string | SerialBuffer | ArrayBuffer | ArrayBufferView): void;
	/** Declare one synchronous callback at entry top level, receiving each incoming chunk directly. */
	onData(handler: (buffer: SerialBuffer) => void): void;
	/** @deprecated Use onData(buffer => ...). Cannot be combined with onData on this UART. */
	onReadable(handler: () => void): void;
}
