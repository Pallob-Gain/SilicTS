// uVM peripheral contracts. Project license not yet selected.
export interface Adc {
	readonly __uvmAdc: unique symbol;
	/** Read one raw 12-bit ADC1 sample (0..4095). This is not a calibrated voltage. */
	read(): u16;
}
export interface Pwm {
	readonly __uvmPwm: unique symbol;
	/** Set duty as a fraction from 0 to 1. */
	setDuty(duty: f32): void;
	readDuty(): f32;
}
export interface PulseCounter {
	readonly __uvmPcnt: unique symbol;
	read(): int;
	clear(): void;
}
export interface QuadratureEncoder {
	readonly __silictsEncoder: unique symbol;
	/** Signed x4 edge count. A leading B increments; one full cycle is four counts. */
	read(): int;
	clear(): void;
}
export type EncoderDirection = 1 | -1;
export interface EncoderGenerator {
	readonly __silictsEncoderGenerator: unique symbol;
	/** Synchronous burst: 1..1023 full cycles, lasting at most one second. */
	generate(cycles: int, direction: EncoderDirection): void;
	/** Start continuous hardware output. Direction 1 means A leads B. */
	start(direction: EncoderDirection): void;
	/** Stop both outputs and return to idle low; the last cycle may be partial. */
	stop(): void;
}
export interface MotorPwm {
	readonly __uvmMcpwm: unique symbol;
	/** Single MCPWM output; no complementary output or dead-time configuration. */
	setDuty(duty: f32): void;
	readDuty(): f32;
}
export interface RemoteTransmitter {
	readonly __uvmRmt: unique symbol;
	/** Transmit finite packed RMT symbols. The runtime copies the selected byte range. */
	transmit(symbols: ArrayBuffer | ArrayBufferView | import('../types').SerialBuffer): void;
}

export interface AdcOptions { pin: u8; attenuationDb?: 0 | 2.5 | 6 | 12 }
export interface PwmOptions { pin: u8; frequencyHz: u32; channel?: u8; resolutionBits?: u8; initialDuty?: f32 }
export interface PulseCounterOptions { pin: u8; filterNs?: u32 }
export interface MotorPwmOptions { pin: u8; frequencyHz: u32; initialDuty?: f32 }
export interface RemoteTransmitterOptions { pin: u8; resolutionHz?: u32 }
export interface QuadratureEncoderOptions { pins: { a: u8; b: u8 }; filterNs?: u32 }
export interface EncoderGeneratorOptions {
	pins: { a: u8; b: u8 };
	/** Full A/B cycles per second: 10..25000, and must divide 250000 exactly. */
	frequencyHz: u32;
}
