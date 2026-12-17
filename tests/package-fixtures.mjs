// uVM binary contract fixtures. Project license not yet selected.
import { encodePackage } from '../compiler/bytecode.mjs';
import { CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import { createBoardPolicy } from '../hardware/catalog.mjs';
import { FontAssets } from '../compiler/fonts.mjs';

/** Complete hand-authored programs with current startup tables and a real board policy.
 * The encoder derives the register and signature proofs from the supplied instructions. */
export function encodeFixture(program) {
	const application = { uarts: [], peripherals: [], ...program.application };
	application.boardPolicy ??= createBoardPolicy(application.target, application);
	return encodePackage({
		packageVersion: CURRENT_PACKAGE_VERSION, handlers: [], assets: [], imageRefs: [],
		propertyBindings: [], progress: [], dataCallbacks: [], callables: [], nativeImports: [],
		...program, application,
	});
}

/** Supply a virtual panel, compiled widget styles and the default font table. */
export function guiFixture(program) {
	const application = { peripherals: [], uarts: [], ...program.application };
	application.display = { driver: 'virtual', width: 64, height: 64, connection: null, rotation: 0, mirrorX: false, mirrorY: false, colorOrder: 'rgb', invertColor: false, ...application.display };
	application.boardPolicy = createBoardPolicy('desktop', application);
	const widgets = program.widgets.map(widget => ({ styleRecord: Buffer.from([0]), ...widget }));
	return { resources: [], gpioCallbacks: [], ...program, application, widgets, fonts: new FontAssets().finish(widgets) };
}
