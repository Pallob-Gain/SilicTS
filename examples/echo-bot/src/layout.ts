// SilicTS echo bot layout: the whole screen is the robot's face.
import { display } from './display';

export const width = display.getWidth();
export const height = display.getHeight();
/** The face canvas: 240x160 ARGB, 150 KiB of bitmap. */
export const faceWidth = 240;
export const faceHeight = 160;
export const statusHeight = 18;
export const screen = '#000000';
export const muted = '#2f8099';
