// SilicTS echo bot face: two glowing eyes and a mouth on a ref-owned Canvas.
// Project license not selected. An original desk-robot character: the screen is
// its face and the expression follows the voice loop. A frame is drawn only
// when something visible changes, about 75 canvas commands at most.
import { createCanvasRef } from '@silicts/canvas';
import type { CanvasRenderingContext2D } from '@silicts/canvas';
import { timer } from '@silicts/system';
import { faceWidth, faceHeight } from './layout';
import { MAX_CHUNKS, CHUNK_MICROS } from './echo';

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
	/** Loudness heard while recording, 0..1. */
	level: number;
	/** Loudness of each 32 ms block of the reply, for lip sync. */
	envelope: Float32Array;
	/** Valid entries of `envelope`. */
	blocks: number;
	/** Monotonic microseconds when the reply started playing; zero before. */
	started: number;
}

// Module objects come from factories: startup keeps only their references.
function createPose(): Pose {
	return { mood: IDLE, level: 0, envelope: new Float32Array(MAX_CHUNKS), blocks: 0, started: 0 };
}
export const pose = createPose();

interface Motion {
	context: CanvasRenderingContext2D | null;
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
	mouth: number;
	/** Signature of the frame on screen; -1 forces a redraw. */
	drawn: number;
}

function createMotion(): Motion {
	return {
		context: null, tick: 0, seed: 1 + Math.floor(timer.getMicroseconds() % 2147483646),
		lookX: 0, lookY: 0, targetX: 0, targetY: 0, nextLook: 20, blink: 0, nextBlink: 25, mouth: 0, drawn: -1,
	};
}
const motion = createMotion();

const TICK_MS = 80;
const TAU = Math.PI * 2;
const centerX = faceWidth / 2;
const eyeY = 64;
const eyeGap = 56;
const mouthY = 130;
const cyan = '#3ce4ff';
const shine = '#e8fdff';
const cavity = '#04202f';
const tongue = '#ff6f9f';
const blush = '#ff4f93';

/** Park-Miller generator: blinks and glances need variety, not quality. */
function random(): number {
	motion.seed = (motion.seed * 16807) % 2147483647;
	return motion.seed / 2147483647;
}

function ensureContext(): CanvasRenderingContext2D | null {
	if (motion.context !== null) return motion.context;
	const canvas = faceRef.current;
	if (canvas === null) return null;
	const context = canvas.getContext('2d');
	if (context === null) return null;
	context.lineCap = 'round';
	context.lineJoin = 'round';
	motion.context = context;
	return context;
}

/** Draw the first frame and keep the face alive with an 80 ms ticker. */
export function startFace(): void {
	motion.drawn = -1;
	tick();
}

function tick(): void {
	advance();
	const open = motion.blink === 2 ? 0.12 : motion.blink > 0 ? 0.55 : 1;
	const key = signature(open);
	if (key !== motion.drawn && draw(open)) motion.drawn = key;
	setTimeout(tick, TICK_MS);
}

function signature(open: number): number {
	const x = Math.round(motion.lookX) + 50;
	const y = Math.round(motion.lookY) + 50;
	const shape = Math.round(open * 10) * 16 + Math.round(motion.mouth * 10);
	return ((pose.mood * 128 + x) * 128 + y) * 4096 + shape * 16 + Math.round(pose.level * 8);
}

function advance(): void {
	motion.tick++;
	const mood = pose.mood;
	if (mood === IDLE) wander();
	else if (mood === HEARING) aim(0, -4);
	else if (mood === THINKING) aim(13, -9);
	else if (mood === SLEEPY) aim(0, 6);
	else aim(0, 0);
	motion.lookX = approach(motion.lookX, motion.targetX);
	motion.lookY = approach(motion.lookY, motion.targetY);
	blink(mood === IDLE || mood === SPEAKING);
	motion.mouth = mood === SPEAKING ? motion.mouth + (lipLevel() - motion.mouth) * 0.7 : 0;
}

/** Idle glances: hold a direction for 1.4 to 4.3 seconds, often back to the middle. */
function wander(): void {
	if (motion.tick < motion.nextLook) return;
	motion.nextLook = motion.tick + 18 + Math.floor(random() * 36);
	if (random() < 0.4) aim(0, 0);
	else aim(Math.round((random() * 2 - 1) * 14), Math.round((random() * 2 - 1) * 7));
}

function aim(x: number, y: number): void {
	motion.targetX = x;
	motion.targetY = y;
}

function approach(value: number, target: number): number {
	const next = value + (target - value) * 0.5;
	return Math.abs(target - next) < 0.5 ? target : next;
}

/** Blink every 2.4 to 6 seconds, sometimes twice in a row. */
function blink(allowed: boolean): void {
	if (!allowed) {
		motion.blink = 0;
		return;
	}
	if (motion.blink > 0) {
		motion.blink--;
		if (motion.blink === 0 && random() < 0.2) motion.nextBlink = motion.tick + 3;
		return;
	}
	if (motion.tick < motion.nextBlink) return;
	motion.blink = 3;
	motion.nextBlink = motion.tick + 30 + Math.floor(random() * 45);
}

/** Mouth opening for the reply block playing now, 0..1. */
function lipLevel(): number {
	if (pose.started === 0) return 0;
	const block = Math.floor((timer.getMicroseconds() - pose.started) / CHUNK_MICROS);
	if (block < 0 || block >= pose.blocks) return 0;
	const value = (pose.envelope[block] - 250) / 3000;
	return value < 0 ? 0 : value > 1 ? 1 : value;
}

/** Replace the whole face in one synchronous batch; false until the canvas is mounted. */
function draw(open: number): boolean {
	const context = ensureContext();
	if (context === null) return false;
	const mood = pose.mood;
	const x = motion.lookX;
	const y = eyeY + motion.lookY;
	context.globalAlpha = 1;
	context.clearRect(0, 0, faceWidth, faceHeight);
	if (mood === HAPPY) arcEyes(context, x, y + 12, true);
	else if (mood === SLEEPY) arcEyes(context, x, y, false);
	else openEyes(context, x, y, open);
	if (mood === HAPPY || mood === SPEAKING) cheeks(context, x);
	mouth(context, mood, centerX + x * 0.4);
	return true;
}

function openEyes(context: CanvasRenderingContext2D, x: number, y: number, open: number): void {
	const mood = pose.mood;
	let width = 54;
	let height = 70;
	if (mood === HEARING) {
		width = 58;
		height = 76 + pose.level * 8;
	} else if (mood === THINKING) {
		height = 58;
	} else if (mood === SPEAKING) {
		width = 56;
		height = 66 - motion.mouth * 8;
		y -= motion.mouth * 3;
	}
	height = height * open < 7 ? 7 : height * open;
	const left = centerX - eyeGap + x;
	const right = centerX + eyeGap + x;
	eyeGlow(context, left, right, y, width, height);
	eyeCores(context, left, right, y, width, height);
	if (height >= 24) eyeShine(context, left, right, y, width, height);
}

function eyeGlow(context: CanvasRenderingContext2D, left: number, right: number, y: number, width: number, height: number): void {
	context.fillStyle = cyan;
	ovalPair(context, left, right, y, width / 2 + 15, height / 2 + 15, 0.07);
	ovalPair(context, left, right, y, width / 2 + 9, height / 2 + 9, 0.12);
	ovalPair(context, left, right, y, width / 2 + 4, height / 2 + 4, 0.26);
}

function eyeCores(context: CanvasRenderingContext2D, left: number, right: number, y: number, width: number, height: number): void {
	context.globalAlpha = 1;
	context.fillStyle = cyan;
	context.beginPath();
	eyeShape(context, left, y, width, height);
	eyeShape(context, right, y, width, height);
	context.fill();
}

function eyeShine(context: CanvasRenderingContext2D, left: number, right: number, y: number, width: number, height: number): void {
	context.fillStyle = shine;
	ovalPair(context, left - width * 0.18, right - width * 0.18, y - height * 0.2, width * 0.12, height * 0.12, 0.9);
	ovalPair(context, left + width * 0.2, right + width * 0.2, y + height * 0.24, width * 0.06, width * 0.06, 0.6);
	context.globalAlpha = 1;
}

/** One rounded, almost capsule-shaped eye added to the current path. */
function eyeShape(context: CanvasRenderingContext2D, x: number, y: number, width: number, height: number): void {
	context.roundRect(x - width / 2, y - height / 2, width, height, (width < height ? width : height) * 0.38);
}

/** Two filled ellipses in one path; the moveTo avoids a joining line. */
function ovalPair(context: CanvasRenderingContext2D, left: number, right: number, y: number, rx: number, ry: number, alpha: number): void {
	context.globalAlpha = alpha;
	context.beginPath();
	context.ellipse(left, y, rx, ry, 0, 0, TAU);
	context.moveTo(right + rx, y);
	context.ellipse(right, y, rx, ry, 0, 0, TAU);
	context.fill();
}

/** Closed eyes: happy arches or sleepy curves, each with a soft glow. */
function arcEyes(context: CanvasRenderingContext2D, x: number, y: number, happy: boolean): void {
	const left = centerX - eyeGap + x;
	const right = centerX + eyeGap + x;
	const start = happy ? Math.PI * 1.12 : Math.PI * 0.15;
	const end = happy ? Math.PI * 1.88 : Math.PI * 0.85;
	const radius = happy ? 22 : 19;
	arcStyle(context, cyan, 0.22, happy ? 22 : 16);
	arcPair(context, left, right, y, radius, start, end);
	arcStyle(context, cyan, 1, happy ? 10 : 7);
	arcPair(context, left, right, y, radius, start, end);
}

function arcStyle(context: CanvasRenderingContext2D, color: string, alpha: number, width: number): void {
	context.strokeStyle = color;
	context.globalAlpha = alpha;
	context.lineWidth = width;
}

function arcPair(context: CanvasRenderingContext2D, left: number, right: number, y: number, radius: number, start: number, end: number): void {
	context.beginPath();
	context.arc(left, y, radius, start, end);
	context.moveTo(right + radius * Math.cos(start), y + radius * Math.sin(start));
	context.arc(right, y, radius, start, end);
	context.stroke();
}

function cheeks(context: CanvasRenderingContext2D, x: number): void {
	context.fillStyle = blush;
	ovalPair(context, centerX - 88 + x * 0.6, centerX + 88 + x * 0.6, eyeY + 42, 14, 7, 0.55);
	context.globalAlpha = 1;
}

function mouth(context: CanvasRenderingContext2D, mood: number, x: number): void {
	if (mood === HEARING) ring(context, x, 6 + pose.level * 3, 5 + pose.level * 6, 4);
	else if (mood === SLEEPY) ring(context, x, 4, 4, 3);
	else if (mood === THINKING) flat(context, x);
	else if (mood === HAPPY) grin(context, x);
	else if (mood === SPEAKING && motion.mouth > 0.08) talk(context, x, motion.mouth);
	else smile(context, x);
}

/** A small round "o": listening, or breathing while asleep. */
function ring(context: CanvasRenderingContext2D, x: number, rx: number, ry: number, width: number): void {
	arcStyle(context, cyan, 1, width);
	context.beginPath();
	context.ellipse(x, mouthY, rx, ry, 0, 0, TAU);
	context.stroke();
}

function flat(context: CanvasRenderingContext2D, x: number): void {
	arcStyle(context, cyan, 1, 5);
	context.beginPath();
	context.moveTo(x - 9, mouthY + 2);
	context.lineTo(x + 9, mouthY - 2);
	context.stroke();
}

function smile(context: CanvasRenderingContext2D, x: number): void {
	arcStyle(context, cyan, 1, 5);
	context.beginPath();
	context.arc(x, mouthY - 13, 15, Math.PI * 0.22, Math.PI * 0.78);
	context.stroke();
}

function oval(context: CanvasRenderingContext2D, color: string, x: number, y: number, rx: number, ry: number): void {
	context.fillStyle = color;
	context.beginPath();
	context.ellipse(x, y, rx, ry, 0, 0, TAU);
	context.fill();
}

/** An open oval mouth whose size follows the reply's loudness. */
function talk(context: CanvasRenderingContext2D, x: number, open: number): void {
	const rx = 12 + open * 6;
	const ry = 4 + open * 10;
	oval(context, cyan, x, mouthY, rx, ry);
	if (ry < 7) return;
	const innerX = rx - 3.5;
	const innerY = ry - 3.5;
	oval(context, cavity, x, mouthY, innerX, innerY);
	oval(context, tongue, x, mouthY + innerY * 0.5, innerX * 0.55, innerY * 0.35);
}

/** A wide D-shaped laugh with a small tongue. */
function grin(context: CanvasRenderingContext2D, x: number): void {
	const top = mouthY - 8;
	halfDisc(context, cyan, x, top, 17);
	halfDisc(context, cavity, x, top + 2, 12.5);
	oval(context, tongue, x, top + 10, 6.5, 3.5);
}

function halfDisc(context: CanvasRenderingContext2D, color: string, x: number, y: number, radius: number): void {
	context.fillStyle = color;
	context.beginPath();
	context.arc(x, y, radius, 0, Math.PI);
	context.closePath();
	context.fill();
}
