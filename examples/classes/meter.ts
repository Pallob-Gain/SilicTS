// SilicTS reusable classes with inherited behavior and private state.
// Project license not selected.
import { nonNegative, registered, traced } from './decorators';

@registered
export class Meter {
	#reading: int = 0;
	@nonNegative accessor offset: int = 0;
	get reading(): int { return this.#reading + this.offset; }
	set reading(value: int) { this.#reading = value - this.offset; }

	@traced
	add(delta: int): int {
		this.#reading += delta;
		return this.reading;
	}
	reader(): () => int { return () => this.reading; }
}

export class ScaledMeter extends Meter {
	constructor(public scale: int = 2) { super(); }
	override add(delta: int): int { return super.add(delta * this.scale); }
}
