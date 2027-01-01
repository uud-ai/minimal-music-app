export const EVENT_BACKUP_SCHEMA = 'minimal-events/event-backup';
export const EVENT_BACKUP_VERSION = 1;
const MAX_AUTO_BACKUPS = 5;

export function makeEventBackup(event, timestamp = Date.now()) {
    if (!event || !event.title || !Array.isArray(event.blocks)) throw new TypeError('Некорректное мероприятие');
    return {
        schema: EVENT_BACKUP_SCHEMA,
        version: EVENT_BACKUP_VERSION,
        createdAt: timestamp,
        event: {
            title: String(event.title),
        type: String(event.type || 'custom'),
        date: String(event.date || ''),
        emergencyTracks: (event.emergencyTracks || []).map(track => ({
            id: track.id || '',
            audio: String(track.audio || ''),
            name: String(track.name || ''),
            artist_name: String(track.artist_name || ''),
            ...(track.source === 'file' ? { source: 'file', fileKey: track.fileKey || '' } : {})
        })),
        blocks: event.blocks.map(block => ({
                id: String(block.id || ''),
                title: String(block.title || ''),
                time: String(block.time || ''),
                loop: block.loop !== false,
                game: String(block.game || ''),
                tracks: (block.tracks || []).map(track => ({
                    id: track.id || '',
                    audio: String(track.audio || ''),
                    name: String(track.name || ''),
                    artist_name: String(track.artist_name || ''),
                    channelId: track.channelId || '',
                    ...(track.source === 'file' ? { source: 'file', fileKey: track.fileKey || '' } : {}),
                    ...(Number.isFinite(Number(track.cueIn)) ? { cueIn: Math.max(0, Number(track.cueIn)) } : {}),
                    ...(Number.isFinite(Number(track.cueOut)) && Number(track.cueOut) > 0
                        ? { cueOut: Number(track.cueOut) } : {})
                }))
            }))
        }
    };
}

export function parseEventBackup(input) {
    const data = typeof input === 'string' ? JSON.parse(input) : input;
    if (!data || data.schema !== EVENT_BACKUP_SCHEMA || data.version !== EVENT_BACKUP_VERSION) {
        throw new TypeError('Файл не является резервной копией Minimal Events.');
    }
    const event = data.event;
    if (!event || typeof event.title !== 'string' || !Array.isArray(event.blocks)) {
        throw new TypeError('В резервной копии не найдена программа мероприятия.');
    }
    if (event.blocks.length > 300 || event.blocks.some(block => !block || !Array.isArray(block.tracks) || block.tracks.length > 1000)) {
        throw new TypeError('Резервная копия содержит слишком много блоков или треков.');
    }
    return makeEventBackup(event).event;
}

export function pushAutoBackup(storage, uid, event, now = Date.now()) {
    const key = `minimal-events:auto-backup:${uid}:${event.id}`;
    let history = [];
    try { history = JSON.parse(storage.getItem(key) || '[]'); } catch { history = []; }
    if (!Array.isArray(history)) history = [];
    history.unshift(makeEventBackup(event, now));
    history = history.slice(0, MAX_AUTO_BACKUPS);
    try {
        storage.setItem(key, JSON.stringify(history));
        return history.length;
    } catch {
        return 0;
    }
}

export function latestAutoBackup(storage, uid, eventId) {
    try {
        const history = JSON.parse(storage.getItem(`minimal-events:auto-backup:${uid}:${eventId}`) || '[]');
        return Array.isArray(history) ? history[0] || null : null;
    } catch {
        return null;
    }
}
