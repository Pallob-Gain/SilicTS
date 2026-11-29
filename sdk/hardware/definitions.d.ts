// uVM static target descriptions. Project license not yet selected.

declare module '@uvm/target' {
	/** Resolved statically from the selected build target. Pin aliases are checked by the compiler. */
	export const target: { readonly id: string; readonly chip: string; readonly pins: Readonly<Record<string, number>> };
}

declare module '@uvm/hardware/definitions' {
	export interface ChipDefinition {
		id: string;
		cpuFrequenciesMHz?: readonly number[];
		pins: readonly { number: number; capabilities: readonly string[] }[];
		spiPorts: readonly number[];
		i2cPorts: readonly number[];
		uartPorts: readonly number[];
		peripherals?: { adcPins: readonly number[]; ledcChannels: number; pcntUnits: number; mcpwmGroups: number; rmtTxChannels: number };
	}
	export interface BoardDefinition {
		id: string;
		name: string;
		chip: string;
		module: string;
		revision: string;
		exposedPins: readonly number[];
		reservedPins: Readonly<Record<string, string>>;
		pins: Readonly<Record<string, number>>;
		firmware?: { flashSizeMiB: 8 | 16; consoleUart: { port: 0; tx: number; rx: number; baudRate: number } };
		defaultDisplay?: {
			/** Final logical viewport dimensions at the default rotation. */
			width?: number;
			height?: number;
			rotation?: 0 | 90 | 180 | 270;
		} & ({ driver: 'virtual' } | {
			driver: string;
			backlightPin?: number;
			/** Native portrait mounting and panel calibration, applied before user rotation. */
			orientation?: { rotation?: 0 | 90 | 180 | 270; mirrorX?: boolean; mirrorY?: boolean; colorOrder?: 'rgb' | 'bgr'; invertColor?: boolean };
			bus: { kind: 'spi'; port: number; pins: { sck: number; mosi: number; miso: number | null }; frequencyHz: number };
			connection: { kind: 'spi'; cs: number; dc: number; reset: number | null; frequencyHz: number; mode: number };
		});
		defaultTouch?: { driver: 'virtual' } | {
			driver: 'ft6336g'; port: number; sda: number; scl: number; reset: number; interrupt: number; address: number;
			/** Sensor calibration: swap raw axes, then mirror native axes, before display rotation. */
			orientation?: { swapXY?: boolean; mirrorX?: boolean; mirrorY?: boolean };
		};
	}
}
