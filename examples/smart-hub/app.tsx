// SilicTS original Smart Hub showcase, inspired by LVGL's Smart Hub demo.
// No LVGL source or artwork is included. Project license not yet selected.
import { View, state } from '@silicts/ui';
import { Header } from './components/header';
import { Footer } from './components/footer';
import { Overview } from './screens/overview';
import { Charging } from './screens/charging';
import { Home } from './screens/home';
import { Meter } from './screens/meter';
import { Climate } from './screens/climate';
import { display } from './display';
import { padding, gap, contentWidth, contentHeight } from './layout';

export function App() {
	const page = state(0);
	const charging = state(false);
	const battery = state(62);
	const sessionMinutes = state(0);
	const deliveredWh = state(0);
	const lights = state(true);
	const locked = state(true);
	const music = state(false);
	const temperature = state(225);
	const eco = state(true);
	const period = state(0);
	return (
		<View style={{ width: display.getWidth(), height: display.getHeight(), padding: padding, gap: gap, backgroundColor: '#17110f', color: '#fff5eb' }}>
			<Header page={page} />
			<View style={{ width: contentWidth, height: contentHeight }}>
				<Overview page={page} charging={charging} battery={battery} lights={lights} locked={locked} temperature={temperature} eco={eco} />
				<Charging page={page} charging={charging} battery={battery} sessionMinutes={sessionMinutes} deliveredWh={deliveredWh} />
				<Home page={page} lights={lights} locked={locked} music={music} temperature={temperature} eco={eco} />
				<Meter page={page} period={period} />
				<Climate page={page} temperature={temperature} eco={eco} />
			</View>
			<Footer charging={charging} locked={locked} />
		</View>
	);
}
