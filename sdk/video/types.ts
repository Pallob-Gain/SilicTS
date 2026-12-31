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
 /** Optional low-overhead AV1 temporal-unit decoder for targets that provide one. */
 presentAv1?(unit: Buffer): Promise<void>;
 /** Drain buffered pictures and release AV1 state after the last sample or failure. */
 closeAv1?(): Promise<void>;
 /** A platform can reject incompatible AVC tracks before reading any video samples. */
 checkH264?(width: int, height: int, profile: int): void;
 /** Submit one Annex B access unit. A decoder may buffer pictures for reordering. Include SPS and PPS in the first unit. */
 presentH264(annexB: Buffer): Promise<void>;
 /** Decode a late access unit for prediction without painting it. */
 advanceH264?(annexB: Buffer): Promise<void>;
 /** Drain delayed pictures and release reference frames before switching files, including after a failed read. */
 closeH264(): Promise<void>;
}
export interface VideoRef { readonly current: VideoSurface | null }
