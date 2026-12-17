// SilicTS Smart Hub shared state types. Project license not yet selected.
import type { State } from '@silicts/ui';

/** State is owned by App and shared by retained screens through explicit props. */
export interface HubState {
	page: State<int>;
	charging: State<boolean>;
	battery: State<int>;
	sessionMinutes: State<int>;
	deliveredWh: State<int>;
	lights: State<boolean>;
	locked: State<boolean>;
	music: State<boolean>;
	temperature: State<int>;
	eco: State<boolean>;
	period: State<int>;
}
