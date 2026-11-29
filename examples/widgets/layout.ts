// SilicTS responsive LVGL widgets demo. Project license not selected.
import { display } from './display';
export const width = display.getWidth();
export const height = display.getHeight();
export const wide = width >= 720;
export const padding = wide ? 16 : 10;
export const gap = wide ? 16 : 10;
export const contentWidth = width - padding * 2;
export const pageHeight = height - 44;
export const half = wide ? (contentWidth - gap) / 2 : contentWidth;
export const inside = half - padding * 2;
export const font = wide ? 16 : 14;
export const blue = '#2196f3';
export const ink = '#32363d';
export const muted = '#79818e';
export const background = '#f3f4f6';
export const border = '#e0e4ea';
