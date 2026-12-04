// SilicTS immutable selected audio configuration. Project license not selected.
export function firmwareAudioHeader(audio, selected) {
	if (!audio || !selected || selected.driver.id !== audio.driver || selected.native.interface !== 'i2s-codec-v1') throw new Error('Missing selected audio driver');
	const c = audio.control, i = audio.i2s;
	for (const signal of selected.native.requiredSignals ?? []) if (i[signal] == null) throw new Error(`Selected audio driver requires ${signal}`);
	const fields = { port:i.port, control_port:c.port, control_hz:c.frequencyHz, address:c.address,
		mclk:i.mclk ?? -1,bclk:i.bclk,ws:i.ws,data_out:i.dataOut ?? -1,data_in:i.dataIn ?? -1,
		sda:c.sda,scl:c.scl,amplifier_pin:audio.amplifier?.pin ?? -1,amplifier_active_low:audio.amplifier?.activeLevel === 0 ? 'true':'false' };
	return '#pragma once\n#include "uvm_audio_driver.h"\n' + selected.native.headers.map(header => `#include "${header}"\n`).join('')
		+ `#define UVM_AUDIO_SELECTED_DRIVER ${selected.native.factory}\n`
		+ 'static const uvm_audio_config uvm_audio_board = {\n'
		+ Object.entries(fields).map(([key,value]) => ` .${key} = ${value},\n`).join('') + '};\n';
}
