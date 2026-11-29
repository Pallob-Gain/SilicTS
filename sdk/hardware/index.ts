// uVM hardware SDK entry module. Project license not yet selected.
import { input, output } from './native';
import { read, write, toggle, setMode, getMode, removeInterrupt } from './src/gpio';

export type { GpioPin, GpioInput, GpioOutput, GpioMode, GpioInterruptTrigger, SpiBus, I2cBus, Uart, SerialBuffer } from './types';
export type { GpioInputOptions, GpioOutputOptions } from './native';
export { spi, open as openSpi } from './spi';
export { i2c, open as openI2c } from './i2c';
export { uart, open as openUart } from './uart';
export type { SpiOptions } from './spi';
export type { I2cOptions } from './i2c';
export type { UartOptions } from './uart';
export { adc, pwm, ledc, pcnt, mcpwm, rmt } from './peripherals';
export type { Adc, Pwm, PulseCounter, MotorPwm, RemoteTransmitter, AdcOptions, PwmOptions, PulseCounterOptions, MotorPwmOptions, RemoteTransmitterOptions } from './peripherals';
export type { QuadratureEncoder, EncoderGenerator, EncoderDirection, QuadratureEncoderOptions, EncoderGeneratorOptions } from './peripherals';
export { input, output, read, write, toggle, setMode, getMode, removeInterrupt };

/** Static function namespace; each operation resolves to its own declaration. */
export const gpio = { input, output, read, write, toggle, setMode, getMode, removeInterrupt };
