// SilicTS reusable classes with inherited behavior and private state.
// Project license not selected.
import { nonNegative, registered, traced } from './decorators';

@registered
export class Meter {
	#reading = 0;
	@nonNegative accessor offset = 0;
	get reading(): number { return this.#reading + this.offset; }
	set reading(value: number) { this.#reading = value - this.offset; }

	@traced
	add(delta: number): number {
		this.#reading += delta;
		return this.reading;
	}
	reader(): () => number { return () => this.reading; }
}

export class ScaledMeter extends Meter {
	constructor(public scale: number = 2) { super(); }
	override add(delta: number): number { return super.add(delta * this.scale); }
}
