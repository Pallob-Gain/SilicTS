// SilicTS inherited dispatch with two live siblings. Project license not selected.
function initialize() {
	console.log('SILICTS_INIT_ALIVE_24DA60');
	return 1;
}
class Channel {
	get sample() { return this.read(); }
	set sample(next: string) { this.send(next); }
	read(): string { return 'SILICTS_BASE_READ_UNUSED_249BCA'; }
	send(next: string) { this.write(next); }
	write(next: string) { console.log('SILICTS_BASE_WRITE_UNUSED_50A76A', next); }
}
class SourceChannel extends Channel {
	override read() { return 'SILICTS_SOURCE_ALIVE_0859DE'; }
	override write(next: string) { console.log('SILICTS_SOURCE_WRITE_UNUSED_3DE96E', next); }
}
class SinkChannel extends Channel {
	id = initialize();
	override read() { return 'SILICTS_SINK_READ_UNUSED_FA83CE'; }
	override send(next: string) { super.send(next); }
	override write(next: string) { console.log('SILICTS_SINK_ALIVE_750CF5', next); }
}
const sink = new SinkChannel();
sink.sample = new SourceChannel().sample;
