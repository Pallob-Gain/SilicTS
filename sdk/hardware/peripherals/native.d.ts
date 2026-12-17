// uVM native peripheral declarations. Project license not yet selected.
import type { Adc, Pwm, PulseCounter, MotorPwm, RemoteTransmitter, AdcOptions, PwmOptions, PulseCounterOptions, MotorPwmOptions, RemoteTransmitterOptions } from './types';
import type { QuadratureEncoder, EncoderGenerator, EncoderDirection, QuadratureEncoderOptions, EncoderGeneratorOptions } from './types';

export function openAdc(options: AdcOptions): Adc;
export function openPwm(options: PwmOptions): Pwm;
export function openPulseCounter(options: PulseCounterOptions): PulseCounter;
export function openMotorPwm(options: MotorPwmOptions): MotorPwm;
export function openRemoteTransmitter(options: RemoteTransmitterOptions): RemoteTransmitter;
export function openQuadratureEncoder(options: QuadratureEncoderOptions): QuadratureEncoder;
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
