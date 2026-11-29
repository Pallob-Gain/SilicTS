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
export function readEncoder(encoder: QuadratureEncoder): number;
export function clearEncoder(encoder: QuadratureEncoder): void;
export function generateEncoder(generator: EncoderGenerator, cycles: number, direction: EncoderDirection): void;
export function startEncoder(generator: EncoderGenerator, direction: EncoderDirection): void;
export function stopEncoder(generator: EncoderGenerator): void;

export function readAdc(adc: Adc): number;
export function setPwmDuty(pwm: Pwm, duty: number): void;
export function readPwmDuty(pwm: Pwm): number;
export function readPulseCount(counter: PulseCounter): number;
export function clearPulseCount(counter: PulseCounter): void;
export function setMotorDuty(pwm: MotorPwm, duty: number): void;
export function readMotorDuty(pwm: MotorPwm): number;
export function transmit(transmitter: RemoteTransmitter, symbols: ArrayBuffer | ArrayBufferView | import('../types').SerialBuffer): void;
