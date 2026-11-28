// uVM console API declarations. A project license has not yet been selected.

/** Bounded logging of scalars, Error values, binary memory views and received SerialBuffers, joined with one space.
 * Unknown catch values are accepted; the compiler rejects unsupported objects.
 */
declare const console: {
	/** Emit one log record. Format placeholders are literal text. */
	readonly log: (...values: unknown[]) => void;
	/** Emit an error-level record without throwing or stopping the application. */
	readonly error: (...values: unknown[]) => void;
};
