export const EVENT_BACKUP_SCHEMA = 'minimal-events/event-backup';
export const EVENT_BACKUP_VERSION = 1;
const MAX_AUTO_BACKUPS = 5;
const MAX_BACKUP_TEXT_LENGTH = 5 * 1024 * 1024;
const MAX_TOTAL_TRACKS = 10_000;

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
    if (typeof input === 'string' && input.length > MAX_BACKUP_TEXT_LENGTH) {
        throw new TypeError('Резервная копия слишком большая (максимум 5 МБ).');
    }
    const data = typeof input === 'string' ? JSON.parse(input) : input;
    if (!data || data.schema !== EVENT_BACKUP_SCHEMA || data.version !== EVENT_BACKUP_VERSION) {
        throw new TypeError('Файл не является резервной копией Minimal Events.');
    }
    const event = data.event;
    if (!event || typeof event.title !== 'string' || !event.title.trim() || event.title.length > 200 ||
        !Array.isArray(event.blocks)) {
        throw new TypeError('В резервной копии не найдена программа мероприятия.');
    }
    if (event.blocks.length > 300 ||
        event.blocks.some(block => !block || typeof block.title !== 'string' ||
            block.title.length > 200 || !Array.isArray(block.tracks) ||
            block.tracks.length > 1000 || block.tracks.some(track => !track || typeof track !== 'object'))) {
        throw new TypeError('Резервная копия содержит слишком много блоков или треков.');
    }
    const tracks = event.blocks.flatMap(block => block.tracks);
    if (tracks.length > MAX_TOTAL_TRACKS ||
        tracks.some(track => typeof track.audio !== 'string' || track.audio.length > 4096 ||
            typeof track.name !== 'string' || track.name.length > 200 ||
            typeof (track.artist_name || '') !== 'string' || (track.artist_name || '').length > 100)) {
        throw new TypeError('Резервная копия содержит некорректные данные треков.');
    }
    if (event.emergencyTracks !== undefined &&
        (!Array.isArray(event.emergencyTracks) || event.emergencyTracks.length > 1000)) {
        throw new TypeError('Резервная копия содержит некорректный аварийный плейлист.');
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
