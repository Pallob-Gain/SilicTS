// SilicTS native JPEG surface. Project license not selected.
export interface NativeVideoHandle { readonly __nativeVideo: unique symbol }
/** Internal owner-bound stream-framing resource. */
export interface NativeJpegFramerHandle { readonly __nativeJpegFramer: unique symbol }
export interface VideoElement {
 readonly width: number;
 readonly height: number;
 /** Decode one complete baseline JPEG, then present on the owner UI thread. */
 presentJpeg(jpeg: Buffer): Promise<void>;
}
export interface VideoRef { readonly current: VideoElement | null }
