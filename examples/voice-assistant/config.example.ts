// SilicTS voice assistant settings. Project license not selected.
// Copy this file to config.ts (ignored by git) and fill in your own values.
// Everything here is compiled into the package and the firmware, so anyone who
// has the firmware image can read the key: use a project key with a monthly
// spending limit, and never commit config.ts.
export const settings = {
	/** Leave the SSID empty on the desktop simulator, which uses the computer's network. */
	wifi: { ssid: '', password: '' },
	openai: {
		/** An OpenAI API key, from https://platform.openai.com/api-keys. */
		apiKey: '',
		model: 'gpt-live-1.1',
		voice: 'marin',
		/**
		 * How the robot talks. Blank uses OpenAI's defaults. The robot cannot listen
		 * while it speaks, so the model should not interject while you talk.
		 */
		instructions: 'You are Pip, a cheerful little desk robot. Talk like a friend: short, warm, spoken sentences. ' +
			'Backchannel policy: do not make any backchannel sounds while the user is speaking; stay silent until it is your turn.',
		/** Spoken first when the call starts, as a developer instruction. Empty to wait for the user. */
		greeting: 'Greet the user in one short sentence.',
		/**
		 * The name of a Responses API model that GPT-Live may hand harder
		 * questions to, billed separately. Empty keeps every answer in GPT-Live.
		 * Tell the robot in `instructions` what it can then do, such as search.
		 */
		backendModel: '',
		/** Let the backend model search the web; needs backendModel. */
		webSearch: false,
	},
	/** Keep ca blank for platform trust. A nonempty PEM overrides it for a private endpoint. */
	server: { host: 'api.openai.com', port: 443, path: '/v1/live/sessions', ca: '', serverName: '' },
	/** Asked once for the date before the first call on the board. */
	ntpServer: 'pool.ntp.org',
	/** A call is billed while it is open: hang up once nobody has spoken for this long. */
	hangUpAfterMs: 30000,
	/** ...and in any case after this long. */
	maxCallMs: 300000,
	/** Speaker volume in percent and extra codec gain in decibels, 0..24. */
	volume: 100,
	gainDb: 0,
};
