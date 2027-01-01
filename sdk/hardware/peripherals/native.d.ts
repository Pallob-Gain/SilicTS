// uVM native peripheral declarations. Project license not yet selected.
import type { Adc, Pwm, PulseCounter, MotorPwm, RemoteTransmitter, AdcOptions, PwmOptions, PulseCounterOptions, MotorPwmOptions, RemoteTransmitterOptions } from './types';
import type { QuadratureEncoder, EncoderGenerator, EncoderDirection, QuadratureEncoderOptions, EncoderGeneratorOptions } from './types';

/** Choose a board ADC1 input. read() returns a raw 12-bit sample from 0 to 4095. */
export function openAdc(options: AdcOptions): Adc;
/** Claim a free LEDC output. Set frequencyHz and an initialDuty fraction from 0 to 1. */
export function openPwm(options: PwmOptions): Pwm;
/** Count pulses on an input. filterNs rejects short pulses and defaults to 1000 ns. */
export function openPulseCounter(options: PulseCounterOptions): PulseCounter;
/** Claim a motor PWM output. The frequency must divide the 1 MHz timer exactly. */
export function openMotorPwm(options: MotorPwmOptions): MotorPwm;
/** Send finite bursts of packed symbols from an RMT output at a 1 MHz tick rate. */
export function openRemoteTransmitter(options: RemoteTransmitterOptions): RemoteTransmitter;
/** Use separate phase A and B inputs. Each full cycle produces four signed counts. */
export function openQuadratureEncoder(options: QuadratureEncoderOptions): QuadratureEncoder;
/** Generate phase A and B signals on separate outputs using two synchronized RMT channels. */
export function openEncoderGenerator(options: EncoderGeneratorOptions): EncoderGenerator;
export function readEncoder(encoder: QuadratureEncoder): int;
export function clearEncoder(encoder: QuadratureEncoder): void;
export function generateEncoder(generator: EncoderGenerator, cycles: int, direction: EncoderDirection): void;
export function startEncoder(generator: EncoderGenerator, direction: EncoderDirection): void;
export function stopEncoder(generator: EncoderGenerator): void;

export function readAdc(adc: Adc): u16;
export function setPwmDuty(pwm: Pwm, duty: f32): void;
export function readPwmDuty(pwm: Pwm): f32;
export function readPulseCount(counter: PulseCounter): int;
export function clearPulseCount(counter: PulseCounter): void;
export function setMotorDuty(pwm: MotorPwm, duty: f32): void;
export function readMotorDuty(pwm: MotorPwm): f32;
export function transmit(transmitter: RemoteTransmitter, symbols: ArrayBuffer | ArrayBufferView | import('../types').SerialBuffer): void;
