function normalizePath(value) {
    try { value = decodeURIComponent(value); } catch { /* оставляем исходное имя */ }
    return String(value || '').replace(/\\/g, '/').replace(/^\.\/+/, '').toLowerCase();
}

function isRemoteReference(value) {
    return /^(?:https?:|ftp:|file:|data:|blob:)/i.test(value);
}

export function parseM3U(text) {
    const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
    const entries = [];
    let metadata = null;
    for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        if (line.startsWith('#EXTINF:')) {
            const value = line.slice(8);
            const comma = value.indexOf(',');
            const duration = Number((comma < 0 ? value : value.slice(0, comma)).trim());
            const label = comma < 0 ? '' : value.slice(comma + 1).trim();
            const split = label.indexOf(' - ');
            metadata = {
                duration: Number.isFinite(duration) && duration > 0 ? duration : 0,
                name: split > 0 ? label.slice(split + 3).trim() : label,
                artist: split > 0 ? label.slice(0, split).trim() : ''
            };
            continue;
        }
        if (line.startsWith('#')) continue;
        entries.push({ reference: line, remote: isRemoteReference(line), ...(metadata || {}) });
        metadata = null;
    }
    return entries;
}

export function resolveM3UEntries(entries, files) {
    const exact = new Map();
    const basename = new Map();
    for (const file of files) {
        const path = normalizePath(file.webkitRelativePath || file.name);
        const name = normalizePath(file.name);
        exact.set(path, file);
        if (!basename.has(name)) basename.set(name, []);
        basename.get(name).push(file);
    }
    const tracks = [];
    const missing = [];
    const remote = [];
    const ambiguous = [];
    for (const entry of entries) {
        if (entry.remote) {
            remote.push(entry.reference);
            continue;
        }
        const path = normalizePath(entry.reference);
        const exactMatch = exact.get(path);
        const sameName = basename.get(normalizePath(path.split('/').pop())) || [];
        if (!exactMatch && sameName.length > 1) {
            ambiguous.push(entry.reference);
            continue;
        }
        const file = exactMatch || sameName[0];
        if (!file) {
            missing.push(entry.reference);
            continue;
        }
        tracks.push({ file, name: entry.name || file.name.replace(/\.[^.]+$/, ''), artist: entry.artist || '' });
    }
    return { tracks, missing, remote, ambiguous };
}
