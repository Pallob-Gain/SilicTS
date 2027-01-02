// uVM target-aware peripheral validation. Project license not yet selected.
import { resolveCore } from './cores.mjs';

// The serialized application has a fixed resource limit. Controller selection,
// pin routing and timing constraints belong to the selected chip core.
export function validatePeripherals(resources, chip, claimPin) {
	if (!Array.isArray(resources) || resources.length > 32) throw new Error('At most 32 peripheral resources are supported');
	if (!resources.length) return [];
	return resolveCore(chip.id).peripherals.resolvePeripherals(resources, chip, claimPin);
}
