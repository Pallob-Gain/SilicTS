// SilicTS Smart Hub layout derived from the compiled display. Project license not selected.
import { display } from './display';

export const displayWidth = display.getWidth();
export const displayHeight = display.getHeight();
export const wide = displayWidth >= 800 ? displayHeight >= 480 : false;
export const portrait = displayHeight > displayWidth;
export const padding = wide ? 20 : 8;
export const gap = wide ? 12 : 6;
export const contentWidth = displayWidth - padding * 2;
export const headerHeight = wide ? 32 : 24;
export const footerHeight = wide ? 20 : 14;
export const contentHeight = displayHeight - padding * 2 - headerHeight - footerHeight - gap * 2;
export const navigationHeight = wide ? 42 : 28;
export const bodyHeight = contentHeight - navigationHeight - gap;
export const halfWidth = (contentWidth - gap - (contentWidth - gap) % 2) / 2;
export const compactCardHeight = (bodyHeight - gap - (bodyHeight - gap) % 2) / 2;
export const overviewHeroHeight = portrait ? 64 : 32;
export const overviewCardHeight = (contentHeight - overviewHeroHeight - gap * 2 - (contentHeight - overviewHeroHeight - gap * 2) % 2) / 2;
export const chartHeight = bodyHeight - 28 - 18 - 18 - gap * 3;
