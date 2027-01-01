// Локальные звуковые эффекты для пульта ведущего. Ничего не загружает из сети.
const FREQUENCIES = {
    applause: [680, 920, 740, 1120],
    drum: [110, 72, 48],
    laugh: [430, 560, 390, 620],
    fanfare: [523, 659, 784, 1047],
    bell: [880, 1320],
    wrong: [210, 155],
    winner: [659, 784, 988, 1318],
    party: [392, 523, 659, 784]
};

export class Soundboard {
    constructor({ AudioContext = globalThis.AudioContext || globalThis.webkitAudioContext, now = () => performance.now() } = {}) {
        this.AudioContext = AudioContext;
        this.now = now;
        this.context = null;
        this.lastPlayed = new Map();
    }

    play(name) {
        if (!FREQUENCIES[name] || !this.AudioContext) return false;
        const last = this.lastPlayed.get(name) || 0;
        if (this.now() - last < 180) return false;
        this.lastPlayed.set(name, this.now());
        this.context ||= new this.AudioContext();
        if (this.context.state === 'suspended') this.context.resume().catch(() => {});

        const start = this.context.currentTime;
        if (name === 'applause') {
            const length = Math.floor(this.context.sampleRate * 0.58);
            const buffer = this.context.createBuffer(1, length, this.context.sampleRate);
            const samples = buffer.getChannelData(0);
            for (let i = 0; i < samples.length; i++) samples[i] = Math.random() * 2 - 1;
            const noise = this.context.createBufferSource();
            const filter = this.context.createBiquadFilter();
            const gain = this.context.createGain();
            noise.buffer = buffer;
            filter.type = 'bandpass';
            filter.frequency.setValueAtTime(1650, start);
            gain.gain.setValueAtTime(0.0001, start);
            for (let i = 0; i < 8; i++) {
                const at = start + i * 0.067;
                gain.gain.setValueAtTime(0.0001, at);
                gain.gain.exponentialRampToValueAtTime(0.13, at + 0.008);
                gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.047);
            }
            noise.connect(filter).connect(gain).connect(this.context.destination);
            noise.start(start);
            noise.stop(start + 0.58);
            return true;
        }
        FREQUENCIES[name].forEach((frequency, index) => {
            const oscillator = this.context.createOscillator();
            const gain = this.context.createGain();
            const at = start + index * 0.095;
            oscillator.type = name === 'wrong' || name === 'drum' ? 'triangle' : 'sine';
            oscillator.frequency.setValueAtTime(frequency, at);
            if (name === 'drum') oscillator.frequency.exponentialRampToValueAtTime(Math.max(28, frequency * 0.55), at + 0.13);
            gain.gain.setValueAtTime(0.0001, at);
            gain.gain.exponentialRampToValueAtTime(0.16, at + 0.012);
            gain.gain.exponentialRampToValueAtTime(0.0001, at + (name === 'bell' ? 0.52 : 0.22));
            oscillator.connect(gain).connect(this.context.destination);
            oscillator.start(at);
            oscillator.stop(at + (name === 'bell' ? 0.55 : 0.25));
        });
        return true;
    }

    dispose() {
        return this.context?.close();
    }
}

export const SOUNDBOARD_ITEMS = [
    ['applause', 'Аплодисменты'],
    ['drum', 'Барабанная дробь'],
    ['laugh', 'Смех'],
    ['fanfare', 'Фанфары'],
    ['bell', 'Звонок'],
    ['wrong', 'Неверно'],
    ['winner', 'Победа'],
    ['party', 'Праздник']
];
