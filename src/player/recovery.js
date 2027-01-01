export const PLAYBACK_RECOVERY_KEY = 'minimal-events:playback-recovery';
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export function makePlaybackRecovery({ track, position, block = null, trackIndex = 0, timestamp = Date.now() }) {
    if (!track || !track.audio || !Number.isFinite(Number(position)) || Number(position) < 0) return null;
    return {
        version: 1,
        timestamp,
        position: Number(position),
        trackIndex: Math.max(0, Number(trackIndex) || 0),
        ...(block?.eventId ? { eventId: String(block.eventId) } : {}),
        ...(block?.blockId ? { blockId: String(block.blockId) } : {}),
        track: {
            audio: String(track.audio),
            name: String(track.name || 'Без названия'),
            artist_name: String(track.artist_name || ''),
            ...(track.source === 'file' ? { source: 'file', fileKey: String(track.fileKey || '') } : {}),
            ...(track.channelId ? { channelId: String(track.channelId) } : {}),
            ...(Number(track.cueOut) > 0 ? { cueOut: Number(track.cueOut) } : {})
        }
    };
}

export function readPlaybackRecovery(storage, now = Date.now()) {
    try {
        const value = JSON.parse(storage.getItem(PLAYBACK_RECOVERY_KEY) || 'null');
        if (!value || value.version !== 1 || !value.track?.audio ||
            !Number.isFinite(value.position) || now - value.timestamp > MAX_AGE_MS ||
            value.timestamp > now + 60_000) return null;
        return value;
    } catch {
        return null;
    }
}

export function writePlaybackRecovery(storage, state) {
    if (!state) return false;
    try {
        storage.setItem(PLAYBACK_RECOVERY_KEY, JSON.stringify(state));
        return true;
    } catch {
        return false;
    }
}

export function clearPlaybackRecovery(storage) {
    try { storage.removeItem(PLAYBACK_RECOVERY_KEY); } catch { /* приватный режим */ }
}
