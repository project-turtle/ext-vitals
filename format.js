// System Vitals: how numbers read, in the top bar (short: "754Kb", "12W")
// and in the menu (long: "754 kbit/s", "12.3 W").

export function percent(fraction) {
    return `${Math.round((fraction ?? 0) * 100)}%`;
}

function short(value) {
    return value < 10 ? value.toFixed(1).replace(/\.0$/, '') : String(Math.round(value));
}

/**
 * A rate for the top bar: "66Kb", "1.2Mb" (bits, 1000) or "66KB" (bytes,
 * 1024). Never below kilo: the width stays steady.
 *
 * @param {number} bytesPerSecond
 * @param {string} units - 'bits' or 'bytes'
 * @returns {string}
 */
export function rateShort(bytesPerSecond, units) {
    const bits = units === 'bits';
    const base = bits ? 1000 : 1024;
    const suffix = bits ? 'b' : 'B';
    let v = (bits ? bytesPerSecond * 8 : bytesPerSecond) / base;
    for (const prefix of ['K', 'M', 'G']) {
        if (Math.round(v) < 1000 || prefix === 'G')
            return `${prefix === 'K' ? Math.round(v) : short(v)}${prefix}${suffix}`;
        v /= base;
    }
    return '';
}

export function rateLong(bytesPerSecond, units) {
    if (units === 'bits') {
        let v = bytesPerSecond * 8;
        for (const unit of ['bit/s', 'kbit/s', 'Mbit/s', 'Gbit/s']) {
            if (v < 1000 || unit === 'Gbit/s')
                return `${unit === 'bit/s' ? Math.round(v) : v.toFixed(1)} ${unit}`;
            v /= 1000;
        }
    }
    return `${bytes(bytesPerSecond)}/s`;
}

export function bytes(n) {
    let v = n ?? 0;
    for (const unit of ['B', 'KB', 'MB', 'GB', 'TB']) {
        if (v < 1024 || unit === 'TB')
            return unit === 'B' ? `${Math.round(v)} B` : `${v.toFixed(1)} ${unit}`;
        v /= 1024;
    }
    return '';
}

export function wattsShort(w) {
    return `${short(w)}W`;
}

export function wattsLong(w) {
    return w === null || w === undefined ? '—' : `${w.toFixed(1)} W`;
}

export function temp(celsius, unit, {short: compact = false} = {}) {
    if (celsius === null || celsius === undefined)
        return '—';
    const v = unit === 'f' ? celsius * 9 / 5 + 32 : celsius;
    return compact ? `${Math.round(v)}°` : `${Math.round(v)} °${unit === 'f' ? 'F' : 'C'}`;
}

export function mhz(v) {
    return v >= 1000 ? `${(v / 1000).toFixed(2)} GHz` : `${Math.round(v)} MHz`;
}

/** A clock speed for the top bar, in GHz without the unit: "3.7". */
export function ghzShort(mhz) {
    return mhz === null || mhz === undefined ? '—' : (mhz / 1000).toFixed(1);
}

/** A load average: "1.48", "12.3", "128". */
export function load(v) {
    if (v === null || v === undefined)
        return '—';
    return v < 10 ? v.toFixed(2) : v < 100 ? v.toFixed(1) : String(Math.round(v));
}

export function duration(seconds) {
    if (seconds === null || seconds === undefined || !Number.isFinite(seconds))
        return '—';
    const m = Math.round(seconds / 60);
    const d = Math.floor(m / 1440);
    const h = Math.floor((m % 1440) / 60);
    const parts = [];
    if (d)
        parts.push(`${d}d`);
    if (h || d)
        parts.push(`${h}h`);
    parts.push(`${m % 60}m`);
    return parts.join(' ');
}
