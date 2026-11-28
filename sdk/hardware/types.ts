// uVM hardware module. Project license not yet selected.

export interface SpiBus { readonly __spiBus: unique symbol }
export interface I2cBus { readonly __i2cBus: unique symbol }
export interface GpioInput {
	readonly __uvmGpio: unique symbol;
	read(): boolean;
	/** Register an edge callback at entry top level; delivered on the VM owner thread. */
	onChange(handler: (level: boolean) => void): void;
}
export interface GpioOutput extends GpioInput { write(value: boolean): void }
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
