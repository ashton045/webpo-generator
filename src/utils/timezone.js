import ct from 'countries-and-timezones';

export function getSystemTimezone() {
    try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
    } catch {
        return null;
    }
}

export function isUtcTimezone(tz = getSystemTimezone()) {
    return !tz || tz === 'UTC' || tz === 'Etc/UTC';
}

export function isValidTimezone(tz) {
    if (typeof tz !== 'string' || !tz || tz === 'UTC' || tz === 'Etc/UTC') return false;
    try {
        Intl.DateTimeFormat(undefined, { timeZone: tz });
        return true;
    } catch {
        return false;
    }
}

export function resolveTimezoneForCountry(gl) {
    if (typeof gl !== 'string' || !gl.trim()) return null;
    const cc = gl.trim().toUpperCase();
    const country = ct.getCountry?.(cc) || ct.default?.getCountry?.(cc);
    if (country?.timezones?.length) return country.timezones[0];
    try {
        const zones = new Intl.Locale(`und-${cc}`).getTimeZones?.();
        if (Array.isArray(zones) && zones.length > 0) return zones[0];
    } catch {}
    return null;
}
