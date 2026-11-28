// uVM static target descriptions. Project license not yet selected.

declare module '@uvm/target' {
	/** Resolved statically from the selected build target. Pin aliases are checked by the compiler. */
	export const target: { readonly id: string; readonly chip: string; readonly pins: Readonly<Record<string, number>> };
}

declare module '@uvm/hardware/definitions' {
	export interface ChipDefinition {
		id: string;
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
		defaultDisplay?: {
			driver: string;
			bus: { kind: 'spi'; port: number; pins: { sck: number; mosi: number; miso: number | null }; frequencyHz: number };
			connection: { kind: 'spi'; cs: number; dc: number; reset: number; frequencyHz: number; mode: number };
		};
	}
}
