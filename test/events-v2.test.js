import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEventBackup, parseEventBackup, pushAutoBackup, latestAutoBackup } from '../src/events/backup.js';
import { buildReadiness } from '../src/offline/readiness.js';
import { makePlaybackRecovery, readPlaybackRecovery, writePlaybackRecovery } from '../src/player/recovery.js';
import { parseM3U, resolveM3UEntries } from '../src/player/m3u.js';
import { CatalogRegistry } from '../src/providers/catalog-contract.js';
import { clampVolume, crossfadeLevels, effectiveVolume } from '../src/audio/volume.js';
import { Soundboard } from '../src/audio/soundboard.js';

test('экспорт и импорт сценария сохраняют треки и точки воспроизведения', () => {
    const source = {
        id: 'old-id', title: 'Праздник', type: 'wedding', date: '2027-01-01',
        blocks: [{ id: 'b1', title: 'Танцы', loop: true, tracks: [
            { audio: 'yt1', name: 'Песня', artist_name: 'Исполнитель', cueIn: 12, cueOut: 45 },
            { audio: 'file-url', name: 'Файл', source: 'file', fileKey: 'key-1' }
        ] }]
    };
    const backup = makeEventBackup(source, 123);
    assert.equal(backup.schema, 'minimal-events/event-backup');
    const restored = parseEventBackup(JSON.stringify(backup));
    assert.equal(restored.title, source.title);
    assert.equal(restored.blocks[0].tracks[0].cueIn, 12);
    assert.equal(restored.blocks[0].tracks[1].fileKey, 'key-1');
    assert.throws(() => parseEventBackup({ schema: 'wrong', version: 1 }), /резервной копией/);
    assert.throws(() => parseEventBackup(' '.repeat(5 * 1024 * 1024 + 1)), /слишком большая/);
    assert.throws(() => parseEventBackup({
        ...backup,
        event: { ...backup.event, blocks: [{ ...backup.event.blocks[0], tracks: [{ audio: 5 }] }] }
    }), /некорректные данные треков/);
});

test('локальные автокопии хранят пять последних и восстанавливают последнюю', () => {
    const data = new Map();
    const storage = { getItem: key => data.get(key) || null, setItem: (key, value) => data.set(key, value) };
    for (let i = 0; i < 7; i++) pushAutoBackup(storage, 'user', { id: 'event', title: `Вечер ${i}`, blocks: [] }, i);
    const backup = latestAutoBackup(storage, 'user', 'event');
    assert.equal(backup.event.title, 'Вечер 6');
    assert.equal(JSON.parse(data.get('minimal-events:auto-backup:user:event')).length, 5);
});

test('проверка офлайна не считает сценарий готовым при треках YouTube или пропущенных файлах', () => {
    const file = { source: 'file', audio: '/cached.mp3' };
    const yt = { source: 'youtube', audio: 'video-id' };
    const partial = buildReadiness({
        fileTracks: [file, { source: 'file', audio: '/missing.mp3' }],
        cachedUrls: new Set(['/cached.mp3']),
        blocks: [{ tracks: [file, yt], game: 'bingo' }]
    });
    assert.equal(partial.readyOffline, false);
    assert.equal(partial.filesReady.length, 1);
    assert.equal(partial.missingFiles.length, 1);
    assert.equal(partial.youtubeTracks.length, 1);
    assert.equal(partial.gameBlocks.length, 1);
    assert.equal(buildReadiness({
        fileTracks: [file], cachedUrls: new Set([file.audio]), blocks: [{ tracks: [file] }],
        scenarioSaved: true, backupExists: true, soundTestAt: Date.now()
    }).readyOffline, true);
});

test('громкость ограничена и приглушение составляет 28 процентов', () => {
    assert.equal(clampVolume(-4), 0);
    assert.equal(clampVolume(120), 100);
    assert.equal(effectiveVolume(80, true), 22);
    assert.equal(effectiveVolume('bad'), 100);
    assert.deepEqual(crossfadeLevels(0.5, 80), { outgoing: 0.4, incoming: 0.4 });
    assert.deepEqual(crossfadeLevels(0.5, 80, true), { outgoing: 0.11, incoming: 0.11 });
});

test('soundboard генерирует локальные эффекты и ограничивает повторные срабатывания', () => {
    let time = 1000;
    const starts = [];
    class FakeAudioContext {
        state = 'running';
        currentTime = 0;
        destination = {};
        createOscillator() {
            return { frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() { return this; }, start: at => starts.push(at), stop() {} };
        }
        createGain() {
            return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() { return this; } };
        }
    }
    const soundboard = new Soundboard({ AudioContext: FakeAudioContext, now: () => time });
    assert.equal(soundboard.play('fanfare'), true);
    assert.equal(starts.length, 4);
    assert.equal(soundboard.play('fanfare'), false);
    time += 200;
    assert.equal(soundboard.play('unknown'), false);
    assert.equal(soundboard.play('fanfare'), true);
});

test('точка восстановления сохраняет позицию и отбрасывает устаревшие данные', () => {
    const data = new Map();
    const storage = {
        getItem: key => data.get(key) || null,
        setItem: (key, value) => data.set(key, value)
    };
    const state = makePlaybackRecovery({
        track: { audio: '/track.mp3', source: 'file', name: 'Трек', fileKey: 'key' },
        position: 34.5,
        block: { eventId: 'event', blockId: 'block' },
        timestamp: 1000
    });
    assert.equal(writePlaybackRecovery(storage, state), true);
    assert.equal(readPlaybackRecovery(storage, 2000).position, 34.5);
    assert.equal(readPlaybackRecovery(storage, 8 * 24 * 60 * 60 * 1000), null);
});

test('M3U разрешается по относительным путям, не импортирует URL и сообщает о неоднозначности', () => {
    const entries = parseM3U('#EXTM3U\n#EXTINF:180,Artist - Song\nMusic/song.mp3\nhttps://example.com/song.mp3\nsong.mp3');
    const files = [
        { name: 'song.mp3', webkitRelativePath: 'Music/song.mp3' },
        { name: 'song.mp3', webkitRelativePath: 'Other/song.mp3' }
    ];
    const result = resolveM3UEntries(entries, files);
    assert.equal(result.tracks.length, 1);
    assert.equal(result.tracks[0].name, 'Song');
    assert.equal(result.remote.length, 1);
    assert.equal(result.ambiguous.length, 1);
});

test('каталог требует задекларированных территорий лицензирования', () => {
    const registry = new CatalogRegistry();
    const unregister = registry.register({
        id: 'test', name: 'Test', termsUrl: 'https://example.com/terms',
        licensing: { serviceTerritories: ['US'], publicPerformanceTerritories: ['US'] },
        search() {}, createPlayer() {}
    });
    assert.equal(registry.supportsPublicPerformance('test', 'US'), true);
    assert.equal(registry.supportsPublicPerformance('test', 'GB'), false);
    unregister();
    assert.equal(registry.list().length, 0);
});
