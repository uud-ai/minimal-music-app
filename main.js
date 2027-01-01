import qrcode from 'qrcode-generator';
import { Soundboard, SOUNDBOARD_ITEMS } from './src/audio/soundboard.js';
import { clampVolume, crossfadeLevels, effectiveVolume } from './src/audio/volume.js';
import { buildReadiness } from './src/offline/readiness.js';
import { latestAutoBackup, makeEventBackup, parseEventBackup, pushAutoBackup } from './src/events/backup.js';
import { attachHostHotkeys } from './src/host/hotkeys.js';
import { makePlaybackRecovery, readPlaybackRecovery, writePlaybackRecovery, clearPlaybackRecovery } from './src/player/recovery.js';
import { parseM3U, resolveM3UEntries } from './src/player/m3u.js';

// --- 1. РЕГИСТРАЦИЯ SERVICE WORKER (ДЛЯ PWA) ---
if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('sw.js')
            .then(reg => console.log('Service Worker зарегистрирован!', reg))
            .catch(err => console.log('Ошибка SW:', err));
    });
}

// --- 2. КОНФИГУРАЦИЯ FIREBASE И YOUTUBE ---
const firebaseConfig = {
    apiKey: "AIzaSyDCYcwNHXw0Vv3OJEAPl1qgi03H-Y_qfBU",
    authDomain: "minimal-music-app-e3bd3.firebaseapp.com",
    projectId: "minimal-music-app-e3bd3",
    storageBucket: "minimal-music-app-e3bd3.firebasestorage.app",
    messagingSenderId: "1081743657641",
    appId: "1:1081743657641:web:a5ebfcc79fc50f8b2177b8"
};

// --- 2.1 ЛЕНИВАЯ ЗАГРУЗКА FIREBASE ---
// Firebase SDK (~700КБ) нужен только для «Моя музыка» — не блокируем им
// поиск и воспроизведение, а подгружаем по требованию (и заранее в фоне,
// пока пользователь читает результаты поиска).
let firebasePromise = null;
function loadFirebase() {
    if (!firebasePromise) {
        const pending = (async () => {
            const [
                { initializeApp },
                { getFirestore, collection, addDoc, getDocs, query, where, deleteDoc, doc, updateDoc, setDoc, getDoc, onSnapshot },
                {
                    getAuth, signInAnonymously, onAuthStateChanged, connectAuthEmulator, signOut,
                    GoogleAuthProvider, linkWithPopup, signInWithPopup, signInWithCredential,
                    EmailAuthProvider, linkWithCredential, signInWithEmailAndPassword, sendPasswordResetEmail
                }
            ] = await Promise.all([
                import("https://www.gstatic.com/firebasejs/10.8.0/firebase-app.js"),
                import("https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js"),
                import("https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js")
            ]);

            const app = initializeApp(firebaseConfig);
            const db = getFirestore(app);
            const auth = getAuth(app);
            auth.languageCode = 'ru'; // письма о сбросе пароля и окно Google — по-русски
            // Для проверки входа по почте локально: localStorage.authEmulator = '1'
            // и `npx firebase-tools emulators:start --only auth` — пароли не уходят в сеть
            if (location.hostname === 'localhost' && localStorage.getItem('authEmulator')) {
                connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
            }

            // Данные привязаны к uid: без входа — анонимный uid устройства,
            // после входа через Google или почту — uid аккаунта (общий для всех устройств)
            let currentUser = null;
            const authListeners = [];
            const authReady = new Promise((resolve) => {
                onAuthStateChanged(auth, (user) => {
                    if (user) {
                        currentUser = user;
                        resolve(user);
                        authListeners.forEach(fn => fn(user));
                    } else {
                        // Ни аккаунта, ни анонимной сессии — первый запуск или после «Выйти».
                        // Анонимно входим только здесь, иначе выбили бы человека из аккаунта
                        signInAnonymously(auth).catch((error) => {
                            console.error("Ошибка анонимного входа:", error);
                        });
                    }
                });
            });

            return {
                db, collection, addDoc, getDocs, query, where, deleteDoc, doc, updateDoc, setDoc, getDoc, onSnapshot,
                auth, signOut, GoogleAuthProvider, linkWithPopup, signInWithPopup, signInWithCredential,
                EmailAuthProvider, linkWithCredential, signInWithEmailAndPassword, sendPasswordResetEmail,
                authReady,
                getCurrentUser: () => auth.currentUser || currentUser,
                // Возвращает функцию отписки
                onAuthChange: (fn) => {
                    authListeners.push(fn);
                    return () => {
                        const i = authListeners.indexOf(fn);
                        if (i >= 0) authListeners.splice(i, 1);
                    };
                }
            };
        })();
        // A temporary network error must not poison all future connection retries.
        firebasePromise = pending.catch((error) => {
            firebasePromise = null;
            throw error;
        });
    }
    return firebasePromise;
}

// Ссылка из QR-кода для гостей: ?guest=<id мероприятия> — вместо приложения
// открывается страница заказа песни (раздел 14)
const GUEST_EVENT_ID = new URLSearchParams(location.search).get('guest');
// ?bingo=<id> — карточка музыкального бинго на телефоне гостя (раздел 16)
const BINGO_EVENT_ID = new URLSearchParams(location.search).get('bingo');

// Константы приложения
const YOUTUBE_API_KEY = "AIzaSyBgrlvnKuTsj4HSitEUT3Ae4yJLbNozfd8";
// Свои аудиофайлы лежат в Cloudflare Workers KV, загрузка и отдача — через воркер (worker/index.js)
const FILES_API = "https://minimal-music-files.uudnik.workers.dev";

const searchInput = document.getElementById('search-input');
const trackList = document.getElementById('track-list');
const navSearch = document.getElementById('nav-search');
const navLibrary = document.getElementById('nav-library');
const navEvents = document.getElementById('nav-events');
const searchContainer = document.getElementById('search-container');
const eventsView = document.getElementById('events-view');
const pickBanner = document.getElementById('pick-banner');

const loadMoreBtn = document.getElementById('load-more-btn');

const audioWrapper = document.getElementById('audio-wrapper');
let filePlayer = document.getElementById('file-player');
let spareFilePlayer = document.getElementById('file-player-spare');
let fileCrossfadeTimer = null;
let fadeTransitionTriggered = false;
let masterVolume = 80;
try { masterVolume = clampVolume(localStorage.getItem('minimal-events:volume') ?? 80); } catch { /* приватный режим */ }
let ducked = false;
const uploadBar = document.getElementById('upload-bar');
const libraryHead = document.getElementById('library-head');
const npTitle = document.getElementById('np-title');
const npArtist = document.getElementById('np-artist');
const npPlayPause = document.getElementById('np-playpause');
const npLike = document.getElementById('np-like');
const npSeek = document.getElementById('np-seek');
const npCurrent = document.getElementById('np-current');
const npDuration = document.getElementById('np-duration');
const npCover = document.getElementById('np-cover');
const fullPlayer = document.getElementById('full-player');
const fpBg = document.getElementById('fp-bg');
const fpCover = document.getElementById('fp-cover');
const fpTitle = document.getElementById('fp-title');
const fpArtist = document.getElementById('fp-artist');
const fpSeek = document.getElementById('fp-seek');
const fpCurrent = document.getElementById('fp-current');
const fpDuration = document.getElementById('fp-duration');
const fpPlayPause = document.getElementById('fp-playpause');
const fpLike = document.getElementById('fp-like');
const desktopTrackTitle = document.getElementById('desktop-track-title');
const desktopTrackArtist = document.getElementById('desktop-track-artist');
const desktopPlayPause = document.getElementById('desktop-playpause');
const desktopSeek = document.getElementById('desktop-seek');
const desktopCurrent = document.getElementById('desktop-current-time');
const desktopDuration = document.getElementById('desktop-duration');
let nowPlayingTrack = null; // трек, который сейчас в плеере (для большого экрана)

// --- 2.2 ИКОНКИ ---
// Линейные SVG-иконки вместо эмодзи: эмодзи на каждом телефоне рисуются по-своему
// (▶️ — оранжевым квадратом) и не красятся в цвета темы. currentColor — цвет кнопки
const svg = (body, filled = false) =>
    `<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false" fill="${filled ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
const ICONS = {
    play: svg('<path d="M8 5.5v13a.6.6 0 0 0 .9.5l10.2-6.5a.6.6 0 0 0 0-1L8.9 5a.6.6 0 0 0-.9.5z"/>', true),
    pause: svg('<rect x="6.5" y="5" width="3.6" height="14" rx="1"/><rect x="13.9" y="5" width="3.6" height="14" rx="1"/>', true),
    heart: svg('<path d="M12 20s-7.5-4.6-7.5-10.1A4.4 4.4 0 0 1 12 7a4.4 4.4 0 0 1 7.5 2.9C19.5 15.4 12 20 12 20z"/>'),
    heartFilled: svg('<path d="M12 20s-7.5-4.6-7.5-10.1A4.4 4.4 0 0 1 12 7a4.4 4.4 0 0 1 7.5 2.9C19.5 15.4 12 20 12 20z"/>', true),
    trash: svg('<path d="M4.5 7h15M9.5 7V5.2c0-.7.5-1.2 1.2-1.2h2.6c.7 0 1.2.5 1.2 1.2V7M6.5 7l.8 11.6c.1.8.7 1.4 1.5 1.4h6.4c.8 0 1.4-.6 1.5-1.4L17.5 7M10.3 11v5M13.7 11v5"/>'),
    busy: svg('<path d="M12 4a8 8 0 1 0 8 8" class="spin"/>'),
    error: svg('<circle cx="12" cy="12" r="8"/><path d="M12 8v4.5M12 16h.01"/>'),
    note: svg('<path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/>'),
    plus: svg('<path d="M12 5v14M5 12h14"/>'),
    check: svg('<path d="m5 12.5 4.5 4.5L19 7.5"/>'),
    close: svg('<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>'),
    arrowUp: svg('<path d="M12 19V5M6.5 10.5 12 5l5.5 5.5"/>'),
    arrowDown: svg('<path d="M12 5v14M6.5 13.5 12 19l5.5-5.5"/>'),
    arrowLeft: svg('<path d="M19 12H5M10.5 6.5 5 12l5.5 5.5"/>'),
    download: svg('<path d="M12 4v11M7 10.5l5 5 5-5M5 19.5h14"/>'),
    copy: svg('<rect x="8.5" y="8.5" width="11.5" height="11.5" rx="2"/><path d="M15.5 8.5V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7.5a2 2 0 0 0 2 2h2.5"/>'),
    stage: svg('<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M12 16v4M8 20h8"/><path d="M10.5 7.8v4.4l3.6-2.2z" fill="currentColor"/>'),
    printer: svg('<path d="M7 9V4h10v5"/><rect x="4" y="9" width="16" height="7" rx="2"/><rect x="7" y="13.5" width="10" height="6.5" rx="1"/>'),
    phone: svg('<rect x="7" y="3" width="10" height="18" rx="2.5"/><path d="M11 18h2"/>'),
    qr: svg('<rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><path d="M14 14h2v2h-2zM18 18h2v2h-2zM14 18v2M18 14h2"/>'),
    loop: svg('<path d="M17 3l3 3-3 3M4 11.5V10a4 4 0 0 1 4-4h12M7 21l-3-3 3-3M20 12.5V14a4 4 0 0 1-4 4H4"/>'),
    signal: svg('<path d="M4 10v4h3l7 4V6l-7 4H4zM17.5 9a4 4 0 0 1 0 6"/>'),
    silence: svg('<path d="M4 10v4h3l6 4V6l-6 4H4zM16.5 9.5l5 5M21.5 9.5l-5 5"/>'),
    freeze: svg('<path d="M12 3v18M4.2 7.5l15.6 9M4.2 16.5l15.6-9M9.5 4.5 12 7l2.5-2.5M9.5 19.5 12 17l2.5 2.5"/>'),
    quiz: svg('<circle cx="12" cy="12" r="8.5"/><path d="M9.7 9.4a2.4 2.4 0 1 1 3.2 2.3c-.6.3-.9.8-.9 1.4v.5M12 16.6h.01"/>'),
    bingo: svg('<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M9.3 4v16M14.7 4v16M4 9.3h16M4 14.7h16"/>'),
    eye: svg('<path d="M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/>'),
    skip: svg('<path d="M6 5.5v13l9.5-6.5z" fill="currentColor"/><path d="M18.5 5.5v13"/>'),
    stop: svg('<rect x="6" y="6" width="12" height="12" rx="2"/>', true),
    folder: svg('<path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>'),
    clock: svg('<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>'),
    star: svg('<path d="M12 3.5l2.4 5.2 5.6.6-4.2 3.8 1.2 5.5L12 15.8l-5 2.8 1.2-5.5L4 9.3l5.6-.6z"/>'),
    briefcase: svg('<rect x="3.5" y="7.5" width="17" height="12" rx="2"/><path d="M9 7.5V6a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v1.5M3.5 13h17"/>'),
    balloon: svg('<path d="M12 15c-3.3 0-6-3-6-6.5S8.7 2.5 12 2.5s6 2.6 6 6-2.7 6.5-6 6.5zM10.8 15l-.6 1.6h3.6l-.6-1.6M12 16.6c0 2.2-1.8 2.6-1 4.9"/>'),
    mic: svg('<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M6 11a6 6 0 0 0 12 0M12 17v4M9 21h6"/>'),
    medal: svg('<circle cx="12" cy="15" r="5"/><path d="M8.5 3.5 12 10l3.5-6.5"/><path d="M12 12.6l.8 1.5 1.6.2-1.2 1.1.3 1.6-1.5-.8-1.5.8.3-1.6-1.2-1.1 1.6-.2z" fill="currentColor" stroke="none"/>'),
    rings: svg('<circle cx="9" cy="14.5" r="5"/><circle cx="15" cy="14.5" r="5"/><path d="M10.5 4.5h3L15 6.8l-3 2.2-3-2.2z"/>'),
    shuffle: svg('<path d="M16.5 4.5 20 8l-3.5 3.5M4 8h3.2c2 0 3.2 1 4.3 2.7l1 1.6c1.1 1.7 2.3 2.7 4.3 2.7H20M16.5 12.5 20 16l-3.5 3.5M4 16h3.2c1.4 0 2.4-.5 3.2-1.4M13.6 9.4c.8-.9 1.8-1.4 3.2-1.4"/>'),
    chevron: svg('<path d="m6 9.5 6 6 6-6"/>'),
    calendar: svg('<rect x="4" y="5.5" width="16" height="14.5" rx="2.5"/><path d="M4 10h16M8.5 3.5v4M15.5 3.5v4"/>')
};

// Иконка как DOM-узел — для el(): el('button', {}, ico('copy'), 'Копия')
function ico(name, cls = 'ic') {
    const t = document.createElement('template');
    t.innerHTML = ICONS[name];
    const node = t.content.firstChild;
    node.classList.add('ic');
    if (cls !== 'ic') node.classList.add(cls);
    return node;
}

// Кнопка с иконкой и подписью: подпись можно менять, не теряя иконку
function setIconLabel(btn, name, text) {
    btn.replaceChildren(ico(name), document.createTextNode(text));
}

// ♡ / ❤️ / корзина / ожидание / ошибка — состояние в data-state, а не в тексте кнопки
const LIKE_STATES = {
    like: { icon: 'heart', label: 'Добавить в «Моя музыка»' },
    liked: { icon: 'heartFilled', label: 'В «Моей музыке»' },
    busy: { icon: 'busy', label: 'Сохраняем…' },
    error: { icon: 'error', label: 'Не удалось сохранить — нажмите ещё раз' },
    trash: { icon: 'trash', label: 'Убрать из «Моей музыки»' }
};

function setLikeState(btn, state) {
    btn.dataset.state = state;
    btn.innerHTML = ICONS[LIKE_STATES[state].icon];
    btn.setAttribute('aria-label', LIKE_STATES[state].label);
}

function setPlayPauseIcon(playing) {
    for (const btn of [npPlayPause, fpPlayPause, desktopPlayPause]) {
        btn.innerHTML = playing ? ICONS.pause : ICONS.play;
        btn.setAttribute('aria-label', playing ? 'Пауза' : 'Играть');
    }
}

// Обложка: у видео YouTube — кадр-превью по ID, у своего файла — нота на подложке
function coverUrl(track, size = 'mqdefault') {
    if (!track || track.source === 'file' || !track.audio) return '';
    return `https://i.ytimg.com/vi/${encodeURIComponent(track.audio)}/${size}.jpg`;
}

function coverNode(track) {
    const box = document.createElement('div');
    box.className = 'cover';
    fillCover(box, track, { lazy: true });
    return box;
}

function fillCover(box, track, { lazy = false } = {}) {
    box.replaceChildren();
    delete box.dataset.cover;
    if (track && track.source === 'file') {
        box.innerHTML = ICONS.note;
        showFileCover(box, track, { lazy });
        return;
    }
    const url = coverUrl(track);
    if (url) {
        const img = document.createElement('img');
        img.src = url;
        img.alt = '';
        img.loading = 'lazy';
        img.decoding = 'async';
        img.addEventListener('error', () => img.replaceWith(ico('note', 'cover-note'))); // эквалайзер не трогаем
        box.append(img);
    } else {
        box.innerHTML = ICONS.note;
    }
}

setPlayPauseIcon(false);
setLikeState(npLike, 'like');

// --- 2.3 ОБЛОЖКИ СВОИХ ФАЙЛОВ ---
// Во многих MP3 обложка альбома вшита в ID3-тег в начале файла (кадр APIC).
// Читаем только начало файла (Range-запрос), достаём картинку и кладём её в
// Cache Storage — второй раз сеть не нужна. Файлы без обложки запоминаем, чтобы
// не скачивать их начало снова. Другие форматы (M4A, FLAC) пока не разбираем.
const COVERS_CACHE = 'music-covers';
const NO_COVER_KEY = 'files-without-cover';
const ID3_FIRST_CHUNK = 256 * 1024;      // обычно тег с обложкой целиком помещается сюда
const ID3_MAX_TAG = 4 * 1024 * 1024;     // тег больше — обложку не ищем
const fileCoverMemo = new Map();         // ссылка на файл → Promise<objectURL | null>

function readNoCover() {
    try { return JSON.parse(localStorage.getItem(NO_COVER_KEY)) || []; } catch { return []; }
}

function rememberNoCover(url) {
    const list = readNoCover();
    if (list.includes(url)) return;
    try { localStorage.setItem(NO_COVER_KEY, JSON.stringify([...list, url].slice(-300))); } catch { /* не критично */ }
}

// Обложка своего файла как objectURL или null — один раз на файл за сеанс
function fileCover(track) {
    if (!track || track.source !== 'file' || !track.audio) return Promise.resolve(null);
    const url = track.audio;
    if (!fileCoverMemo.has(url)) fileCoverMemo.set(url, loadFileCover(url).catch((error) => {
        console.warn('Обложка файла недоступна:', error);
        fileCoverMemo.delete(url); // ошибка сети — попробуем в следующий раз
        return null;
    }));
    return fileCoverMemo.get(url);
}

async function loadFileCover(url) {
    if (readNoCover().includes(url)) return null;
    const cacheKey = `${url}?cover=1`;
    const cache = 'caches' in window ? await caches.open(COVERS_CACHE) : null;
    const hit = cache && await cache.match(cacheKey);
    if (hit) return URL.createObjectURL(await hit.blob());

    const blob = await withCoverSlot(() => extractId3Cover(url));
    if (!blob) {
        rememberNoCover(url);
        return null;
    }
    if (cache) cache.put(cacheKey, new Response(blob, { headers: { 'Content-Type': blob.type } })).catch(() => {});
    return URL.createObjectURL(blob);
}

// Не больше двух загрузок обложек одновременно — длинная библиотека не забьёт сеть
let coverSlotsBusy = 0;
const coverSlotQueue = [];
async function withCoverSlot(job) {
    if (coverSlotsBusy >= 2) await new Promise(resolve => coverSlotQueue.push(resolve));
    coverSlotsBusy++;
    try {
        return await job();
    } finally {
        coverSlotsBusy--;
        const next = coverSlotQueue.shift();
        if (next) next();
    }
}

async function fetchBytes(url, start, end) {
    const response = await fetch(url, { headers: { Range: `bytes=${start}-${end}` } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    // Сервер мог не понять Range и отдать файл целиком
    return response.status === 206 ? bytes : bytes.subarray(start, end + 1);
}

const synchsafe = (b, i) => (b[i] << 21) | (b[i + 1] << 14) | (b[i + 2] << 7) | b[i + 3];
const uint32 = (b, i) => ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3];
const ascii = (b, from, to) => String.fromCharCode(...b.subarray(from, to));

// Картинка из тега ID3v2.2–2.4 или null, если тега/обложки нет
async function extractId3Cover(url) {
    let bytes = await fetchBytes(url, 0, ID3_FIRST_CHUNK - 1);
    if (bytes.length < 10 || ascii(bytes, 0, 3) !== 'ID3') return null;
    const version = bytes[3];
    const flags = bytes[5];
    const tagEnd = synchsafe(bytes, 6) + 10;
    if (version < 2 || version > 4 || tagEnd > ID3_MAX_TAG || (flags & 0x80)) return null; // 0x80 — редкая «рассинхронизация»
    if (bytes.length < tagEnd) {
        const rest = await fetchBytes(url, bytes.length, tagEnd - 1);
        const whole = new Uint8Array(bytes.length + rest.length);
        whole.set(bytes);
        whole.set(rest, bytes.length);
        bytes = whole;
    }

    let pos = 10;
    if (version > 2 && (flags & 0x40)) pos += version === 4 ? synchsafe(bytes, 10) : uint32(bytes, 10) + 4;
    const headerSize = version === 2 ? 6 : 10;
    while (pos + headerSize <= Math.min(tagEnd, bytes.length)) {
        if (bytes[pos] === 0) break; // дальше — пустое заполнение тега
        const id = ascii(bytes, pos, pos + (version === 2 ? 3 : 4));
        const size = version === 2 ? (bytes[pos + 3] << 16) | (bytes[pos + 4] << 8) | bytes[pos + 5]
            : version === 4 ? synchsafe(bytes, pos + 4) : uint32(bytes, pos + 4);
        if (size <= 0) break;
        const body = bytes.subarray(pos + headerSize, pos + headerSize + size);
        if (id === 'APIC' || id === 'PIC') {
            const picture = parseId3Picture(body, version);
            if (picture) return picture;
        }
        pos += headerSize + size;
    }
    return null;
}

function parseId3Picture(b, version) {
    const encoding = b[0];
    let p = 1;
    let mime = '';
    if (version === 2) {
        mime = ascii(b, 1, 4).toUpperCase() === 'PNG' ? 'image/png' : 'image/jpeg';
        p = 4;
    } else {
        const end = b.indexOf(0, p);
        if (end < 0 || end - p > 64) return null; // это не MIME-тип — тег повреждён
        mime = ascii(b, p, end).toLowerCase();
        p = end + 1;
    }
    p += 1; // тип картинки (обложка, задняя сторона и т. п.)
    // Подпись картинки: в UTF-16 оканчивается двумя нулями, в остальных — одним
    if (encoding === 1 || encoding === 2) {
        while (p + 1 < b.length && !(b[p] === 0 && b[p + 1] === 0)) p += 2;
        p += 2;
    } else {
        while (p < b.length && b[p] !== 0) p++;
        p += 1;
    }
    const data = b.slice(p);
    if (mime === '-->' || data.length < 64) return null; // вместо картинки — ссылка
    if (data[0] === 0xFF && data[1] === 0xD8) mime = 'image/jpeg';
    else if (data[0] === 0x89 && data[1] === 0x50) mime = 'image/png';
    else if (!mime.startsWith('image/')) mime = 'image/jpeg';
    return new Blob([data], { type: mime });
}

// В длинном списке обложки грузим, только когда карточка появляется на экране
const coverObserver = 'IntersectionObserver' in window ? new IntersectionObserver((entries) => {
    for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        coverObserver.unobserve(entry.target);
        entry.target._loadCover && entry.target._loadCover();
    }
}, { rootMargin: '200px' }) : null;

// Подставляет обложку своего файла в коробку, если она есть (иначе остаётся нота)
function showFileCover(box, track, { lazy = false, onUrl = null } = {}) {
    box.dataset.cover = track.audio;
    const load = () => fileCover(track).then((url) => {
        if (!url || box.dataset.cover !== track.audio) return;
        const img = document.createElement('img');
        img.alt = '';
        img.src = url;
        // Меняем только ноту на картинку: эквалайзер поверх обложки остаётся
        box.querySelectorAll(':scope > svg, :scope > img').forEach(node => node.remove());
        box.prepend(img);
        if (onUrl) onUrl(url);
    });
    if (lazy && coverObserver) {
        box._loadCover = load;
        coverObserver.observe(box);
    } else {
        load();
    }
}

// --- 3. ЗАГРУЗКА YOUTUBE ПЛЕЕРА ---
let ytPlayer;
let currentSource = 'youtube'; // 'youtube' | 'file' — какой плеер сейчас главный
let progressInterval = null;
let isSeeking = false;

// Очередь нон-стоп воспроизведения (заполняется только при проигрывании из «Моя музыка»)
let currentTracks = [];
let currentIsLibrary = false;
let activeQueue = null;
let activeQueueIndex = -1;
let activeQueueIsLibrary = false;
// false — очередь играет один раз и останавливается (блок-«сигнал» в сценарии)
let activeQueueLoop = true;
let currentPlayingIsLibrary = false;

// Последние результаты поиска — чтобы не терять их при переходе на вкладку «Моя музыка» и обратно
let lastSearchTracks = null;
let lastSearchQuery = '';
let nextPageToken = null;

// Асинхронно загружаем скрипт YouTube IFrame API (гостю, заказывающему песню, плеер не нужен)
let youtubePlayerPromise = null;
let youtubeRequestId = 0;
let youtubePlaybackTimer = null;

function ensureYouTubePlayer() {
    if (ytPlayer?.loadVideoById) return Promise.resolve(ytPlayer);
    if (youtubePlayerPromise) return youtubePlayerPromise;
    if (GUEST_EVENT_ID || BINGO_EVENT_ID) {
        return Promise.reject(new Error('Проигрыватель YouTube недоступен на гостевой странице.'));
    }

    youtubePlayerPromise = new Promise((resolve, reject) => {
        let settled = false;
        let playerCreated = false;
        let timeout;
        const finish = (error, player) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            if (error) reject(error);
            else resolve(player);
        };
        const createPlayer = () => {
            if (playerCreated || !window.YT?.Player) return;
            playerCreated = true;
            try {
                ytPlayer = new YT.Player('yt-player', {
                    // Создаём iframe только после первого запуска видео.
                    height: '100%',
                    width: '100%',
                    videoId: '',
                    playerVars: {
                        autoplay: 0,
                        controls: 0,
                        playsinline: 1,
                        enablejsapi: 1,
                        origin: window.location.origin
                    },
                    events: {
                        onReady: event => finish(null, event.target),
                        onStateChange: onPlayerStateChange,
                        onError: onPlayerError
                    }
                });
            } catch (error) {
                finish(error);
            }
        };

        timeout = setTimeout(() => finish(new Error('YouTube не ответил. Проверьте подключение к интернету.')), 15000);
        window.onYouTubeIframeAPIReady = createPlayer;
        if (window.YT?.Player) {
            createPlayer();
            return;
        }
        if (document.querySelector('script[data-youtube-iframe-api]')) return;

        const tag = document.createElement('script');
        tag.dataset.youtubeIframeApi = 'true';
        tag.async = true;
        tag.src = 'https://www.youtube.com/iframe_api';
        tag.onerror = () => finish(new Error('Не удалось загрузить YouTube. Проверьте подключение к интернету.'));
        document.head.append(tag);
    }).catch(error => {
        youtubePlayerPromise = null;
        throw error;
    });

    return youtubePlayerPromise;
}

function onPlayerStateChange(event) {
    if (isFileSource()) return; // сейчас играет свой файл — события YouTube не наши
    if (event.data === YT.PlayerState.PLAYING) {
        // Плеер запускался приглушённым, чтобы обойти блокировку автовоспроизведения
        // со звуком в браузере — как только видео реально заиграло, возвращаем звук
        if (ytPlayer.isMuted && ytPlayer.isMuted()) {
            ytPlayer.unMute();
        }
        onPlaybackPlaying();
    } else if (event.data === YT.PlayerState.PAUSED) {
        onPlaybackPaused();
    } else if (event.data === YT.PlayerState.ENDED) {
        onPlaybackEnded();
    }
}

// Многие официальные треки лейблов (каналы «… - Topic», «Official Audio») запрещено
// встраивать на сторонние сайты — плеер отдаёт ошибку 150/101 и молча стоит
function onPlayerError(event) {
    if (isFileSource()) return;
    const code = Number(event.data);
    console.warn("YouTube не может проиграть трек, код ошибки:", code);
    // 153/5 относятся к плееру/среде в целом, а не к конкретному видео.
    // Не зачеркиваем из-за них весь список результатов поиска.
    onPlaybackError({ code, global: code === 153 || code === 5 });
}

// --- 3.1 СВОИ ФАЙЛЫ: два декодера для плавного сведения соседних треков ---
function bindFilePlayer(audio) {
    audio.addEventListener('play', () => {
        if (audio === filePlayer && isFileSource()) onPlaybackPlaying();
    });
    audio.addEventListener('pause', () => {
        if (audio === filePlayer && isFileSource() && !audio.ended) onPlaybackPaused();
    });
    audio.addEventListener('ended', () => {
        if (audio === filePlayer && isFileSource()) onPlaybackEnded();
    });
    audio.addEventListener('loadedmetadata', () => {
        if (audio !== filePlayer || !isFileSource()) return;
        const track = playingTrack();
        if (track && track.source === 'file' && Number(track.cueIn) > 0) {
            audio.currentTime = Math.min(Number(track.cueIn), Math.max(0, audio.duration - 0.1));
        }
    });
    audio.addEventListener('error', () => {
        if (audio !== filePlayer || !isFileSource() || !audio.getAttribute('src')) return;
        console.warn("Не удалось проиграть файл:", audio.error);
        onPlaybackError();
    });
}
bindFilePlayer(filePlayer);
bindFilePlayer(spareFilePlayer);

function crossfadeToFile(track) {
    if (fileCrossfadeTimer) {
        clearInterval(fileCrossfadeTimer);
        fileCrossfadeTimer = null;
        spareFilePlayer.pause();
    }
    const outgoing = filePlayer;
    const incoming = spareFilePlayer;
    const source = track.audio;
    incoming.pause();
    incoming.src = source;
    incoming.volume = 0;
    incoming.load();
    incoming.addEventListener('loadedmetadata', function cueStart() {
        incoming.removeEventListener('loadedmetadata', cueStart);
        if (track.cueIn > 0) incoming.currentTime = Math.min(Number(track.cueIn), Math.max(0, incoming.duration - 0.1));
    });
    incoming.play().then(() => {
        currentSource = 'file';
        filePlayer = incoming;
        spareFilePlayer = outgoing;
        onPlaybackPlaying();
        if (fileCrossfadeTimer) clearInterval(fileCrossfadeTimer);
        const started = performance.now();
        const duration = 1800;
        fileCrossfadeTimer = setInterval(() => {
            const progress = Math.min(1, (performance.now() - started) / duration);
            const levels = crossfadeLevels(progress, masterVolume, ducked);
            outgoing.volume = levels.outgoing;
            incoming.volume = levels.incoming;
            if (progress >= 1) {
                clearInterval(fileCrossfadeTimer);
                fileCrossfadeTimer = null;
                outgoing.pause();
                outgoing.removeAttribute('src');
                outgoing.load();
                outgoing.volume = 1;
            }
        }, 40);
    }).catch(error => {
        console.warn('Не удалось плавно переключить аудиофайл:', error);
        incoming.pause();
        incoming.removeAttribute('src');
        incoming.load();
        filePlayer = outgoing;
        currentSource = 'file';
        playMusic(track, { crossfade: false });
    });
}

// --- 3.2 ОБЩИЙ ИНТЕРФЕЙС ПЛЕЕРА ---
// Трек играет либо в YouTube-плеере (audio — ID видео), либо в <audio>
// (source: 'file', audio — ссылка на файл в хранилище воркера). Всё остальное приложение
// управляет воспроизведением только через эти функции.
function isFileSource() {
    return currentSource === 'file';
}

function playerIsPlaying() {
    if (isFileSource()) return !filePlayer.paused && !filePlayer.ended;
    return !!(ytPlayer && ytPlayer.getPlayerState && ytPlayer.getPlayerState() === YT.PlayerState.PLAYING);
}

function playerPlay() {
    if (isFileSource()) {
        filePlayer.play().catch(error => console.warn("Не удалось запустить файл:", error));
    } else if (ytPlayer && ytPlayer.playVideo) {
        ytPlayer.playVideo();
    }
}

function playerPause() {
    if (isFileSource()) filePlayer.pause();
    else if (ytPlayer && ytPlayer.pauseVideo) ytPlayer.pauseVideo();
}

function playerTime() {
    if (isFileSource()) return filePlayer.currentTime;
    return ytPlayer && ytPlayer.getCurrentTime ? ytPlayer.getCurrentTime() : 0;
}

function playerDuration() {
    if (isFileSource()) return filePlayer.duration || 0;
    return ytPlayer && ytPlayer.getDuration ? ytPlayer.getDuration() : 0;
}

function playerSeek(seconds) {
    if (isFileSource()) filePlayer.currentTime = seconds;
    else if (ytPlayer && ytPlayer.seekTo) ytPlayer.seekTo(seconds, true);
}

// Громкость 0–100, как у YouTube
function playerGetVolume() {
    if (isFileSource()) return Math.round(filePlayer.volume * 100);
    return ytPlayer && ytPlayer.getVolume ? ytPlayer.getVolume() : 100;
}

function playerSetVolume(volume) {
    masterVolume = clampVolume(volume);
    if (fileCrossfadeTimer) return;
    if (isFileSource()) filePlayer.volume = effectiveVolume(masterVolume, ducked) / 100;
    else if (ytPlayer && ytPlayer.setVolume) ytPlayer.setVolume(effectiveVolume(masterVolume, ducked));
}

function onPlaybackPlaying() {
    clearTimeout(youtubePlaybackTimer);
    youtubePlaybackTimer = null;
    document.getElementById('playback-error')?.classList.add('hidden');
    document.body.classList.add('audio-playing');
    gameOnPlaying();
    setPlayPauseIcon(true);
    startProgressLoop();
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
    updateShowPlayPause();
    savePlaybackRecovery();
}

function onPlaybackPaused() {
    document.body.classList.remove('audio-playing');
    gameOnPaused();
    setPlayPauseIcon(false);
    stopProgressLoop();
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
    updateShowPlayPause();
    savePlaybackRecovery(true);
}

function onPlaybackEnded() {
    document.body.classList.remove('audio-playing');
    stopProgressLoop();
    setSeek(0);
    setTimes(0);

    // Квиз и бинго сами решают, что дальше
    if (gameOnEnded()) {
        updateShowPlayPause();
        return;
    }
    // Нон-стоп: сразу включаем следующий трек из того же списка
    if (!playNext()) {
        setPlayPauseIcon(false);
        renderShowNow('Блок завершён');
    }
    updateShowPlayPause();
}

// Помечаем трек недоступным и без паузы переходим к следующему
function onPlaybackError({ code = null, global = false, message = '' } = {}) {
    clearTimeout(youtubePlaybackTimer);
    youtubePlaybackTimer = null;
    const track = activeQueue && activeQueue[activeQueueIndex];
    if (track && !global) {
        track.unavailable = true;
        track.unavailableError = code;
        const shownIndex = currentTracks.indexOf(track);
        if (shownIndex >= 0) markTrackCardUnavailable(shownIndex);
    }
    if (!global && playNext()) return;

    document.body.classList.remove('audio-playing');
    stopProgressLoop();
    setPlayPauseIcon(false);
    updateShowPlayPause();
    showPlaybackError(track, code, message);
}

function showPlaybackError(track, code, detail = '') {
    const status = document.getElementById('playback-error');
    const messages = {
        2: 'Некорректный ID видео.',
        5: 'Встроенный плеер YouTube не смог запустить видео.',
        100: 'Видео удалено или доступ ограничен.',
        101: 'Автор запретил воспроизведение на сторонних сайтах.',
        150: 'Автор запретил воспроизведение на сторонних сайтах.',
        153: 'YouTube не подтвердил источник воспроизведения (ошибка 153).',
        network: 'Не удалось загрузить плеер YouTube. Проверьте сеть и блокировщики.'
    };
    const explanation = detail || messages[code] ||
        (track?.source === 'file'
            ? 'Не удалось прочитать аудиофайл.'
            : `YouTube вернул ошибку ${code ?? 'воспроизведения'}.`);
    status.replaceChildren(
        el('span', { role: 'status' }, `${explanation} `),
        track?.audio && track.source !== 'file'
            ? el('a', {
                href: `https://www.youtube.com/watch?v=${encodeURIComponent(track.audio)}`,
                target: '_blank',
                rel: 'noopener noreferrer'
            }, 'Открыть на YouTube')
            : document.createTextNode('')
    );
    status.classList.remove('hidden');
}

// Включает следующий проигрываемый трек очереди; false — если такого нет
// (или очередь «один раз» дошла до конца)
function playNext() {
    if (!activeQueue || activeQueue.length === 0) return false;
    for (let step = 1; step <= activeQueue.length; step++) {
        if (!activeQueueLoop && activeQueueIndex + step >= activeQueue.length) return false;
        const nextIndex = (activeQueueIndex + step) % activeQueue.length;
        if (!activeQueue[nextIndex].unavailable) {
            playFromList(nextIndex, activeQueue, activeQueueIsLibrary);
            return true;
        }
    }
    return false;
}

// В «Угадай мелодию» и бинго «следующий» с наушников или из плеера — ход игры, а не просто трек
function nextTrackAction() {
    if (activeGame && activeGame.type === 'quiz') quizNext();
    else if (activeGame && activeGame.type === 'bingo') bingoNext();
    else playNext();
}

function playPrevious() {
    if (!activeQueue || activeQueue.length === 0) return;
    if (playerTime() > 3) {
        playerSeek(0);
        return;
    }
    const prevIndex = (activeQueueIndex - 1 + activeQueue.length) % activeQueue.length;
    playFromList(prevIndex, activeQueue, activeQueueIsLibrary);
}

// --- 3.3 УПРАВЛЕНИЕ С ЭКРАНА БЛОКИРОВКИ / НАУШНИКОВ (Media Session API) ---
function setupMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const safe = (action, handler) => {
        try { ms.setActionHandler(action, handler); } catch { /* действие не поддерживается */ }
    };
    safe('play', playerPlay);
    safe('pause', playerPause);
    safe('seekto', (details) => {
        if (details.seekTime != null) playerSeek(details.seekTime);
    });
    // В «Угадай мелодию» и бинго «следующий» с наушников — ход игры, а не просто трек
    safe('nexttrack', nextTrackAction);
    safe('previoustrack', playPrevious);
}
setupMediaSession();

function updateMediaSession(name, artist, track = null) {
    if (!('mediaSession' in navigator)) return;
    // На экране блокировки — обложка трека, у своих файлов — иконка приложения
    const cover = coverUrl(track, 'hqdefault');
    try {
        navigator.mediaSession.metadata = new MediaMetadata({
            title: name || '',
            artist: artist || '',
            artwork: cover ? [{ src: cover, sizes: '480x360', type: 'image/jpeg' }] : [
                { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
                { src: 'icon-512.png', sizes: '512x512', type: 'image/png' }
            ]
        });
    } catch { /* MediaMetadata недоступен */ }
    // У своего файла обложка из тега приходит позже — дорисовываем, если трек тот же
    if (track && track.source === 'file') {
        fileCover(track).then((url) => {
            if (!url || nowPlayingTrack !== track) return;
            try {
                navigator.mediaSession.metadata = new MediaMetadata({ title: name || '', artist: artist || '', artwork: [{ src: url }] });
            } catch { /* не поддерживается */ }
        });
    }
}

// --- 4. УТИЛИТЫ ---
function formatTime(seconds) {
    if (!isFinite(seconds) || seconds < 0) return '0:00';
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, '0')}`;
}

// Позиция ползунка и закрашенная (латунная) часть дорожки до него
function setSeek(percent) {
    for (const seek of [npSeek, fpSeek, desktopSeek]) {
        seek.value = percent;
        seek.style.setProperty('--p', `${Number(percent) || 0}%`);
    }
}

function setTimes(current, duration = null) {
    npCurrent.textContent = fpCurrent.textContent = formatTime(current);
    desktopCurrent.textContent = formatTime(current);
    if (duration !== null) npDuration.textContent = fpDuration.textContent = formatTime(duration);
    if (duration !== null) desktopDuration.textContent = formatTime(duration);
}

function syncDesktopPlayer() {
    if (!desktopTrackTitle) return;
    if (!nowPlayingTrack) {
        desktopTrackTitle.textContent = 'Пока ничего не играет';
        desktopTrackArtist.textContent = '';
        desktopPlayPause.disabled = true;
        desktopSeek.disabled = true;
        setPlayPauseIcon(false);
        return;
    }
    desktopTrackTitle.textContent = nowPlayingTrack.name || 'Без названия';
    desktopTrackArtist.textContent = nowPlayingTrack.artist_name || (nowPlayingTrack.source === 'file' ? 'Локальный аудиофайл' : 'YouTube');
    desktopPlayPause.disabled = false;
    desktopSeek.disabled = false;
    setPlayPauseIcon(playerIsPlaying());
}
syncDesktopPlayer();

function startProgressLoop() {
    stopProgressLoop();
    progressInterval = setInterval(() => {
        if (isSeeking) return;
        savePlaybackRecovery();
        const duration = playerDuration();
        const current = playerTime();
        const track = playingTrack();
        const naturalEnd = Number(track && track.cueOut) > 0 ? Math.min(duration || Infinity, Number(track.cueOut)) : duration;
        if (current > 0 && naturalEnd > 0 && current >= naturalEnd) {
            onPlaybackEnded();
            return;
        }
        if (currentSource === 'file' && !fadeTransitionTriggered && !activeGame && activeQueueLoop &&
            activeQueue && activeQueueIndex + 1 < activeQueue.length &&
            activeQueue[activeQueueIndex + 1]?.source === 'file' &&
            naturalEnd > current && naturalEnd - current <= 1.8) {
            fadeTransitionTriggered = true;
            playNext();
            return;
        }
        if (duration > 0) setSeek((current / duration) * 100);
        setTimes(current, duration > 0 ? duration : null);
    }, 500);
}

function stopProgressLoop() {
    if (progressInterval) {
        clearInterval(progressInterval);
        progressInterval = null;
    }
}

// --- 5.1 УПРАВЛЕНИЕ ПЛЕЕРОМ (PAUSE / SEEK) ---
npPlayPause.addEventListener('click', () => {
    if (playerIsPlaying()) {
        playerPause();
    } else {
        playerPlay();
    }
});

// «Сердечко» рядом с play/pause — лайк/удаление текущего играющего трека
npLike.addEventListener('click', async () => {
    if (npLike.dataset.state === 'trash') {
        if (await handleDelete(npLike) === false) return; // отказались удалять файл
        // Удалённый трек больше не играет по кругу в очереди «Моей музыки»
        const playing = activeQueue && activeQueue[activeQueueIndex];
        if (playing && currentPlayingIsLibrary) playing.unavailable = true;
        setLikeState(npLike, 'like');
        currentPlayingIsLibrary = false;
        // Удалённый свой файл повторно «лайкнуть» нельзя — прячем кнопку
        if (npLike.dataset.source === 'file') npLike.classList.add('hidden');
        // Карточка удалённого трека не должна оставаться в открытой «Моей музыке»
        if (navLibrary.classList.contains('active')) loadLibrary();
    } else {
        handleLike(npLike);
    }
});

for (const seek of [npSeek, fpSeek, desktopSeek]) {
    seek.addEventListener('input', () => {
        isSeeking = true;
        setSeek(seek.value);
        setTimes((seek.value / 100) * playerDuration());
    });

    seek.addEventListener('change', () => {
        const duration = playerDuration();
        if (duration > 0) playerSeek((seek.value / 100) * duration);
        isSeeking = false;
    });
}

// --- 5. ЛОГИКА НАВИГАЦИИ ---
// Переключает экран: 'search' | 'library' | 'events'
function showView(view) {
    navSearch.classList.toggle('active', view === 'search');
    navLibrary.classList.toggle('active', view === 'library');
    navEvents.classList.toggle('active', view === 'events');
    searchContainer.classList.toggle('hidden', view === 'events');
    trackList.classList.toggle('hidden', view === 'events');
    eventsView.classList.toggle('hidden', view !== 'events');
    uploadBar.classList.toggle('hidden', view !== 'library');
    libraryHead.classList.toggle('hidden', view !== 'library');
    if (view !== 'search') loadMoreBtn.classList.add('hidden');
    renderPickBanner(view);
}

navSearch.addEventListener('click', () => {
    showView('search');
    if (lastSearchTracks) {
        renderSearchResults();
        updateLoadMoreButton();
    } else {
        renderSearchHome();
    }
});

navLibrary.addEventListener('click', async () => {
    showView('library');
    loadLibrary();
});

navEvents.addEventListener('click', () => {
    showView('events');
    if (currentEvent) {
        renderEventDetail();
    } else {
        loadEvents();
    }
});

// --- 6. РАБОТА С YOUTUBE API (ПОИСК) ---
searchInput.addEventListener('keypress', (e) => {
    if (e.key === 'Enter') {
        const queryText = searchInput.value.trim();
        if (queryText) searchMusic(queryText);
    }
});

// Номер последнего запроса к поиску: ответ устаревшего запроса (пользователь уже
// искал другое) не должен перезаписать новые результаты или подмешаться к ним
let searchSeq = 0;

// Канал YouTube, чьи треки сейчас показаны ({ id, title }), или null — обычный поиск
let lastSearchChannel = null;
// Результаты поиска до перехода на канал — «← Назад» возвращает их без нового запроса
let searchBack = null; // { query, tracks, nextPageToken }

async function searchMusic(queryText) {
    rememberSearch(queryText);
    lastSearchChannel = null;
    searchBack = null;
    await runSearch(queryText, null, 'Ищем музыку на YouTube...');
}

// Все треки канала (автора), на имя которого нажали под названием песни
async function openChannel(channelId, channelTitle) {
    if (!channelId) return;
    if (lastSearchChannel && lastSearchChannel.id === channelId && navSearch.classList.contains('active')) return;
    // Запоминаем обычный поиск, чтобы к нему можно было вернуться; если уже смотрим
    // другой канал — «Назад» по-прежнему ведёт к исходному поиску
    if (!lastSearchChannel && lastSearchTracks) {
        searchBack = { query: lastSearchQuery, tracks: lastSearchTracks, nextPageToken };
    }
    lastSearchChannel = { id: channelId, title: channelTitle || 'Канал' };
    window.scrollTo(0, 0);
    await runSearch('', channelId, `Загружаем треки «${lastSearchChannel.title}»...`);
}

// Возврат с канала к результатам поиска, из которого на него перешли
function closeChannel() {
    lastSearchChannel = null;
    const back = searchBack;
    searchBack = null;
    searchSeq++; // незаконченная загрузка канала не должна прийти поверх
    if (back) {
        lastSearchQuery = back.query;
        lastSearchTracks = back.tracks;
        nextPageToken = back.nextPageToken;
        searchInput.value = back.query;
        renderSearchResults();
    } else {
        lastSearchQuery = '';
        lastSearchTracks = null;
        nextPageToken = null;
        renderSearchHome();
    }
    updateLoadMoreButton();
}

async function runSearch(queryText, channelId, loadingText) {
    // Строка поиска видна и в «Моей музыке» — результаты всегда показываем на вкладке
    // «Поиск», иначе ♡ у найденных треков сработал бы как удаление из библиотеки
    if (!navSearch.classList.contains('active')) showView('search');
    const seq = ++searchSeq;
    trackList.replaceChildren(...channelHeader(), el('p', { class: 'status' }, loadingText));
    loadMoreBtn.classList.add('hidden');
    lastSearchQuery = queryText;
    nextPageToken = null;

    const page = await fetchSearchPage({ query: queryText, channelId }, null);
    if (seq !== searchSeq) return;
    if (page === null) return; // ошибка уже отображена внутри fetchSearchPage

    nextPageToken = page.nextPageToken;
    lastSearchTracks = page.tracks;
    if (!navSearch.classList.contains('active')) return; // ушли на другую вкладку
    renderSearchResults();
    updateLoadMoreButton();
}

// Результаты поиска, а над треками канала — шапка с его названием и «← Назад»
function renderSearchResults() {
    renderTracks(lastSearchTracks, false, {
        emptyText: lastSearchChannel ? 'У этого канала не нашлось видео, которые можно включить здесь.' : 'Ничего не нашлось. Попробуйте написать иначе.'
    });
    if (lastSearchChannel) trackList.prepend(...channelHeader());
}

function channelHeader() {
    if (!lastSearchChannel) return [];
    return [el('div', { class: 'channel-header' },
        el('button', { class: 'link-btn', dataset: { action: 'channel-back' } },
            ico('arrowLeft'), searchBack && searchBack.query ? `К поиску «${searchBack.query}»` : 'Назад'),
        el('strong', {}, `Треки канала: ${lastSearchChannel.title}`))];
}

// Догружает следующую страницу результатов поиска и добавляет её к текущему списку
async function loadMoreTracks() {
    if (!nextPageToken || (!lastSearchQuery && !lastSearchChannel)) return;

    const seq = searchSeq;
    loadMoreBtn.disabled = true;
    loadMoreBtn.textContent = 'Загрузка...';

    const page = await fetchSearchPage(
        { query: lastSearchQuery, channelId: lastSearchChannel && lastSearchChannel.id }, nextPageToken);

    loadMoreBtn.disabled = false;
    loadMoreBtn.textContent = 'Ещё';

    if (seq !== searchSeq || page === null) return;
    nextPageToken = page.nextPageToken;
    const moreTracks = page.tracks;

    const previousTracks = lastSearchTracks;
    lastSearchTracks = [...(lastSearchTracks || []), ...moreTracks];
    // Если сейчас играет поиск — догруженные треки тоже попадают в очередь нон-стоп
    if (activeQueue && activeQueue === previousTracks) activeQueue = lastSearchTracks;
    renderSearchResults();
    updateLoadMoreButton();
}

// channelId — только видео этого канала, популярные сверху. Категорию «Музыка» для
// канала не требуем: каверы и нейросетевые песни авторы часто ставят в «Развлечения»
function youtubeSearchUrl(queryText, pageToken = null, channelId = null) {
    let url = `https://www.googleapis.com/youtube/v3/search?part=snippet&maxResults=10&type=video&videoEmbeddable=true&videoSyndicated=true&key=${YOUTUBE_API_KEY}`;
    if (queryText) url += `&q=${encodeURIComponent(queryText)}`;
    url += channelId ? `&channelId=${encodeURIComponent(channelId)}&order=viewCount` : '&videoCategoryId=10';
    if (pageToken) url += `&pageToken=${pageToken}`;
    return url;
}

// Результаты YouTube в формате треков приложения
// search.list отдаёт названия с HTML-сущностями («Rock &amp; Roll», «Don&#39;t») —
// раскодируем, иначе через textContent они видны как есть. <textarea> разбирает
// только сущности: разметка и скрипты в нём не выполняются
const entityDecoder = document.createElement('textarea');
function decodeEntities(text) {
    if (!text || !text.includes('&')) return text || '';
    entityDecoder.innerHTML = text;
    return entityDecoder.value;
}

function youtubeItemsToTracks(items = []) {
    return items.filter(item => item.id && item.id.videoId).map(item => ({
        id: item.id.videoId,
        name: decodeEntities(item.snippet.title),
        artist_name: decodeEntities(item.snippet.channelTitle),
        channelId: item.snippet.channelId || '',
        audio: item.id.videoId // В качестве "аудио" передаем ID видео
    }));
}

// Запрашивает одну страницу результатов у YouTube Data API:
// { tracks, nextPageToken } или null (ошибку показывает сама, если запрос не устарел)
async function fetchSearchPage({ query, channelId = null }, pageToken) {
    const url = youtubeSearchUrl(query, pageToken, channelId);
    const seq = searchSeq;
    const showError = (text) => {
        if (seq === searchSeq && navSearch.classList.contains('active')) {
            // Шапку канала оставляем, чтобы из ошибки можно было вернуться «← Назад»
            trackList.replaceChildren(...channelHeader(), el('p', { class: 'status' }, text));
        }
    };

    try {
        const response = await fetch(url);
        const data = await response.json();

        if (data.error) {
            console.error("Ошибка YouTube API:", data.error.message);
            // 403 quotaExceeded — суточная квота YouTube API кончилась, ключ тут ни при чём
            const quota = (data.error.errors || []).some(e => e.reason === 'quotaExceeded' || e.reason === 'dailyLimitExceeded');
            showError(quota ? 'Лимит поиска YouTube на сегодня исчерпан. Попробуйте завтра.' : 'Ошибка API. Проверьте ключ.');
            return null;
        }

        return { tracks: youtubeItemsToTracks(data.items || []), nextPageToken: data.nextPageToken || null };
    } catch (error) {
        console.error("Ошибка сети:", error);
        showError('Ошибка сети. Проверьте подключение.');
        return null;
    }
}

function updateLoadMoreButton() {
    loadMoreBtn.classList.toggle('hidden', !nextPageToken);
}

loadMoreBtn.addEventListener('click', loadMoreTracks);

// --- 7. ОТРИСОВКА ИНТЕРФЕЙСА ---
// sections — заголовки внутри списка: [{ start, title, action: { label, name } }]
function renderTracks(tracks, isLibrary, { sections = [], emptyText = 'Список пуст' } = {}) {
    // Старые карточки уходят со страницы — перестаём следить за их обложками
    if (coverObserver) coverObserver.disconnect();
    trackList.innerHTML = '';
    currentTracks = tracks || [];
    currentIsLibrary = isLibrary;

    if (!tracks || tracks.length === 0) {
        trackList.replaceChildren(el('p', { class: 'status' }, emptyText));
        return;
    }

    const playingIndex = playingIndexIn(currentTracks);
    tracks.forEach((track, index) => {
        const section = sections.find(sec => sec.start === index);
        if (section) trackList.appendChild(listSection(section));

        const trackCard = document.createElement('div');
        trackCard.className = track.unavailable ? 'track-card unavailable' : 'track-card';
        if (index === playingIndex) trackCard.classList.add('is-playing');

        const info = document.createElement('div');
        info.className = 'track-info';
        const nameEl = document.createElement('strong');
        nameEl.textContent = track.name;
        // Канал YouTube кликабелен — открывает остальные треки этого автора
        const isChannelLink = track.channelId && !(lastSearchChannel && lastSearchChannel.id === track.channelId && !isLibrary);
        const artistEl = document.createElement(isChannelLink ? 'button' : 'span');
        artistEl.textContent = track.artist_name;
        if (isChannelLink) {
            artistEl.className = 'artist-link';
            artistEl.dataset.index = String(index);
            artistEl.setAttribute('aria-label', `Все треки: ${track.artist_name}`);
        }
        info.append(nameEl, artistEl);

        const actions = document.createElement('div');
        actions.className = 'actions';

        const playBtn = document.createElement('button');
        playBtn.className = 'play-btn';
        playBtn.innerHTML = ICONS.play;
        playBtn.setAttribute('aria-label', `Играть «${track.name}»`);
        Object.assign(playBtn.dataset, {
            index: String(index),
            url: track.audio,
            name: track.name,
            artist: track.artist_name
        });

        // Пока выбираем треки для блока сценария — у каждого трека кнопка «＋»
        if (pickBlock()) {
            const addBtn = document.createElement('button');
            addBtn.className = 'add-btn';
            addBtn.innerHTML = ICONS.plus;
            addBtn.setAttribute('aria-label', 'Добавить в блок');
            addBtn.dataset.index = String(index);
            actions.append(addBtn);
        }

        const likeBtn = document.createElement('button');
        likeBtn.className = 'like-btn';
        setLikeState(likeBtn, isLibrary ? 'trash' : 'like');
        // Свой файл и так в «Моей музыке» — вне её «лайкать» его некуда
        if (!isLibrary && track.source === 'file') {
            likeBtn.disabled = true;
            likeBtn.style.visibility = 'hidden';
        }
        Object.assign(likeBtn.dataset, {
            index: String(index),
            id: track.id,
            url: track.audio,
            name: track.name,
            artist: track.artist_name,
            docid: track.docId || '',
            source: track.source || '',
            key: track.fileKey || '',
            channel: track.channelId || ''
        });

        actions.append(playBtn, likeBtn);
        const cover = coverNode(track);
        if (index === playingIndex) cover.append(equalizerNode());
        trackCard.append(cover, info, actions);
        trackList.appendChild(trackCard);
    });
}

// Заголовок раздела в списке треков, справа — необязательная ссылка-действие
function listSection({ title, action }) {
    return el('div', { class: 'list-section' },
        el('h2', {}, title),
        action ? el('button', { class: 'link-btn', dataset: { action: action.name } }, action.label) : null);
}

// Карточку ищем по индексу трека, а не по порядку в списке: после удаления
// карточек из «Моей музыки» порядковые номера с индексами уже не совпадают
function markTrackCardUnavailable(index) {
    const btn = trackList.querySelector(`.play-btn[data-index="${index}"]`);
    const card = btn && btn.closest('.track-card');
    if (card) card.classList.add('unavailable');
}

// --- 8. ДЕЛЕГИРОВАНИЕ СОБЫТИЙ ---
trackList.addEventListener('click', (e) => {
    // Внутри кнопок теперь SVG-иконки — клик приходит в <path>, поднимаемся до кнопки
    const target = e.target.closest('button');
    if (!target) return;

    const action = target.dataset.action;
    if (action === 'channel-back') {
        closeChannel();
    } else if (target.dataset.query) {
        searchInput.value = target.dataset.query;
        searchMusic(target.dataset.query);
    } else if (action === 'clear-searches' || action === 'clear-played') {
        writeRecent(action === 'clear-searches' ? RECENT_SEARCHES_KEY : RECENT_TRACKS_KEY, []);
        renderSearchHome();
    } else if (target.classList.contains('artist-link')) {
        const track = currentTracks[Number(target.dataset.index)];
        if (track) openChannel(track.channelId, track.artist_name);
    } else if (target.classList.contains('play-btn')) {
        startList(Number(target.dataset.index), currentTracks, currentIsLibrary);
    } else if (target.classList.contains('add-btn')) {
        addTrackToPickTarget(currentTracks[Number(target.dataset.index)], target);
    } else if (target.classList.contains('like-btn')) {
        // Что делает кнопка, решает показанный список, а не активная вкладка
        if (currentIsLibrary) {
            handleDelete(target);
        } else {
            handleLike(target);
        }
    }
});

// --- 9. СОХРАНЕНИЕ В БИБЛИОТЕКУ (FIREBASE) ---
async function handleLike(btn) {
    const track = btn.dataset;
    // Уже сохранён или сохраняется — повторное нажатие не должно плодить дубли
    if (['busy', 'liked'].includes(btn.dataset.state)) return;
    setLikeState(btn, 'busy');

    try {
        const fb = await loadFirebase();
        await fb.authReady;
        const uid = fb.getCurrentUser().uid;
        // Трек мог быть лайкнут раньше (в прошлом поиске) — второй копии в «Моей музыке» не нужно
        const existing = await fb.getDocs(fb.query(fb.collection(fb.db, "liked_tracks"),
            fb.where("uid", "==", uid), fb.where("audioUrl", "==", track.url)));
        if (!existing.empty) {
            setLikeState(btn, 'liked');
            return;
        }
        // Записываем информацию о треке в Firestore, привязывая к текущему пользователю
        await fb.addDoc(fb.collection(fb.db, "liked_tracks"), {
            uid,
            trackId: track.id,
            name: track.name,
            artist: track.artist,
            audioUrl: track.url, // ID видео
            channelId: track.channel || '', // чтобы и в «Моей музыке» автор был кликабельным
            timestamp: Date.now()
        });

        setLikeState(btn, 'liked');
    } catch (error) {
        console.error("Ошибка сохранения:", error);
        setLikeState(btn, 'error');
    }
}

// --- 9.0 ШАПКА «МОЕЙ МУЗЫКИ» И СТАРТОВЫЙ ЭКРАН ПОИСКА ---
// Русское склонение: plural(5, 'трек', 'трека', 'треков') → «треков»
function plural(n, one, few, many) {
    const mod10 = n % 10;
    const mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return one;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
    return many;
}

// Заголовок экрана, сколько всего треков и кнопки «Слушать всё» / «Перемешать».
// tracks === null — библиотека ещё грузится: показываем только заголовок
function renderLibraryHead(tracks) {
    const present = (tracks || []).filter(t => !t.removed);
    const files = present.filter(t => t.source === 'file').length;
    const playable = present.filter(t => !t.unavailable).length;
    let summary = '';
    if (tracks && present.length) {
        summary = `${present.length} ${plural(present.length, 'трек', 'трека', 'треков')}`;
        if (files) summary += `, из них ${files} ${plural(files, 'свой файл', 'своих файла', 'своих файлов')}`;
    }
    libraryHead.replaceChildren(
        el('h2', { class: 'page-title' }, 'Моя музыка'),
        summary ? el('p', { class: 'page-sub' }, summary) : null,
        tracks && playable ? el('div', { class: 'library-actions' },
            el('button', { class: 'primary-btn', dataset: { libraryAction: 'play-all' } }, ico('play'), 'Слушать всё'),
            el('button', { class: 'ghost-btn', dataset: { libraryAction: 'shuffle' } }, ico('shuffle'), 'Перемешать')) : null);
}

libraryHead.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-library-action]');
    if (!btn || !currentIsLibrary) return;
    const playable = currentTracks.filter(t => !t.unavailable);
    if (playable.length === 0) return;
    if (btn.dataset.libraryAction === 'play-all') {
        startList(currentTracks.indexOf(playable[0]), currentTracks, true);
    } else {
        // Очередь — перемешанная копия списка из тех же треков (подсветка в списке сохраняется)
        startList(0, shuffled(playable), true);
    }
});

// Недавние запросы и недавно игравшие треки хранятся только на этом устройстве
const RECENT_SEARCHES_KEY = 'recent-searches';
const RECENT_TRACKS_KEY = 'recent-tracks';
const MAX_RECENT_SEARCHES = 8;
const MAX_RECENT_TRACKS = 15;

function readRecent(key) {
    try {
        const list = JSON.parse(localStorage.getItem(key));
        return Array.isArray(list) ? list : [];
    } catch {
        return [];
    }
}

function writeRecent(key, list) {
    try { localStorage.setItem(key, JSON.stringify(list)); } catch { /* приватный режим — не критично */ }
}

function rememberSearch(queryText) {
    const q = queryText.trim();
    if (!q) return;
    const rest = readRecent(RECENT_SEARCHES_KEY).filter(x => x.toLowerCase() !== q.toLowerCase());
    writeRecent(RECENT_SEARCHES_KEY, [q, ...rest].slice(0, MAX_RECENT_SEARCHES));
}

// Запоминаем то, что человек слушал сам: треки сценария мероприятия сюда не попадают
function rememberTrack(track) {
    if (!track || !track.audio || playingBlock) return;
    const item = { id: track.id, name: track.name, artist_name: track.artist_name, audio: track.audio };
    if (track.channelId) item.channelId = track.channelId;
    if (track.source === 'file') Object.assign(item, { source: 'file', fileKey: track.fileKey });
    const rest = readRecent(RECENT_TRACKS_KEY).filter(t => t.audio !== track.audio);
    writeRecent(RECENT_TRACKS_KEY, [item, ...rest].slice(0, MAX_RECENT_TRACKS));
}

// Вкладка «Поиск» до первого запроса: недавние запросы и недавно игравшие треки
function renderSearchHome() {
    if (!navSearch.classList.contains('active')) return;
    const searches = readRecent(RECENT_SEARCHES_KEY);
    const played = readRecent(RECENT_TRACKS_KEY);

    if (searches.length === 0 && played.length === 0) {
        currentTracks = [];
        currentIsLibrary = false;
        trackList.replaceChildren(el('div', { class: 'search-welcome' },
            el('p', { class: 'search-welcome-title' }, 'Что послушаем?'),
            el('p', {}, 'Напишите название песни или имя исполнителя — найдём на YouTube. Здесь появятся ваши недавние запросы и треки.')));
        return;
    }

    if (played.length) {
        renderTracks(played, false, { sections: [{ start: 0, title: 'Недавно играли', action: { label: 'Очистить', name: 'clear-played' } }] });
    } else {
        currentTracks = [];
        currentIsLibrary = false;
        trackList.replaceChildren();
    }
    if (searches.length) {
        trackList.prepend(
            listSection({ title: 'Недавние запросы', action: { label: 'Очистить', name: 'clear-searches' } }),
            el('div', { class: 'chips' }, ...searches.map(q =>
                el('button', { class: 'chip', dataset: { query: q } }, ico('clock'), q))));
    }
}

// Очистили строку поиска (крестиком или стёрли) — возвращаемся к стартовому экрану
searchInput.addEventListener('input', () => {
    if (searchInput.value || !navSearch.classList.contains('active') || lastSearchChannel || !lastSearchTracks) return;
    searchSeq++; // незаконченный запрос не должен прийти поверх
    lastSearchTracks = null;
    lastSearchQuery = '';
    nextPageToken = null;
    updateLoadMoreButton();
    renderSearchHome();
});

// «Моя музыка» = свои загруженные файлы сверху + лайкнутые треки YouTube
let librarySeq = 0; // более ранняя загрузка не должна перерисовать более позднюю

async function loadLibrary() {
    const seq = ++librarySeq;
    renderLibraryHead(null);
    trackList.innerHTML = '<p class="status">Загружаем вашу библиотеку...</p>';
    try {
        const fb = await loadFirebase();
        await fb.authReady;
        const q = fb.query(fb.collection(fb.db, "liked_tracks"), fb.where("uid", "==", fb.getCurrentUser().uid));
        const [querySnapshot, files] = await Promise.all([fb.getDocs(q), loadMyFiles()]);
        const tracks = [];

        querySnapshot.forEach((docSnap) => {
            const data = docSnap.data();
            tracks.push({
                docId: docSnap.id,
                id: data.trackId,
                name: data.name,
                artist_name: data.artist,
                audio: data.audioUrl,
                channelId: data.channelId || '',
                timestamp: data.timestamp || 0
            });
        });
        // Firestore отдаёт документы в порядке случайных id, а не по времени —
        // свежие лайки сверху сортируем сами
        tracks.sort((a, b) => b.timestamp - a.timestamp);

        // Пока грузились, пользователь мог уйти на другую вкладку или запустить загрузку заново
        if (seq !== librarySeq || !navLibrary.classList.contains('active')) return;
        const sections = [];
        if (files.length) sections.push({ start: 0, title: 'Мои файлы' });
        if (tracks.length) sections.push({ start: files.length, title: 'Понравившиеся' });
        renderTracks([...files, ...tracks], true, {
            sections,
            emptyText: 'Здесь соберутся песни, которые вы отметите ♡ в поиске, и ваши загруженные файлы.'
        });
        renderLibraryHead(currentTracks);
    } catch (error) {
        console.error("Ошибка загрузки библиотеки:", error);
        if (seq !== librarySeq || !navLibrary.classList.contains('active')) return;
        trackList.innerHTML = '<p class="status">Не удалось загрузить библиотеку.</p>';
    }
}

// Убирает карточку удалённого трека; сам трек помечаем недоступным, чтобы нон-стоп
// очередь «Моей музыки» его больше не включала (индексы карточек при этом не сдвигаются)
function removeTrackCard(btn, card) {
    if (card) {
        const track = currentTracks[Number(btn.dataset.index)];
        if (track) track.unavailable = track.removed = true;
        card.remove();
    }
    if (!currentIsLibrary) return;
    // Раздел без единого трека — убираем и его заголовок
    trackList.querySelectorAll('.list-section').forEach(head => {
        const next = head.nextElementSibling;
        if (!next || !next.classList.contains('track-card')) head.remove();
    });
    if (trackList.querySelectorAll('.track-card').length === 0) {
        trackList.replaceChildren(el('p', { class: 'status' }, 'Здесь соберутся песни, которые вы отметите ♡ в поиске, и ваши загруженные файлы.'));
    }
    renderLibraryHead(currentTracks);
}

async function handleDelete(btn) {
    const card = btn.closest('.track-card');
    const docId = btn.dataset.docid;

    // Файл удаляется из облака насовсем — переспрашиваем
    if (btn.dataset.source === 'file') {
        if (!confirm(`Удалить файл «${btn.dataset.name}» из облака? В блоках мероприятий он перестанет играть.`)) return false;
        removeTrackCard(btn, card);
        try {
            await filesApi(`/files/${encodeFileKey(btn.dataset.key)}`, { method: 'DELETE' });
            recentlyDeleted.add(btn.dataset.key);
            writeRecent(RECENT_TRACKS_KEY, readRecent(RECENT_TRACKS_KEY).filter(t => t.fileKey !== btn.dataset.key));
        } catch (error) {
            console.error("Ошибка удаления файла:", error);
            alert("Не удалось удалить файл.");
        }
        return;
    }

    removeTrackCard(btn, card);

    try {
        if (docId) {
            const fb = await loadFirebase();
            await fb.deleteDoc(fb.doc(fb.db, "liked_tracks", docId));
        }
    } catch (error) {
        console.error("Ошибка при удалении:", error);
        alert("Ошибка при удалении из базы.");
    }
}

// --- 9.1 СВОИ ФАЙЛЫ В ОБЛАКЕ (CLOUDFLARE WORKERS KV) ---
// Ключ файла — «<uid>/<uuid>/<имя>»; в URL каждую часть кодируем отдельно, слэши оставляем
function encodeFileKey(key) {
    return key.split('/').map(encodeURIComponent).join('/');
}

function formatSize(bytes) {
    return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} МБ` : `${Math.round(bytes / 1024)} КБ`;
}

async function getIdToken() {
    const fb = await loadFirebase();
    await fb.authReady;
    return fb.getCurrentUser().getIdToken();
}

// Запрос к воркеру с Firebase ID-токеном — воркер пускает только к своим файлам
async function filesApi(path, options = {}) {
    const token = await getIdToken();
    const response = await fetch(`${FILES_API}${path}`, {
        ...options,
        headers: { ...(options.headers || {}), Authorization: `Bearer ${token}` }
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    return data;
}

// Список в Workers KV обновляется с задержкой до минуты — только что загруженные
// и удалённые файлы помним сами, чтобы библиотека не «теряла» и не «воскрешала» их
const recentUploads = [];
const recentlyDeleted = new Set();
const MAX_FILE_BYTES = 25 * 1024 * 1024; // предел воркера (значение в KV)

// Свои файлы в формате треков; при ошибке воркера библиотека показывается без них
async function loadMyFiles() {
    try {
        const { files: listed } = await filesApi('/list');
        const files = [
            ...recentUploads.filter(up => !listed.some(f => f.key === up.key)),
            ...listed
        ].filter(f => !recentlyDeleted.has(f.key));
        return files.map(file => ({
            id: file.key,
            fileKey: file.key,
            source: 'file',
            name: file.name.replace(/\.[a-z0-9]{2,4}$/i, ''),
            artist_name: `Мой файл · ${formatSize(file.size)}`,
            audio: `${FILES_API}/files/${encodeFileKey(file.key)}`
        }));
    } catch (error) {
        console.warn("Не удалось загрузить список файлов:", error);
        return [];
    }
}

const uploadInput = document.getElementById('upload-input');
const uploadStatus = document.getElementById('upload-status');

uploadInput.addEventListener('change', async () => {
    const files = [...uploadInput.files];
    uploadInput.value = ''; // чтобы тот же файл можно было выбрать ещё раз
    if (files.length === 0) return;

    let failed = 0;
    for (const [i, file] of files.entries()) {
        const prefix = files.length > 1 ? `${i + 1} из ${files.length}: ` : '';
        if (file.size > MAX_FILE_BYTES) {
            failed++;
            console.warn("Файл больше 25 МБ, пропущен:", file.name);
            continue;
        }
        try {
            const uploaded = await uploadFile(file, (percent) => {
                uploadStatus.textContent = `Загрузка ${prefix}${file.name} — ${percent}%`;
            });
            recentUploads.unshift(uploaded);
        } catch (error) {
            failed++;
            console.error("Ошибка загрузки файла:", file.name, error);
        }
    }
    uploadStatus.textContent = failed
        ? `Готово, но ${failed} из ${files.length} не загрузились (файлы больше 25 МБ не принимаются)`
        : `Загружено: ${files.length}`;
    if (navLibrary.classList.contains('active')) loadLibrary();
});

// XMLHttpRequest, а не fetch — нужен прогресс отправки для больших файлов
async function uploadFile(file, onProgress) {
    const token = await getIdToken();
    // Некоторые браузеры не знают тип у .m4a/.flac — подставляем по расширению
    const ext = file.name.split('.').pop().toLowerCase();
    const type = file.type.startsWith('audio/') ? file.type
        : ({ mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg', flac: 'audio/flac' }[ext] || 'audio/mpeg');

    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('PUT', `${FILES_API}/upload?name=${encodeURIComponent(file.name)}`);
        xhr.setRequestHeader('Authorization', `Bearer ${token}`);
        xhr.setRequestHeader('Content-Type', type);
        xhr.upload.onprogress = (e) => {
            if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
        };
        xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) resolve(JSON.parse(xhr.responseText));
            else reject(new Error(xhr.responseText || `HTTP ${xhr.status}`));
        };
        xhr.onerror = () => reject(new Error('Ошибка сети'));
        xhr.send(file);
    });
}

const eventAudioFileInput = document.getElementById('event-audio-files');
const eventAudioFolderInput = document.getElementById('event-audio-folder');

for (const input of [eventAudioFileInput, eventAudioFolderInput]) {
    input.addEventListener('change', () => {
        const files = [...input.files];
        input.value = '';
        importEventAudio(files).catch(error => {
            console.error('Ошибка импорта папки или M3U:', error);
            alert(error.message || 'Не удалось импортировать музыкальные файлы.');
        });
    });
}

function isAudioFile(file) {
    return file.type.startsWith('audio/') || /\.(?:mp3|m4a|aac|wav|ogg|flac|opus)$/i.test(file.name);
}

async function importEventAudio(selectedFiles) {
    if (!currentEvent || eventsOffline) {
        alert('Импорт аудио в сценарий требует подключения к интернету и сохранённого мероприятия.');
        return;
    }
    const files = selectedFiles.filter(isAudioFile);
    const playlists = selectedFiles.filter(file => /\.(?:m3u|m3u8)$/i.test(file.name));
    if (!files.length && !playlists.length) {
        alert('Выберите аудиофайлы или папку с музыкой. Для M3U выберите плейлист вместе с файлами, на которые он ссылается.');
        return;
    }

    const status = document.getElementById('upload-status');
    const uploadedByFile = new Map();
    const failures = [];
    for (const [index, file] of files.entries()) {
        if (file.size > MAX_FILE_BYTES) {
            failures.push(`${file.name}: больше 25 МБ`);
            continue;
        }
        try {
            status.textContent = `Импорт ${index + 1} из ${files.length}: ${file.name}`;
            const uploaded = await uploadFile(file, percent => {
                status.textContent = `Загрузка ${index + 1} из ${files.length}: ${file.name} · ${percent}%`;
            });
            recentUploads.unshift(uploaded);
            uploadedByFile.set(file, {
                id: uploaded.key,
                fileKey: uploaded.key,
                source: 'file',
                name: file.name.replace(/\.[a-z0-9]{2,5}$/i, ''),
                artist_name: `Мой файл · ${formatSize(file.size)}`,
                audio: `${FILES_API}/files/${encodeFileKey(uploaded.key)}`
            });
        } catch (error) {
            failures.push(`${file.name}: ${error.message}`);
        }
    }

    let importedTracks = [...uploadedByFile.values()];
    const warnings = [];
    if (playlists.length) {
        const entries = [];
        for (const playlist of playlists) entries.push(...parseM3U(await playlist.text()));
        const resolved = resolveM3UEntries(entries, [...uploadedByFile.keys()]);
        importedTracks = resolved.tracks.map(item => ({
            ...uploadedByFile.get(item.file),
            name: item.name || uploadedByFile.get(item.file)?.name,
            artist_name: item.artist || uploadedByFile.get(item.file)?.artist_name
        })).filter(track => track.audio);
        if (resolved.remote.length) warnings.push(`${resolved.remote.length} внешних URL пропущены`);
        if (resolved.missing.length) warnings.push(`${resolved.missing.length} строк M3U не совпали с выбранными файлами`);
        if (resolved.ambiguous.length) warnings.push(`${resolved.ambiguous.length} одинаковых имён невозможно сопоставить`);
    }

    if (!importedTracks.length) {
        status.textContent = 'Музыкальные файлы не импортированы.';
        alert([...failures, ...warnings].join('\n') || 'Не удалось сопоставить M3U со звуковыми файлами.');
        return;
    }
    let block = currentEvent.blocks.find(item => item.id === openBlockId) || currentEvent.blocks[0];
    if (!block) {
        block = { id: newBlockId(), title: 'Музыка из импорта', time: '', loop: true, tracks: [] };
        currentEvent.blocks.push(block);
    }
    block.tracks.push(...importedTracks);
    await saveEvent();
    openBlockId = block.id;
    renderEventDetail();
    if (navLibrary.classList.contains('active')) loadLibrary();
    status.textContent = `Добавлено в «${block.title}»: ${importedTracks.length} треков`;
    if (failures.length || warnings.length) alert([...failures, ...warnings].join('\n'));
}

// --- 10. ВОСПРОИЗВЕДЕНИЕ (YOUTUBE ИЛИ СВОЙ ФАЙЛ) ---
// Запуск нового списка пользователем (не переход к следующему треку внутри очереди)
function startList(index, tracks, isLibrary, { loop = true, block = null } = {}) {
    // Пользователь включил другое, пока затухал прошлый блок, — его выбор главнее:
    // отложенный запуск блока не должен перебить только что включённый трек
    cancelFade();
    stopGame();
    activeQueueLoop = loop;
    playingBlock = block;
    playFromList(index, tracks, isLibrary);
}

function playFromList(index, tracks, isLibrary) {
    const track = tracks[index];
    if (!track) return;

    // Очередь нон-стоп — список, из которого запустили трек (поиск или «Моя музыка»)
    activeQueue = tracks;
    activeQueueIndex = index;
    activeQueueIsLibrary = isLibrary;

    updateNowPlayingLikeButton(track, isLibrary);
    playMusic(track);
    highlightPlayingCard();
}

// Подсвечивает в открытом списке трек, который сейчас играет
// (по самому треку: при «Перемешать» очередь — другой массив из тех же треков)
function highlightPlayingCard() {
    trackList.querySelectorAll('.track-card.is-playing').forEach(card => card.classList.remove('is-playing'));
    trackList.querySelectorAll('.cover .eq').forEach(eq => eq.remove());
    const index = playingIndexIn(currentTracks);
    if (index < 0) return;
    const btn = trackList.querySelector(`.play-btn[data-index="${index}"]`);
    if (!btn) return;
    const card = btn.closest('.track-card');
    card.classList.add('is-playing');
    card.querySelector('.cover').append(equalizerNode());
}

// Три столбика поверх обложки играющего трека; движутся, только пока звук идёт
function equalizerNode() {
    return el('span', { class: 'eq', 'aria-hidden': 'true' }, el('i'), el('i'), el('i'));
}

function playingTrack() {
    return activeQueue ? activeQueue[activeQueueIndex] || null : null;
}

let lastRecoveryWrite = 0;
const resumePlaybackButton = document.getElementById('resume-playback');

function savePlaybackRecovery(force = false) {
    const track = playingTrack();
    if (!track || (!force && !playerIsPlaying())) return;
    const now = Date.now();
    if (!force && now - lastRecoveryWrite < 5000) return;
    lastRecoveryWrite = now;
    const state = makePlaybackRecovery({
        track,
        position: playerTime(),
        block: playingBlock,
        trackIndex: activeQueueIndex,
        timestamp: now
    });
    writePlaybackRecovery(localStorage, state);
    renderPlaybackRecovery();
}

function renderPlaybackRecovery() {
    const recovery = readPlaybackRecovery(localStorage);
    const current = playingTrack();
    const sameTrack = recovery && playerIsPlaying() && current?.audio === recovery.track.audio;
    if (!recovery || sameTrack) {
        resumePlaybackButton.classList.add('hidden');
        return;
    }
    resumePlaybackButton.textContent =
        `Продолжить «${recovery.track.name}» · ${formatTime(recovery.position)}`;
    resumePlaybackButton.classList.remove('hidden');
}

async function resumeSavedPlayback() {
    const recovery = readPlaybackRecovery(localStorage);
    if (!recovery) {
        renderPlaybackRecovery();
        return;
    }
    const track = { ...recovery.track, cueIn: recovery.position };
    if (recovery.eventId) {
        await loadEvents();
        const event = events.find(item => item.id === recovery.eventId);
        const blockIndex = event?.blocks?.findIndex(block => block.id === recovery.blockId) ?? -1;
        if (!event || blockIndex < 0) {
            alert('Сценарий из точки восстановления не найден. Проверьте подключение и откройте его вручную.');
            return;
        }
        openEvent(event);
        playBlock(blockIndex, recovery.trackIndex, recovery.position);
    } else {
        startList(0, [track], false, { loop: false });
    }
}

resumePlaybackButton.addEventListener('click', () => {
    resumeSavedPlayback().catch(error => {
        console.error('Не удалось восстановить позицию:', error);
        alert('Не удалось продолжить воспроизведение. Проверьте сеть и доступность файла.');
    });
});
window.addEventListener('pagehide', () => savePlaybackRecovery(true));
renderPlaybackRecovery();

// Где в списке играющий трек: сам объект, а если список собран заново
// (например, «Недавно играли») — та же песня по ID видео или файлу
function playingIndexIn(list) {
    const playing = playingTrack();
    if (!playing) return -1;
    const same = list.indexOf(playing);
    return same >= 0 ? same : list.findIndex(t => t.audio && t.audio === playing.audio);
}

// Синхронизирует «сердечко» внизу с треком, который сейчас играет
function updateNowPlayingLikeButton(track, isLibrary) {
    currentPlayingIsLibrary = isLibrary;
    setLikeState(npLike, isLibrary ? 'trash' : 'like');
    // Свой файл лайкать некуда — он и так в «Моей музыке»
    npLike.classList.toggle('hidden', track.source === 'file' && !isLibrary);
    Object.assign(npLike.dataset, {
        id: track.id,
        url: track.audio,
        name: track.name,
        artist: track.artist_name,
        docid: track.docId || '',
        source: track.source || '',
        key: track.fileKey || '',
        channel: track.channelId || ''
    });
}

function playMusic(track, { crossfade = true } = {}) {
    const { audio, name, artist_name: artist } = track;
    const youtubeRequest = ++youtubeRequestId;

    if (track.source === 'file') {
        if (crossfade && isFileSource() && playerIsPlaying()) {
            crossfadeToFile(track);
        } else {
            // Сначала переключаем источник — тогда события остановленного YouTube игнорируются
            currentSource = 'file';
            if (ytPlayer && ytPlayer.stopVideo) ytPlayer.stopVideo();
            filePlayer.volume = effectiveVolume(masterVolume, ducked) / 100;
            filePlayer.src = audio;
            filePlayer.play().catch(error => console.warn("Не удалось запустить файл:", error));
        }
    } else {
        if (fileCrossfadeTimer) {
            clearInterval(fileCrossfadeTimer);
            fileCrossfadeTimer = null;
            spareFilePlayer.pause();
            spareFilePlayer.removeAttribute('src');
            spareFilePlayer.load();
            filePlayer.volume = effectiveVolume(masterVolume, ducked) / 100;
        }
        currentSource = 'youtube';
        filePlayer.pause();
        const startSeconds = Math.max(0, Number(track.cueIn) || 0);
        const endSeconds = Number(track.cueOut) > startSeconds ? Number(track.cueOut) : undefined;
        ensureYouTubePlayer().then(player => {
            // Если за время загрузки API ведущий выбрал другой трек, старый запрос
            // не должен перехватить управление плеером.
            if (youtubeRequest !== youtubeRequestId || nowPlayingTrack?.audio !== audio) return;
            // Приглушённый запуск разрешён браузерами; звук вернём по PLAYING.
            player.mute();
            player.setVolume(effectiveVolume(masterVolume, ducked));
            clearTimeout(youtubePlaybackTimer);
            youtubePlaybackTimer = setTimeout(() => {
                if (youtubeRequest !== youtubeRequestId || isFileSource() || playerIsPlaying()) return;
                onPlaybackError({
                    global: true,
                    code: 'network',
                    message: 'YouTube не начал воспроизведение. Проверьте доступ к youtube.com, VPN и блокировщики.'
                });
            }, 20_000);
            player.loadVideoById({ videoId: audio, startSeconds, ...(endSeconds ? { endSeconds } : {}) });
        }).catch(error => {
            if (youtubeRequest !== youtubeRequestId || nowPlayingTrack?.audio !== audio) return;
            console.warn('Не удалось запустить YouTube:', error);
            renderShowNow('YouTube без интернета недоступен');
            onPlaybackError({
                global: true,
                code: 'network',
                message: error?.message || 'Не удалось загрузить плеер YouTube. Проверьте сеть и блокировщики.'
            });
        });
    }

    document.getElementById('playback-error').classList.add('hidden');
    npTitle.textContent = name || '—';
    npArtist.textContent = artist || '';
    npOpen.setAttribute(
        'aria-label',
        `Открыть плеер на весь экран: ${name || 'Без названия'}${artist ? ` — ${artist}` : ''}`
    );
    fillCover(npCover, track);
    nowPlayingTrack = track;
    syncDesktopPlayer();
    if (isFullPlayerOpen()) renderFullPlayer();
    rememberTrack(track);
    setSeek(0);
    setTimes(0, 0);
    audioWrapper.classList.remove('hidden');
    updateMediaSession(name, artist, track);
    renderShowNow();

    console.log("Играет:", name);
    fadeTransitionTriggered = false;
}

// --- 10.1 ПЛЕЕР НА ВЕСЬ ЭКРАН ---
// Открывается нажатием на обложку/название в мини-плеере. Управление то же, что у
// мини-плеера: кнопки здесь лишь вызывают общие функции, поэтому оба всегда в одном
// состоянии. Кнопка «назад» на Android и свайп вниз сворачивают плеер.
const npOpen = document.getElementById('np-open');

function renderFullPlayer() {
    const track = nowPlayingTrack;
    fpTitle.textContent = track ? track.name : '—';
    const artist = track ? track.artist_name || '' : '';
    fpArtist.textContent = artist;
    // Канал кликабелен, как в списках: откроются остальные треки автора
    fpArtist.disabled = !(track && track.channelId);
    fpArtist.setAttribute('aria-label', fpArtist.disabled ? artist : `Все треки: ${artist}`);
    fillBigCover(fpCover, track);
}

// Большая обложка: сначала кадр максимального качества; если у видео его нет
// (YouTube отдаёт заглушку 120×90), берём hqdefault — он 4:3 с чёрными полосами
// сверху и снизу, их срезаем увеличением (класс letterboxed)
function fillBigCover(box, track) {
    box.replaceChildren();
    box.classList.remove('letterboxed');
    const id = track && track.source !== 'file' ? track.audio : '';
    box.dataset.video = id || '';
    if (!id) {
        box.innerHTML = ICONS.note;
        fpBg.removeAttribute('src');
        if (track && track.source === 'file') showFileCover(box, track, { onUrl: (url) => { fpBg.src = url; } });
        else delete box.dataset.cover;
        return;
    }
    delete box.dataset.cover;
    fpBg.src = coverUrl(track, 'mqdefault'); // фон всё равно размыт — хватит маленькой
    const img = new Image();
    img.alt = '';
    img.decoding = 'async';
    const stale = () => box.dataset.video !== id; // трек успел смениться
    const useFallback = () => {
        if (stale()) return;
        img.onload = null;
        img.onerror = () => { if (!stale()) box.innerHTML = ICONS.note; };
        box.classList.add('letterboxed');
        img.src = coverUrl(track, 'hqdefault');
    };
    img.onload = () => { if (img.naturalWidth <= 120) useFallback(); };
    img.onerror = useFallback;
    img.src = coverUrl(track, 'maxresdefault');
    box.append(img);
}

// Кнопка ♡/корзины большого плеера повторяет кнопку мини-плеера
function syncFullPlayerLike() {
    fpLike.innerHTML = npLike.innerHTML;
    fpLike.dataset.state = npLike.dataset.state || '';
    fpLike.setAttribute('aria-label', npLike.getAttribute('aria-label') || '');
    fpLike.classList.toggle('hidden', npLike.classList.contains('hidden'));
}
new MutationObserver(syncFullPlayerLike).observe(npLike, { attributes: true, childList: true, subtree: true });
syncFullPlayerLike();

function isFullPlayerOpen() {
    return !fullPlayer.classList.contains('hidden');
}

function dialogFocusableElements(dialog) {
    return [...dialog.querySelectorAll(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), iframe, [tabindex]:not([tabindex="-1"])'
    )].filter((element) =>
        !element.closest('.hidden, [inert]') &&
        element.getAttribute('aria-hidden') !== 'true' &&
        element.getClientRects().length > 0);
}

function trapDialogKeyboard(event, dialog, close) {
    if (event.key === 'Escape') {
        event.preventDefault();
        close();
        return;
    }
    if (event.key !== 'Tab') return;

    const items = dialogFocusableElements(dialog);
    if (items.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
        event.preventDefault();
        last.focus();
    } else if (!event.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))) {
        event.preventDefault();
        first.focus();
    }
}

function openFullPlayer() {
    if (isFullPlayerOpen()) return;
    renderFullPlayer();
    fullPlayer.classList.remove('hidden');
    document.body.classList.add('full-player-open');
    // Запись в истории — чтобы «назад» на телефоне сворачивал плеер, а не уходил со страницы
    pushOverlayState('full-player');
    document.getElementById('fp-close').focus({ preventScroll: true });
}

function closeFullPlayer(fromHistory = false) {
    if (!isFullPlayerOpen()) return;
    fullPlayer.classList.add('hidden');
    document.body.classList.remove('full-player-open');
    if (!fromHistory) popOverlayState('full-player');
    npOpen.focus({ preventScroll: true });
}

// Оверлеи (большой плеер, пульт ведущего) кладут запись в историю браузера, чтобы
// системное «назад» закрывало их. Закрытие кнопкой убирает свою запись
function pushOverlayState(name) {
    try { history.pushState({ overlay: name }, ''); } catch { /* не критично */ }
}

function popOverlayState(name) {
    if (history.state && history.state.overlay === name) history.back();
}

npOpen.addEventListener('click', openFullPlayer);
document.getElementById('fp-close').addEventListener('click', () => closeFullPlayer());
fullPlayer.addEventListener('keydown', (event) =>
    trapDialogKeyboard(event, fullPlayer, () => closeFullPlayer()));
window.addEventListener('popstate', () => {
    // Закрываем верхний: большой плеер может быть открыт поверх только без пульта
    if (isFullPlayerOpen()) closeFullPlayer(true);
    else if (showMode.classList.contains('open')) closeShowMode(true);
});
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isFullPlayerOpen()) closeFullPlayer();
});

fpPlayPause.addEventListener('click', () => npPlayPause.click());
fpLike.addEventListener('click', () => npLike.click());
document.getElementById('fp-prev').addEventListener('click', playPrevious);
document.getElementById('fp-next').addEventListener('click', nextTrackAction);
fpArtist.addEventListener('click', () => {
    const track = nowPlayingTrack;
    if (!track || !track.channelId) return;
    closeFullPlayer();
    openChannel(track.channelId, track.artist_name);
});

// Свайп вниз по плееру сворачивает его (кроме жеста по ползунку перемотки)
let fpTouchY = null;
fullPlayer.addEventListener('touchstart', (e) => {
    fpTouchY = e.target.closest('input') ? null : e.touches[0].clientY;
}, { passive: true });
fullPlayer.addEventListener('touchend', (e) => {
    if (fpTouchY !== null && e.changedTouches[0].clientY - fpTouchY > 90) closeFullPlayer();
    fpTouchY = null;
}, { passive: true });

// --- 11. МЕРОПРИЯТИЯ И СЦЕНАРИЙ ---
// Мероприятие — документ в коллекции events: название, тип, дата и блоки сценария.
// Блок — отрезок вечера со своей музыкой: «фон» играет по кругу, «сигнал» — один раз
// (выход, награждение, гимн). Блок без треков — тишина (речи, тосты).
// Блок шаблона: [название, фон по кругу?, игра] — игры см. раздел 16
const EVENT_TYPES = {
    corporate: { label: 'Корпоратив', icon: 'briefcase', blocks: [
        ['Сбор гостей', true], ['Открытие', false], ['Награждение', false],
        ['Банкет', true], ['Музыкальное бинго', false, 'bingo'], ['Угадай мелодию', false, 'quiz'],
        ['Танцы', true], ['Финал', false]
    ] },
    kids: { label: 'Детский праздник', icon: 'balloon', blocks: [
        ['Встреча гостей', true], ['Выход аниматора', false], ['Игра «Замри»', true, 'freeze'],
        ['Торт и свечи', false], ['Дискотека', true], ['Прощание', false]
    ] },
    quizparty: { label: 'Квиз-вечеринка', icon: 'mic', blocks: [
        ['Сбор гостей', true], ['Угадай мелодию: раунд 1', false, 'quiz'], ['Перерыв', true],
        ['Музыкальное бинго', false, 'bingo'], ['Угадай мелодию: финал', false, 'quiz'],
        ['Награждение', false], ['Танцы', true]
    ] },
    official: { label: 'Официальный приём', icon: 'medal', blocks: [
        ['Сбор гостей', true], ['Гимн', false], ['Выход официальных лиц', false],
        ['Выступления', false], ['Фуршет', true], ['Завершение', false]
    ] },
    wedding: { label: 'Свадьба', icon: 'rings', blocks: [
        ['Сбор гостей', true], ['Выход молодых', false], ['Банкет', true],
        ['Первый танец', false], ['Торт', false], ['Танцы', true]
    ] },
    other: { label: 'Другое', icon: 'calendar', blocks: [['Блок 1', true]] }
};

let events = [];
let currentEvent = null;  // { id, title, type, date, blocks }
let pickTarget = null;    // { blockId } — в какой блок добавляем треки из поиска
let playingBlock = null;  // { eventId, blockId } — какой блок сейчас звучит
let eventSaveRevision = 0;
let pendingEventSaves = 0;
let undoEventSnapshot = null;
let undoEventTimer = null;

const EVENT_SAVE_LABELS = {
    saving: 'Сохраняем…',
    saved: 'Сохранено',
    local: 'Сохранено на устройстве',
    error: 'Ошибка сохранения'
};

function setEventSaveState(state, revision = eventSaveRevision) {
    if (revision !== eventSaveRevision) return;
    const status = document.getElementById('event-save-status');
    if (!status) return;
    status.dataset.state = state;
    status.textContent = EVENT_SAVE_LABELS[state] || EVENT_SAVE_LABELS.error;
}

function setUndoEventSnapshot() {
    clearTimeout(undoEventTimer);
    undoEventSnapshot = structuredClone(currentEvent);
    undoEventTimer = setTimeout(() => {
        undoEventSnapshot = null;
        document.querySelector('.event-undo')?.remove();
    }, 10_000);
}

function clearUndoEventSnapshot() {
    clearTimeout(undoEventTimer);
    undoEventTimer = null;
    undoEventSnapshot = null;
    document.querySelector('.event-undo')?.remove();
}

window.addEventListener('beforeunload', (event) => {
    if (pendingEventSaves === 0) return;
    event.preventDefault();
    event.returnValue = '';
});

function newBlockId() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function eventTypeInfo(type) {
    return EVENT_TYPES[type] || EVENT_TYPES.other;
}

function formatEventDate(date) {
    if (!date) return 'Без даты';
    const [y, m, d] = date.split('-');
    return `${d}.${m}.${y}`;
}

// Маленький помощник для разметки: el('button', { class: 'x', dataset: {...} }, 'текст', child)
function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
        if (key === 'class') node.className = value;
        else if (key === 'dataset') Object.assign(node.dataset, value);
        else if (key in node) node[key] = value;
        else node.setAttribute(key, value);
    }
    node.append(...children.filter(c => c != null));
    return node;
}

let eventsOffline = false; // список показан из скачанных копий, сети нет
const connectionStatus = document.getElementById('connection-status');
const connectionStatusMessage = document.getElementById('connection-status-message');
const connectionStatusAction = document.getElementById('connection-status-action');
let connectionStatusTimer = null;

function showConnectionStatus(state, message, actionLabel = '') {
    clearTimeout(connectionStatusTimer);
    connectionStatus.dataset.state = state;
    connectionStatusMessage.textContent = message;
    connectionStatusAction.textContent = actionLabel;
    connectionStatusAction.classList.toggle('hidden', !actionLabel);
    connectionStatus.classList.remove('hidden');
}

function hideConnectionStatus() {
    clearTimeout(connectionStatusTimer);
    connectionStatus.classList.add('hidden');
}

function preserveCurrentEventOffline() {
    if (!currentEvent) return;
    eventsOffline = true;
    pushAutoBackup(localStorage, currentEvent.uid || 'offline', currentEvent);
    storeOfflineEvent(currentEvent);
}

window.addEventListener('offline', () => {
    preserveCurrentEventOffline();
    showConnectionStatus(
        'offline',
        'Нет интернета. Доступны сохранённые сценарии и локальные файлы; YouTube и заказы гостей требуют сеть.'
    );
});

window.addEventListener('online', () => {
    if (eventsOffline) {
        showConnectionStatus(
            'reconnected',
            'Подключение восстановлено. Локальная копия сохранена на устройстве.',
            currentEvent ? 'Синхронизировать' : 'Обновить мероприятия'
        );
        return;
    }

    showConnectionStatus('online', 'Подключение восстановлено.');
    connectionStatusTimer = setTimeout(hideConnectionStatus, 5000);
});

connectionStatusAction.addEventListener('click', async () => {
    if (!navigator.onLine) return;
    if (currentEvent && eventsOffline) {
        await saveEvent({ retryRemote: true });
    } else if (navEvents.classList.contains('active')) {
        await loadEvents();
    } else {
        hideConnectionStatus();
    }
});

if (!navigator.onLine) {
    showConnectionStatus(
        'offline',
        'Нет интернета. Доступны сохранённые сценарии и локальные файлы; YouTube и заказы гостей требуют сеть.'
    );
}

async function loadEvents() {
    currentEvent = null;
    stopRequests();
    eventsView.replaceChildren(el('p', { class: 'status' }, 'Загружаем мероприятия...'));
    try {
        // На площадке сеть бывает «есть, но не грузит» — не ждём её дольше 8 секунд
        const loaded = await withTimeout((async () => {
            const fb = await loadFirebase();
            await fb.authReady;
            const q = fb.query(fb.collection(fb.db, "events"), fb.where("uid", "==", fb.getCurrentUser().uid));
            const snapshot = await fb.getDocs(q);
            // Без сети Firestore не падает, а молча отдаёт пустой локальный кэш —
            // считаем это офлайном и показываем скачанные копии
            if (snapshot.metadata.fromCache) throw new Error('Firestore офлайн');
            const list = [];
            snapshot.forEach(docSnap => list.push({ id: docSnap.id, ...docSnap.data() }));
            return list;
        })(), 8000);
        events = loaded;
        eventsOffline = false;
        if (navigator.onLine) hideConnectionStatus();
        // Скачанные копии держим свежими — вдруг сценарий меняли на другой вкладке
        for (const ev of events) if (getOfflineEvents()[ev.id]) storeOfflineEvent(ev);
    } catch (error) {
        console.warn("Мероприятия из сети недоступны, показываем скачанные:", error);
        events = Object.values(getOfflineEvents());
        eventsOffline = true;
        showConnectionStatus(
            'offline',
            'Не удалось связаться с сервером. Показаны сохранённые на этом устройстве мероприятия.',
            navigator.onLine ? 'Повторить' : ''
        );
        if (events.length === 0) {
            eventsView.replaceChildren(el('p', { class: 'status' }, 'Нет сети, а скачанных мероприятий нет.'));
            return;
        }
    }
    // Ближайшие по дате сверху, без даты — в конце
    events.sort((a, b) => (a.date || '9999').localeCompare(b.date || '9999'));
    renderEventsList();
}

function withTimeout(promise, ms) {
    return Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(`Нет ответа за ${ms / 1000} с`)), ms))
    ]);
}

// --- 11.1 ОФЛАЙН: скачанные мероприятия и файлы ---
// Копия мероприятия — в localStorage (её хватает, чтобы открыть сценарий без сети),
// сами аудиофайлы — в Cache Storage «music-files», откуда их отдаёт service worker
const OFFLINE_EVENTS_KEY = 'offline-events';
const FILES_CACHE = 'music-files';

function getOfflineEvents() {
    try {
        return JSON.parse(localStorage.getItem(OFFLINE_EVENTS_KEY)) || {};
    } catch {
        return {};
    }
}

function storeOfflineEvent(ev) {
    const all = getOfflineEvents();
    all[ev.id] = {
        id: ev.id, uid: ev.uid || '', title: ev.title, type: ev.type, date: ev.date,
        blocks: ev.blocks || [], emergencyTracks: ev.emergencyTracks || []
    };
    try {
        localStorage.setItem(OFFLINE_EVENTS_KEY, JSON.stringify(all));
    } catch (error) {
        console.warn("Не удалось сохранить копию мероприятия:", error);
    }
}

function removeOfflineEvent(id) {
    const all = getOfflineEvents();
    delete all[id];
    try { localStorage.setItem(OFFLINE_EVENTS_KEY, JSON.stringify(all)); } catch { /* не критично */ }
}

function eventFileTracks(ev) {
    const seen = new Set();
    return [...(ev.blocks || []).flatMap(b => b.tracks || []), ...(ev.emergencyTracks || [])]
        .filter(t => t.source === 'file' && !seen.has(t.audio) && seen.add(t.audio));
}

async function countCachedFiles(ev) {
    const files = eventFileTracks(ev);
    if (!('caches' in window) || files.length === 0) return { cached: 0, total: files.length };
    try {
        const cache = await caches.open(FILES_CACHE);
        const hits = await Promise.all(files.map(t => cache.match(t.audio, { ignoreVary: true }).catch(() => null)));
        return { cached: hits.filter(Boolean).length, total: files.length };
    } catch {
        return { cached: 0, total: files.length };
    }
}

async function downloadEventForOffline(button) {
    const ev = currentEvent;
    if (!('caches' in window)) {
        alert('Этот браузер не умеет сохранять файлы для офлайна.');
        return;
    }
    // Просим браузер не вычищать скачанное при нехватке места
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    storeOfflineEvent(ev);

    const files = eventFileTracks(ev);
    const cache = await caches.open(FILES_CACHE);
    let done = 0;
    let failed = 0;
    button.disabled = true;
    for (const track of files) {
        setIconLabel(button, 'download', `Скачиваем ${done + failed + 1} из ${files.length}…`);
        try {
            if (!(await cache.match(track.audio, { ignoreVary: true }))) {
                const response = await fetch(track.audio);
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                await cache.put(track.audio, response);
            }
            done++;
        } catch (error) {
            failed++;
            console.error("Не удалось скачать:", track.name, error);
        }
    }
    button.disabled = false;
    if (currentEvent === ev && !eventsView.classList.contains('hidden')) renderEventDetail();
    if (failed) alert(`Не скачались ${failed} из ${files.length} файлов — попробуйте ещё раз при хорошей сети.`);
}

// Подпись под кнопкой: сколько своих файлов уже на устройстве и что с YouTube
async function renderOfflineStatus(ev, node) {
    const files = eventFileTracks(ev);
    const { cached, total } = await countCachedFiles(ev);
    let cache = null;
    try { if ('caches' in window) cache = await caches.open(FILES_CACHE); } catch { /* показываем все файлы как несохранённые */ }
    const cachedUrls = new Set();
    if (cache) await Promise.all(files.map(async track => {
        try { if (await cache.match(track.audio, { ignoreVary: true })) cachedUrls.add(track.audio); } catch { /* считается отсутствующим */ }
    }));
    const saved = Boolean(getOfflineEvents()[ev.id]);
    const backupExists = Boolean(latestAutoBackup(localStorage, ev.uid || 'offline', ev.id));
    let soundTestAt = 0;
    try {
        const testAt = Number(localStorage.getItem(`minimal-events:sound-test:${ev.id}`)) || 0;
        if (Date.now() - testAt < 24 * 60 * 60 * 1000) soundTestAt = testAt;
    } catch { /* приватный режим */ }
    const readiness = buildReadiness({
        fileTracks: files,
        cachedUrls,
        blocks: ev.blocks,
        scenarioSaved: saved,
        backupExists,
        soundSupported: Boolean(window.AudioContext || window.webkitAudioContext),
        soundTestAt
    });
    const heading = el('strong', { class: readiness.readyOffline ? 'readiness-title ready' : 'readiness-title partial' },
        readiness.readyOffline ? '✅ Полностью готово к офлайну' : '⚠️ Частичная готовность — проверьте пункты ниже');
    const checks = el('ul', { class: 'readiness-checks' }, ...readiness.checks.map(check =>
        el('li', { class: check.ok ? 'check-ok' : 'check-warning' },
            check.ok ? '✅ ' : '⚠️ ', check.label)));
    node.replaceChildren(heading, checks);
    node.dataset.ready = String(readiness.readyOffline && saved);
}

function renderEventsList() {
    const typeSelect = el('select', { name: 'type' },
        ...Object.entries(EVENT_TYPES).map(([value, info]) => el('option', { value }, info.label)));

    const form = el('form', { class: 'event-create' },
        el('input', { name: 'title', type: 'text', placeholder: 'Название мероприятия', required: true }),
        el('div', { class: 'event-create-row' },
            typeSelect,
            el('input', { name: 'date', type: 'date' })),
        el('button', { type: 'submit', class: 'primary-btn' }, ico('plus'), 'Создать по шаблону'));
    form.addEventListener('submit', (e) => {
        e.preventDefault();
        createEvent(form.elements.title.value.trim(), form.elements.type.value, form.elements.date.value);
    });

    const list = events.length === 0
        ? el('p', { class: 'status' }, 'Мероприятий пока нет')
        : el('div', {}, ...events.map(ev => {
            const info = eventTypeInfo(ev.type);
            return el('button', { class: 'event-card', dataset: { action: 'open-event', id: ev.id } },
                el('span', { class: 'event-icon' }, ico(info.icon)),
                el('span', { class: 'event-card-info' },
                    el('strong', {}, ev.title),
                    el('span', {}, `${formatEventDate(ev.date)} · ${info.label} · блоков: ${(ev.blocks || []).length}`)));
        }));

    eventsView.replaceChildren(form,
        el('button', { type: 'button', class: 'ghost-btn', dataset: { action: 'import-backup' } }, ico('download'), 'Импортировать резервную копию'),
        list);
}

async function createEvent(title, type, date) {
    if (!title) return;
    const blocks = eventTypeInfo(type).blocks.map(([blockTitle, loop, game = '']) => ({
        id: newBlockId(), title: blockTitle, time: '', loop, game, tracks: []
    }));
    try {
        const fb = await loadFirebase();
        await fb.authReady;
        const data = { uid: fb.getCurrentUser().uid, title, type, date, blocks, createdAt: Date.now() };
        const ref = await fb.addDoc(fb.collection(fb.db, "events"), data);
        const ev = { id: ref.id, ...data };
        ev._autoBackupCount = pushAutoBackup(localStorage, data.uid, ev);
        events.push(ev);
        openEvent(ev);
    } catch (error) {
        console.error("Ошибка создания мероприятия:", error);
        alert("Не удалось создать мероприятие.");
    }
}

function openEvent(ev) {
    // Старые или повреждённые документы могут быть без блоков/треков — не падаем на них
    ev.blocks = (ev.blocks || []).map(b => ({ ...b, tracks: b.tracks || [] }));
    ev.emergencyTracks = Array.isArray(ev.emergencyTracks) ? ev.emergencyTracks : [];
    currentEvent = ev;
    eventSaveRevision++;
    setEventSaveState(eventsOffline ? 'local' : 'saved');
    clearUndoEventSnapshot();
    pushAutoBackup(localStorage, currentEvent.uid || 'offline', currentEvent);
    startRequests(ev);
    renderEventDetail();
    window.scrollTo(0, 0);
}

// Сохраняем мероприятие целиком — блоков немного, а так проще не разъехаться
async function saveEvent({ retryRemote = false } = {}) {
    if (!currentEvent) return;
    const revision = ++eventSaveRevision;
    setEventSaveState('saving', revision);
    if (eventsOffline && (!navigator.onLine || !retryRemote)) {
        currentEvent._autoBackupCount = pushAutoBackup(localStorage, currentEvent.uid || 'offline', currentEvent);
        storeOfflineEvent(currentEvent);
        setEventSaveState('local', revision);
        return;
    }
    if (!navigator.onLine) {
        preserveCurrentEventOffline();
        setEventSaveState('local', revision);
        showConnectionStatus(
            'offline',
            'Нет интернета. Изменения сохранены на устройстве; синхронизируйте их после подключения.'
        );
        return;
    }

    const wasOffline = eventsOffline;
    pendingEventSaves++;
    try {
        const fb = await loadFirebase();
        await fb.authReady;
        currentEvent._autoBackupCount = pushAutoBackup(localStorage, fb.getCurrentUser().uid, currentEvent);
        const { id, title, date, type, blocks, emergencyTracks } = currentEvent;
        await fb.updateDoc(fb.doc(fb.db, "events", id), { title, date, type, blocks, emergencyTracks });
        eventsOffline = false;
        setEventSaveState('saved', revision);
        if (getOfflineEvents()[id]) storeOfflineEvent(currentEvent);
        syncPublicTitle(currentEvent);
        if (wasOffline && !eventsView.classList.contains('hidden')) {
            renderEventDetail();
        }
        if (wasOffline) {
            showConnectionStatus('online', 'Изменения мероприятия синхронизированы.');
            connectionStatusTimer = setTimeout(hideConnectionStatus, 5000);
        }
    } catch (error) {
        console.error("Ошибка сохранения мероприятия:", error);
        if (!navigator.onLine || ['unavailable', 'deadline-exceeded', 'network-request-failed'].includes(error?.code)) {
            preserveCurrentEventOffline();
            setEventSaveState('local', revision);
            showConnectionStatus(
                'offline',
                'Сервер недоступен. Изменения сохранены на устройстве; повторите синхронизацию позже.',
                navigator.onLine ? 'Повторить' : ''
            );
            return;
        }
        setEventSaveState('error', revision);
        alert("Не удалось сохранить изменения.");
    } finally {
        pendingEventSaves = Math.max(0, pendingEventSaves - 1);
    }
}

function undoEventChange() {
    if (!currentEvent || !undoEventSnapshot) return;
    const restored = undoEventSnapshot;
    clearUndoEventSnapshot();
    Object.assign(currentEvent, restored);
    saveEvent();
    renderEventDetail();
}

function downloadJson(filename, value) {
    const blob = new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportCurrentEvent() {
    if (!currentEvent) return;
    const safeTitle = currentEvent.title.replace(/[^\p{L}\p{N}-]+/gu, '-').replace(/^-|-$/g, '') || 'event';
    downloadJson(`${safeTitle}-minimal-events.json`, makeEventBackup(currentEvent));
}

async function restoreLatestEventBackup() {
    if (!currentEvent) return;
    try {
        const fb = await loadFirebase();
        await fb.authReady;
        const backup = latestAutoBackup(localStorage, fb.getCurrentUser().uid, currentEvent.id);
        if (!backup) {
            alert('На этом устройстве пока нет автокопии. Можно импортировать ранее экспортированный JSON.');
            return;
        }
        if (!confirm(`Восстановить автокопию от ${new Date(backup.createdAt).toLocaleString('ru-RU')}? Текущая версия останется в истории автокопий.`)) return;
        const restored = parseEventBackup(backup);
        Object.assign(currentEvent, restored);
        saveEvent();
        renderEventDetail();
    } catch (error) {
        console.error('Ошибка восстановления автокопии:', error);
        alert(error.message || 'Не удалось восстановить автокопию.');
    }
}

document.getElementById('backup-file').addEventListener('change', async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    try {
        if (file.size > 5 * 1024 * 1024) {
            throw new TypeError('Резервная копия слишком большая (максимум 5 МБ).');
        }
        const backup = parseEventBackup(await file.text());
        const fb = await loadFirebase();
        await fb.authReady;
        const uid = fb.getCurrentUser().uid;
        if (!confirm(`Импортировать «${backup.title}» как новое мероприятие?`)) return;
        const data = { ...backup, uid, createdAt: Date.now() };
        const ref = await fb.addDoc(fb.collection(fb.db, 'events'), data);
        const imported = { id: ref.id, ...data };
        pushAutoBackup(localStorage, uid, imported);
        events.push(imported);
        openEvent(imported);
    } catch (error) {
        console.error('Ошибка импорта резервной копии:', error);
        alert(error.message || 'Не удалось импортировать мероприятие.');
    }
});

async function startRehearsal() {
    if (!currentEvent || !currentEvent.blocks.length) {
        alert('Добавьте в программу хотя бы один блок для репетиции.');
        return;
    }
    setRehearsalMode(true);
    openShowMode();
    updateRehearsalState();
    const first = currentEvent.blocks.findIndex(block => block.tracks.length || block.game);
    playBlock(first < 0 ? 0 : first);
}

function renderEventDetail() {
    const ev = currentEvent;
    const info = eventTypeInfo(ev.type);
    const offlineStatus = el('section', { class: 'offline-status readiness-panel', 'aria-live': 'polite' }, 'Проверяем готовность…');

    const header = el('div', { class: 'event-header' },
        el('button', { class: 'link-btn', dataset: { action: 'back' } }, ico('arrowLeft'), 'Все мероприятия'),
        el('input', {
            class: 'event-title-input',
            value: ev.title,
            dataset: { field: 'title' },
            'aria-label': 'Название мероприятия'
        }),
        el('div', { class: 'event-save-status', id: 'event-save-status', 'aria-live': 'polite' },
            EVENT_SAVE_LABELS[eventsOffline ? 'local' : 'saved']),
        undoEventSnapshot
            ? el('button', { class: 'ghost-btn event-undo', dataset: { action: 'undo-event-change' } },
                ico('arrowLeft'), 'Отменить последнее действие')
            : null,
        el('div', { class: 'event-meta' },
            el('span', { class: 'event-type' }, ico(info.icon), info.label),
            el('input', {
                type: 'date',
                value: ev.date || '',
                dataset: { field: 'date' },
                'aria-label': 'Дата мероприятия'
            })),
        el('div', { class: 'event-actions' },
            el('button', { class: 'primary-btn', dataset: { action: 'show' } }, ico('stage'), 'Режим ведущего'),
            el('button', { class: 'ghost-btn', dataset: { action: 'rehearsal' } }, ico('play'), 'Репетиция'),
            el('button', { class: 'ghost-btn', dataset: { action: 'test-sound' } }, ico('signal'), 'Проверка звука'),
            el('button', { class: 'ghost-btn', dataset: { action: 'import-event-folder' } }, ico('folder'), 'Импорт папки'),
            el('button', { class: 'ghost-btn', dataset: { action: 'import-event-m3u' } }, ico('download'), 'M3U + файлы'),
            el('button', { class: 'ghost-btn', dataset: { action: 'set-emergency' } }, ico('signal'), `Аварийный плейлист (${ev.emergencyTracks.length})`),
            el('button', { class: 'ghost-btn', dataset: { action: 'play-emergency' }, disabled: !ev.emergencyTracks.length }, ico('play'), 'Запустить аварийный'),
            el('button', { class: 'ghost-btn', dataset: { action: 'duplicate' }, title: 'Копия сценария с треками' }, ico('copy'), 'Копия'),
            el('button', { class: 'ghost-btn', dataset: { action: 'export-backup' } }, ico('download'), 'Экспорт JSON'),
            el('button', { class: 'ghost-btn', dataset: { action: 'restore-backup' } }, ico('arrowLeft'), 'Восстановить автокопию'),
            el('button', { class: 'ghost-btn icon-only', dataset: { action: 'delete-event' }, 'aria-label': 'Удалить мероприятие' }, ico('trash'))),
        el('button', { class: 'ghost-btn', dataset: { action: 'download' } }, ico('download'), 'Скачать для офлайна'),
        offlineStatus,
        eventsOffline ? el('p', { class: 'offline-note' }, 'Нет сети — открыта скачанная копия, изменения не сохранятся') : null);
    renderOfflineStatus(ev, offlineStatus);

    // Сценарий — лента времени: у каждого блока строка «время · название · что звучит»
    // и кнопка запуска; настройки блока раскрываются по нажатию на строку
    const blocks = ev.blocks.map((block, i) => {
        const isPlaying = playingBlock && playingBlock.eventId === ev.id && playingBlock.blockId === block.id;
        const isOpen = openBlockId === block.id;
        const tracks = block.tracks.length === 0
            ? el('p', { class: 'block-empty' }, 'Без музыки — тишина')
            : el('ol', { class: 'block-tracks' }, ...block.tracks.map((track, t) =>
                el('li', {},
                    el('button', { class: 'mini-btn', dataset: { action: 'play-track', block: i, track: t }, 'aria-label': 'Играть' }, ico('play')),
                    el('span', { class: 'block-track-name' }, track.source === 'file' ? ico('folder') : null, track.name),
                    el('label', { class: 'cue-control' }, 'Старт, сек',
                        el('input', { type: 'number', min: 0, step: 1, value: Number(track.cueIn) || 0,
                            dataset: { field: 'cue-in', block: i, track: t }, 'aria-label': `Начало фрагмента ${track.name}` })),
                    el('label', { class: 'cue-control' }, 'Конец, сек',
                        el('input', { type: 'number', min: 0, step: 1, value: Number(track.cueOut) || 0,
                            dataset: { field: 'cue-out', block: i, track: t }, 'aria-label': `Конец фрагмента ${track.name}` })),
                    el('button', { class: 'mini-btn', dataset: { action: 'remove-track', block: i, track: t }, 'aria-label': 'Убрать' }, ico('close')))));

        const head = el('div', { class: 'tl-row' },
            el('button', { class: 'tl-head', dataset: { action: 'toggle-block', block: i }, 'aria-expanded': String(isOpen) },
                el('span', { class: block.time ? 'tl-time' : 'tl-time empty' }, block.time || '—'),
                el('span', { class: 'tl-main' },
                    el('span', { class: 'tl-title' }, block.title),
                    el('span', { class: 'tl-sub' }, ico(blockKindIcon(block)), blockSummary(block))),
                ico('chevron', 'tl-chevron')),
            el('button', { class: 'play-btn', innerHTML: ICONS.play, dataset: { action: 'play-block', block: i }, 'aria-label': `Запустить «${block.title}»` }));

        if (!isOpen) return el('div', { class: isPlaying ? 'tl-block playing' : 'tl-block' }, head);

        const body = el('div', { class: 'tl-body' },
            el('div', { class: 'block-row' },
                el('input', { type: 'time', value: block.time || '', dataset: { field: 'time', block: i }, 'aria-label': 'Время' }),
                el('input', { class: 'block-title-input', value: block.title, dataset: { field: 'block-title', block: i }, 'aria-label': 'Название блока' })),
            el('div', { class: 'block-row block-tools' },
                el('select', { dataset: { field: 'loop', block: i } },
                    el('option', { value: 'loop', selected: block.loop }, 'Фон по кругу'),
                    el('option', { value: 'once', selected: !block.loop }, 'Сигнал, один раз')),
                el('button', { class: 'mini-btn', dataset: { action: 'move-up', block: i }, disabled: i === 0, 'aria-label': 'Выше' }, ico('arrowUp')),
                el('button', { class: 'mini-btn', dataset: { action: 'move-down', block: i }, disabled: i === ev.blocks.length - 1, 'aria-label': 'Ниже' }, ico('arrowDown')),
                el('button', { class: 'mini-btn', dataset: { action: 'remove-block', block: i }, 'aria-label': 'Удалить блок' }, ico('trash'))),
            el('div', { class: 'block-row block-tools' },
                el('select', { dataset: { field: 'game', block: i } },
                    ...Object.entries(GAMES).map(([value, g]) =>
                        el('option', { value, selected: (block.game || '') === value }, g.label)))),
            block.game ? el('p', { class: 'block-game-hint' }, GAMES[block.game].hint) : null,
            block.game === 'bingo' ? el('div', { class: 'block-row' },
                el('button', { class: 'ghost-btn', dataset: { action: 'bingo-print', block: i } }, ico('printer'), 'Карточки'),
                el('button', { class: 'ghost-btn', dataset: { action: 'bingo-qr', block: i } }, ico('phone'), 'На телефоны')) : null,
            tracks,
            el('button', { class: 'link-btn', dataset: { action: 'pick', block: i } }, ico('plus'), 'Добавить трек'));
        return el('div', { class: `tl-block open${isPlaying ? ' playing' : ''}` }, head, body);
    });

    renderRequestsPanel();
    eventsView.replaceChildren(header, requestsPanel,
        el('h3', { class: 'timeline-title' }, 'Программа вечера'),
        el('div', { class: 'timeline' }, ...blocks),
        el('button', { class: 'ghost-btn add-block-btn', dataset: { action: 'add-block' } }, ico('plus'), 'Добавить блок'));
}

// Какой блок раскрыт на ленте (настройки видны только у него)
let openBlockId = null;

function blockKindIcon(block) {
    if (block.game && block.tracks.length) return GAMES[block.game].icon;
    if (block.tracks.length === 0) return 'silence';
    return block.loop ? 'loop' : 'signal';
}

// Что звучит в блоке — одной строкой под названием
function blockSummary(block) {
    const n = block.tracks.length;
    if (n === 0) return 'Тишина';
    const count = `${n} ${plural(n, 'трек', 'трека', 'треков')}`;
    if (block.game) return `${GAMES[block.game].label} · ${count}`;
    return `${count} · ${block.loop ? 'по кругу' : 'один раз'}`;
}

eventsView.addEventListener('click', (e) => {
    const target = e.target.closest('[data-action]');
    if (!target || target.disabled) return;
    const { action } = target.dataset;
    const blockIndex = Number(target.dataset.block);
    const block = currentEvent && currentEvent.blocks[blockIndex];

    switch (action) {
        case 'open-event': {
            const ev = events.find(item => item.id === target.dataset.id);
            if (ev) openEvent(ev);
            break;
        }
        case 'back':
            loadEvents();
            break;
        case 'show':
            openShowMode();
            break;
        case 'download':
            downloadEventForOffline(target);
            break;
        case 'import-backup':
            document.getElementById('backup-file').click();
            break;
        case 'export-backup':
            exportCurrentEvent();
            break;
        case 'restore-backup':
            restoreLatestEventBackup();
            break;
        case 'rehearsal':
            startRehearsal();
            break;
        case 'test-sound':
            if (!soundboard.play('bell')) {
                alert('Звуковая проверка недоступна в этом браузере.');
            } else {
                try { localStorage.setItem(`minimal-events:sound-test:${currentEvent.id}`, String(Date.now())); } catch { /* приватный режим */ }
                renderEventDetail();
            }
            break;
        case 'import-event-folder':
            eventAudioFolderInput.click();
            break;
        case 'import-event-m3u':
            eventAudioFileInput.click();
            break;
        case 'set-emergency': {
            const block = currentEvent.blocks.find(item => item.id === openBlockId) || currentEvent.blocks[0];
            const tracks = (block?.tracks || []).filter(track => track.source === 'file');
            if (!tracks.length) {
                alert('В выбранном блоке нет локальных аудиофайлов. Импортируйте свои файлы или откройте нужный блок.');
                break;
            }
            const existing = new Set(currentEvent.emergencyTracks.map(track => track.audio));
            currentEvent.emergencyTracks.push(...tracks.filter(track => !existing.has(track.audio)).map(track => ({ ...track })));
            saveEvent();
            renderEventDetail();
            break;
        }
        case 'play-emergency':
            if (currentEvent.emergencyTracks.length) {
                startList(0, currentEvent.emergencyTracks.map(track => ({ ...track })), false, { loop: true });
                if (showMode.classList.contains('open')) renderShowNow('Аварийный плейлист');
            }
            break;
        case 'duplicate':
            duplicateEvent();
            break;
        case 'bingo-print':
            printBingoCards(block);
            break;
        case 'bingo-qr':
            publishBingo(currentEvent, block).then(ok => {
                if (ok) openQrFullscreen(bingoUrl(currentEvent.id), 'Карточка бинго');
            });
            break;
        case 'delete-event':
            if (confirm(`Удалить «${currentEvent.title}»?`)) deleteEvent();
            break;
        case 'play-block':
            playBlock(blockIndex);
            break;
        case 'play-track':
            playBlock(blockIndex, Number(target.dataset.track));
            break;
        case 'remove-track':
            setUndoEventSnapshot();
            block.tracks.splice(Number(target.dataset.track), 1);
            saveEvent();
            renderEventDetail();
            break;
        case 'move-up':
        case 'move-down': {
            const to = action === 'move-up' ? blockIndex - 1 : blockIndex + 1;
            const blocks = currentEvent.blocks;
            [blocks[blockIndex], blocks[to]] = [blocks[to], blocks[blockIndex]];
            saveEvent();
            renderEventDetail();
            break;
        }
        case 'remove-block':
            if (block.tracks.length === 0 || confirm(`Удалить блок «${block.title}» вместе с треками?`)) {
                setUndoEventSnapshot();
                currentEvent.blocks.splice(blockIndex, 1);
                saveEvent();
                renderEventDetail();
            }
            break;
        case 'undo-event-change':
            undoEventChange();
            break;
        case 'add-block': {
            const id = newBlockId();
            currentEvent.blocks.push({ id, title: 'Новый блок', time: '', loop: true, tracks: [] });
            openBlockId = id; // новый блок сразу раскрыт — его надо назвать и наполнить
            saveEvent();
            renderEventDetail();
            break;
        }
        case 'toggle-block':
            openBlockId = openBlockId === block.id ? null : block.id;
            renderEventDetail();
            break;
        case 'pick':
            pickTarget = { blockId: block.id };
            navSearch.click();
            break;
    }
});

eventsView.addEventListener('change', (e) => {
    const { field } = e.target.dataset;
    if (!field || !currentEvent) return;
    const block = currentEvent.blocks[Number(e.target.dataset.block)];
    const value = e.target.value;

    if (field === 'cue-in' || field === 'cue-out') {
        const track = block?.tracks[Number(e.target.dataset.track)];
        if (!track) return;
        track[field === 'cue-in' ? 'cueIn' : 'cueOut'] = Math.max(0, Number(value) || 0);
        if (field === 'cue-in' && track.cueOut && track.cueOut <= track.cueIn) track.cueOut = 0;
        saveEvent();
        return;
    }
    if (field === 'title') currentEvent.title = value.trim() || currentEvent.title;
    else if (field === 'date') currentEvent.date = value;
    else if (field === 'time') block.time = value;
    else if (field === 'block-title') block.title = value.trim() || block.title;
    else if (field === 'loop') block.loop = value === 'loop';
    if (block && ['time', 'block-title', 'loop'].includes(field)) {
        // Строку блока на ленте обновляем на месте: полная перерисовка во время
        // ввода времени сбивала бы фокус с поля
        const row = e.target.closest('.tl-block');
        if (row) {
            const time = row.querySelector('.tl-time');
            time.textContent = block.time || '—';
            time.classList.toggle('empty', !block.time);
            row.querySelector('.tl-title').textContent = block.title;
            row.querySelector('.tl-sub').replaceChildren(ico(blockKindIcon(block)), blockSummary(block));
        }
    }
    if (field === 'game') {
        block.game = value;
        saveEvent();
        renderEventDetail(); // подсказка и кнопки бинго зависят от игры
        return;
    }
    saveEvent();
});

async function deleteEvent() {
    const id = currentEvent.id;
    try {
        const fb = await loadFirebase();
        await fb.deleteDoc(fb.doc(fb.db, "events", id));
        // Ссылка у гостей перестанет работать вместе с мероприятием
        // Не полагаемся на загруженные publicEvent/requests — удаление могли нажать раньше
        const publicRef = fb.doc(fb.db, "public_events", id);
        if ((await fb.getDoc(publicRef).catch(() => null))?.exists()) await fb.deleteDoc(publicRef).catch(() => {});
        const eventRequests = await fb.getDocs(fb.query(fb.collection(fb.db, "requests"),
            fb.where("ownerUid", "==", fb.getCurrentUser().uid), fb.where("eventId", "==", id))).catch(() => null);
        if (eventRequests) await Promise.all(eventRequests.docs.map(d => fb.deleteDoc(d.ref).catch(() => {})));
        removeOfflineEvent(id);
        if (playingBlock && playingBlock.eventId === id) playingBlock = null;
        loadEvents();
    } catch (error) {
        console.error("Ошибка удаления мероприятия:", error);
        alert("Не удалось удалить мероприятие.");
    }
}

// Блок, в который сейчас добавляем треки, или null: открыли другое мероприятие,
// вернулись к списку или удалили блок — тогда кнопки «＋» не показываем вовсе
function pickBlock() {
    if (!pickTarget || !currentEvent) return null;
    return currentEvent.blocks.find(b => b.id === pickTarget.blockId) || null;
}

// Плашка «Добавляете в блок …» над поиском/библиотекой, пока выбираем треки
function renderPickBanner(view) {
    const block = pickBlock();
    if (!block || view === 'events') {
        pickBanner.classList.add('hidden');
        return;
    }
    pickBanner.replaceChildren(
        el('span', {}, `Добавляете в «${block.title}» · треков: ${block.tracks.length}`),
        el('button', { class: 'primary-btn', dataset: { action: 'pick-done' } }, 'Готово'));
    pickBanner.classList.remove('hidden');
}

pickBanner.addEventListener('click', (e) => {
    if (!e.target.closest('[data-action="pick-done"]')) return;
    pickTarget = null;
    navEvents.click();
});

function addTrackToPickTarget(track, btn) {
    const block = pickBlock();
    if (!block || !track) return;
    block.tracks.push({
        id: track.id, name: track.name, artist_name: track.artist_name, audio: track.audio,
        // undefined Firestore не примет — поле source пишем только у своих файлов
        ...(track.source === 'file' ? { source: 'file', fileKey: track.fileKey } : {})
    });
    saveEvent();
    btn.innerHTML = ICONS.check;
    btn.disabled = true;
    renderPickBanner('search');
}

// Новое затухание отменяет незаконченное: двойное нажатие «Следующий блок» или
// смена блока посреди отрывка квиза иначе запускали бы оба callback'а, а второе
// затухание начиналось бы с уже убавленной громкости и так её и оставляло
let activeFade = null; // { timer, startVolume, source }

// Отменяет затухание вместе с отложенным действием и возвращает громкость
function cancelFade() {
    if (!activeFade) return;
    clearInterval(activeFade.timer);
    if (activeFade.source === currentSource) playerSetVolume(activeFade.startVolume);
    activeFade = null;
}

// Плавно уводит громкость в ноль, затем вызывает callback (смена блока без обрыва звука)
function fadeOutThen(callback, ms = 1200) {
    let startVolume = null;
    if (activeFade) {
        clearInterval(activeFade.timer);
        if (activeFade.source === currentSource) startVolume = activeFade.startVolume;
        activeFade = null;
    }
    if (!playerIsPlaying()) {
        if (startVolume !== null) playerSetVolume(startVolume);
        callback();
        return;
    }
    const steps = 12;
    if (startVolume === null) startVolume = playerGetVolume();
    const fadingSource = currentSource;
    let step = 0;
    const fade = { startVolume, source: fadingSource };
    activeFade = fade;
    const timer = fade.timer = setInterval(() => {
        step++;
        // Источник сменился посреди затухания — громкость нового трека не трогаем
        if (currentSource === fadingSource) playerSetVolume(Math.round(startVolume * (1 - step / steps)));
        if (step >= steps) {
            clearInterval(timer);
            activeFade = null;
            callback();
            // Если callback только поставил на паузу — возвращаем громкость,
            // иначе после «Играть» музыка продолжится беззвучно. Если же callback
            // переключил источник (YouTube ↔ файл), громкость нового уже выставлена
            if (currentSource === fadingSource) playerSetVolume(startVolume);
        }
    }, ms / steps);
}

function playBlock(blockIndex, trackIndex = 0, startAt = 0) {
    const ev = currentEvent;
    const block = ev && ev.blocks[blockIndex];
    if (!block) return;

    if (block.game && block.tracks.length && !showMode.classList.contains('open')) openShowMode();
    fadeOutThen(() => {
        stopGame();
        if (block.tracks.length && block.game) {
            startGame(ev, block, trackIndex);
        } else if (block.tracks.length === 0) {
            // Блок-тишина: просто останавливаем музыку
            playingBlock = { eventId: ev.id, blockId: block.id };
            activeQueue = null;
            playerPause();
            renderShowNow('Тишина');
        } else {
            // Копия треков — пометки «недоступен» не должны попасть в сохранённое мероприятие
            const tracks = block.tracks.map(t => ({ ...t }));
            if (startAt > 0 && tracks[trackIndex]) tracks[trackIndex].cueIn = startAt;
            startList(trackIndex, tracks, false, { loop: block.loop, block: { eventId: ev.id, blockId: block.id } });
        }
        if (!eventsView.classList.contains('hidden') && currentEvent === ev) renderEventDetail();
        renderShowBlocks();
    });
}

// --- 12. РЕЖИМ ВЕДУЩЕГО ---
// Полноэкранный пульт: видно видео (YouTube требует видимый плеер), текущий блок,
// большая кнопка «Следующий блок» и весь сценарий. Экран не гаснет (Wake Lock).
const showMode = document.getElementById('show-mode');
const showEventTitle = document.getElementById('show-event-title');
const showClose = document.getElementById('show-close');
let showModeReturnFocus = null;
const showClock = document.getElementById('show-clock');
const showBlockTitle = document.getElementById('show-block-title');
const showTrackTitle = document.getElementById('show-track-title');
const showBlocks = document.getElementById('show-blocks');
const showPlayPause = document.getElementById('show-playpause');
const showVolume = document.getElementById('show-volume');
const showDuck = document.getElementById('show-duck');
const showRehearsal = document.getElementById('show-rehearsal');
const soundboard = new Soundboard();
let rehearsalMode = false;
let rehearsalPreviousVolume = null;
let clockTimer = null;
let wakeLock = null;

function openShowMode() {
    if (!currentEvent) return;
    if (!showMode.classList.contains('open')) {
        showModeReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        pushOverlayState('show-mode');
    }
    showEventTitle.textContent = currentEvent.title;
    showMode.classList.add('open');
    showMode.removeAttribute('inert');
    document.body.classList.add('show-open');
    updateClock();
    clearInterval(clockTimer); // повторное открытие не должно плодить таймеры
    clockTimer = setInterval(updateClock, 1000);
    syncWakeLock();
    renderShowNow();
    renderShowBlocks();
    updateRehearsalState();
    updateShowPlayPause();
    showClose.focus({ preventScroll: true });
}

function closeShowMode(fromHistory = false) {
    if (!showMode.classList.contains('open')) return;
    if (!fromHistory) popOverlayState('show-mode');
    showMode.classList.remove('open');
    showMode.setAttribute('inert', '');
    document.body.classList.remove('show-open');
    setRehearsalMode(false);
    clearInterval(clockTimer);
    syncWakeLock(); // если включено «Не гасить экран», замок остаётся
    if (currentEvent && !eventsView.classList.contains('hidden')) renderEventDetail();
    const returnTarget = showModeReturnFocus;
    showModeReturnFocus = null;
    if (returnTarget?.isConnected && !returnTarget.closest('.hidden, [inert]')) {
        returnTarget.focus({ preventScroll: true });
    } else {
        eventsView.querySelector('[data-action="show"]')?.focus({ preventScroll: true });
    }
}

function updateRehearsalState() {
    showRehearsal.textContent = rehearsalMode ? 'Репетиция: вкл.' : 'Репетиция';
    showRehearsal.setAttribute('aria-pressed', String(rehearsalMode));
    showMode.classList.toggle('is-rehearsal', rehearsalMode);
}

function setRehearsalMode(enabled) {
    const next = Boolean(enabled);
    if (next === rehearsalMode) return;
    if (next) {
        rehearsalPreviousVolume = masterVolume;
        masterVolume = Math.min(masterVolume, 35);
    } else if (rehearsalPreviousVolume !== null) {
        masterVolume = rehearsalPreviousVolume;
        rehearsalPreviousVolume = null;
    }
    rehearsalMode = next;
    showVolume.value = String(masterVolume);
    playerSetVolume(masterVolume);
    updateRehearsalState();
}

function renderSoundboard() {
    const heading = el('h3', {}, 'Звуковые эффекты · клавиши 1–8');
    const makeButtons = () => SOUNDBOARD_ITEMS.map(([name, label], index) => {
        const button = el('button', {
            type: 'button',
            class: 'soundboard-btn',
            dataset: { sound: name },
            'aria-label': `${label}, клавиша ${index + 1}`
        }, label);
        button.addEventListener('click', () => soundboard.play(name));
        return button;
    });
    document.getElementById('show-soundboard').replaceChildren(heading, ...makeButtons());
    document.getElementById('desktop-soundboard').replaceChildren(...makeButtons());
}
renderSoundboard();
attachHostHotkeys(document, {
    isOpen: () => showMode.classList.contains('open'),
    sounds: soundboard,
    items: SOUNDBOARD_ITEMS,
    togglePlayback: () => showPlayPause.click(),
    nextBlock: () => document.getElementById('show-next').click()
});
showVolume.value = String(masterVolume);
showVolume.addEventListener('input', () => {
    masterVolume = clampVolume(showVolume.value);
    try { localStorage.setItem('minimal-events:volume', String(masterVolume)); } catch { /* приватный режим */ }
    playerSetVolume(masterVolume);
});
showDuck.addEventListener('click', () => {
    ducked = !ducked;
    showDuck.setAttribute('aria-pressed', String(ducked));
    showDuck.textContent = ducked ? 'Вернуть громкость' : 'Приглушить';
    playerSetVolume(masterVolume);
});
showRehearsal.addEventListener('click', () => {
    setRehearsalMode(!rehearsalMode);
});

document.getElementById('desktop-playpause').addEventListener('click', () => npPlayPause.click());
document.getElementById('desktop-stage').addEventListener('click', () => {
    if (!currentEvent) {
        navEvents.click();
        return;
    }
    openShowMode();
});
document.getElementById('desktop-requests').addEventListener('click', () => {
    if (!currentEvent) {
        navEvents.click();
        return;
    }
    openShowMode();
    document.getElementById('show-requests').click();
});

function updateClock() {
    showClock.textContent = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

// --- 12.1 НЕ ГАСИТЬ ЭКРАН (Screen Wake Lock) ---
// Экран не гаснет, пока приложение открыто (настройка «Не гасить экран», по
// умолчанию включена) и всегда — на пульте ведущего. На iPhone в Safari это
// работает с iOS 16.4, в приложении на экране «Домой» — с iOS 18.4.
// Замок снимается сам, когда приложение уходит в фон, — при возврате берём снова.
const KEEP_AWAKE_KEY = 'keep-screen-awake';
let wakeLockPending = false;

function wakeLockSupported() {
    return 'wakeLock' in navigator;
}

function keepAwakeSetting() {
    try { return localStorage.getItem(KEEP_AWAKE_KEY) !== 'off'; } catch { return true; }
}

function setKeepAwake(on) {
    try { localStorage.setItem(KEEP_AWAKE_KEY, on ? 'on' : 'off'); } catch { /* не критично */ }
    syncWakeLock();
}

// Нужен ли сейчас замок: страница на экране и (настройка включена или открыт пульт)
function wantWakeLock() {
    if (GUEST_EVENT_ID || BINGO_EVENT_ID) return false; // гостевые страницы — без этого
    return document.visibilityState === 'visible' && (keepAwakeSetting() || showMode.classList.contains('open'));
}

async function syncWakeLock() {
    if (!wakeLockSupported()) return;
    const held = wakeLock && !wakeLock.released;
    if (!wantWakeLock()) {
        if (held) wakeLock.release().catch(() => {});
        wakeLock = null;
        return;
    }
    if (held || wakeLockPending) return; // один замок, без «висящих» лишних
    wakeLockPending = true;
    try {
        const lock = await navigator.wakeLock.request('screen');
        // Пока ждали, замок мог стать не нужен (выключили настройку, закрыли пульт)
        if (!wantWakeLock()) lock.release().catch(() => {});
        else wakeLock = lock;
    } catch (error) {
        // Например, браузер разрешает только после касания экрана — попробуем при следующем
        console.warn("Не удалось запретить гашение экрана:", error);
    } finally {
        wakeLockPending = false;
    }
}

document.addEventListener('visibilitychange', syncWakeLock);
// Некоторые браузеры дают замок только в ответ на действие пользователя — повторяем
// попытку при касании, если замка ещё нет (проверка дешёвая, запроса без нужды нет)
document.addEventListener('pointerdown', () => {
    if (wakeLockSupported() && (!wakeLock || wakeLock.released) && wantWakeLock()) syncWakeLock();
}, { capture: true, passive: true });
syncWakeLock();

function currentBlockIndex() {
    if (!playingBlock || !currentEvent || playingBlock.eventId !== currentEvent.id) return -1;
    return currentEvent.blocks.findIndex(b => b.id === playingBlock.blockId);
}

function renderShowNow(status) {
    if (!showMode.classList.contains('open')) return;
    const index = currentBlockIndex();
    const block = index >= 0 ? currentEvent.blocks[index] : null;
    showBlockTitle.textContent = block ? block.title : 'Ничего не запущено';
    const track = activeQueue && activeQueue[activeQueueIndex];
    const hidden = activeGame && activeGame.type === 'quiz' && !activeGame.revealed;
    showTrackTitle.textContent = status || (block && track ? (hidden ? '??? — угадайте!' : track.name) : '');
    renderGame();
}

function renderShowBlocks() {
    if (!showMode.classList.contains('open') || !currentEvent) return;
    const current = currentBlockIndex();
    showBlocks.replaceChildren(...currentEvent.blocks.map((block, i) =>
        el('li', {},
            el('button', { class: i === current ? 'show-block current' : 'show-block', dataset: { block: i } },
                el('span', { class: 'show-block-time' }, block.time || '—'),
                el('span', { class: 'show-block-title' }, block.title),
                el('span', { class: 'show-block-kind' },
                    ico(block.game ? GAMES[block.game].icon : block.tracks.length === 0 ? 'silence' : (block.loop ? 'loop' : 'signal')))))));
    const currentEl = showBlocks.querySelector('.current');
    if (currentEl) currentEl.scrollIntoView({ block: 'nearest' });
}

function updateShowPlayPause() {
    const playing = playerIsPlaying();
    setIconLabel(showPlayPause, playing ? 'pause' : 'play', playing ? 'Пауза' : 'Играть');
}

showBlocks.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-block]');
    if (btn) playBlock(Number(btn.dataset.block));
});

document.getElementById('show-close').addEventListener('click', () => closeShowMode());
showMode.addEventListener('keydown', (event) =>
    trapDialogKeyboard(event, showMode, () => closeShowMode()));

document.getElementById('show-next').addEventListener('click', () => {
    if (!currentEvent || currentEvent.blocks.length === 0) return;
    const next = currentBlockIndex() + 1;
    if (next < currentEvent.blocks.length) playBlock(next);
});

showPlayPause.addEventListener('click', () => {
    if (playerIsPlaying()) {
        playerPause();
    } else if (!activeQueue && currentBlockIndex() >= 0) {
        playBlock(currentBlockIndex());
    } else {
        playerPlay();
    }
});

document.getElementById('show-stop').addEventListener('click', () => {
    fadeOutThen(() => {
        playerPause();
        renderShowNow('Остановлено');
    });
});

// --- 13. АККАУНТ: GOOGLE ИЛИ ПОЧТА (НЕОБЯЗАТЕЛЬНО) ---
// Без входа всё работает как раньше — на анонимном uid этого устройства.
// Вход нужен, чтобы видеть свои мероприятия, лайки и файлы на всех устройствах.
// - Первое устройство: анонимная сессия превращается в аккаунт (link), uid прежний.
// - Аккаунт уже есть (вход на втором устройстве): входим в него и переносим
//   туда всё, что было на этом устройстве без аккаунта.
const accountBtn = document.getElementById('account-btn');
const accountSheet = document.getElementById('account-sheet');
const accountDialog = accountSheet.querySelector('.sheet-card');
let accountReturnFocus = null;
let accountUid = null; // чей uid сейчас показан — чтобы перерисовать экраны при смене

const AUTH_ERRORS = {
    'auth/invalid-email': 'Неверный адрес почты',
    'auth/missing-password': 'Введите пароль',
    'auth/weak-password': 'Пароль должен быть не короче 6 символов',
    'auth/email-already-in-use': 'Аккаунт с этой почтой уже есть — нажмите «Войти»',
    'auth/invalid-credential': 'Неверная почта или пароль',
    'auth/wrong-password': 'Неверная почта или пароль',
    'auth/user-not-found': 'Неверная почта или пароль',
    'auth/too-many-requests': 'Слишком много попыток, попробуйте позже',
    'auth/popup-blocked': 'Браузер заблокировал окно входа — разрешите всплывающие окна',
    'auth/popup-closed-by-user': 'Окно входа закрыто',
    'auth/cancelled-popup-request': 'Окно входа закрыто',
    'auth/network-request-failed': 'Нет сети',
    'auth/credential-already-in-use': 'Этот аккаунт уже используется',
    'migrate-failed': 'Вы вошли, но перенести в аккаунт данные этого устройства не удалось'
};

function authErrorText(error) {
    return AUTH_ERRORS[error.code] || `Не получилось: ${error.message}`;
}

function isSignedIn(user) {
    return !!user && !user.isAnonymous;
}

function updateAccountButton(user) {
    if (isSignedIn(user)) {
        const name = user.displayName || user.email || 'Аккаунт';
        accountBtn.textContent = name.trim()[0].toUpperCase();
        accountBtn.classList.add('signed-in');
        accountBtn.setAttribute('aria-label', `Аккаунт: ${name}`);
    } else {
        accountBtn.textContent = 'Войти';
        accountBtn.classList.remove('signed-in');
        accountBtn.setAttribute('aria-label', 'Войти в аккаунт');
    }
}

// Сменился пользователь — перерисовываем открытый экран с его данными.
// force — данные того же пользователя изменились (перенесли с устройства)
function afterAuthChange(user, force = false) {
    updateAccountButton(user);
    if (accountUid === user.uid && !force) return;
    const firstTime = accountUid === null && !force;
    accountUid = user.uid;
    if (firstTime) return; // первый вход при загрузке — экраны и так грузят данные после authReady
    recentUploads.length = 0;
    recentlyDeleted.clear();
    currentEvent = null;
    // Подписка на заказы прежнего пользователя после выхода упала бы с отказом в
    // доступе, а «＋» продолжал бы целиться в блок чужого мероприятия
    stopRequests();
    pickTarget = null;
    renderPickBanner();
    if (navSearch.classList.contains('active') && lastSearchTracks) renderSearchResults();
    if (navLibrary.classList.contains('active')) loadLibrary();
    if (navEvents.classList.contains('active')) loadEvents();
}

accountBtn.addEventListener('click', openAccountSheet);
accountSheet.addEventListener('click', (e) => {
    if (e.target === accountSheet) closeAccountSheet(); // клик мимо карточки
});

async function openAccountSheet() {
    accountReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : accountBtn;
    accountSheet.classList.remove('hidden');
    renderAccountSheet(null, 'Загрузка…');
    accountSheet.querySelector('.sheet-close')?.focus({ preventScroll: true });
    try {
        const fb = await loadFirebase();
        await fb.authReady;
        const user = fb.getCurrentUser();
        afterAuthChange(user);
        renderAccountSheet(user);
    } catch (error) {
        renderAccountSheet(null, 'Нет связи с сервером входа');
    }
}

function closeAccountSheet() {
    accountSheet.classList.add('hidden');
    const returnTarget = accountReturnFocus;
    accountReturnFocus = null;
    if (returnTarget?.isConnected) returnTarget.focus({ preventScroll: true });
}

accountDialog.addEventListener('keydown', (event) =>
    trapDialogKeyboard(event, accountDialog, closeAccountSheet));

function renderAccountSheet(user, statusText = '') {
    const status = el('p', { class: 'account-status', id: 'account-status' }, statusText);
    const close = el('button', { class: 'sheet-close', 'aria-label': 'Закрыть', dataset: { action: 'close' } }, ico('close'));
    let body;

    if (isSignedIn(user)) {
        const via = user.providerData.some(p => p.providerId === 'google.com') ? 'через Google' : 'по почте';
        body = [
            el('h2', { id: 'account-title' }, 'Аккаунт'),
            el('p', {}, 'Вы вошли ', via, ': ', el('strong', {}, user.displayName || user.email)),
            user.displayName && user.email ? el('p', { class: 'account-email' }, user.email) : null,
            el('p', { class: 'account-hint' }, 'Мероприятия, «Моя музыка» и свои файлы доступны на всех устройствах, где вы вошли в этот аккаунт.'),
            el('button', { class: 'ghost-btn wide', dataset: { action: 'sign-out' } }, 'Выйти'),
            status
        ];
    } else {
        const form = el('form', { class: 'account-form', id: 'email-form' },
            el('input', {
                type: 'email',
                name: 'email',
                placeholder: 'Почта',
                autocomplete: 'email',
                required: true,
                'aria-label': 'Почта'
            }),
            el('input', {
                type: 'password',
                name: 'password',
                placeholder: 'Пароль (от 6 символов)',
                autocomplete: 'current-password',
                minLength: 6,
                'aria-label': 'Пароль'
            }),
            el('div', { class: 'account-row' },
                el('button', { type: 'submit', class: 'primary-btn', dataset: { action: 'email-login' } }, 'Войти'),
                el('button', { type: 'button', class: 'ghost-btn', dataset: { action: 'email-register' } }, 'Создать аккаунт')),
            el('button', { type: 'button', class: 'link-btn', dataset: { action: 'reset' } }, 'Забыли пароль?'));
        body = [
            el('h2', { id: 'account-title' }, 'Вход'),
            el('p', { class: 'account-hint' }, 'Сейчас вы без аккаунта — всё хранится только на этом устройстве. Войдите, чтобы видеть мероприятия и музыку на телефоне и компьютере. Можно продолжать и без входа.'),
            el('button', { class: 'google-btn', dataset: { action: 'google' } }, el('span', { class: 'google-g' }, 'G'), 'Войти через Google'),
            el('div', { class: 'account-divider' }, 'или по почте'),
            form,
            status,
            el('button', { class: 'link-btn wide', dataset: { action: 'close' } }, 'Продолжить без входа')
        ];
    }
    accountSheet.querySelector('.sheet-card').replaceChildren(close, ...body.filter(Boolean), screenSettingNode());
    if (!accountSheet.classList.contains('hidden') && !accountDialog.contains(document.activeElement)) {
        accountDialog.querySelector('.sheet-close')?.focus({ preventScroll: true });
    }
}

// Настройка «Не гасить экран» — внизу листа аккаунта
function screenSettingNode() {
    const supported = wakeLockSupported();
    return el('div', { class: 'sheet-setting' },
        el('label', { class: 'setting-row' },
            el('span', { class: 'setting-text' },
                el('strong', {}, 'Не гасить экран'),
                el('span', {}, supported
                    ? 'Пока приложение открыто, телефон не уходит в сон — как в навигаторе.'
                    : 'Этот браузер не умеет держать экран включённым. На iPhone нужна iOS 18.4 или новее.')),
            el('input', { type: 'checkbox', class: 'toggle', checked: supported && keepAwakeSetting(), disabled: !supported, dataset: { setting: 'keep-awake' } })));
}

accountSheet.addEventListener('change', (e) => {
    if (e.target.dataset.setting === 'keep-awake') setKeepAwake(e.target.checked);
});

function setAccountStatus(text, isError = false) {
    const status = document.getElementById('account-status');
    if (!status) return;
    status.textContent = text;
    status.classList.toggle('error', isError);
}

accountSheet.addEventListener('submit', (e) => {
    e.preventDefault();
    accountAction('email-login');
});

accountSheet.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    // Кнопку отправки формы обработает 'submit' (он же ловит Enter в поле пароля)
    if (!btn || (btn.type === 'submit' && btn.form)) return;
    accountAction(btn.dataset.action);
});

async function accountAction(action) {
    if (action === 'close') {
        closeAccountSheet();
        return;
    }
    const form = document.getElementById('email-form');
    const email = form ? form.elements.email.value.trim() : '';
    const password = form ? form.elements.password.value : '';
    const buttons = accountSheet.querySelectorAll('button');
    buttons.forEach(b => { b.disabled = true; });

    let fb = null;
    try {
        fb = await loadFirebase();
        await fb.authReady;
        if (action === 'google') {
            setAccountStatus('Открываем окно Google…');
            await signInWithGoogle(fb);
        } else if (action === 'email-login') {
            if (!email || !password) throw { code: !email ? 'auth/invalid-email' : 'auth/missing-password' };
            setAccountStatus('Входим…');
            await switchAccount(fb, () => fb.signInWithEmailAndPassword(fb.auth, email, password));
        } else if (action === 'email-register') {
            if (!email || !password) throw { code: !email ? 'auth/invalid-email' : 'auth/missing-password' };
            setAccountStatus('Создаём аккаунт…');
            // Анонимную сессию превращаем в аккаунт — данные этого устройства остаются на месте
            await fb.linkWithCredential(fb.getCurrentUser(), fb.EmailAuthProvider.credential(email, password));
            afterAuthChange(fb.getCurrentUser());
        } else if (action === 'reset') {
            if (!email) throw { code: 'auth/invalid-email' };
            await fb.sendPasswordResetEmail(fb.auth, email);
            renderAccountSheet(fb.getCurrentUser());
            document.getElementById('email-form').elements.email.value = email;
            setAccountStatus(`Если аккаунт с почтой ${email} есть, на неё пришло письмо со ссылкой для нового пароля. Проверьте и папку «Спам».`);
            return;
        } else if (action === 'sign-out') {
            if (!confirm('Выйти из аккаунта? На этом устройстве откроется пустое приложение без аккаунта; ваши данные останутся в аккаунте.')) return;
            // onAuthStateChanged сам создаст новую анонимную сессию — ждём её.
            // Подписываемся до выхода, чтобы не пропустить событие, и отписываемся после
            let unsubscribe = () => {};
            const anonReady = new Promise(resolve => { unsubscribe = fb.onAuthChange(resolve); });
            await fb.signOut(fb.auth);
            await anonReady;
            unsubscribe();
        }
        renderAccountSheet(fb.getCurrentUser(), isSignedIn(fb.getCurrentUser()) ? '✓ Готово' : 'Вы вышли из аккаунта');
    } catch (error) {
        console.warn("Ошибка входа:", error);
        if (fb && isSignedIn(fb.getCurrentUser())) renderAccountSheet(fb.getCurrentUser());
        setAccountStatus(authErrorText(error), true);
    } finally {
        accountSheet.querySelectorAll('button').forEach(b => { b.disabled = false; });
    }
}

async function signInWithGoogle(fb) {
    const provider = new fb.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    const user = fb.getCurrentUser();
    if (!user.isAnonymous) {
        await fb.signInWithPopup(fb.auth, provider);
        return;
    }
    try {
        // Первое устройство: анонимная сессия становится аккаунтом, uid и данные прежние
        await fb.linkWithPopup(user, provider);
        afterAuthChange(fb.getCurrentUser());
    } catch (error) {
        if (error.code !== 'auth/credential-already-in-use') throw error;
        // Аккаунт уже есть — входим в него и переносим данные этого устройства
        const credential = fb.GoogleAuthProvider.credentialFromError(error);
        await switchAccount(fb, () => fb.signInWithCredential(fb.auth, credential));
    }
}

// Вход в существующий аккаунт с переносом данных анонимной сессии этого устройства
async function switchAccount(fb, signIn) {
    const anon = fb.getCurrentUser();
    let saved = null;
    let readFailed = false;
    if (anon && anon.isAnonymous) {
        try {
            const byUid = (name) => fb.query(fb.collection(fb.db, name), fb.where("uid", "==", anon.uid));
            const [liked, evs] = await Promise.all([fb.getDocs(byUid("liked_tracks")), fb.getDocs(byUid("events"))]);
            saved = {
                liked: liked.docs.map(d => d.data()),
                events: evs.docs.map(d => ({ id: d.id, ...d.data() })),
                token: await anon.getIdToken()
            };
        } catch (error) {
            // Не смогли прочитать данные устройства — входить всё равно даём, но предупреждаем
            console.error("Не удалось прочитать данные устройства для переноса:", error);
            readFailed = true;
        }
    }

    await signIn();
    const user = fb.getCurrentUser();
    if (saved) {
        setAccountStatus('Переносим данные этого устройства в аккаунт…');
        await migrateAnonData(fb, user, saved);
    }
    afterAuthChange(user, true);
    if (readFailed) throw { code: 'migrate-failed' };
}

async function migrateAnonData(fb, user, saved) {
    // 1. Файлы: воркер перекладывает их под uid аккаунта и возвращает новые ключи
    const keyMap = new Map();
    try {
        const { moved } = await filesApi('/migrate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fromToken: saved.token })
        });
        moved.forEach(({ from, to }) => keyMap.set(from, to));
        await moveCachedFiles(keyMap);
    } catch (error) {
        console.error("Не удалось перенести файлы:", error);
    }
    const remapTrack = (track) => {
        const to = track.fileKey && keyMap.get(track.fileKey);
        return to ? { ...track, fileKey: to, audio: `${FILES_API}/files/${encodeFileKey(to)}` } : track;
    };

    writeRecent(RECENT_TRACKS_KEY, readRecent(RECENT_TRACKS_KEY).map(remapTrack));

    // 2. Лайки — без дублей с теми, что уже есть в аккаунте
    const existing = await fb.getDocs(fb.query(fb.collection(fb.db, "liked_tracks"), fb.where("uid", "==", user.uid)));
    const known = new Set(existing.docs.map(d => d.data().audioUrl));
    for (const like of saved.liked) {
        if (known.has(like.audioUrl)) continue;
        known.add(like.audioUrl);
        await fb.addDoc(fb.collection(fb.db, "liked_tracks"), { ...like, uid: user.uid });
    }

    // 3. Мероприятия — копией под аккаунт; скачанные для офлайна копии переименовываем
    const offline = getOfflineEvents();
    for (const ev of saved.events) {
        const { id, ...data } = ev;
        const blocks = data.blocks.map(b => ({ ...b, tracks: b.tracks.map(remapTrack) }));
        const ref = await fb.addDoc(fb.collection(fb.db, "events"), { ...data, blocks, uid: user.uid });
        if (offline[id]) {
            removeOfflineEvent(id);
            storeOfflineEvent({ id: ref.id, ...data, blocks });
        }
    }
    // Анонимные оригиналы остаются в базе — удалить их может только их владелец,
    // а он уже вышел. На работу приложения это не влияет.
}

// Скачанные для офлайна файлы переезжают на новые адреса — переносим и копии в кэше
async function moveCachedFiles(keyMap) {
    if (!('caches' in window) || keyMap.size === 0) return;
    const cache = await caches.open(FILES_CACHE);
    for (const [from, to] of keyMap) {
        const fromUrl = `${FILES_API}/files/${encodeFileKey(from)}`;
        const cached = await cache.match(fromUrl, { ignoreVary: true });
        if (!cached) continue;
        await cache.put(`${FILES_API}/files/${encodeFileKey(to)}`, cached);
        await cache.delete(fromUrl, { ignoreVary: true });
    }
}

// --- 14. ЗАКАЗЫ ПЕСЕН ГОСТЯМИ ПО QR-КОДУ (сторона организатора) ---
// Гость сканирует QR → страница ?guest=<id мероприятия> (раздел 15) → документ в
// коллекции requests. Само мероприятие гостям не видно: им открыт только
// public_events/<id> — название и открыт ли приём заказов.
// Одинаковые заказы складываются в один («×3») — заодно это голосование.
const REQUESTS_PER_GUEST = 3; // сколько заказов гость может держать в ожидании

let publicEvent = null;     // public_events/<id> текущего мероприятия или null
let requests = [];          // заказы текущего мероприятия
let requestsUnsub = null;   // отписка от живого списка
let requestsEventId = null;
let requestTargetBlockId = null; // куда добавлять принятые заказы

// Панель заказов живёт дольше одной отрисовки сценария — её узел переиспользуем
const requestsPanel = el('section', { class: 'requests-panel' });

function guestUrl(eventId) {
    return `${location.origin}/?guest=${encodeURIComponent(eventId)}`;
}

// QR как SVG; библиотека генерирует разметку сама, пользовательских данных в ней нет
function qrNode(url, className = 'qr') {
    const qr = qrcode(0, 'M');
    qr.addData(url);
    qr.make();
    const box = el('div', { class: className });
    box.innerHTML = qr.createSvgTag(4, 2);
    return box;
}

function stopRequests() {
    if (requestsUnsub) requestsUnsub();
    requestsUnsub = null;
    requestsEventId = null;
    requests = [];
    publicEvent = null;
    updateShowRequestsBadge();
}

async function startRequests(ev) {
    if (requestsEventId === ev.id) return;
    stopRequests();
    requestsEventId = ev.id;
    renderRequestsPanel();
    if (eventsOffline) return;
    try {
        const fb = await loadFirebase();
        await fb.authReady;
        const snap = await fb.getDoc(fb.doc(fb.db, "public_events", ev.id));
        if (requestsEventId !== ev.id) return;
        publicEvent = snap.exists() ? snap.data() : null;
        const q = fb.query(fb.collection(fb.db, "requests"),
            fb.where("ownerUid", "==", fb.getCurrentUser().uid), fb.where("eventId", "==", ev.id));
        requestsUnsub = fb.onSnapshot(q, (snapshot) => {
            requests = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
            renderRequestsPanel();
            renderShowRequests();
            updateShowRequestsBadge();
        }, (error) => console.error("Ошибка списка заказов:", error));
        renderRequestsPanel();
    } catch (error) {
        console.error("Не удалось загрузить заказы:", error);
    }
}

// Новые заказы, сгруппированные по песне: популярные сверху
function groupedNewRequests() {
    const groups = new Map();
    for (const r of requests.filter(r => r.status === 'new')) {
        const key = r.videoId || r.name.trim().toLowerCase();
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(r);
    }
    return [...groups.values()]
        .map(items => items.sort((a, b) => a.createdAt - b.createdAt))
        .sort((a, b) => b.length - a.length || a[0].createdAt - b[0].createdAt);
}

async function setRequestsOpen(open) {
    const ev = currentEvent;
    try {
        const fb = await loadFirebase();
        await fb.authReady;
        const data = { ownerUid: fb.getCurrentUser().uid, title: ev.title, requestsOpen: open, updatedAt: Date.now() };
        // Не стираем опубликованные карточки бинго. Берём их из базы, а не из publicEvent:
        // он мог ещё не загрузиться, и тогда setDoc молча удалил бы бинго у гостей
        const current = await readPublicEvent(fb, ev.id);
        if (current && current.bingo) data.bingo = current.bingo;
        await fb.setDoc(fb.doc(fb.db, "public_events", ev.id), data);
        if (currentEvent === ev) publicEvent = data;
    } catch (error) {
        console.error("Не удалось изменить приём заказов:", error);
        alert("Не удалось изменить приём заказов.");
    }
    renderRequestsPanel();
}

// Свежая публичная карточка мероприятия из базы (или то, что уже загружено, если не вышло)
async function readPublicEvent(fb, eventId) {
    try {
        const snap = await fb.getDoc(fb.doc(fb.db, "public_events", eventId));
        return snap.exists() ? snap.data() : null;
    } catch (error) {
        console.warn("Не удалось прочитать публичную карточку:", error);
        return requestsEventId === eventId ? publicEvent : null;
    }
}

// Название меняли — гостям тоже показываем новое
async function syncPublicTitle(ev) {
    if (!publicEvent || publicEvent.title === ev.title) return;
    try {
        const fb = await loadFirebase();
        await fb.updateDoc(fb.doc(fb.db, "public_events", ev.id), { title: ev.title, updatedAt: Date.now() });
        publicEvent.title = ev.title;
    } catch (error) {
        console.warn("Не удалось обновить название для гостей:", error);
    }
}

function defaultTargetBlock() {
    const blocks = currentEvent.blocks;
    const current = currentBlockIndex();
    if (requestTargetBlockId && blocks.some(b => b.id === requestTargetBlockId)) return requestTargetBlockId;
    if (current >= 0 && blocks[current].loop) return blocks[current].id;
    const dance = [...blocks].reverse().find(b => b.loop);
    return (dance || blocks[0] || {}).id || null;
}

async function setRequestsStatus(items, status) {
    try {
        const fb = await loadFirebase();
        await Promise.all(items.map(r => fb.updateDoc(fb.doc(fb.db, "requests", r.id), { status })));
    } catch (error) {
        console.error("Не удалось обновить заказ:", error);
        alert("Не удалось обновить заказ.");
    }
}

async function acceptRequestGroup(items) {
    const first = items[0];
    const block = currentEvent.blocks.find(b => b.id === defaultTargetBlock());
    if (!block) {
        alert('В сценарии нет блоков — добавьте блок, чтобы принимать заказы.');
        renderRequestsPanel(); // вернуть нажатой кнопке «✓» доступность
        renderShowRequests();
        return;
    }

    if (!first.videoId) {
        // Гость написал название без поиска — ищем сами и добавляем кнопкой ＋
        await setRequestsStatus(items, 'accepted');
        if (showMode.classList.contains('open')) closeShowMode();
        pickTarget = { blockId: block.id };
        navSearch.click();
        searchInput.value = first.name;
        searchMusic(first.name);
        return;
    }

    const track = { id: first.videoId, name: first.name, artist_name: first.artist_name || '', audio: first.videoId };
    block.tracks.push(track);
    // Блок уже звучит — песня встаёт в его очередь сразу
    if (playingBlock && playingBlock.blockId === block.id && activeQueue) activeQueue.push({ ...track });
    saveEvent();
    await setRequestsStatus(items, 'accepted');
    if (!eventsView.classList.contains('hidden')) renderEventDetail();
}

// Список новых заказов — общий для экрана мероприятия и режима ведущего
function requestsListNode() {
    const groups = groupedNewRequests();
    if (groups.length === 0) return el('p', { class: 'requests-empty' }, 'Новых заказов нет');

    const targetSelect = el('select', { class: 'requests-target', dataset: { requestsField: 'target' } },
        ...currentEvent.blocks.map(b => el('option', { value: b.id, selected: b.id === defaultTargetBlock() }, `в блок «${b.title}»`)));

    return el('div', {},
        el('div', { class: 'requests-target-row' }, el('span', {}, 'Принятые —'), targetSelect),
        el('ol', { class: 'requests-list' }, ...groups.map((items, i) => {
            const first = items[0];
            const names = [...new Set(items.map(r => r.guestName).filter(Boolean))].join(', ');
            return el('li', {},
                el('span', { class: 'request-info' },
                    el('strong', {}, first.name, items.length > 1 ? el('span', { class: 'request-count' }, ` ×${items.length}`) : null),
                    el('span', {}, [first.videoId ? (first.artist_name || 'YouTube') : 'название без поиска', names && `от: ${names}`].filter(Boolean).join(' · '))),
                el('button', { class: 'mini-btn accept', dataset: { requestAction: 'accept', group: i }, 'aria-label': 'Принять' }, ico('check')),
                el('button', { class: 'mini-btn', dataset: { requestAction: 'reject', group: i }, 'aria-label': 'Отклонить' }, ico('close')));
        })));
}

function renderRequestsPanel() {
    if (!currentEvent) return;
    const open = !!(publicEvent && publicEvent.requestsOpen);
    const accepted = requests.filter(r => r.status === 'accepted').length;
    const url = guestUrl(currentEvent.id);

    const children = [
        el('div', { class: 'requests-head' },
            el('h3', {}, ico('phone'), 'Заказы гостей'),
            el('label', { class: 'switch' },
                el('input', { type: 'checkbox', checked: open, disabled: eventsOffline, dataset: { requestsField: 'open' } }),
                el('span', {}, open ? 'Принимаем' : 'Закрыто')))
    ];
    if (eventsOffline) {
        children.push(el('p', { class: 'requests-empty' }, 'Без сети заказы недоступны'));
    } else if (open) {
        children.push(
            el('div', { class: 'requests-share' },
                qrNode(url),
                el('div', { class: 'requests-share-actions' },
                    el('p', { class: 'requests-hint' }, 'Гости сканируют код камерой телефона — без установки и регистрации.'),
                    el('button', { class: 'ghost-btn', dataset: { requestAction: 'share' } }, navigator.share ? 'Поделиться ссылкой' : 'Скопировать ссылку'),
                    el('button', { class: 'ghost-btn', dataset: { requestAction: 'qr-full' } }, 'QR на весь экран'))),
            requestsListNode(),
            accepted ? el('p', { class: 'requests-hint' }, `Принято за вечер: ${accepted}`) : null);
    } else {
        children.push(el('p', { class: 'requests-hint' }, 'Включите, чтобы показать гостям QR-код: они смогут заказывать песни со своих телефонов.'));
    }
    requestsPanel.replaceChildren(...children.filter(Boolean));
}

// Действия с заказами — и на экране мероприятия, и в режиме ведущего
async function handleRequestsClick(e) {
    const btn = e.target.closest('[data-request-action]');
    if (!btn || !currentEvent) return;
    const groups = groupedNewRequests();
    const action = btn.dataset.requestAction;
    if (action === 'accept' || action === 'reject') {
        const items = groups[Number(btn.dataset.group)];
        if (!items) return;
        btn.disabled = true;
        if (action === 'accept') await acceptRequestGroup(items);
        else await setRequestsStatus(items, 'rejected');
    } else if (action === 'share') {
        const url = guestUrl(currentEvent.id);
        if (navigator.share) {
            navigator.share({ title: currentEvent.title, text: 'Закажите песню', url }).catch(() => {});
        } else {
            try {
                await navigator.clipboard.writeText(url);
                setIconLabel(btn, 'check', 'Ссылка скопирована');
            } catch {
                prompt('Ссылка для гостей:', url);
            }
        }
    } else if (action === 'qr-full') {
        openQrFullscreen(guestUrl(currentEvent.id));
    }
}

function handleRequestsChange(e) {
    const field = e.target.dataset.requestsField;
    if (field === 'open') setRequestsOpen(e.target.checked);
    else if (field === 'target') {
        requestTargetBlockId = e.target.value;
        renderRequestsPanel();
        renderShowRequests();
    }
}

requestsPanel.addEventListener('click', handleRequestsClick);
requestsPanel.addEventListener('change', handleRequestsChange);

// --- 14.1 Заказы в режиме ведущего: счётчик, список и QR на весь экран ---
const showRequestsBtn = document.getElementById('show-requests');
const showRequestsPanel = document.getElementById('show-requests-panel');
const qrFullscreen = document.getElementById('qr-fullscreen');

function updateShowRequestsBadge() {
    const count = groupedNewRequests().length;
    const open = !!(publicEvent && publicEvent.requestsOpen);
    showRequestsBtn.classList.toggle('hidden', !open && count === 0);
    showRequestsBtn.replaceChildren(ico('phone'), ...(count ? [document.createTextNode(String(count))] : []));
    showRequestsBtn.classList.toggle('has-new', count > 0);
}

function renderShowRequests() {
    if (showRequestsPanel.classList.contains('hidden') || !currentEvent) return;
    showRequestsPanel.replaceChildren(
        el('div', { class: 'show-requests-head' },
            el('strong', {}, 'Заказы гостей'),
            el('button', { class: 'ghost-btn', dataset: { requestAction: 'qr-full' } }, ico('qr'), 'QR для гостей'),
            el('button', { class: 'sheet-close', dataset: { requestAction: 'close-panel' }, 'aria-label': 'Закрыть' }, ico('close'))),
        requestsListNode());
}

showRequestsBtn.addEventListener('click', () => {
    showRequestsPanel.classList.toggle('hidden');
    renderShowRequests();
});
showRequestsPanel.addEventListener('click', (e) => {
    if (e.target.closest('[data-request-action="close-panel"]')) {
        showRequestsPanel.classList.add('hidden');
        return;
    }
    handleRequestsClick(e);
});
showRequestsPanel.addEventListener('change', handleRequestsChange);

function openQrFullscreen(url = currentEvent && guestUrl(currentEvent.id), heading = 'Закажите песню') {
    if (!currentEvent) return;
    qrFullscreen.replaceChildren(
        el('p', { class: 'qr-title' }, heading),
        qrNode(url, 'qr qr-big'),
        el('p', { class: 'qr-event' }, currentEvent.title),
        el('p', { class: 'qr-url' }, url.replace(/^https?:\/\//, '')),
        el('button', { class: 'ghost-btn', dataset: { action: 'close-qr' } }, 'Закрыть'));
    qrFullscreen.classList.remove('hidden');
}

qrFullscreen.addEventListener('click', (e) => {
    if (e.target === qrFullscreen || e.target.closest('[data-action="close-qr"]')) qrFullscreen.classList.add('hidden');
});

// --- 15. СТРАНИЦА ГОСТЯ: ЗАКАЗ ПЕСНИ ---
const guestView = document.getElementById('guest-view');

async function startGuestPage(eventId) {
    document.body.classList.add('guest-mode');
    guestView.classList.remove('hidden');
    document.title = 'Заказ песни';
    guestView.replaceChildren(el('p', { class: 'status' }, 'Загрузка…'));

    let fb;
    try {
        fb = await loadFirebase();
        await fb.authReady; // гость входит анонимно — только чтобы подписать свои заказы
    } catch (error) {
        guestView.replaceChildren(el('p', { class: 'status' }, 'Нет связи. Проверьте интернет и обновите страницу.'));
        return;
    }
    const guestUid = fb.getCurrentUser().uid;
    let pub = null;
    let mine = [];

    const nameInput = el('input', { type: 'text', maxLength: 40, placeholder: 'Ваше имя (необязательно)', value: localStorage.getItem('guestName') || '' });
    nameInput.addEventListener('change', () => {
        try { localStorage.setItem('guestName', nameInput.value.trim()); } catch { /* приватный режим */ }
    });
    const searchBox = el('input', { type: 'search', placeholder: 'Найдите песню или исполнителя', enterKeyHint: 'search' });
    const results = el('div', { class: 'guest-results' });
    const textBox = el('input', { type: 'text', maxLength: 150, placeholder: 'Или напишите название сами' });
    const status = el('p', { class: 'guest-status' });
    const mineList = el('ol', { class: 'guest-mine' });
    const title = el('h1', {}, '…');
    const closedNote = el('p', { class: 'guest-closed hidden' }, 'Организатор сейчас не принимает заказы. Загляните позже!');
    // Форма скрыта, пока не узнали, открыт ли приём, — иначе быстрый заказ отклонялся бы
    const form = el('div', { class: 'guest-form hidden' },
        nameInput,
        el('form', { class: 'guest-search' }, searchBox, el('button', { type: 'submit', class: 'primary-btn' }, 'Найти')),
        results,
        el('form', { class: 'guest-text' }, textBox, el('button', { type: 'submit', class: 'ghost-btn' }, 'Заказать')),
        status);

    guestView.replaceChildren(
        el('p', { class: 'guest-label' }, ico('note'), 'Заказ песни'),
        title, closedNote, form,
        el('h2', {}, 'Ваши заказы'), mineList);

    const setStatus = (text, isError = false) => {
        status.textContent = text;
        status.classList.toggle('error', isError);
    };

    function renderMine() {
        const labels = { new: ['clock', 'ждёт'], accepted: ['check', 'принят'], rejected: ['close', 'не в этот раз'] };
        mineList.replaceChildren(...(mine.length
            ? mine.sort((a, b) => b.createdAt - a.createdAt).map(r =>
                el('li', { class: `guest-req ${r.status}` }, el('span', {}, r.name), el('span', { class: 'guest-req-status' }, ...(labels[r.status] ? [ico(labels[r.status][0]), labels[r.status][1]] : [r.status]))))
            : [el('li', { class: 'requests-empty' }, 'Пока нет — закажите что-нибудь!')]));
    }

    async function submit(track) {
        if (!pub || !pub.requestsOpen) return setStatus('Приём заказов закрыт', true);
        if (mine.filter(r => r.status === 'new').length >= REQUESTS_PER_GUEST) {
            return setStatus(`Не больше ${REQUESTS_PER_GUEST} заказов в ожидании — дождитесь, пока организатор их рассмотрит`, true);
        }
        try {
            await fb.addDoc(fb.collection(fb.db, "requests"), {
                eventId, ownerUid: pub.ownerUid, guestUid,
                guestName: nameInput.value.trim().slice(0, 40),
                name: track.name.slice(0, 200),
                artist_name: (track.artist_name || '').slice(0, 100),
                videoId: track.videoId || '',
                createdAt: Date.now(),
                status: 'new'
            });
            setStatus(`✓ Заказ «${track.name}» отправлен`);
            return true;
        } catch (error) {
            console.error("Не удалось отправить заказ:", error);
            setStatus('Не получилось отправить — возможно, приём заказов закрыт', true);
            return false;
        }
    }

    form.querySelector('.guest-search').addEventListener('submit', async (e) => {
        e.preventDefault();
        const q = searchBox.value.trim();
        if (!q) return;
        results.replaceChildren(el('p', { class: 'requests-empty' }, 'Ищем…'));
        try {
            const data = await (await fetch(youtubeSearchUrl(q))).json();
            if (data.error) throw new Error(data.error.message);
            const tracks = youtubeItemsToTracks(data.items);
            results.replaceChildren(...(tracks.length ? tracks.map(t =>
                el('div', { class: 'guest-result' },
                    el('span', { class: 'request-info' }, el('strong', {}, t.name), el('span', {}, t.artist_name)),
                    el('button', { class: 'primary-btn', dataset: { videoId: t.id } }, 'Заказать')))
                : [el('p', { class: 'requests-empty' }, 'Ничего не нашлось — напишите название ниже')]));
            results._tracks = tracks;
        } catch (error) {
            console.error("Поиск гостя:", error);
            results.replaceChildren(el('p', { class: 'requests-empty' }, 'Поиск сейчас не работает — напишите название ниже'));
        }
    });

    results.addEventListener('click', async (e) => {
        const btn = e.target.closest('[data-video-id]');
        if (!btn) return;
        const track = (results._tracks || []).find(t => t.id === btn.dataset.videoId);
        if (!track) return;
        btn.disabled = true;
        if (await submit({ name: track.name, artist_name: track.artist_name, videoId: track.id })) btn.innerHTML = ICONS.check;
        else btn.disabled = false;
    });

    form.querySelector('.guest-text').addEventListener('submit', async (e) => {
        e.preventDefault();
        const name = textBox.value.trim();
        if (!name) return;
        if (await submit({ name })) textBox.value = '';
    });

    // Открыт ли приём и название — живьём: организатор может закрыть приём в любой момент
    fb.onSnapshot(fb.doc(fb.db, "public_events", eventId), (snap) => {
        if (!snap.exists()) {
            guestView.replaceChildren(el('p', { class: 'status' }, 'Ссылка недействительна или мероприятие удалено.'));
            return;
        }
        pub = snap.data();
        title.textContent = pub.title;
        closedNote.classList.toggle('hidden', pub.requestsOpen);
        form.classList.toggle('hidden', !pub.requestsOpen);
    }, () => guestView.replaceChildren(el('p', { class: 'status' }, 'Ссылка недействительна.')));

    fb.onSnapshot(fb.query(fb.collection(fb.db, "requests"),
        fb.where("guestUid", "==", guestUid), fb.where("eventId", "==", eventId)), (snap) => {
        mine = snap.docs.map(d => d.data());
        renderMine();
    });
    renderMine();
}

if (GUEST_EVENT_ID) startGuestPage(GUEST_EVENT_ID);
else if (!BINGO_EVENT_ID) renderSearchHome();

// --- 16. ИГРЫ: «ЗАМРИ», «УГАДАЙ МЕЛОДИЮ», МУЗЫКАЛЬНОЕ БИНГО ---
// Игра — режим блока сценария (block.game). Блок с игрой запускается на пульте
// ведущего, а игра перехватывает события плеера: ставит паузы, режет треки на
// отрывки и решает, что играть дальше.
const GAMES = {
    '': { icon: 'note', label: 'Без игры', hint: '' },
    freeze: { icon: 'freeze', label: 'Игра «Замри»', hint: 'Музыка остановится в случайный момент — кто пошевелился, выбывает. Продолжить — кнопкой «Музыка!».' },
    quiz: { icon: 'quiz', label: 'Угадай мелодию', hint: 'Треки в случайном порядке по 15 секунд, название и видео скрыты до ответа. На пульте — очки команд.' },
    bingo: { icon: 'bingo', label: 'Музыкальное бинго', hint: 'Песни в случайном порядке по 30 секунд. Гости отмечают их на карточках — на телефоне по QR или распечатанных. Нужно от 9 песен.' }
};
const FREEZE_MIN_SEC = 8;
const FREEZE_MAX_SEC = 25;
const QUIZ_CLIP_SEC = 15;
const BINGO_CLIP_SEC = 30;

let activeGame = null; // { type, eventId, blockId, ... } — идущая игра
let gameTimer = null;

const showGame = document.getElementById('show-game');
const freezeOverlay = document.getElementById('freeze-overlay');
const showVideo = document.getElementById('show-video');

function shuffled(list) {
    const a = [...list];
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}

function clearGameTimer() {
    clearTimeout(gameTimer);
    gameTimer = null;
}

function stopGame() {
    clearGameTimer();
    activeGame = null;
    freezeOverlay.classList.add('hidden');
    showVideo.classList.remove('masked');
    showGame.replaceChildren();
}

function startGame(ev, block, trackIndex = 0) {
    const base = { eventId: ev.id, blockId: block.id };
    const copies = block.tracks.map(t => ({ ...t }));
    const blockRef = { eventId: ev.id, blockId: block.id };

    if (block.game === 'freeze') {
        startList(trackIndex, copies, false, { loop: true, block: blockRef });
        activeGame = { ...base, type: 'freeze', frozen: false };
    } else if (block.game === 'quiz') {
        startList(0, shuffled(copies), false, { loop: false, block: blockRef });
        activeGame = { ...base, type: 'quiz', revealed: false, clipDone: false, extended: false, teams: loadTeams(ev.id) };
    } else if (block.game === 'bingo') {
        startList(0, shuffled(copies), false, { loop: false, block: blockRef });
        activeGame = { ...base, type: 'bingo', played: [], finished: false };
        publishBingo(ev, block);
    }
    renderShowNow();
}

// --- Хуки плеера ---
function gameOnPlaying() {
    if (!activeGame || gameTimer) return;
    // Музыку после «Замри» включили не кнопкой «Музыка!» (с наушников, экрана
    // блокировки) — снимаем заставку и заводим следующую паузу, иначе игра встанет
    if (activeGame.type === 'freeze' && activeGame.frozen) {
        activeGame.frozen = false;
        freezeOverlay.classList.add('hidden');
    }
    if (activeGame.type === 'freeze' && !activeGame.frozen) {
        const sec = FREEZE_MIN_SEC + Math.random() * (FREEZE_MAX_SEC - FREEZE_MIN_SEC);
        gameTimer = setTimeout(freezeNow, sec * 1000);
    } else if (activeGame.type === 'quiz' && !activeGame.clipDone && !activeGame.extended) {
        gameTimer = setTimeout(quizClipEnd, QUIZ_CLIP_SEC * 1000);
    } else if (activeGame.type === 'bingo') {
        const track = activeQueue[activeQueueIndex];
        if (track && !activeGame.played.includes(track)) activeGame.played.push(track);
        gameTimer = setTimeout(bingoNext, BINGO_CLIP_SEC * 1000);
        renderGame();
    }
}

// Пауза ведущим (или самой игрой) — таймер отрезка заводится заново при продолжении
function gameOnPaused() {
    clearGameTimer();
}

// true — игра сама решила, что делать после конца трека
function gameOnEnded() {
    if (!activeGame) return false;
    if (activeGame.type === 'quiz') {
        clearGameTimer();
        activeGame.clipDone = true;
        renderGame();
        return true;
    }
    if (activeGame.type === 'bingo') {
        bingoNext();
        return true;
    }
    return false; // «Замри» играет блок по кругу как обычно
}

// --- «Замри» ---
function freezeNow() {
    clearGameTimer();
    if (!activeGame || activeGame.type !== 'freeze') return;
    activeGame.frozen = true;
    playerPause();
    freezeOverlay.classList.remove('hidden');
}

function freezeResume() {
    if (!activeGame || activeGame.type !== 'freeze') return;
    activeGame.frozen = false;
    freezeOverlay.classList.add('hidden');
    playerPlay(); // событие «играет» заведёт следующую случайную паузу
}

freezeOverlay.addEventListener('click', (e) => {
    if (e.target.closest('[data-game="resume"]')) freezeResume();
});

// --- «Угадай мелодию» ---
function loadTeams(eventId) {
    try {
        const saved = JSON.parse(localStorage.getItem(`quiz-teams:${eventId}`));
        if (Array.isArray(saved) && saved.length) return saved;
    } catch { /* нет сохранённых */ }
    return [{ name: 'Команда 1', score: 0 }, { name: 'Команда 2', score: 0 }];
}

function saveTeams() {
    if (!activeGame || !activeGame.teams) return;
    try { localStorage.setItem(`quiz-teams:${activeGame.eventId}`, JSON.stringify(activeGame.teams)); } catch { /* не критично */ }
}

function quizClipEnd() {
    clearGameTimer();
    if (!activeGame || activeGame.type !== 'quiz') return;
    activeGame.clipDone = true;
    fadeOutThen(() => playerPause(), 600);
    renderGame();
}

function quizNext() {
    if (!activeGame || activeGame.type !== 'quiz') return;
    const next = activeQueueIndex + 1;
    if (next >= activeQueue.length) {
        playerPause();
        activeGame.finished = true;
        activeGame.revealed = true;
        renderShowNow('Раунд окончен');
        return;
    }
    Object.assign(activeGame, { revealed: false, clipDone: false, extended: false });
    clearGameTimer();
    fadeOutThen(() => playFromList(next, activeQueue, false), 400);
}

// --- Музыкальное бинго ---
// Название песни для карточки: без «(Official Video)», «[HD]», «ft. …» и т. п.
function cleanTitle(name) {
    return name
        .replace(/[(\[][^)\]]*[)\]]/g, '')
        // Границы слова — через классы букв Unicode: \b в JS понимает только латиницу,
        // и «клип»/«премьера» с ним никогда не совпадали
        .replace(/(^|[^\p{L}\p{N}])(official|video|audio|lyrics?|hd|4k|remaster(ed)?|клип|премьера)(?=$|[^\p{L}\p{N}]).*$/iu, '$1')
        .replace(/\s+(ft\.?|feat\.?)\s.*$/i, '')
        .replace(/\s{2,}/g, ' ')
        .replace(/[\s\-–—|:]+$/, '')
        .trim() || name;
}

function bingoUrl(eventId) {
    return `${location.origin}/?bingo=${encodeURIComponent(eventId)}`;
}

function bingoTitles(block) {
    return [...new Set(block.tracks.map(t => cleanTitle(t.name)))];
}

// Карточка: 4×4 при 16+ песнях, иначе 3×3
function bingoSize(count) {
    return count >= 16 ? 4 : 3;
}

function makeBingoCard(titles, size) {
    return shuffled(titles).slice(0, size * size);
}

// Публикуем названия песен в public_events — по ним телефоны гостей собирают карточки
async function publishBingo(ev, block) {
    const titles = bingoTitles(block);
    if (titles.length < 9) {
        alert(`Для бинго нужно минимум 9 разных песен в блоке, сейчас ${titles.length}.`);
        return false;
    }
    try {
        const fb = await loadFirebase();
        await fb.authReady;
        const bingo = { titles: titles.slice(0, 100), size: bingoSize(titles.length), round: Date.now(), blockTitle: block.title };
        // Приём заказов берём из базы: publicEvent мог ещё не загрузиться, и запуск
        // бинго тогда молча закрыл бы гостям заказ песен
        const current = await readPublicEvent(fb, ev.id);
        const data = {
            ownerUid: fb.getCurrentUser().uid,
            title: ev.title,
            requestsOpen: !!(current && current.requestsOpen),
            updatedAt: Date.now(),
            bingo
        };
        await fb.setDoc(fb.doc(fb.db, "public_events", ev.id), data);
        if (currentEvent === ev) publicEvent = data;
        return true;
    } catch (error) {
        console.error("Не удалось опубликовать бинго:", error);
        alert("Не удалось подготовить карточки для телефонов (нужна сеть).");
        return false;
    }
}

function bingoNext() {
    clearGameTimer();
    if (!activeGame || activeGame.type !== 'bingo') return;
    const next = activeQueueIndex + 1;
    if (next >= activeQueue.length) {
        activeGame.finished = true;
        fadeOutThen(() => playerPause());
        renderShowNow('Все песни сыграны');
        return;
    }
    fadeOutThen(() => playFromList(next, activeQueue, false), 800);
}

// Печать карточек: отдельная область, видимая только при печати
function printBingoCards(block) {
    const titles = bingoTitles(block);
    if (titles.length < 9) {
        alert(`Для бинго нужно минимум 9 разных песен в блоке, сейчас ${titles.length}.`);
        return;
    }
    const countText = prompt('Сколько карточек напечатать?', '20');
    const count = Math.min(200, Math.max(1, parseInt(countText, 10) || 0));
    if (!countText || !count) return;
    const size = bingoSize(titles.length);
    const printArea = document.getElementById('print-area');
    printArea.replaceChildren(...Array.from({ length: count }, (_, n) =>
        el('div', { class: 'bingo-print-card' },
            el('div', { class: 'bingo-print-head' },
                el('strong', {}, `Музыкальное бинго · ${currentEvent.title}`),
                el('span', {}, `№ ${n + 1}`)),
            el('div', { class: `bingo-grid size-${size}` },
                ...makeBingoCard(titles, size).map(t => el('div', { class: 'bingo-cell' }, t))))));
    window.print();
}

// --- Панель игры на пульте ---
function renderGame() {
    if (!activeGame || !showMode.classList.contains('open')) {
        showGame.replaceChildren();
        showVideo.classList.remove('masked');
        return;
    }
    // Не мешаем вводу названия команды
    if (showGame.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return;
    const g = activeGame;
    const total = activeQueue ? activeQueue.length : 0;
    showVideo.classList.toggle('masked', g.type === 'quiz' && !g.revealed);

    if (g.type === 'freeze') {
        showGame.replaceChildren(
            el('p', { class: 'game-hint' }, `«Замри»: музыка встанет через ${FREEZE_MIN_SEC}–${FREEZE_MAX_SEC} секунд`),
            el('button', { class: 'game-btn', dataset: { game: 'freeze-now' } }, ico('freeze'), 'Замри сейчас'));
    } else if (g.type === 'quiz') {
        const track = activeQueue[activeQueueIndex];
        showGame.replaceChildren(
            el('div', { class: 'game-row' },
                el('span', { class: 'game-hint' }, g.finished ? 'Раунд окончен' : `Трек ${activeQueueIndex + 1} из ${total}` + (g.clipDone ? ' · отрывок закончился' : '')),
                g.revealed && track ? el('strong', { class: 'quiz-answer' }, `${track.name}`) : null),
            el('div', { class: 'game-row' },
                el('button', { class: 'game-btn', dataset: { game: 'quiz-more' }, disabled: g.finished }, ico('play'), 'Дольше'),
                el('button', { class: 'game-btn', dataset: { game: 'quiz-reveal' }, disabled: g.revealed }, ico('eye'), 'Ответ'),
                el('button', { class: 'game-btn primary', dataset: { game: 'quiz-next' }, disabled: g.finished }, 'Следующий', ico('skip'))),
            el('div', { class: 'quiz-teams' },
                ...g.teams.map((team, i) => el('div', { class: 'quiz-team' },
                    el('input', { value: team.name, dataset: { team: i }, 'aria-label': 'Название команды' }),
                    el('button', { class: 'game-btn small', dataset: { game: 'score-minus', team: i } }, '−'),
                    el('strong', { class: 'quiz-score' }, String(team.score)),
                    el('button', { class: 'game-btn small primary', dataset: { game: 'score-plus', team: i } }, '+1'))),
                el('button', { class: 'game-btn small', dataset: { game: 'team-add' } }, ico('plus'), 'Команда')));
    } else if (g.type === 'bingo') {
        showGame.replaceChildren(
            el('div', { class: 'game-row' },
                el('span', { class: 'game-hint' }, g.finished ? 'Все песни сыграны' : `Сыграно ${g.played.length} из ${total}`),
                el('button', { class: 'game-btn', dataset: { game: 'bingo-qr' } }, ico('qr'), 'QR карточек'),
                el('button', { class: 'game-btn primary', dataset: { game: 'bingo-next' }, disabled: g.finished }, 'Дальше', ico('skip'))),
            el('ol', { class: 'bingo-played', reversed: true },
                ...[...g.played].reverse().map(t => el('li', {}, cleanTitle(t.name)))));
    }
}

showGame.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-game]');
    if (!btn || !activeGame) return;
    const g = activeGame;
    const team = g.teams && g.teams[Number(btn.dataset.team)];
    switch (btn.dataset.game) {
        case 'freeze-now': freezeNow(); break;
        case 'quiz-more':
            g.extended = true;
            clearGameTimer();
            cancelFade(); // отрывок как раз затухал — не даём ему встать на паузу
            playerPlay();
            break;
        case 'quiz-reveal':
            g.revealed = true;
            renderShowNow();
            break;
        case 'quiz-next': quizNext(); break;
        case 'score-plus': team.score++; saveTeams(); renderGame(); break;
        case 'score-minus': team.score = Math.max(0, team.score - 1); saveTeams(); renderGame(); break;
        case 'team-add':
            g.teams.push({ name: `Команда ${g.teams.length + 1}`, score: 0 });
            saveTeams();
            renderGame();
            break;
        case 'bingo-qr': openQrFullscreen(bingoUrl(g.eventId), 'Карточка бинго'); break;
        case 'bingo-next': bingoNext(); break;
    }
});

showGame.addEventListener('change', (e) => {
    const i = e.target.dataset.team;
    if (i === undefined || !activeGame || !activeGame.teams) return;
    activeGame.teams[Number(i)].name = e.target.value.trim() || `Команда ${Number(i) + 1}`;
    saveTeams();
});

// --- Копия мероприятия: повторить удачный сценарий вместе с треками ---
async function duplicateEvent() {
    const src = currentEvent;
    try {
        const fb = await loadFirebase();
        await fb.authReady;
        const blocks = src.blocks.map(b => ({ ...b, id: newBlockId(), tracks: b.tracks.map(t => ({ ...t })) }));
        const data = { uid: fb.getCurrentUser().uid, title: `${src.title} (копия)`, type: src.type, date: '', blocks, createdAt: Date.now() };
        const ref = await fb.addDoc(fb.collection(fb.db, "events"), data);
        const ev = { id: ref.id, ...data };
        events.push(ev);
        openEvent(ev);
    } catch (error) {
        console.error("Не удалось сделать копию:", error);
        alert("Не удалось сделать копию мероприятия.");
    }
}

// --- Карточка бинго на телефоне гостя (?bingo=<id>) ---
async function startBingoPage(eventId) {
    document.body.classList.add('guest-mode');
    guestView.classList.remove('hidden');
    document.title = 'Музыкальное бинго';
    guestView.replaceChildren(el('p', { class: 'status' }, 'Загрузка…'));

    let fb;
    try {
        fb = await loadFirebase();
        await fb.authReady;
    } catch {
        guestView.replaceChildren(el('p', { class: 'status' }, 'Нет связи. Проверьте интернет и обновите страницу.'));
        return;
    }

    fb.onSnapshot(fb.doc(fb.db, "public_events", eventId), (snap) => {
        const pub = snap.exists() ? snap.data() : null;
        if (!pub || !pub.bingo) {
            guestView.replaceChildren(
                el('p', { class: 'guest-label' }, ico('bingo'), 'Музыкальное бинго'),
                el('p', { class: 'guest-closed' }, 'Бинго ещё не началось — откройте ссылку, когда ведущий объявит игру.'));
            return;
        }
        renderBingoCard(eventId, pub);
    }, () => guestView.replaceChildren(el('p', { class: 'status' }, 'Ссылка недействительна.')));
}

function renderBingoCard(eventId, pub) {
    const { titles, size, round } = pub.bingo;
    // Карточка и отметки живут на телефоне гостя; новый раунд — новая карточка
    const storeKey = `bingo:${eventId}:${round}`;
    let state;
    try { state = JSON.parse(localStorage.getItem(storeKey)); } catch { state = null; }
    if (!state || !Array.isArray(state.cells) || state.cells.length !== size * size) {
        state = { cells: makeBingoCard(titles, size), marked: [] };
    }
    const save = () => { try { localStorage.setItem(storeKey, JSON.stringify(state)); } catch { /* приватный режим */ } };
    save();

    const hasLine = () => {
        const m = new Set(state.marked);
        const lines = [];
        for (let i = 0; i < size; i++) {
            lines.push([...Array(size)].map((_, j) => i * size + j));      // строка
            lines.push([...Array(size)].map((_, j) => j * size + i));      // столбец
        }
        lines.push([...Array(size)].map((_, j) => j * size + j));          // диагонали
        lines.push([...Array(size)].map((_, j) => j * size + (size - 1 - j)));
        return lines.some(line => line.every(c => m.has(c)));
    };

    const banner = el('p', { class: 'bingo-banner hidden' }, ico('star'), 'Бинго! Поднимите руку и покажите карточку ведущему');
    const grid = el('div', { class: `bingo-grid size-${size}` },
        ...state.cells.map((t, i) => el('button', { class: state.marked.includes(i) ? 'bingo-cell marked' : 'bingo-cell', dataset: { cell: i } }, t)));
    banner.classList.toggle('hidden', !hasLine());

    grid.addEventListener('click', (e) => {
        const cell = e.target.closest('[data-cell]');
        if (!cell) return;
        const i = Number(cell.dataset.cell);
        state.marked = state.marked.includes(i) ? state.marked.filter(x => x !== i) : [...state.marked, i];
        cell.classList.toggle('marked');
        save();
        banner.classList.toggle('hidden', !hasLine());
    });

    guestView.replaceChildren(
        el('p', { class: 'guest-label' }, ico('bingo'), 'Музыкальное бинго'),
        el('h1', {}, pub.title),
        el('p', { class: 'requests-hint' }, 'Отмечайте песни, которые прозвучали. Собрали линию — по горизонтали, вертикали или диагонали — кричите «Бинго!».'),
        grid, banner);
}

if (BINGO_EVENT_ID) startBingoPage(BINGO_EVENT_ID);
