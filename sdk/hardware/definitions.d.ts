// uVM static target descriptions. Project license not yet selected.

declare module '@uvm/target' {
	/** Resolved statically from the selected build target. Pin aliases are checked by the compiler. */
	export const target: { readonly id: string; readonly chip: string; readonly pins: Readonly<Record<string, number>>; readonly drives?: Readonly<Record<string, import('@uvm/hardware/definitions').DriveDefinition>>; readonly defaultAudio?: import('@uvm/hardware/definitions').AudioDefinition };
}

declare module '@uvm/hardware/definitions' {
	export type DriveDefinition =
		{ type: 'directory'; filesystem: 'host' } |
		{ type: 'flash'; filesystem: 'fatfs'; partition: { label: string; offset: number; size: number } } |
		{ type: 'sdcard' | 'emmc'; filesystem: 'fatfs'; connection: {
			kind: 'sdmmc'; port: 0 | 1; width: 1 | 4 | 8; frequencyHz: number;
			pins: { clk: number; cmd: number; d0: number; d1?: number; d2?: number; d3?: number; d4?: number; d5?: number; d6?: number; d7?: number };
		} } |
		{ type: 'sdcard'; filesystem: 'fatfs'; connection: {
			kind: 'spi'; port: 2 | 3; frequencyHz: number; pins: { sck: number; mosi: number; miso: number; cs: number };
		} };
	/** Build-time I2S codec wiring; linked audio calls select the native driver. */
	export interface AudioDefinition {
		driver: string;
		control: { kind: 'i2c'; port: number; pins: { sda: number; scl: number }; address: number; frequencyHz: number };
		bus: { kind: 'i2s'; port: number; pins: { mclk?: number; bclk: number; ws: number; dataOut?: number; dataIn?: number } };
		speaker?: { channels: 1; amplifier?: { enablePin: number; activeLevel: 0 | 1 } };
		microphone?: { kind: 'analog'; model?: string; channels: 1 };
	}
	export interface ChipDefinition {
		format?: 'silicts-chip-v1';
		id: string;
		cpuFrequenciesMHz?: readonly number[];
		pins: readonly { number: number; capabilities: readonly string[] }[];
		spiPorts: readonly number[];
		i2cPorts: readonly number[];
		i2sPorts?: readonly number[];
		uartPorts: readonly number[];
		peripherals?: { adcPins: readonly number[]; ledcChannels: number; pcntUnits: number; mcpwmGroups: number; rmtTxChannels: number };
	}
	/** Build-time compatibility name; paths resolve relative to the target definition. */
	export interface BoardAliasDefinition {
		format: 'silicts-board-alias-v1';
		id: string;
		target: string;
	}
	export interface BoardDefinition {
		format?: 'silicts-board-v1';
		id: string;
		name: string;
		chip: string;
		/** Optional data-only chip JSON path, relative to the board file. */
		chipDefinition?: string;
		module: string;
		revision: string;
		exposedPins: readonly number[];
		reservedPins: Readonly<Record<string, string>>;
		pins: Readonly<Record<string, number>>;
		/** Passive storage descriptions; linked filesystem calls activate these resources. */
		drives?: Readonly<Record<string, DriveDefinition>>;
		/** Audio wiring; unused declarations add no audio code or resources. */
		defaultAudio?: AudioDefinition;
		/** Physical board memory; frozen into the package for firmware configuration. */
		memory?: { flash: { sizeMiB: 8 | 16 }; psram?:
			{ sizeMiB: 2 | 4 | 8; interface: 'quad' } |
			{ sizeMiB: 4 | 8 | 16 | 32 | 64; interface: 'octal' } | null };
		/** flashSizeMiB is a legacy alias; prefer memory.flash in new board files. */
		firmware?: { flashSizeMiB?: 8 | 16; consoleUart?: { port: 0; tx: number; rx: number; baudRate: number } };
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
			bus: { kind: 'spi'; port: number; pins: { sck: number; mosi: number; miso: number | null }; frequencyHz: number } |
				{ kind: 'i2c'; port: number; pins: { sda: number; scl: number }; frequencyHz: number };
			connection: { kind: 'spi'; cs: number; dc: number; reset: number | null; frequencyHz: number; mode: number } |
				{ kind: 'i2c'; address: number; reset?: number | null };
		});
		defaultTouch?: { driver: 'virtual' } | {
			driver: string; port?: number; sda?: number; scl?: number; reset?: number; interrupt?: number; address?: number;
			bus?: { kind: 'i2c'; port: number; pins: { sda: number; scl: number }; frequencyHz: number };
			connection?: { kind: 'i2c'; address?: number; reset?: number | null; interrupt?: number | null };
			/** Sensor calibration: swap raw axes, then mirror native axes, before display rotation. */
			orientation?: { swapXY?: boolean; mirrorX?: boolean; mirrorY?: boolean };
		};
	}
}
