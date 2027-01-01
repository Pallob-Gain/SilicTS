// SilicTS music player demo settings. Project license not selected.
// Wi-Fi applies to physical boards; the desktop simulator uses real host
// sockets without Wi-Fi. An empty SSID skips Wi-Fi startup entirely.
// This file is demo configuration: do not commit private credentials.
export const settings = {
	wifi: { ssid: '', password: '' },
	/** Board drive searched for /music/*.wav, *.mp3 and *.aac (ADTS AAC-LC). */
	drive: 'flash',
	/** Direct MP3 HTTP stream, no relay. For encrypted sources, use the HTTPS SDK
	 * with a trusted clock and optional CA override (see README). */
	station: {
		title: 'Groove Salad',
		artist: 'SomaFM Â· personal listening',
		host: 'ice5.somafm.com',
		port: 80,
		path: '/groovesalad-128-mp3',
	},
};
