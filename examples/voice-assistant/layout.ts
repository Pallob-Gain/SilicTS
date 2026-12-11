// SilicTS voice assistant layout: the robot's face with two lines of conversation
// under it. Project license not selected.
import { display } from './display';

export const width = display.getWidth();
export const height = display.getHeight();
/** The face canvas: 240x160 ARGB, 150 KiB of bitmap. */
export const faceWidth = 240;
export const faceHeight = 160;
/** Two lines of 12 px text: the latest words of the user or the robot. */
export const statusHeight = 34;
export const screen = '#000000';
export const muted = '#2f8099';
