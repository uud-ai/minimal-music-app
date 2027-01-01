export function buildReadiness({ fileTracks = [], cachedUrls = new Set(), blocks = [], scenarioSaved = false, backupExists = false, soundSupported = true, soundTestAt = 0 }) {
    const youtubeTracks = blocks.flatMap(block => block.tracks || []).filter(track => track.source !== 'file');
    const gameBlocks = blocks.filter(block => block.game);
    const filesReady = fileTracks.filter(track => cachedUrls.has(track.audio));
    const missingFiles = fileTracks.filter(track => !cachedUrls.has(track.audio));
    const soundTested = Number(soundTestAt) > 0;
    const checks = [
        { id: 'scenario', label: 'Сценарий сохранён на устройстве', ok: scenarioSaved },
        { id: 'files', label: `Аудиофайлы: ${filesReady.length} из ${fileTracks.length}`, ok: missingFiles.length === 0 },
        { id: 'effects', label: 'Звуковые эффекты доступны', ok: soundSupported },
        { id: 'backup', label: 'Автоматическая резервная копия', ok: backupExists },
        { id: 'youtube', label: `${youtubeTracks.length} треков требуют интернет`, ok: youtubeTracks.length === 0 },
        { id: 'games', label: `${gameBlocks.length} игр требуют интернет`, ok: gameBlocks.length === 0 },
        { id: 'sound-test', label: 'Выход звука проверен на этом устройстве', ok: soundTested }
    ];
    const readyOffline = checks.every(check => check.ok);
    return { fileTotal: fileTracks.length, filesReady, missingFiles, youtubeTracks, gameBlocks, checks, readyOffline };
}
