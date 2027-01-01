export function clampVolume(value) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(100, Math.max(0, Math.round(number))) : 100;
}

export function effectiveVolume(master, ducked = false) {
    const volume = clampVolume(master);
    return ducked ? Math.round(volume * 0.28) : volume;
}

export function crossfadeLevels(progress, master, ducked = false) {
    const position = Math.min(1, Math.max(0, Number(progress) || 0));
    const volume = effectiveVolume(master, ducked) / 100;
    return { outgoing: volume * (1 - position), incoming: volume * position };
}
