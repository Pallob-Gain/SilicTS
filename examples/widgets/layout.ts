// SilicTS responsive LVGL widgets demo. Project license not selected.
import { display } from './display';
export const width: f32 = display.getWidth();
export const height: f32 = display.getHeight();
export const wide = width >= 720;
export const padding: f32 = wide ? 16 : 10;
export const gap: f32 = wide ? 16 : 10;
export const contentWidth = width - padding * 2;
export const pageHeight = height - 44;
export const half = wide ? (contentWidth - gap) / 2 : contentWidth;
export const inside = half - padding * 2;
export const font: f32 = wide ? 16 : 14;
export const blue = '#2196f3';
export const ink = '#32363d';
export const muted = '#79818e';
export const background = '#f3f4f6';
export const border = '#e0e4ea';
