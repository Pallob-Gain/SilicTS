// SilicTS fixed-image inheritance and virtual calls. Project license not selected.
class SensorBase {
	static table = ['SILICTS_STATIC_BASE_UNUSED_A1230C'];
	private identity = 'SILICTS_BASE_FIELD_ALIVE_D83A6A';
	private obsolete = 'SILICTS_BASE_FIELD_UNUSED_EB2F9A';
	get title() { return this.identity; }
	set title(value: string) { this.identity = 'SILICTS_SET_UNUSED_A9DC36' + value; }
	label() { return this.title; }
	read() { return 'SILICTS_BASE_SHADOWED_291EEA'; }
	deadBase() { return 'SILICTS_BASE_UNUSED_291EEA'; }
	get deadGetter() { return 'SILICTS_BASE_ACCESSOR_UNUSED_7DB601'; }
}
class Temperature extends SensorBase {
	private scratch = 'SILICTS_DERIVED_FIELD_UNUSED_F92D04';
	override label() { return super.label() + 'SILICTS_SUPER_ALIVE_694BF2'; }
	override read() { return 'SILICTS_OVERRIDE_ALIVE_946CD2'; }
	deadDerived() { return 'SILICTS_DERIVED_UNUSED_A11282'; }
}
class Pressure extends SensorBase {
	static unused() { return 'SILICTS_STATIC_DERIVED_UNUSED_872A02'; }
	override read() { return 'SILICTS_SECOND_ALIVE_E97126'; }
	override deadBase() { return 'SILICTS_OVERRIDE_UNUSED_5A9180'; }
}
class UnusedLeaf extends Temperature {
	override read() { return 'SILICTS_LEAF_UNUSED_CBDD21'; }
}
function report(sensor: SensorBase) {
	console.log(sensor.label(), sensor.read());
	if (false) console.log(sensor.deadBase(), sensor.deadGetter);
}
report(new Temperature());
report(new Pressure());
const diagnosticMode = false;
if (diagnosticMode) console.log(new UnusedLeaf().read(), Pressure.unused());

// The only direct use of this hierarchy is a static method. Keep both
// class brands and super lookup, with no per-class constructor body.
class Catalogue {
	constructor() { console.log('SILICTS_STATIC_CTOR_UNUSED_F0BABC'); }
	static nameOf() { return 'SILICTS_STATIC_SUPER_ALIVE_39CA22'; }
}
class Listing extends Catalogue {
	static read() { return super.nameOf(); }
}
console.log(Listing.read());

class Channel {
	static unit = 'SILICTS_BASE_STATIC_UNUSED_20B08D';
	value = 'SILICTS_SHADOWED_UNUSED_E0B01C';
	current() { return this.value; }
}
class StagedChannel extends Channel {
	static override unit = 'SILICTS_INTERMEDIATE_STATIC_UNUSED_00A754';
	override value = 'SILICTS_INTERMEDIATE_FIELD_UNUSED_89B61C';
}
class LocalChannel extends StagedChannel {
	static override unit = 'SILICTS_CHILD_STATIC_ALIVE_23CD16';
	override value = 'SILICTS_CHILD_FIELD_ALIVE_C48E61';
}
console.log(LocalChannel.unit, new LocalChannel().current());
