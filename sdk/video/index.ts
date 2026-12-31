// SilicTS native video surface. Project license not selected.
import * as native from './native';
import type { VideoSurface, VideoRef, NativeVideoHandle } from './types';
export type { VideoElement, VideoSurface, VideoRef } from './types';
let construct: (() => VideoRef) | undefined;
function factory(): () => VideoRef {
 class Element implements VideoSurface {
  private busy = false;
  constructor(private readonly handle: NativeVideoHandle, readonly width: u16, readonly height: u16) {}
  __mounted(): boolean { return native.mounted(this.handle); }
  async presentJpeg(jpeg: Buffer): Promise<void> {
   if (this.busy) throw new Error('A video frame is already in flight');
   if (!this.__mounted()) throw new Error('Video surface is not mounted');
   if (jpeg.length < 4 || jpeg.length > 61440) throw new Error('JPEG frame must contain 4..61440 bytes');
   this.busy = true;
   try { await native.present(this.handle, jpeg); } finally { this.busy = false; }
  }
  private async submitH264(data: Buffer): Promise<void> {
   if (this.busy) throw new Error('A video frame is already in flight');
   if (!this.__mounted()) throw new Error('Video surface is not mounted');
   this.busy = true;
   try { await native.presentH264(this.handle, data); } finally { this.busy = false; }
  }
  checkH264(width: int, height: int, profile: int): void {
   // The current ESP32-S3 software backends produce even-sized I420.
   if (width > 640 || height > 480 || (width & 1) || (height & 1))
    throw new Error('H.264 ' + width + 'x' + height + ' requires conversion (even dimensions up to 640x480 on this target)');
   if (profile !== 66 && profile !== 77 && profile !== 100)
    throw new Error('Unsupported H.264 profile ' + profile);
  }
  async presentH264(annexB: Buffer): Promise<void> {
   if (annexB.length < 4 || annexB.length > 262144) throw new Error('H.264 unit must contain 4..262144 bytes');
   await this.submitH264(annexB);
  }
  async advanceH264(annexB: Buffer): Promise<void> {
   if (this.busy) throw new Error('A video frame is already in flight');
   if (!this.__mounted()) throw new Error('Video surface is not mounted');
   if (annexB.length < 4 || annexB.length > 262144) throw new Error('H.264 unit must contain 4..262144 bytes');
   this.busy = true;
   try { await native.advanceH264(this.handle, annexB); } finally { this.busy = false; }
  }
  async closeH264(): Promise<void> { await this.submitH264(Buffer.alloc(0)); }
 }
 class Ref implements VideoRef {
  private element: Element | null = null;
  get current(): VideoSurface | null { const element = this.element; return element !== null && element.__mounted() ? element : null; }
  __attach(widget: u32, width: u16, height: u16): void {
   if (this.element !== null) throw new Error('Video ref is already attached');
   this.element = new Element(native.acquire(widget), width, height);
  }
 }
 return () => new Ref();
}
/** Declare at module scope and attach with <Video ref={ref} width={320} height={240}/>. */
export function createVideoRef(): VideoRef { const create = construct ?? (construct = factory()); return create(); }
