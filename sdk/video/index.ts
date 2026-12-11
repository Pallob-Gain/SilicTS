// SilicTS native JPEG video surface. Project license not selected.
import * as native from './native';
import type { VideoElement, VideoRef, NativeVideoHandle } from './types';
export type { VideoElement, VideoRef } from './types';
let construct: (() => VideoRef) | undefined;
function factory(): () => VideoRef {
 class Element implements VideoElement {
  private busy = false;
  constructor(private readonly handle: NativeVideoHandle, readonly width: number, readonly height: number) {}
  __mounted(): boolean { return native.mounted(this.handle); }
  async presentJpeg(jpeg: Buffer): Promise<void> {
   if (this.busy) throw new Error('A video frame is already in flight');
   if (!this.__mounted()) throw new Error('Video surface is not mounted');
   if (jpeg.length < 4 || jpeg.length > 61440) throw new Error('JPEG frame must contain 4..61440 bytes');
   this.busy = true;
   try { await native.present(this.handle, jpeg); } finally { this.busy = false; }
  }
 }
 class Ref implements VideoRef {
  private element: Element | null = null;
  get current(): VideoElement | null { const element = this.element; return element !== null && element.__mounted() ? element : null; }
  __attach(widget: number, width: number, height: number): void {
   if (this.element !== null) throw new Error('Video ref is already attached');
   this.element = new Element(native.acquire(widget), width, height);
  }
 }
 return () => new Ref();
}
/** Declare at module scope and attach with <Video ref={ref} width={320} height={240}/>. */
export function createVideoRef(): VideoRef { const create = construct ?? (construct = factory()); return create(); }
