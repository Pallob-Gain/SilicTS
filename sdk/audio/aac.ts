// SilicTS selected native AAC decoding. Project license not selected.
import { aacOpen } from './native';
import { checkedVolume, wrap } from './encoded';
import type { DecoderOptions, EncodedAudio } from './encoded';
export type { DecoderOptions, EncodedAudio, DecoderInfo } from './encoded';
/** Open the exclusive board speaker and this decoder only. Feed framed AAC bytes. */
export async function open(options: DecoderOptions = {}): Promise<EncodedAudio> {
	return wrap(await aacOpen(checkedVolume(options)));
}
