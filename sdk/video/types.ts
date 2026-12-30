// SilicTS native JPEG surface. Project license not selected.
export interface NativeVideoHandle { readonly __nativeVideo: unique symbol }
/** Internal owner-bound stream-framing resource. */
export interface NativeJpegFramerHandle { readonly __nativeJpegFramer: unique symbol }
export interface VideoElement {
 readonly width: u16;
 readonly height: u16;
 /** Decode one complete baseline JPEG, then present on the owner UI thread. */
 presentJpeg(jpeg: Buffer): Promise<void>;
}
export interface VideoSurface extends VideoElement {
 /** Present one Annex B access unit. Include SPS and PPS in the first unit. */
 presentH264(annexB: Buffer): Promise<void>;
 /** Release reference frames before switching files, including after a failed read. */
 closeH264(): Promise<void>;
}
export interface VideoRef { readonly current: VideoSurface | null }
