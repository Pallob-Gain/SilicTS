// SilicTS voice assistant settings shape, for editors and type checks when
// config.ts is missing. Project license not selected.
// Copy config.example.ts to config.ts before building.
export declare const settings: {
	wifi: { ssid: string; password: string };
	openai: {
		apiKey: string;
		model: string;
		voice: string;
		instructions: string;
		greeting: string;
		backendModel: string;
		webSearch: boolean;
	};
	server: { host: string; port: number; path: string; ca: string; serverName: string };
	ntpServer: string;
	hangUpAfterMs: number;
	maxCallMs: number;
	volume: number;
	gainDb: number;
};
