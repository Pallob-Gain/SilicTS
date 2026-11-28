// uVM peripheral contracts. Project license not yet selected.
export interface Adc {
	readonly __uvmAdc: unique symbol;
	/** Read one raw 12-bit ADC1 sample (0..4095). This is not a calibrated voltage. */
	read(): number;
}
export interface Pwm {
	readonly __uvmPwm: unique symbol;
	/** Set duty as a fraction from 0 to 1. */
	setDuty(duty: number): void;
	readDuty(): number;
}
export interface PulseCounter {
	readonly __uvmPcnt: unique symbol;
	read(): number;
	clear(): void;
}
export interface MotorPwm {
	readonly __uvmMcpwm: unique symbol;
	/** Single MCPWM output; no complementary output or dead-time configuration. */
	setDuty(duty: number): void;
	readDuty(): number;
}
export interface RemoteTransmitter {
	readonly __uvmRmt: unique symbol;
	/** Transmit finite packed RMT symbols. The runtime copies the selected byte range. */
	transmit(symbols: ArrayBuffer | ArrayBufferView | import('../types').SerialBuffer): void;
}

export interface AdcOptions { pin: number; attenuationDb?: 0 | 2.5 | 6 | 12 }
export interface PwmOptions { pin: number; frequencyHz: number; channel?: number; resolutionBits?: number; initialDuty?: number }
export interface PulseCounterOptions { pin: number; filterNs?: number }
export interface MotorPwmOptions { pin: number; frequencyHz: number; initialDuty?: number }
export interface RemoteTransmitterOptions { pin: number; resolutionHz?: number }
