// SilicTS static audio endpoint configuration. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateFirmwareHardware } from '../tools/firmware-validation.mjs';
import { audioConfiguration } from '../hardware/audio.mjs';
import { createBoardPolicy, resolveTarget, validateHardwareConfig } from '../hardware/catalog.mjs';

const onboard = resolveTarget('ES3C28P');
const reference = resolveTarget('uvm-esp32s3-reference');
const speaker = {
	driver: 'es8311',
	control: { port: 'I2C1', sda: 16, scl: 15, address: 0x18 },
	connection: { port: 'I2S1', mclk: 4, bclk: 5, ws: 7, dataOut: 8 },
};

function select(target, output, input, resources = {}) {
	const audio = audioConfiguration(target, output, input);
	return validateHardwareConfig({ target, audio, ...resources });
}

test('explicit endpoints inherit board wiring and claim only the requested data pins', () => {
	assert.equal(select(onboard).audio, undefined);
	const board = validateHardwareConfig({ target: onboard, hardwareRequirements: ['audio'] }).audio;
	assert.deepEqual(select(onboard, {}, {}).audio, board);
	const output = select(onboard, {}, null, {
		display: {}, touch: {}, gpios: [{ direction: 'input', pin: 6 }],
	});
	assert.deepEqual(output.audio, { ...board, microphoneChannels: 0, i2s: { ...board.i2s, dataIn: null } });
	assert.equal(output.audio.control.port, output.buses[output.touch.connection.bus].port);
	const input = select(onboard, null, {}, { gpios: [{ direction: 'output', pin: 1 }, { direction: 'output', pin: 8 }] });
	assert.deepEqual(input.audio, { ...board, speakerChannels: 0, amplifier: null, i2s: { ...board.i2s, dataOut: null } });
});

test('custom wiring and shared duplex overrides survive source-independent board validation', () => {
	const output = select(reference, speaker);
	assert.throws(() => validateFirmwareHardware({ application: output }, {
		claimedControllers: [{ kind: 'i2c', port: 1 }],
	}), /controller i2c:1 conflicts/);
	assert.deepEqual(output.audio, {
		driver: 'es8311', speakerChannels: 1, microphoneChannels: 0, amplifier: null,
		control: { port: 1, sda: 16, scl: 15, address: 0x18, frequencyHz: 400000 },
		i2s: { port: 1, mclk: 4, bclk: 5, ws: 7, dataOut: 8, dataIn: null },
	});
	const capture = select(reference, null, {
		driver: speaker.driver, control: speaker.control,
		connection: { port: 'I2S1', mclk: 4, bclk: 5, ws: 7, dataIn: 6 },
	});
	assert.equal(capture.audio.speakerChannels, 0);
	assert.equal(capture.audio.microphoneChannels, 1);
	assert.equal(capture.audio.i2s.dataOut, null);
	assert.equal(capture.audio.i2s.dataIn, 6);
	const input = { control: { frequencyHz: 100000 }, connection: { port: 'I2S1', dataIn: 6 } };
	const both = select(reference, { ...speaker, amplifier: { enablePin: 1, activeLevel: 1 } }, input);
	assert.equal(both.audio.control.frequencyHz, 100000);
	assert.equal(both.audio.i2s.dataIn, 6);
	assert.deepEqual(both.audio.amplifier, { pin: 1, activeLevel: 1 });
	both.boardPolicy = createBoardPolicy(reference, both);
	assert.deepEqual(validateHardwareConfig(both), both);
});

test('explicit wiring overrides compatible defaults and never borrows pins from a different codec', () => {
	const adjusted = select(onboard, { driver: 'es8311', connection: { dataOut: 14 }, amplifier: null });
	assert.equal(adjusted.audio.i2s.dataOut, 14);
	assert.equal(adjusted.audio.i2s.ws, 7);
	assert.equal(adjusted.audio.amplifier, null);
	assert.equal(select(onboard, {}).audio.amplifier.pin, 1);
	assert.equal(onboard.defaultAudio.bus.pins.dataOut, 8);
	assert.throws(() => select(onboard, { driver: 'other' }), /dataOut/);
	const changed = audioConfiguration(onboard, { ...speaker, driver: 'other' });
	assert.equal(changed.amplifier, null);
	assert.equal(changed.i2s.dataIn, null);
	assert.throws(() => select(onboard, { ...speaker, driver: 'invalid id' }), /Unsupported audio driver/);
	assert.throws(() => select(reference, {}), /no defaultAudio/);
	assert.throws(() => select(reference, { ...speaker, connection: { ...speaker.connection, mclk: undefined } }), /requires mclk/);
});

test('duplex endpoints reject conflicting shared settings and invalid options before emitting hardware', () => {
	assert.throws(() => select(onboard, { driver: 'a' }, { driver: 'b' }), /same driver/);
	assert.throws(() => select(onboard, { control: { sda: 16 } }, { control: { sda: 17 } }), /control.sda/);
	assert.throws(() => select(onboard, { connection: { ws: 7 } }, { connection: { ws: 8 } }), /connection.ws/);
	assert.throws(() => select(onboard, { driver: '' }), /driver/);
	assert.throws(() => select(onboard, { control: { port: 'I2S0' } }), /I2C port/);
	assert.throws(() => select(onboard, { connection: { port: 'I2S01' } }), /I2S port/);
	assert.throws(() => select(onboard, { connection: { port: 'I2S2' } }), /I2S controller/);
	assert.throws(() => select(onboard, { control: { frequencyHz: 400001 } }), /codec connection/);
	assert.throws(() => select(onboard, { connection: { dataOut: 19 } }), /Unavailable audio/);
	assert.throws(() => select(onboard, { connection: { dataOut: 11 } }, null, { display: {} }), /conflicts/);
	assert.throws(() => select(onboard, { connection: { dataIn: 14 } }), /connection/);
	assert.throws(() => select(onboard, null, { amplifier: null }), /input/);
	assert.throws(() => select(onboard, { extra: true }), /output/);
});
