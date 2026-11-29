// SilicTS ESP-IDF configuration composition. Project license not yet selected.
const setting = line => /^(?:#\s*)?(CONFIG_[A-Z0-9_]+)(?:=|\s+is not set\s*$)/.exec(line.trim())?.[1];

// Replace settings rather than append duplicate assignments: Kconfig must see
// one effective value regardless of whether the base enabled or disabled it.
export function mergeFirmwareSdkconfig(base, overrides) {
	if (!overrides.trim()) return base;
	const keys = new Set(overrides.split(/\r?\n/).map(setting).filter(Boolean));
	return base.split(/\r?\n/).filter(line => !keys.has(setting(line))).join('\n').trimEnd()
		+ '\n\n' + overrides.trimEnd() + '\n';
}
