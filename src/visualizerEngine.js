import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export class SharedVisualizerEngine {
    static _instance = null;

    static get() {
        if (!this._instance) {
            this._instance = new SharedVisualizerEngine();
        }
        return this._instance;
    }

    static destroy() {
        if (this._instance) {
            this._instance.stopCava();
            this._instance = null;
        }
    }

    constructor() {
        this._subscribers = new Map(); // callback -> isPlaying
        this._cavaProcess = null;
        this._backend = null; // 'cava' | 'parec'
        this._fixedBarCount = 64; 
        
        this._bins = new Array(this._fixedBarCount).fill(0);
        this._smoothedBins = new Float64Array(this._fixedBarCount);
        this._silentFrames = 0;
        this._rollingMax = 2000;

        this._fftSize = 512;
        this._sampleRate = 22050;
        this._initFftTables();
    }

    _initFftTables() {
        const N = this._fftSize;
        this._hannWindow = new Float64Array(N);
        for (let i = 0; i < N; i++) {
            this._hannWindow[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (N - 1)));
        }
        this._fftRe = new Float64Array(N);
        this._fftIm = new Float64Array(N);

        // Precompute bit-reversal indices
        this._bitRev = new Uint16Array(N);
        let bits = Math.log2(N);
        for (let i = 0; i < N; i++) {
            let rev = 0;
            for (let b = 0; b < bits; b++) {
                rev = (rev << 1) | ((i >> b) & 1);
            }
            this._bitRev[i] = rev;
        }

        // Precompute log-spaced FFT bin ranges (50 Hz to 10000 Hz) for 64 output bands
        this._bandRanges = [];
        const minFreq = 50;
        const maxFreq = 10000;
        const maxBin = (N / 2) - 1;
        for (let i = 0; i < this._fixedBarCount; i++) {
            const f0 = minFreq * Math.pow(maxFreq / minFreq, i / this._fixedBarCount);
            const f1 = minFreq * Math.pow(maxFreq / minFreq, (i + 1) / this._fixedBarCount);
            let b0 = Math.max(1, Math.floor((f0 * N) / this._sampleRate));
            let b1 = Math.min(maxBin, Math.ceil((f1 * N) / this._sampleRate));
            if (b1 < b0) b1 = b0;
            // Pink-noise tilt compensation so mids and treble match bass energy visually
            const tilt = Math.pow(1 + (i / this._fixedBarCount) * 2.5, 0.75);
            this._bandRanges.push({ b0, b1, tilt });
        }
    }

    subscribe(callback) {
        if (!this._subscribers.has(callback)) {
            this._subscribers.set(callback, false);
        }
        this._evaluatePlayback();
    }

    unsubscribe(callback) {
        if (this._subscribers.delete(callback)) {
            this._evaluatePlayback();
        }
    }

    setPlaying(callback, playing) {
        if (this._subscribers.has(callback)) {
            this._subscribers.set(callback, playing);
            this._evaluatePlayback();
        }
    }

    _evaluatePlayback() {
        let anyPlaying = false;
        for (let isPlaying of this._subscribers.values()) {
            if (isPlaying) { anyPlaying = true; break; }
        }

        if (anyPlaying) {
            if (!this._cavaProcess) this.startCava();
        } else {
            this.stopCava();
            this._broadcast(new Array(this._fixedBarCount).fill(0), true);
        }
    }

    startCava() {
        if (this._cavaProcess) return;
        try {
            if (GLib.find_program_in_path('cava')) {
                this._startCavaBackend();
            } else if (GLib.find_program_in_path('parec')) {
                this._startParecBackend();
            }
        } catch (e) {
            console.error("[Dynamic Music Pill] Shared Visualizer error: " + e.message);
        }
    }

    _startCavaBackend() {
        let tmpConfig = `${GLib.get_tmp_dir()}/dynamic-pill-cava-${GLib.get_monotonic_time()}`;
        
        let cfg = `[general]\n` +
                  `bars = ${this._fixedBarCount}\n` +
                  `framerate = 60\n` +
                  `autosens = 1\n` +
                  `lower_cutoff_freq = 50\n` +
                  `higher_cutoff_freq = 8000\n` +  
                  `[smoothing]\n` +
                  `monstercat = 1.5\n` +        
                  `waves = 0\n` +
                  `noise_reduction = 60\n` +   
                  `gravity = 140\n` +             
                  `[input]\n` +
                  `method = pulse\n` +
                  `source = auto\n` +
                  `[output]\n` +
                  `method = raw\n` +
                  `bit_format = 16bit\n` +
                  `channels = mono\n` +
                  `raw_target = /dev/stdout\n`;

        GLib.file_set_contents(tmpConfig, new TextEncoder().encode(cfg));
        this._tmpConfigPath = tmpConfig;

        let launcher = new Gio.SubprocessLauncher({
            flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
        });
        
        launcher.setenv('PULSE_PROP', 'application.id=org.PulseAudio.pavucontrol', true);

        this._process = launcher.spawnv(['cava', '-p', tmpConfig]);
        this._stdout = this._process.get_stdout_pipe();
        this._cancellable = new Gio.Cancellable();
        this._bufferUsed = 0;
        this._rawBuffer = new Uint8Array(8192);
        this._cavaProcess = true;
        this._backend = 'cava';
        this._rollingMax = 2000;

        this._readStdoutBytes();
    }

    _startParecBackend() {
        let launcher = new Gio.SubprocessLauncher({
            flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
        });

        this._process = launcher.spawnv([
            'parec',
            '--raw',
            '--format=s16le',
            '--channels=1',
            `--rate=${this._sampleRate}`,
            '--latency-msec=16',
            '-d', '@DEFAULT_MONITOR@'
        ]);

        this._stdout = this._process.get_stdout_pipe();
        this._cancellable = new Gio.Cancellable();
        this._bufferUsed = 0;
        this._rawBuffer = new Uint8Array(16384);
        this._cavaProcess = true;
        this._backend = 'parec';
        this._rollingMax = 0.05;
        this._smoothedBins.fill(0);

        this._readParecBytes();
    }

    _readParecBytes() {
        if (!this._stdout || !this._cancellable || this._cancellable.is_cancelled()) return;

        const frameBytes = this._fftSize * 2;
        const readSize = frameBytes * 4;
        this._stdout.read_bytes_async(readSize, GLib.PRIORITY_DEFAULT, this._cancellable, (stream, res) => {
            let gbytes;
            try {
                gbytes = stream.read_bytes_finish(res);
            } catch {
                return;
            }
            if (!gbytes) return;

            let chunk = gbytes.get_data();
            if (!chunk || chunk.length === 0) {
                this._readParecBytes();
                return;
            }

            let needed = this._bufferUsed + chunk.length;
            if (needed > this._rawBuffer.length) {
                let newBuffer = new Uint8Array(Math.max(needed, this._rawBuffer.length * 2));
                newBuffer.set(this._rawBuffer.subarray(0, this._bufferUsed));
                this._rawBuffer = newBuffer;
            }
            this._rawBuffer.set(chunk, this._bufferUsed);
            this._bufferUsed += chunk.length;

            let totalFrames = Math.floor(this._bufferUsed / frameBytes);
            if (totalFrames > 0) {
                // Process the most recent complete window to keep latency minimal
                let lastOffset = (totalFrames - 1) * frameBytes;
                this._processPcmFft(lastOffset);

                this._rawBuffer.copyWithin(0, totalFrames * frameBytes, this._bufferUsed);
                this._bufferUsed -= totalFrames * frameBytes;
            }
            this._readParecBytes();
        });
    }

    _processPcmFft(byteOffset) {
        const N = this._fftSize;
        const dv = new DataView(this._rawBuffer.buffer, this._rawBuffer.byteOffset + byteOffset, N * 2);
        const re = this._fftRe;
        const im = this._fftIm;
        const win = this._hannWindow;
        const bitRev = this._bitRev;

        let peakSample = 0;
        for (let i = 0; i < N; i++) {
            const s = dv.getInt16(i * 2, true) / 32768.0;
            const absS = s < 0 ? -s : s;
            if (absS > peakSample) peakSample = absS;
            const j = bitRev[i];
            re[j] = s * win[i];
            im[j] = 0;
        }

        // In-place iterative Cooley-Tukey Radix-2 FFT
        for (let size = 2; size <= N; size <<= 1) {
            const halfSize = size >> 1;
            const angleStep = (-2 * Math.PI) / size;
            const wStepRe = Math.cos(angleStep);
            const wStepIm = Math.sin(angleStep);

            for (let start = 0; start < N; start += size) {
                let wRe = 1.0;
                let wIm = 0.0;
                for (let k = 0; k < halfSize; k++) {
                    const evenIdx = start + k;
                    const oddIdx = evenIdx + halfSize;
                    const tRe = wRe * re[oddIdx] - wIm * im[oddIdx];
                    const tIm = wRe * im[oddIdx] + wIm * re[oddIdx];
                    re[oddIdx] = re[evenIdx] - tRe;
                    im[oddIdx] = im[evenIdx] - tIm;
                    re[evenIdx] += tRe;
                    im[evenIdx] += tIm;
                    const nextWRe = wRe * wStepRe - wIm * wStepIm;
                    wIm = wRe * wStepIm + wIm * wStepRe;
                    wRe = nextWRe;
                }
            }
        }

        if (peakSample < 0.0015) {
            this._silentFrames++;
        } else {
            this._silentFrames = 0;
        }

        const isSilent = this._silentFrames >= 30;
        const normalizedArray = new Array(this._fixedBarCount).fill(0);

        if (isSilent) {
            this._rollingMax = 0.05;
            this._smoothedBins.fill(0);
        } else {
            let currentFrameMax = 0.0001;
            const invN = 2.0 / N;
            for (let i = 0; i < this._fixedBarCount; i++) {
                const { b0, b1, tilt } = this._bandRanges[i];
                let sumSq = 0;
                let maxMag = 0;
                let count = 0;
                for (let b = b0; b <= b1; b++) {
                    const mag = Math.sqrt(re[b] * re[b] + im[b] * im[b]) * invN;
                    sumSq += mag * mag;
                    if (mag > maxMag) maxMag = mag;
                    count++;
                }
                const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
                const val = Math.pow((maxMag * 0.65 + rms * 0.35) * tilt, 0.72);
                const prev = this._smoothedBins[i];
                const alpha = val > prev ? 0.78 : 0.35;
                const smoothed = prev * (1 - alpha) + val * alpha;
                this._smoothedBins[i] = smoothed;
                if (smoothed > currentFrameMax) currentFrameMax = smoothed;
            }

            if (currentFrameMax > this._rollingMax) {
                this._rollingMax = this._rollingMax * 0.4 + currentFrameMax * 0.6;
            } else {
                this._rollingMax = this._rollingMax * 0.985 + currentFrameMax * 0.015;
            }

            const safeMax = Math.max(this._rollingMax, 0.025);
            const invMax = 1.0 / safeMax;
            for (let i = 0; i < this._fixedBarCount; i++) {
                normalizedArray[i] = Math.min(1.0, this._smoothedBins[i] * invMax);
            }
        }

        this._broadcast(normalizedArray, isSilent);
    }

    _readStdoutBytes() {
        if (!this._stdout || !this._cancellable || this._cancellable.is_cancelled()) return;

        let readSize = Math.max(4096, this._fixedBarCount * 2 * 4);
        this._stdout.read_bytes_async(readSize, GLib.PRIORITY_DEFAULT, this._cancellable, (stream, res) => {
            let gbytes;
            try {
                gbytes = stream.read_bytes_finish(res);
            } catch {
                return;
            }
            if (!gbytes) return;

            let chunk = gbytes.get_data();
            if (!chunk || chunk.length === 0) {
                this._readStdoutBytes();
                return;
            }

            let needed = this._bufferUsed + chunk.length;
            if (needed > this._rawBuffer.length) {
                let newBuffer = new Uint8Array(Math.max(needed, this._rawBuffer.length * 2));
                newBuffer.set(this._rawBuffer.subarray(0, this._bufferUsed));
                this._rawBuffer = newBuffer;
            }
            this._rawBuffer.set(chunk, this._bufferUsed);
            this._bufferUsed += chunk.length;

            let frameSize = this._fixedBarCount * 2;
            let totalFrames = Math.floor(this._bufferUsed / frameSize);

            if (totalFrames > 0) {
                let lastFrameOffset = (totalFrames - 1) * frameSize;
                let dv = new DataView(this._rawBuffer.buffer, this._rawBuffer.byteOffset + lastFrameOffset, frameSize);

                let currentFrameMax = 1;
                for (let i = 0; i < this._fixedBarCount; i++) {
                    let v = dv.getUint16(i * 2, true);
                    this._bins[i] = v;
                    if (v > currentFrameMax) currentFrameMax = v;
                }

                if (currentFrameMax < 100) {
                    this._silentFrames++;
                } else {
                    this._silentFrames = 0;
                }

                let normalizedArray = new Array(this._fixedBarCount).fill(0);

                if (this._silentFrames >= 30) {
                    this._rollingMax = 2000;
                } else {
                    if (currentFrameMax > this._rollingMax) {
                        this._rollingMax = currentFrameMax;
                    } else {
                        this._rollingMax = this._rollingMax * 0.98 + currentFrameMax * 0.02;
                    }
                    
                    let safeMax = Math.max(this._rollingMax, 5000); 
                    let invMaxVal = 1 / safeMax;

                    for (let i = 0; i < this._fixedBarCount; i++) {
                        normalizedArray[i] = Math.min(1.0, this._bins[i] * invMaxVal);
                    }
                }

                this._broadcast(normalizedArray, this._silentFrames >= 30);

                this._rawBuffer.copyWithin(0, totalFrames * frameSize, this._bufferUsed);
                this._bufferUsed -= totalFrames * frameSize;
            }
            this._readStdoutBytes();
        });
    }

    _broadcast(data, isSilent) {
        for (let cb of this._subscribers.keys()) {
            cb(data, isSilent);
        }
    }

    stopCava() {
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
        if (this._process) {
            this._process.force_exit();
            this._process = null;
        }
        if (this._stdout) {
            this._stdout.close_async(GLib.PRIORITY_DEFAULT, null, null);
            this._stdout = null;
        }
        if (this._tmpConfigPath) {
            GLib.unlink(this._tmpConfigPath);
            this._tmpConfigPath = null;
        }
        this._cavaProcess = false;
        this._silentFrames = 30;
    }
}
