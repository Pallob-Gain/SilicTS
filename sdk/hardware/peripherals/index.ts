// uVM peripheral SDK entry points. Project license not yet selected.
import { openAdc, openPwm, openPulseCounter, openMotorPwm, openRemoteTransmitter } from './native';
import { symbol } from './rmt';

export type { Adc, Pwm, PulseCounter, MotorPwm, RemoteTransmitter, AdcOptions, PwmOptions, PulseCounterOptions, MotorPwmOptions, RemoteTransmitterOptions } from './types';
export const adc = { open: openAdc };
export const pwm = { open: openPwm };
export const ledc = { open: openPwm };
export const pcnt = { open: openPulseCounter };
export const mcpwm = { open: openMotorPwm };
export const rmt = { open: openRemoteTransmitter, symbol };
