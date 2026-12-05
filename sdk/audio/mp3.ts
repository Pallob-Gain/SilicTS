// SilicTS selected native MP3 decoding. Project license not selected.
import { mp3Open } from './native';
import { checkedVolume, wrap } from './encoded';
import type { DecoderOptions, EncodedAudio } from './encoded';
export type { DecoderOptions, EncodedAudio, DecoderInfo } from './encoded';
/** Open the exclusive board speaker and this decoder only. Feed framed MP3 bytes. */
export async function open(options: DecoderOptions = {}): Promise<EncodedAudio> {
	return wrap(await mp3Open(checkedVolume(options)));
}
