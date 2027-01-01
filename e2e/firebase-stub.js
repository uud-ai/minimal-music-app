const FIREBASE_VERSION_URL = 'https://www.gstatic.com/firebasejs/10.8.0/';
const FIRESTORE_KEY = 'minimal-events:e2e-firestore';
const TEST_EVENT_ID = 'e2e-event';
const OFFLINE_FILE_URL = 'https://minimal-music-files.uudnik.workers.dev/files/e2e-offline-track';
const SILENT_TRACK_URL = makeSilentWaveUrl();

export async function installFirebaseStub(context, { enabled = true } = {}) {
    let active = enabled;
    await context.route(`${FIREBASE_VERSION_URL}**`, async (route) => {
        if (!active) {
            await route.abort('internetdisconnected');
            return;
        }

        const url = route.request().url();
        const body = url.endsWith('/firebase-app.js')
            ? appModule
            : url.endsWith('/firebase-auth.js')
                ? authModule
                : url.endsWith('/firebase-firestore.js')
                    ? firestoreModule
                    : null;

        if (!body) {
            await route.fulfill({ status: 404, body: 'Unknown Firebase test module' });
            return;
        }

        await route.fulfill({
            status: 200,
            contentType: 'text/javascript',
            headers: { 'access-control-allow-origin': '*' },
            body
        });
    });

    return { setEnabled(value) { active = Boolean(value); } };
}

export async function seedEventDatabase(page, { pendingRequest = false } = {}) {
    const request = {
        id: 'guest-request-1',
        eventId: TEST_EVENT_ID,
        ownerUid: 'e2e-user',
        guestUid: 'e2e-guest',
        guestName: 'Гость E2E',
        name: 'Проверочный заказ',
        artist_name: 'Тестовый артист',
        videoId: 'e2e-video',
        createdAt: 1,
        status: 'new'
    };
    const database = {
        events: {
            [TEST_EVENT_ID]: {
                id: TEST_EVENT_ID,
                uid: 'e2e-user',
                title: 'E2E мероприятие',
                type: 'other',
                date: '2027-01-01',
                emergencyTracks: [],
                blocks: [{
                    id: 'e2e-block',
                    title: 'Проверочный блок',
                    time: '',
                    loop: true,
                    game: '',
                    tracks: [{
                        id: 'e2e-track',
                        source: 'file',
                        audio: SILENT_TRACK_URL,
                        name: 'Тестовый аудиофайл',
                        artist_name: 'Тестовый артист'
                    }]
                }]
            }
        },
        public_events: {
            [TEST_EVENT_ID]: {
                ownerUid: 'e2e-user',
                title: 'E2E мероприятие',
                requestsOpen: true,
                updatedAt: 1
            }
        },
        requests: pendingRequest ? { [request.id]: request } : {}
    };

    await page.addInitScript(({ key, value }) => {
        localStorage.setItem(key, JSON.stringify(value));
    }, { key: FIRESTORE_KEY, value: database });
}

export async function seedOfflineEventCache(page) {
    const event = {
        id: TEST_EVENT_ID,
        uid: 'e2e-user',
        title: 'E2E мероприятие',
        type: 'other',
        date: '2027-01-01',
        emergencyTracks: [],
        blocks: [{
            id: 'e2e-block',
            title: 'Проверочный блок',
            time: '',
            loop: true,
            game: '',
            tracks: [
                {
                    id: 'e2e-track',
                    source: 'file',
                    audio: OFFLINE_FILE_URL,
                    name: 'Локальный аудиофайл',
                    artist_name: 'Тестовый артист'
                },
                {
                    id: 'youtube-track',
                    source: 'youtube',
                    audio: 'youtube-video-id',
                    name: 'Трек только в сети',
                    artist_name: 'Тестовый артист'
                }
            ]
        }]
    };
    await page.addInitScript((value) => {
        localStorage.setItem('offline-events', JSON.stringify(value));
    }, { [TEST_EVENT_ID]: event });
}

export async function cacheOfflineAudio(page) {
    await page.evaluate(async ({ url, waveUrl }) => {
        const response = await fetch(waveUrl);
        const audio = await response.blob();
        const cache = await caches.open('music-files');
        await cache.put(url, new Response(audio, {
            headers: { 'content-type': 'audio/wav' }
        }));
    }, { url: OFFLINE_FILE_URL, waveUrl: SILENT_TRACK_URL });
}

export async function readEventDatabase(page) {
    return page.evaluate((key) => JSON.parse(localStorage.getItem(key) || '{}'), FIRESTORE_KEY);
}

export async function mockYoutubeSearch(context) {
    await context.route('https://www.googleapis.com/youtube/v3/search**', (route) =>
        route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
                items: [{
                    id: { videoId: 'e2eVideo123' },
                    snippet: {
                        title: 'Песня для проверки',
                        channelTitle: 'Тестовый артист',
                        channelId: 'e2e-channel'
                    }
                }]
            })
        }));
}

export async function mockYoutubePlayer(context, { errorCode = null } = {}) {
    await context.route('https://www.youtube.com/iframe_api', (route) =>
        route.fulfill({
            status: 200,
            contentType: 'application/javascript',
            body: `
                window.__youtubeLoadCalls = [];
                window.YT = {
                    PlayerState: { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 },
                    Player: function (_element, options) {
                        this.state = -1;
                        this.volume = 100;
                        this.muted = false;
                        this.loadVideoById = (video) => {
                            window.__youtubeLoadCalls.push({ video, origin: options.playerVars.origin });
                            if (${errorCode === null ? 'true' : 'false'}) {
                                this.state = 1;
                                options.events.onStateChange({ data: 1, target: this });
                            } else {
                                options.events.onError({ data: ${Number(errorCode) || 0} });
                            }
                        };
                        this.getPlayerState = () => this.state;
                        this.getCurrentTime = () => 1;
                        this.getDuration = () => 180;
                        this.isMuted = () => this.muted;
                        this.mute = () => { this.muted = true; };
                        this.unMute = () => { this.muted = false; };
                        this.setVolume = (volume) => { this.volume = volume; };
                        this.getVolume = () => this.volume;
                        this.pauseVideo = () => { this.state = 2; };
                        this.playVideo = () => { this.state = 1; };
                        this.stopVideo = () => { this.state = 0; };
                        this.seekTo = () => {};
                        this.getIframe = () => document.querySelector('#yt-player iframe');
                        queueMicrotask(() => options.events.onReady({ target: this }));
                    }
                };
                window.onYouTubeIframeAPIReady?.();
            `
        }));
}

function makeSilentWaveUrl() {
    const sampleRate = 8_000;
    const seconds = 12;
    const dataSize = sampleRate * seconds * 2;
    const wav = Buffer.alloc(44 + dataSize);
    wav.write('RIFF', 0);
    wav.writeUInt32LE(36 + dataSize, 4);
    wav.write('WAVE', 8);
    wav.write('fmt ', 12);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(sampleRate, 24);
    wav.writeUInt32LE(sampleRate * 2, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(dataSize, 40);
    return `data:audio/wav;base64,${wav.toString('base64')}`;
}

const appModule = `
export function initializeApp() { return {}; }
`;

const authModule = `
const user = { uid: 'e2e-user', isAnonymous: true, displayName: null, email: null };
export function getAuth() { return { currentUser: null, languageCode: 'ru' }; }
export function onAuthStateChanged(auth, callback) {
  auth.currentUser = user;
  queueMicrotask(() => callback(user));
  return () => {};
}
export async function signInAnonymously(auth) { auth.currentUser = user; return { user }; }
export function connectAuthEmulator() {}
export async function signOut(auth) { auth.currentUser = null; }
export class GoogleAuthProvider {}
export const EmailAuthProvider = { credential: (...args) => ({ args }) };
export async function linkWithPopup() { return { user }; }
export async function signInWithPopup() { return { user }; }
export async function signInWithCredential() { return { user }; }
export async function linkWithCredential() { return { user }; }
export async function signInWithEmailAndPassword() { return { user }; }
export async function sendPasswordResetEmail() {}
`;

const firestoreModule = `
const KEY = '${FIRESTORE_KEY}';
const listeners = new Set();
const clone = (value) => value == null ? value : JSON.parse(JSON.stringify(value));
const read = () => {
  try { return JSON.parse(localStorage.getItem(KEY) || '{}'); } catch { return {}; }
};
const snapshot = (ref) => {
  const db = read();
  if (ref.kind === 'doc') {
    const value = db[ref.collection]?.[ref.id];
    return { id: ref.id, exists: () => value !== undefined, data: () => clone(value) };
  }
  const collectionName = ref.kind === 'query' ? ref.ref.name : ref.name;
  const constraints = ref.kind === 'query' ? ref.constraints : [];
  const docs = Object.entries(db[collectionName] || {})
    .filter(([, value]) => constraints.every(({ field, op, value: expected }) =>
      op !== '==' || value[field] === expected))
    .map(([id, value]) => ({ id, data: () => clone(value) }));
  return {
    docs,
    metadata: { fromCache: false },
    forEach(callback) { docs.forEach(callback); }
  };
};
const notify = () => {
  for (const listener of listeners) listener.callback(snapshot(listener.ref));
};
const write = (db) => {
  localStorage.setItem(KEY, JSON.stringify(db));
  notify();
};
window.addEventListener('storage', (event) => {
  if (event.key === KEY) notify();
});
export function getFirestore() { return {}; }
export function collection(_db, name) { return { kind: 'collection', name }; }
export function doc(_db, collectionName, id) { return { kind: 'doc', collection: collectionName, id }; }
export function where(field, op, value) { return { field, op, value }; }
export function query(ref, ...constraints) { return { kind: 'query', ref, constraints }; }
export async function getDocs(ref) { return snapshot(ref); }
export async function getDoc(ref) { return snapshot(ref); }
export async function addDoc(ref, value) {
  const db = read();
  const id = 'e2e-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  db[ref.name] ||= {};
  db[ref.name][id] = clone(value);
  write(db);
  return { id };
}
export async function updateDoc(ref, value) {
  const db = read();
  if (!db[ref.collection]?.[ref.id]) throw new Error('Missing test document');
  db[ref.collection][ref.id] = { ...db[ref.collection][ref.id], ...clone(value) };
  write(db);
}
export async function setDoc(ref, value, options = {}) {
  const db = read();
  db[ref.collection] ||= {};
  db[ref.collection][ref.id] = options.merge
    ? { ...db[ref.collection][ref.id], ...clone(value) }
    : clone(value);
  write(db);
}
export async function deleteDoc(ref) {
  const db = read();
  delete db[ref.collection]?.[ref.id];
  write(db);
}
export function onSnapshot(ref, callback) {
  const listener = { ref, callback };
  listeners.add(listener);
  queueMicrotask(() => callback(snapshot(ref)));
  return () => listeners.delete(listener);
}
`;
