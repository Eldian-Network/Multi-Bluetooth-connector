(() => {
  'use strict';

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function median(arr) {
    if (!arr.length) return 0;
    const s = [...arr].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  }

  /**
   * Inline AudioWorklet processor that forwards raw mono PCM blocks to the main thread
   * so we can timestamp every sample with sub-millisecond precision (zero setTimeout jitter).
   */
  const WORKLET_CODE = `
    class CalibCaptureProcessor extends AudioWorkletProcessor {
      process(inputs) {
        const input = inputs[0];
        if (input && input[0] && input[0].length) {
          this.port.postMessage(new Float32Array(input[0]));
        }
        return true;
      }
    }
    registerProcessor('mbc-calib-capture', CalibCaptureProcessor);
  `;

  /**
   * Matched-filter + leading-edge direct-path detector on bandpass-filtered PCM.
   * Rejects room reverb (which arrives after the direct wave) and steady room noise.
   */
  function detectChirpOnsetSample(samples, sampleRate, preRollSamples, chirpDurMs) {
    const n = samples.length;
    if (n <= preRollSamples + 256) return null;

    // 1. Compute 2ms RMS energy envelope (decimated by hop = ~0.5ms for fast, crisp correlation)
    const winLen = Math.max(16, Math.round(sampleRate * 0.002));
    const hop = Math.max(8, Math.round(sampleRate * 0.0005)); // 0.5 ms resolution
    const frames = Math.floor((n - winLen) / hop);
    if (frames < 40) return null;

    const env = new Float32Array(frames);
    let runSumSq = 0;
    for (let i = 0; i < winLen; i++) runSumSq += samples[i] * samples[i];
    env[0] = Math.sqrt(runSumSq / winLen);

    for (let f = 1; f < frames; f++) {
      const start = f * hop;
      let sumSq = 0;
      for (let j = 0; j < winLen; j++) {
        const v = samples[start + j];
        sumSq += v * v;
      }
      env[f] = Math.sqrt(sumSq / winLen);
    }

    // 2. Estimate noise floor from pre-roll window (captured immediately before chirp fires)
    const preFrames = Math.max(10, Math.min(frames - 20, Math.floor(preRollSamples / hop)));
    const floorVals = [];
    for (let f = 2; f < preFrames; f++) floorVals.push(env[f]);
    const noiseMed = Math.max(0.0008, median(floorVals));
    const floorStd = Math.max(0.0004, median(floorVals.map(v => Math.abs(v - noiseMed))) * 1.4826);

    // 3. Matched-filter correlation with expected 35ms chirp envelope (boxcar with tapered edges)
    const kLen = Math.max(8, Math.round((chirpDurMs / 1000) * sampleRate / hop));
    const corr = new Float32Array(frames);
    let globalMax = 0;
    let globalMaxIdx = -1;

    // Search strictly AFTER preRoll + 15ms (impossible for BT sound to arrive in <15ms)
    const searchStart = Math.min(frames - kLen - 1, preFrames + Math.round((0.015 * sampleRate) / hop));
    const searchEnd = Math.min(frames - kLen - 1, preFrames + Math.round((0.75 * sampleRate) / hop));
    if (searchEnd <= searchStart) return null;

    for (let f = searchStart; f < searchEnd; f++) {
      let acc = 0;
      for (let k = 0; k < kLen; k++) {
        // Tapered trapezoidal weight matching our 35ms chirp envelope
        const u = k / (kLen - 1);
        const w = u < 0.12 ? u / 0.12 : (u > 0.85 ? (1 - u) / 0.15 : 1.0);
        acc += Math.max(0, env[f + k] - noiseMed) * w;
      }
      const val = acc / kLen;
      corr[f] = val;
      if (val > globalMax) {
        globalMax = val;
        globalMaxIdx = f;
      }
    }

    // Require strong signal-to-noise ratio above room ambient floor
    const minPeak = Math.max(noiseMed * 2.2, noiseMed + floorStd * 5.5, 0.006);
    if (globalMax < minPeak || globalMaxIdx < 0) return null;

    // 4. Direct-path peak selection: pick the FIRST significant correlation peak (>= 55% of globalMax)
    // so late room echoes/reflections can't pull the measurement late.
    const directThresh = Math.max(minPeak, globalMax * 0.55);
    let peakIdx = globalMaxIdx;
    for (let f = searchStart + 1; f < globalMaxIdx; f++) {
      if (corr[f] >= directThresh && corr[f] >= corr[f - 1] && corr[f] >= corr[f + 1]) {
        peakIdx = f;
        break;
      }
    }

    // 5. Refine exact onset on the raw energy envelope around peakIdx
    // (find where raw envelope rises above 28% of peak energy just before the correlation plateau)
    const localEnd = Math.min(frames - 1, peakIdx + Math.round(kLen * 0.6));
    let localEnvMax = 0;
    for (let f = Math.max(searchStart, peakIdx - 4); f <= localEnd; f++) {
      if (env[f] > localEnvMax) localEnvMax = env[f];
    }

    const onsetLevel = noiseMed + (localEnvMax - noiseMed) * 0.28;
    let onsetFrame = peakIdx;
    for (let f = Math.max(searchStart, peakIdx - Math.round(kLen * 0.4)); f <= localEnd; f++) {
      if (env[f] >= onsetLevel) {
        onsetFrame = f;
        break;
      }
    }

    // Sub-frame linear interpolation between onsetFrame - 1 and onsetFrame
    let exactFrame = onsetFrame;
    if (onsetFrame > searchStart && env[onsetFrame] > env[onsetFrame - 1]) {
      const frac = (onsetLevel - env[onsetFrame - 1]) / (env[onsetFrame] - env[onsetFrame - 1]);
      exactFrame = (onsetFrame - 1) + Math.max(0, Math.min(1, frac));
    }

    return exactFrame * hop;
  }

  /**
   * AcousticCalibrator measures relative Bluetooth wireless latency using the computer's
   * built-in microphone with sample-accurate PCM recording & matched-filter onset detection.
   * Because the same laptop mic measures every speaker, the mic's own latency cancels out:
   *   offset_i = max(measured_all) - measured_i
   */
  class AcousticCalibrator {
    constructor(engine) {
      this.engine = engine;
      this.busy = false;
      this.measurements = {}; // { [channelId]: { ms, spreadMs, hits, trials, confidence } }
    }

    clear() {
      this.measurements = {};
    }

    getMeasurement(channelId) {
      return this.measurements[channelId] || null;
    }

    getMeasuredMap() {
      const map = {};
      for (const [id, data] of Object.entries(this.measurements)) {
        if (data && Number.isFinite(data.ms)) map[id] = data.ms;
      }
      return map;
    }

    pickBestMicId() {
      const inputs = (this.engine.availableInputs || []).filter(d => !d.isVirtual);
      const builtIn = inputs.find(d => d.isBuiltIn);
      return builtIn ? builtIn.deviceId : (inputs[0]?.deviceId || '');
    }

    async _openMicSession(micDeviceId) {
      const audioConstraint = {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false
      };
      if (micDeviceId) {
        audioConstraint.deviceId = { exact: micDeviceId };
      }

      const micStream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraint });
      const micCtx = new AudioContext({ latencyHint: 'interactive' });
      if (micCtx.state === 'suspended') await micCtx.resume();

      const src = micCtx.createMediaStreamSource(micStream);

      // 2-stage bandpass filter tightly tuned to our 1400-3400 Hz chirp to reject room rumble & hiss
      const hp = micCtx.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = 1250;
      hp.Q.value = 0.8;

      const lp = micCtx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 3700;
      lp.Q.value = 0.8;

      src.connect(hp);
      hp.connect(lp);

      let chunks = [];
      let totalSamples = 0;
      let timestamps = []; // { endSample, perfMs }
      let recording = false;

      const onAudioBlock = (float32) => {
        if (!recording) return;
        const nowPerf = performance.now();
        chunks.push(float32);
        totalSamples += float32.length;
        timestamps.push({ endSample: totalSamples, perfMs: nowPerf });
      };

      let captureNode = null;
      let silentSink = null;
      let blobUrl = null;

      // Prefer modern AudioWorklet (zero main-thread audio stalls); gracefully fallback to ScriptProcessor
      if (micCtx.audioWorklet) {
        try {
          blobUrl = URL.createObjectURL(new Blob([WORKLET_CODE], { type: 'application/javascript' }));
          await micCtx.audioWorklet.addModule(blobUrl);
          captureNode = new AudioWorkletNode(micCtx, 'mbc-calib-capture');
          captureNode.port.onmessage = (e) => {
            if (e.data && e.data.length) onAudioBlock(e.data);
          };
          silentSink = micCtx.createGain();
          silentSink.gain.value = 0;
          lp.connect(captureNode);
          captureNode.connect(silentSink);
          silentSink.connect(micCtx.destination);
        } catch {
          captureNode = null;
        }
      }

      if (!captureNode) {
        const proc = micCtx.createScriptProcessor(512, 1, 1);
        proc.onaudioprocess = (ev) => {
          const input = ev.inputBuffer.getChannelData(0);
          onAudioBlock(new Float32Array(input));
        };
        silentSink = micCtx.createGain();
        silentSink.gain.value = 0;
        lp.connect(proc);
        proc.connect(silentSink);
        silentSink.connect(micCtx.destination);
        captureNode = proc;
      }

      const startRecording = () => {
        chunks = [];
        totalSamples = 0;
        timestamps = [];
        recording = true;
      };

      const stopRecording = () => {
        recording = false;
        const merged = new Float32Array(totalSamples);
        let offset = 0;
        for (const c of chunks) {
          merged.set(c, offset);
          offset += c.length;
        }

        // Fit sample-index -> performance.now() via median offset across all captured blocks
        // to eliminate JS event-loop jitter completely (< 0.5ms accuracy).
        const sr = micCtx.sampleRate;
        const offsets = timestamps.map(t => t.perfMs - (t.endSample / sr) * 1000);
        const zeroPerfMs = offsets.length ? median(offsets) : performance.now();

        return { samples: merged, sampleRate: sr, zeroPerfMs };
      };

      const close = () => {
        recording = false;
        try { captureNode && captureNode.disconnect(); } catch {}
        try { silentSink && silentSink.disconnect(); } catch {}
        if (blobUrl) {
          try { URL.revokeObjectURL(blobUrl); } catch {}
        }
        micStream.getTracks().forEach(t => t.stop());
        micCtx.close().catch(() => {});
      };

      return { micCtx, startRecording, stopRecording, close };
    }

    async _measureChannelWithSession(session, channelId, onProgress = () => {}) {
      const TRIALS = 4;
      const PRE_ROLL_MS = 70;
      const CAPTURE_AFTER_EMIT_MS = 760;
      const detections = [];

      for (let trial = 1; trial <= TRIALS; trial++) {
        onProgress(`Sync chirp ${trial}/${TRIALS}…`);
        session.startRecording();
        await sleep(PRE_ROLL_MS);

        const { emitPerfTime, durMs } = await this.engine.emitCalibrationChirp(channelId);
        await sleep(CAPTURE_AFTER_EMIT_MS);

        const { samples, sampleRate, zeroPerfMs } = session.stopRecording();
        const preRollSamples = Math.max(0, Math.round(((emitPerfTime - zeroPerfMs) / 1000) * sampleRate));

        const onsetSample = detectChirpOnsetSample(samples, sampleRate, preRollSamples, durMs);
        if (onsetSample !== null) {
          const detectedPerfMs = zeroPerfMs + (onsetSample / sampleRate) * 1000;
          const elapsed = detectedPerfMs - emitPerfTime;
          if (elapsed >= 12 && elapsed <= 720) {
            detections.push(elapsed);
          }
        }

        // Brief quiet pause between trials so room reverb dies out
        await sleep(140);
      }

      if (!detections.length) {
        throw new Error('Could not hear the chirp. Ensure the speaker volume is up and within reach of your laptop mic.');
      }

      // Reject single outlier trial using MAD (Median Absolute Deviation) when we have >= 3 hits
      let clean = detections;
      if (detections.length >= 3) {
        const med0 = median(detections);
        const mad = Math.max(4, median(detections.map(v => Math.abs(v - med0))));
        const filtered = detections.filter(v => Math.abs(v - med0) <= Math.max(18, mad * 2.5));
        if (filtered.length >= 2) clean = filtered;
      }

      const med = Math.round(median(clean));
      const spread = clean.length > 1
        ? Math.round(Math.max(...clean) - Math.min(...clean))
        : 0;

      let confidence = 'high';
      if (clean.length === 1 || spread > 35) confidence = 'low';
      else if (spread > 14) confidence = 'medium';

      const result = {
        ms: med,
        spreadMs: spread,
        hits: clean.length,
        trials: TRIALS,
        confidence
      };
      this.measurements[channelId] = result;
      return result;
    }

    async measureChannel(channelId, micDeviceId, onProgress = () => {}) {
      if (this.busy) throw new Error('Calibration is already running.');
      this.busy = true;
      this.engine.setCalibrationActive(true);

      let session = null;
      try {
        onProgress('Opening laptop microphone…');
        // Wait briefly for outGain mute ramp (20ms) so music stops completely before sampling noise floor
        await sleep(90);
        session = await this._openMicSession(micDeviceId || this.pickBestMicId());
        await sleep(80);
        return await this._measureChannelWithSession(session, channelId, onProgress);
      } finally {
        if (session) session.close();
        this.engine.setCalibrationActive(false);
        this.busy = false;
      }
    }

    /**
     * Hands-free 1-click Auto-Sync: opens the laptop microphone ONCE, sequentially measures
     * every connected speaker (~2.5s per speaker), applies exact relative sync offsets via
     * glitch-free dual-delay crossfade, and resumes music automatically.
     */
    async calibrateAll(channelIds, micDeviceId, onProgress = () => {}) {
      if (this.busy) throw new Error('Calibration is already running.');
      const targets = (channelIds || [])
        .map(id => this.engine.channels.find(c => c.id === id))
        .filter(c => c && !c.gone && !c.error);

      if (targets.length < 2) {
        throw new Error('Connect at least 2 active speakers before running Auto-Sync All.');
      }

      this.busy = true;
      this.engine.setCalibrationActive(true);

      let session = null;
      const results = {};
      const failed = [];

      try {
        onProgress('Muting music & opening built-in microphone…');
        await sleep(110);
        session = await this._openMicSession(micDeviceId || this.pickBestMicId());
        await sleep(100);

        for (let i = 0; i < targets.length; i++) {
          const ch = targets[i];
          try {
            const res = await this._measureChannelWithSession(session, ch.id, (msg) => {
              onProgress(`[${i + 1}/${targets.length}] ${ch.label}: ${msg}`);
            });
            results[ch.id] = res.ms;
            onProgress(`[${i + 1}/${targets.length}] ${ch.label}: ${res.ms} ms (${res.confidence})`);
          } catch (err) {
            failed.push({ ch, error: err.message });
          }
          await sleep(180);
        }

        const measuredCount = Object.keys(results).length;
        if (measuredCount >= 2) {
          this.engine.applyMeasuredLatencies(results);
        }

        return { results, failed, applied: measuredCount >= 2 };
      } finally {
        if (session) session.close();
        this.engine.setCalibrationActive(false);
        this.busy = false;
      }
    }
  }

  window.AcousticCalibrator = AcousticCalibrator;
})();
