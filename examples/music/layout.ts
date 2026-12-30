// SilicTS music demo: a white stage framed by the original pastel waves.
import { display } from './display';

export const width: f32 = display.getWidth();
export const height: f32 = display.getHeight();
export const waveHeight: f32 = 16;
export const footerHeight: f32 = 30;
export const pageHeight = height - waveHeight * 2 - footerHeight;
export const leftWidth = width / 2 + 8;
export const artColumn = width - leftWidth;
export const artSize = artColumn - 6;
// readdir returns up to 64 names. Two more rows cover the bundled song and radio.
export const directoryLimit = 64;
export const inset: f32 = 12;
export const listWidth = width - inset * 2;
export const paper = '#ffffff';
export const ink = '#504d6d';
export const muted = '#77739e';
export const accent = '#8673ff';
export const pearl = '#efeafb';
export const trackColor = '#d6d8dc';
