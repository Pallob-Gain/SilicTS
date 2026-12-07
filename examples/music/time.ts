// SilicTS music player time formatting; pure and usable in reactive bindings.
export function formatTime(totalSeconds: u32): string {
	const total = Number(totalSeconds);
	const minutes = Math.floor(total / 60);
	const seconds = Math.floor(total % 60);
	return minutes + ':' + (seconds < 10 ? '0' + seconds : '' + seconds);
}
