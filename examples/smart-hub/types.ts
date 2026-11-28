// SilicTS Smart Hub shared state types. Project license not yet selected.
import type { State } from '@silicts/ui';

/** State is owned by App and shared by retained screens through explicit props. */
export interface HubState {
	page: State<number>;
	charging: State<boolean>;
	battery: State<number>;
	sessionMinutes: State<number>;
	deliveredWh: State<number>;
	lights: State<boolean>;
	locked: State<boolean>;
	music: State<boolean>;
	temperature: State<number>;
	eco: State<boolean>;
	period: State<number>;
}
