// SilicTS selected video bindings. Project license not selected.
import { fileURLToPath } from 'node:url';
const source = name => fileURLToPath(new URL(name, import.meta.url));
const handles = [{ source: source('./types.ts'), type: 'NativeVideoHandle', kind: 'videoHandle' },
 { source: source('./types.ts'), type: 'NativeJpegFramerHandle', kind: 'jpegFramerHandle' }];
export const STATIC_OPTION_BINDINGS = Object.freeze([{
	source: source('./av.ts'), export: 'playVideoFile', argument: 2, resources: { audio: 'audioOutput' },
	disabled: { option: 'audio', export: 'playSilentVideoFile' },
}]);
export const SDK_MODULES = Object.freeze({ '@uvm/video': source('./index.ts'), '@uvm/video/mjpeg': source('./mjpeg.ts'), '@uvm/video/mp4': source('./mp4.ts'), '@uvm/video/file': source('./file.ts'), '@uvm/video/av': source('./av.ts') });
export const VIDEO_REF_SOURCE = source('./index.ts');
export const NATIVE_BINDINGS = Object.freeze([
 ['acquire', ['number'], 'videoHandle', false],
 ['mounted', ['videoHandle'], 'boolean', false],
 ['present', ['videoHandle', 'buffer'], 'void', true],
 ['presentH264', ['videoHandle', 'buffer'], 'void', true],
 ['advanceH264', ['videoHandle', 'buffer'], 'void', true],
 ['findMarker', ['buffer', 'number'], 'number', false],
 ['openFramer', [], 'jpegFramerHandle', false],
 ['nextFrame', ['jpegFramerHandle', 'buffer'], 'buffer', false],
 ['framerError', ['jpegFramerHandle'], 'string', false],
 ['finishFramer', ['jpegFramerHandle'], 'string', false],
 ['closeFramer', ['jpegFramerHandle'], 'void', false],
].map(([name, parameters, result, asynchronous]) => ({ source: source('./native.d.ts'), export: name,
 id: name === 'presentH264' ? 'silicts.video.h264.present'
  : name === 'advanceH264' ? 'silicts.video.h264.advance' : 'silicts.video.jpeg.' + name,
 version: 1, parameters, result, asynchronous, handles, effect: 'video' })));
