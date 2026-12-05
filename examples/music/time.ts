// SilicTS music player time formatting; pure and usable in reactive bindings.
export function formatTime(totalSeconds: number): string {
	if (totalSeconds < 0) return '--:--';
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = Math.floor(totalSeconds % 60);
	return minutes + ':' + (seconds < 10 ? '0' + seconds : '' + seconds);
}
