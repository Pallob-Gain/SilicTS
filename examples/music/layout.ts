// SilicTS music demo: a white stage framed by the original pastel waves.
import { display } from './display';

export const width = display.getWidth();
export const height = display.getHeight();
export const waveHeight = 16;
export const footerHeight = 30;
export const pageHeight = height - waveHeight * 2 - footerHeight;
export const leftWidth = width / 2 + 8;
export const artColumn = width - leftWidth;
export const artSize = artColumn - 6;
export const inset = 12;
export const listWidth = width - inset * 2;
export const paper = '#ffffff';
export const ink = '#504d6d';
export const muted = '#77739e';
export const accent = '#8673ff';
export const pearl = '#efeafb';
export const trackColor = '#d6d8dc';
