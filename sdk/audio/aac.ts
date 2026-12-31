// SilicTS selected native AAC decoding. Project license not selected.
import { aacOpen } from './native';
import { checkedVolume, wrap } from './encoded';
import type { DecoderOptions, EncodedAudio } from './encoded';
export type { DecoderOptions, EncodedAudio, DecoderInfo } from './encoded';
/** Open the exclusive board speaker and this decoder only. Feed framed AAC bytes. */
export async function open(options: DecoderOptions = {}): Promise<EncodedAudio> {
	const output = options.output;
	const previous = output ? output.getVolume() : 25;
	const level = checkedVolume(options, previous);
	return wrap(await aacOpen(level), output, level, previous);
}
