// uVM peripheral SDK entry points. Project license not yet selected.
import { openAdc, openPwm, openPulseCounter, openMotorPwm, openRemoteTransmitter, openQuadratureEncoder, openEncoderGenerator } from './native';
import { symbol } from './rmt';

export type { Adc, Pwm, PulseCounter, MotorPwm, RemoteTransmitter, AdcOptions, PwmOptions, PulseCounterOptions, MotorPwmOptions, RemoteTransmitterOptions } from './types';
export type { QuadratureEncoder, EncoderGenerator, EncoderDirection, QuadratureEncoderOptions, EncoderGeneratorOptions } from './types';
export const adc = { open: openAdc };
export const pwm = { open: openPwm };
export const ledc = { open: openPwm };
export const pcnt = { open: openPulseCounter, openEncoder: openQuadratureEncoder };
export const mcpwm = { open: openMotorPwm };
export const rmt = { open: openRemoteTransmitter, openEncoder: openEncoderGenerator, symbol };
