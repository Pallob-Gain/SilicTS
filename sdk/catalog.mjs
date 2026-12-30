// uVM trusted SDK module and native binding catalog. Project license not selected.
import * as hardware from './hardware/bindings.mjs';
import * as display from './display/bindings.mjs';
import * as touch from './touch/bindings.mjs';
import * as system from './system/bindings.mjs';
import * as json from './json/bindings.mjs';
import * as net from './net/bindings.mjs';
import * as ssr from './ssr/bindings.mjs';
import * as resources from './resources/bindings.mjs';
import * as fs from './fs/bindings.mjs';
import * as audio from './audio/bindings.mjs';
import * as canvas from './canvas/bindings.mjs';
import * as video from './video/bindings.mjs';
import * as thread from './thread/bindings.mjs';
import * as websocket from './websocket/bindings.mjs';

// Each SDK module contributes its own declarations and build configuration.
// The compiler consumes these tables without a handwritten API-name switch.
const modules = [hardware, display, touch, system, json, net, ssr, resources, fs, audio, canvas, video, thread, websocket];
const collect = key => Object.freeze(modules.flatMap(module => module[key] ?? []));
// Public SilicTS imports and legacy uVM imports share exact source declarations.
// Binding identity stays tied to those trusted declarations, never to alias text.
export const SDK_MODULES = Object.freeze(Object.fromEntries(modules.flatMap(module =>
	Object.entries(module.SDK_MODULES ?? {}).flatMap(([name, source]) =>
		[[name.replace(/^@uvm\//, '@silicts/'), source], [name, source]]))));
export const NATIVE_BINDINGS = collect('NATIVE_BINDINGS');
export const RESOURCE_BINDINGS = collect('RESOURCE_BINDINGS');
export const STATIC_OPTION_BINDINGS = collect('STATIC_OPTION_BINDINGS');
export const STATIC_METHOD_BINDINGS = collect('STATIC_METHOD_BINDINGS');
export const STATIC_CALLBACK_BINDINGS = collect('STATIC_CALLBACK_BINDINGS');
export const CALLBACK_CONTRACTS = collect('CALLBACK_CONTRACTS');
// SDK std modules may ship pre-bound native C/C++ libraries: absolute paths of
// their binding.json manifests (format uvm-native-binding-v1, provider sdk).
export const NATIVE_LIBRARIES = collect('NATIVE_LIBRARIES');
