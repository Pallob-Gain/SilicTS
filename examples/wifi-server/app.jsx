/** @jsxImportSource @silicts/ssr */
// SilicTS request-time HTML dashboard. Project license not selected.
import { Metric } from './components/metric.jsx';

/** @param {{name:string,board:string,address:string,mode:string,simulated:boolean,led:boolean,pin:number,uptime:number,requests:number}} props */
export function App(props) {
	return <html lang="en">
		<head>
			<meta charset="utf-8" />
			<meta name="viewport" content="width=device-width, initial-scale=1" />
			<title>{props.name} · SilicTS</title>
			<link rel="stylesheet" href="/styles.css" />
			<link rel="icon" href="/mark.svg" type="image/svg+xml" />
			<script src="/dashboard.js" defer></script>
		</head>
		<body data-led={props.led ? 'true' : 'false'}>
			<header class="bar">
				<a class="brand" href="/"><img src="/mark.svg" width="32" height="32" alt="" />SilicTS<span>DEVICE CONSOLE</span></a>
				<span class="badge">{props.simulated ? 'SIMULATED DEVICE' : 'ESP32-S3'}</span>
			</header>
			<main>
				<section class="intro">
					<p class="eyebrow">CONNECTED / {props.address}</p>
					<h1>Your device.<br /><span>One small server.</span></h1>
					<p class="description">Device data updates live. Change the LED and watch its confirmed state without reloading the page.</p>
				</section>
				<section class="metrics" aria-label="Device metrics">
					<Metric id="uptime-value" label="UPTIME" value={String(props.uptime)} unit="seconds" />
					<Metric id="requests-value" label="REQUESTS" value={String(props.requests)} unit="handled" />
					<Metric id="address-value" label="NETWORK" value={props.address} unit={props.mode} />
				</section>
				<section class="control">
					<div><p class="eyebrow">DIGITAL OUTPUT / GPIO {props.pin}</p><h2>Status LED</h2><p>{props.simulated ? 'The virtual output follows the same GPIO API.' : 'Connect an LED with a resistor using the reference wiring.'}</p></div>
					<div class="switch-area"><div id="led-lamp" class={props.led ? 'lamp on' : 'lamp'} aria-label={props.led ? 'LED is on' : 'LED is off'}></div><strong id="led-value">{props.led ? 'On' : 'Off'}</strong>
						<form id="led-form" action="/led" method="post"><input type="hidden" name="action" value="toggle" /><button id="led-button" type="submit" aria-pressed={props.led ? 'true' : 'false'}>{props.led ? 'Turn off' : 'Turn on'}</button></form>
					</div>
				</section>
				<p id="connection-status" class="connection-status" role="status" aria-live="polite">Connecting for live device updates…</p>
				<noscript><p class="connection-status">Enable JavaScript for live updates. The LED form and Sync now link reload the page when JavaScript is disabled.</p></noscript>
				<footer><span>{props.board} · Live device dashboard</span><nav><a id="refresh-status" href="/">Sync now</a><a href="/api/status">JSON status</a></nav></footer>
			</main>
		</body>
	</html>;
}
