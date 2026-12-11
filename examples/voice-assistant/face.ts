// SilicTS voice assistant face (from the echo bot): two glowing eyes and a mouth on a ref-owned Canvas.
// Project license not selected. An original desk-robot character: the screen is
// its face and the expression follows the voice loop.
// The face is drawn on the main owner between audio transfers, so every update
// stays small. On the board a canvas path command costs about 0.2 ms, a fill
// about 4 ms and a fill colour change about 9 ms, because the SDK parses the
// colour. The eyes and the mouth are separate bands of the persistent canvas,
// and only a band whose look changed is cleared and redrawn, usually with one
// fill. Shapes are paths of lines and quadratic curves. The fill colour changes
// only for the pink cheeks and tongue of a new mood.
import { createCanvasRef } from '@silicts/canvas';
import type { CanvasRenderingContext2D } from '@silicts/canvas';
import { timer } from '@silicts/system';
import { faceWidth, faceHeight } from './layout';
import { CHUNK_MICROS } from './sound';

export const faceRef = createCanvasRef();

export const IDLE = 0;
export const HEARING = 1;
export const THINKING = 2;
export const SPEAKING = 3;
export const HAPPY = 4;
export const SLEEPY = 5;

export interface Pose {
	/** One of the moods above, set by the voice loop. */
	mood: number;
	/** Loudness heard while recording, 0..1 in quarters. */
	level: number;
	/** Mouth opening, 0..255, for each 32 ms chunk of the reply, filled as the reply streams in. */
	envelope: Buffer | null;
	/** Valid entries of `envelope`. */
	blocks: number;
	/**
	 * Monotonic microseconds when the reply's first byte played, or would have
	 * if it had never paused; zero while not speaking.
	 */
	started: number;
}

// Module objects come from factories: startup keeps only their references.
function createPose(): Pose {
	return { mood: IDLE, level: 0, envelope: null, blocks: 0, started: 0 };
}
export const pose = createPose();

interface Motion {
	context: CanvasRenderingContext2D | null;
	/** The mood the face was last arranged for; -1 before the first frame. */
	mood: number;
	tick: number;
	seed: number;
	lookX: number;
	lookY: number;
	targetX: number;
	targetY: number;
	nextLook: number;
	/** Remaining blink frames: 3 half-closed, 2 closed, 1 half-closed. */
	blink: number;
	nextBlink: number;
	/** Mouth opening while talking, 0..1. */
	mouth: number;
	/** Reply being lip-synced and its last chunk already seen. */
	reply: number;
	seen: number;
	/** Keys of the eyes and the mouth on screen; -1 forces a redraw. */
	eyes: number;
	lips: number;
	/** True while the fill colour is the cyan of the eyes and mouth. */
	cyan: boolean;
}

function createMotion(): Motion {
	return {
		context: null, mood: -1, tick: 0, seed: 1 + Math.floor(timer.getMicroseconds() % 2147483646),
		lookX: 0, lookY: 0, targetX: 0, targetY: 0, nextLook: 20, blink: 0, nextBlink: 25, mouth: 0,
		reply: 0, seen: -1, eyes: -1, lips: -1, cyan: false,
	};
}
const motion = createMotion();

const TICK_MS = 80;
const centerX = faceWidth / 2;
const eyeY = 62;
const eyeGap = 56;
const mouthY = 134;
/** The eyes and cheeks stay above this row and the mouth below it. */
const BAND = 114;
const cyan = '#3ce4ff';
const blush = '#ff4f93';
const shine = '#e8fdff';

function ensureContext(): CanvasRenderingContext2D | null {
	const canvas = faceRef.current;
	if (canvas === null) return null;
	const context = canvas.getContext('2d');
	if (context === null) return null;
	context.lineCap = 'round';
	context.lineWidth = 8;
	context.strokeStyle = shine;
	motion.context = context;
	return context;
}

/** Draw the first frame and keep the face alive with an 80 ms ticker. */
export function startFace(): void {
	motion.eyes = -1;
	motion.lips = -1;
	tick();
}

/**
 * Advance glances, blinks and the talking mouth, then redraw what changed. Only
 * an idle face glances around and blinks. The next frame is timed from the end
 * of this one, so audio always gets the gap.
 */
function tick(): void {
	const mood = pose.mood;
	motion.tick++;
	if (mood !== motion.mood) {
		arrange(mood);
	} else if (mood === IDLE) {
		if (motion.tick >= motion.nextLook) glance();
		if (motion.blink > 0 || motion.tick >= motion.nextBlink) blink();
	}
	if (motion.lookX !== motion.targetX || motion.lookY !== motion.targetY) follow();
	if (mood === SPEAKING) motion.mouth += (lipLevel() - motion.mouth) * 0.7;
	const context = motion.context === null ? ensureContext() : motion.context;
	if (context !== null) render(context, mood);
	setTimeout(tick, TICK_MS);
}

/** A new mood looks in its own direction at once; only idle glances ease. */
function arrange(mood: number): void {
	motion.mood = mood;
	motion.targetX = mood === THINKING ? 13 : 0;
	motion.targetY = mood === HEARING ? -4 : mood === THINKING ? -9 : mood === SLEEPY ? 6 : 0;
	motion.lookX = motion.targetX;
	motion.lookY = motion.targetY;
	motion.blink = 0;
	motion.mouth = 0;
}

/** Park-Miller random numbers in 0..1 pick when and where to glance and blink. */
function random(): number {
	motion.seed = (motion.seed * 16807) % 2147483647;
	return motion.seed / 2147483647;
}

/** Look somewhere for 1.4 to 4.3 seconds, often back to the middle. */
function glance(): void {
	motion.nextLook = motion.tick + 18 + Math.floor(random() * 36);
	const centre = random() < 0.4;
	motion.targetX = centre ? 0 : Math.round((random() * 2 - 1) * 14);
	motion.targetY = centre ? 0 : Math.round((random() * 2 - 1) * 7);
}

/** Blink every 2.4 to 6 seconds, sometimes twice in a row. */
function blink(): void {
	if (motion.blink === 0) {
		motion.blink = 3;
		motion.nextBlink = motion.tick + 30 + Math.floor(random() * 45);
	} else {
		motion.blink--;
		if (motion.blink === 0 && random() < 0.2) motion.nextBlink = motion.tick + 3;
	}
}

/** Ease the eyes halfway to where they look, then settle on the last half pixel. */
function follow(): void {
	const x = motion.lookX + (motion.targetX - motion.lookX) * 0.5;
	const y = motion.lookY + (motion.targetY - motion.lookY) * 0.5;
	motion.lookX = Math.abs(motion.targetX - x) < 0.5 ? motion.targetX : x;
	motion.lookY = Math.abs(motion.targetY - y) < 0.5 ? motion.targetY : y;
}

/** Mouth opening for the reply, 0..1: the loudest chunk played since the last frame. */
function lipLevel(): number {
	const envelope = pose.envelope;
	if (pose.started === 0 || envelope === null) return 0;
	if (motion.reply !== pose.started) {
		motion.reply = pose.started;
		motion.seen = -1;
	}
	const chunk = Math.floor((timer.getMicroseconds() - pose.started) / CHUNK_MICROS);
	if (chunk < 0 || chunk >= pose.blocks || chunk >= envelope.length) return 0;
	// At most the last eight chunks; the current one when no new chunk started.
	const first = chunk - motion.seen > 8 ? chunk - 8 : motion.seen < chunk ? motion.seen + 1 : chunk;
	let loudest = 0;
	for (let index = first; index <= chunk; index++) {
		if (envelope[index] > loudest) loudest = envelope[index];
	}
	motion.seen = chunk;
	return loudest / 255;
}

/** Redraw the bands whose look changed; the mouth follows the eyes' turn a little. */
function render(context: CanvasRenderingContext2D, mood: number): void {
	const x = Math.round(motion.lookX);
	const y = Math.round(motion.lookY);
	const open = motion.blink === 2 ? 0.12 : motion.blink > 0 ? 0.55 : 1;
	const eyes = ((mood * 64 + x + 32) * 64 + y + 32) * 10 + open * 8;
	if (eyes !== motion.eyes) {
		motion.eyes = eyes;
		drawEyes(context, mood, centerX + x, eyeY + y, open);
	}
	const amount = mood === HEARING ? pose.level : mood === SPEAKING ? Math.round(motion.mouth * 4) / 4 : 0;
	const mouthX = Math.round(x * 0.4);
	const lips = ((mood * 16 + mouthX + 8) * 5 + amount * 4);
	if (lips !== motion.lips) {
		motion.lips = lips;
		drawMouth(context, mood, centerX + mouthX, amount);
	}
}

/**
 * Both eyes centred on (x, y). Open eyes are soft rounded squares; a blink
 * squashes them. Happy and sleepy eyes are closed curves.
 */
function drawEyes(context: CanvasRenderingContext2D, mood: number, x: number, y: number, open: number): void {
	context.clearRect(0, 0, faceWidth, BAND);
	if (mood === HAPPY || mood === SPEAKING) cheeks(context, x);
	if (!motion.cyan) {
		context.fillStyle = cyan;
		motion.cyan = true;
	}
	context.beginPath();
	if (mood === HAPPY || mood === SLEEPY) {
		closedEyes(context, mood === HAPPY, x, y);
		context.fill();
		return;
	}
	const height = (mood === HEARING ? 80 : mood === THINKING ? 58 : mood === SPEAKING ? 66 : 70) * open;
	const halfWidth = mood === HEARING ? 29 : mood === SPEAKING ? 28 : 27;
	const halfHeight = height < 7 ? 3.5 : height / 2;
	roundel(context, x - eyeGap, y, halfWidth, halfHeight);
	roundel(context, x + eyeGap, y, halfWidth, halfHeight);
	context.fill();
	if (height >= 24) eyeShine(context, x, y - height * 0.22);
}

/** Pink cheeks under the eyes; the next cyan shape switches the colour back. */
function cheeks(context: CanvasRenderingContext2D, x: number): void {
	context.fillStyle = blush;
	motion.cyan = false;
	context.beginPath();
	roundel(context, x - 88, eyeY + 42, 14, 7);
	roundel(context, x + 88, eyeY + 42, 14, 7);
	context.fill();
}

/** Happy arches or sleepy curves: crescents whose curves share both ends. */
function closedEyes(context: CanvasRenderingContext2D, happy: boolean, x: number, y: number): void {
	const radius = happy ? 22 : 19;
	const base = happy ? y + 12 : y;
	const outer = happy ? base - 39.6 : base + 19;
	const inner = happy ? outer + 18 : outer - 12;
	context.moveTo(x - eyeGap - radius, base);
	context.quadraticCurveTo(x - eyeGap, outer, x - eyeGap + radius, base);
	context.quadraticCurveTo(x - eyeGap, inner, x - eyeGap - radius, base);
	context.moveTo(x + eyeGap - radius, base);
	context.quadraticCurveTo(x + eyeGap, outer, x + eyeGap + radius, base);
	context.quadraticCurveTo(x + eyeGap, inner, x + eyeGap - radius, base);
}

/** A glint near the top of each open eye: one stroke in the standing shine style. */
function eyeShine(context: CanvasRenderingContext2D, x: number, y: number): void {
	context.beginPath();
	context.moveTo(x - eyeGap - 10, y + 3);
	context.lineTo(x - eyeGap - 9, y - 3);
	context.moveTo(x + eyeGap - 10, y + 3);
	context.lineTo(x + eyeGap - 9, y - 3);
	context.stroke();
}

/**
 * A rounded oval from four quadratic curves whose control points are the
 * corners of its bounding box: the eyes, cheeks, tongue and mouths.
 */
function roundel(context: CanvasRenderingContext2D, x: number, y: number, rx: number, ry: number): void {
	context.moveTo(x + rx, y);
	context.quadraticCurveTo(x + rx, y + ry, x, y + ry);
	context.quadraticCurveTo(x - rx, y + ry, x - rx, y);
	context.quadraticCurveTo(x - rx, y - ry, x, y - ry);
	context.quadraticCurveTo(x + rx, y - ry, x + rx, y);
}

/** The mouth centred on x; `amount` is the listening loudness or the talking opening, 0..1. */
function drawMouth(context: CanvasRenderingContext2D, mood: number, x: number, amount: number): void {
	context.clearRect(0, BAND, faceWidth, faceHeight - BAND);
	if (mood === HAPPY) {
		grin(context, x);
		return;
	}
	if (!motion.cyan) {
		context.fillStyle = cyan;
		motion.cyan = true;
	}
	context.beginPath();
	if (mood === THINKING) {
		roundel(context, x, mouthY, 10, 3);
	} else if (mood === IDLE || (mood === SPEAKING && amount === 0)) {
		smile(context, x);
	} else {
		// An "o" that opens with the voice: with even-odd filling the inner oval is a hole.
		const rx = mood === SPEAKING ? 12 + amount * 6 : 6 + amount * 3;
		const ry = mood === SPEAKING ? 4 + amount * 10 : 5 + amount * 6;
		roundel(context, x, mouthY, rx, ry);
		roundel(context, x, mouthY, rx - 3.5, ry - 3.5);
	}
	context.fill('evenodd');
}

/** A small smile: a crescent five pixels thick in the middle. */
function smile(context: CanvasRenderingContext2D, x: number): void {
	context.moveTo(x - 15, mouthY - 6);
	context.quadraticCurveTo(x, mouthY + 12, x + 15, mouthY - 6);
	context.quadraticCurveTo(x, mouthY + 2, x - 15, mouthY - 6);
}

/** A wide D-shaped laugh whose opening shows the pink tongue drawn first. */
function grin(context: CanvasRenderingContext2D, x: number): void {
	tongue(context, x);
	context.fillStyle = cyan;
	motion.cyan = true;
	const top = mouthY - 8;
	context.beginPath();
	context.moveTo(x - 17, top);
	context.lineTo(x + 17, top);
	context.quadraticCurveTo(x + 17, top + 17, x, top + 17);
	context.quadraticCurveTo(x - 17, top + 17, x - 17, top);
	grinOpening(context, x, top);
	context.fill('evenodd');
}

function tongue(context: CanvasRenderingContext2D, x: number): void {
	context.fillStyle = blush;
	context.beginPath();
	roundel(context, x, mouthY + 2, 6.5, 3.5);
	context.fill();
}

function grinOpening(context: CanvasRenderingContext2D, x: number, top: number): void {
	context.moveTo(x - 12.5, top + 2);
	context.lineTo(x + 12.5, top + 2);
	context.quadraticCurveTo(x + 12.5, top + 14.5, x, top + 14.5);
	context.quadraticCurveTo(x - 12.5, top + 14.5, x - 12.5, top + 2);
}
