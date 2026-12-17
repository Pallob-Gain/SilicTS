// uVM static target descriptions. Project license not yet selected.

declare module '@uvm/target' {
	/** Resolved statically from the selected build target. Pin aliases are checked by the compiler. */
	export const target: { readonly id: string; readonly chip: string; readonly pins: Readonly<Record<string, u8>>; readonly drives?: Readonly<Record<string, import('@uvm/hardware/definitions').DriveDefinition>>; readonly defaultAudio?: import('@uvm/hardware/definitions').AudioDefinition };
}

declare module '@uvm/hardware/definitions' {
	export type DriveDefinition =
		{ type: 'directory'; filesystem: 'host' } |
		{ type: 'flash'; filesystem: 'fatfs'; partition: { label: string; offset: u32; size: u32 } } |
		{ type: 'sdcard' | 'emmc'; filesystem: 'fatfs'; connection: {
			kind: 'sdmmc'; port: 0 | 1; width: 1 | 4 | 8; frequencyHz: u32;
			pins: { clk: u8; cmd: u8; d0: u8; d1?: u8; d2?: u8; d3?: u8; d4?: u8; d5?: u8; d6?: u8; d7?: u8 };
		} } |
		{ type: 'sdcard'; filesystem: 'fatfs'; connection: {
			kind: 'spi'; port: 2 | 3; frequencyHz: u32; pins: { sck: u8; mosi: u8; miso: u8; cs: u8 };
		} };
	/** Build-time I2S codec wiring; linked audio calls select the native driver. */
	export interface AudioDefinition {
		driver: string;
		control: { kind: 'i2c'; port: u8; pins: { sda: u8; scl: u8 }; address: u8; frequencyHz: u32 };
		bus: { kind: 'i2s'; port: u8; pins: { mclk?: u8; bclk: u8; ws: u8; dataOut?: u8; dataIn?: u8 } };
		speaker?: { channels: 1; amplifier?: { enablePin: u8; activeLevel: 0 | 1 } };
		microphone?: { kind: 'analog'; model?: string; channels: 1 };
	}
	export interface ChipDefinition {
		format?: 'silicts-chip-v1';
		id: string;
		cpuFrequenciesMHz?: readonly u16[];
		pins: readonly { number: u8; capabilities: readonly string[] }[];
		spiPorts: readonly u8[];
		i2cPorts: readonly u8[];
		i2sPorts?: readonly u8[];
		uartPorts: readonly u8[];
		peripherals?: { adcPins: readonly u8[]; ledcChannels: u8; pcntUnits: u8; mcpwmGroups: u8; rmtTxChannels: u8 };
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
		exposedPins: readonly u8[];
		reservedPins: Readonly<Record<string, string>>;
		pins: Readonly<Record<string, u8>>;
		/** Passive storage descriptions; linked filesystem calls activate these resources. */
		drives?: Readonly<Record<string, DriveDefinition>>;
		/** Audio wiring; unused declarations add no audio code or resources. */
		defaultAudio?: AudioDefinition;
		/** Physical board memory; frozen into the package for firmware configuration. */
		memory?: { flash: { sizeMiB: 8 | 16 }; psram?:
			{ sizeMiB: 2 | 4 | 8; interface: 'quad' } |
			{ sizeMiB: 4 | 8 | 16 | 32 | 64; interface: 'octal' } | null };
		/** flashSizeMiB is a legacy alias; prefer memory.flash in new board files. */
		firmware?: { flashSizeMiB?: 8 | 16; consoleUart?: { port: 0; tx: u8; rx: u8; baudRate: u32 } };
		defaultDisplay?: {
			/** Final logical viewport dimensions at the default rotation. */
			width?: u16;
			height?: u16;
			rotation?: 0 | 90 | 180 | 270;
		} & ({ driver: 'virtual' } | {
			driver: string;
			backlightPin?: u8;
			/** Native portrait mounting and panel calibration, applied before user rotation. */
			orientation?: { rotation?: 0 | 90 | 180 | 270; mirrorX?: boolean; mirrorY?: boolean; colorOrder?: 'rgb' | 'bgr'; invertColor?: boolean };
			bus: { kind: 'spi'; port: u8; pins: { sck: u8; mosi: u8; miso: u8 | null }; frequencyHz: u32 } |
				{ kind: 'i2c'; port: u8; pins: { sda: u8; scl: u8 }; frequencyHz: u32 };
			connection: { kind: 'spi'; cs: u8; dc: u8; reset: u8 | null; frequencyHz: u32; mode: u8 } |
				{ kind: 'i2c'; address: u8; reset?: u8 | null };
		});
		defaultTouch?: { driver: 'virtual' } | {
			driver: string; port?: u8; sda?: u8; scl?: u8; reset?: u8; interrupt?: u8; address?: u8;
			bus?: { kind: 'i2c'; port: u8; pins: { sda: u8; scl: u8 }; frequencyHz: u32 };
			connection?: { kind: 'i2c'; address?: u8; reset?: u8 | null; interrupt?: u8 | null };
			/** Sensor calibration: swap raw axes, then mirror native axes, before display rotation. */
			orientation?: { swapXY?: boolean; mirrorX?: boolean; mirrorY?: boolean };
		};
	}
}
