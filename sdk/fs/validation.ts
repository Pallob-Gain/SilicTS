// SilicTS portable filesystem validation and errors. Project license not selected.
/** Recoverable filesystem failure. This source class is not a built-in Error subclass. */
export class FsError {
	readonly name = 'FsError';
	constructor(readonly code: string, readonly message: string) {}
	toString(): string { return this.code + ': ' + this.message; }
}
export function failure(error: unknown): FsError {
	if (error instanceof FsError) return error;
	const message = error instanceof Error ? error.message : String(error);
	const colon = message.indexOf(':');
	const prefix = colon < 0 ? '' : message.slice(0, colon);
	const valid = prefix === 'ENOENT' || prefix === 'EEXIST' || prefix === 'ENOTDIR' || prefix === 'EISDIR'
		|| prefix === 'ENOTEMPTY' || prefix === 'EBADF' || prefix === 'EBUSY' || prefix === 'EACCES'
		|| prefix === 'EROFS' || prefix === 'ENOSPC' || prefix === 'EINVAL' || prefix === 'ENODEV'
		|| prefix === 'ENOTSUP' || prefix === 'EXDEV' || prefix === 'EMFILE' || prefix === 'EFBIG'
		|| prefix === 'EIO' || prefix === 'ENAMETOOLONG' || prefix === 'EILSEQ' || prefix === 'ECANCELED'
		|| prefix === 'EOVERFLOW' || prefix === 'ENOSYS' || prefix === 'ENOMEM';
	return new FsError(valid ? prefix : 'EIO', valid ? message.slice(colon + 1).trim() : message);
}
function reserved(component: string): boolean {
	const dot = component.indexOf('.');
	const stem = (dot < 0 ? component : component.slice(0, dot)).toUpperCase();
	if (stem === 'CON' || stem === 'PRN' || stem === 'AUX' || stem === 'NUL') return true;
	if (stem.length !== 4 || (!stem.startsWith('COM') && !stem.startsWith('LPT'))) return false;
	const digit = stem.charCodeAt(3);
	return (digit >= 49 && digit <= 57) || digit === 185 || digit === 178 || digit === 179;
}
export function driveName(name: string): void {
	if (typeof name !== 'string' || name.length < 1 || name.length > 16) throw new FsError('EINVAL', 'Invalid drive name');
	for (let index = 0; index < name.length; index++) {
		const code = name.charCodeAt(index);
		if (!((code >= 97 && code <= 122) || (index > 0 && code >= 48 && code <= 57) || (index > 0 && (code === 45 || code === 95)))) throw new FsError('EINVAL', 'Drive names use lowercase letters, digits, hyphen or underscore');
	}
}
function pathCharacters(path: string): void {
	for (let index = 0; index < path.length; index++) {
		const code = path.charCodeAt(index);
		if (code < 32 || (code >= 127 && code <= 159) || '\\:*?<>|"'.includes(path[index])) throw new FsError('EINVAL', 'Invalid filesystem path character');
	}
}
function componentName(part: string): void {
	if (part === '' || part === '.' || part === '..' || part.endsWith('.') || part.endsWith(' ') || reserved(part)) throw new FsError('EINVAL', 'Invalid filesystem path component');
	if (Buffer.byteLength(part) > 128) throw new FsError('ENAMETOOLONG', 'Filesystem components must fit 128 UTF-8 bytes');
}
export function pathName(path: string): void {
	if (typeof path !== 'string' || !path.startsWith('/') || path.length < 2) throw new FsError('EINVAL', 'Expected an absolute /drive/path');
	if (Buffer.byteLength(path) > 256) throw new FsError('ENAMETOOLONG', 'Filesystem paths must fit 256 UTF-8 bytes');
	if (Buffer.from(path).toString() !== path) throw new FsError('EILSEQ', 'Filesystem paths must be valid UTF-8');
	pathCharacters(path);
	const parts = path.split('/');
	driveName(parts[1]);
	for (let index = 1; index < parts.length; index++) componentName(parts[index]);
}
export function filePosition(position: number | undefined): number {
	if (position === undefined) return -1;
	if (!Number.isFinite(position) || position % 1 !== 0 || position < 0 || position > 16777216) throw new FsError('EINVAL', 'File position must be an integer in 0..16777216');
	return position;
}
export function ownedBytes(input: string | Buffer, maximum: number): Buffer {
	if (typeof input !== 'string' && !Buffer.isBuffer(input)) throw new FsError('EINVAL', 'File data must be a string or Buffer');
	const size = typeof input === 'string' ? Buffer.byteLength(input) : input.length;
	if (size > maximum) throw new FsError('EFBIG', 'File data exceeds its bounded operation limit');
	return typeof input === 'string' ? Buffer.from(input) : Buffer.from(input);
}
