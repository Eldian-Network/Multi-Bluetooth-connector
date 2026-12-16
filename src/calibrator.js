(() => {
  'use strict';

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function median(arr) {
    const s = [...arr].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  }

  /**
   * AcousticCalibrator measures relative Bluetooth wireless latency using the computer's
   * built-in microphone. Because the same laptop mic measures every headset, the mic's own
   * latency cancels out completely when computing inter-device delay differences:
   *   offset_i = max(measured_all) - measured_i
   */
  class AcousticCalibrator {
    constructor(engine) {
      this.engine = engine;
      this.busy = false;
      this.measurements = {}; // { [channelId]: { ms, confidence, trials } }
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

    async measureChannel(channelId, micDeviceId, onProgress = () => {}) {
      if (this.busy) throw new Error('Calibration is already running.');
      this.busy = true;
      this.engine.setCalibrationActive(true);

      let micStream = null;
      let micCtx = null;

      try {
        onProgress('Opening laptop microphone…');
        const audioConstraint = {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false
        };
        if (micDeviceId) {
          audioConstraint.deviceId = { exact: micDeviceId };
        }

        micStream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraint });
        micCtx = new AudioContext({ latencyHint: 'interactive' });
        if (micCtx.state === 'suspended') await micCtx.resume();

        const src = micCtx.createMediaStreamSource(micStream);
        // Bandpass around our 1.6-2.8 kHz chirp to reject room rumble and HVAC noise
        const filter = micCtx.createBiquadFilter();
        filter.type = 'bandpass';
        filter.frequency.value = 2150;
        filter.Q.value = 1.4;

        const analyser = micCtx.createAnalyser();
        analyser.fftSize = 256; // ~5.3ms window at 48kHz
        src.connect(filter);
        filter.connect(analyser);

        const buf = new Float32Array(analyser.fftSize);
        const readRms = () => {
          analyser.getFloatTimeDomainData(buf);
          let sum = 0;
          for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
          return Math.sqrt(sum / buf.length);
        };

        // 1. Sample ambient noise floor for 300ms
        onProgress('Listening to room noise floor…');
        const floorSamples = [];
        const floorEnd = performance.now() + 300;
        while (performance.now() < floorEnd) {
          floorSamples.push(readRms());
          await sleep(10);
        }
        const noiseFloor = Math.max(0.002, median(floorSamples));
        const threshold = Math.max(noiseFloor * 4.2, 0.014);

        // 2. Run 3 chirp trials
        const detections = [];
        const TRIALS = 3;

        for (let trial = 1; trial <= TRIALS; trial++) {
          onProgress(`Playing sync chirp ${trial} of ${TRIALS}…`);
          const emitPerf = await this.engine.emitCalibrationChirp(channelId);
          const windowStart = emitPerf + 18;
          const windowEnd = emitPerf + 720;

          let detectedAt = null;
          let peakRms = 0;

          await new Promise((resolve) => {
            const poll = () => {
              const now = performance.now();
              if (now >= windowEnd) {
                resolve();
                return;
              }
              if (now >= windowStart) {
                const rms = readRms();
                if (rms > peakRms) peakRms = rms;
                if (detectedAt === null && rms >= threshold) {
                  // Subtract half the analyser frame (~2.6ms) for sharper onset estimate
                  detectedAt = now - 2.6;
                  resolve();
                  return;
                }
              }
              setTimeout(poll, 2);
            };
            poll();
          });

          if (detectedAt !== null) {
            const elapsed = detectedAt - emitPerf;
            if (elapsed >= 15 && elapsed <= 700) {
              detections.push(elapsed);
            }
          }

          await sleep(420);
        }

        if (!detections.length) {
          throw new Error('Could not hear the chirp. Hold this speaker/earbud closer to your laptop mic, raise its volume, and try again.');
        }

        const med = Math.round(median(detections));
        const spread = detections.length > 1
          ? Math.round(Math.max(...detections) - Math.min(...detections))
          : 0;

        let confidence = 'high';
        if (detections.length === 1 || spread > 55) confidence = 'low';
        else if (spread > 25) confidence = 'medium';

        const result = {
          ms: med,
          spreadMs: spread,
          hits: detections.length,
          trials: TRIALS,
          confidence
        };
        this.measurements[channelId] = result;
        return result;
      } finally {
        if (micStream) micStream.getTracks().forEach(t => t.stop());
        if (micCtx) micCtx.close().catch(() => {});
        this.engine.setCalibrationActive(false);
        this.busy = false;
      }
    }
  }

  window.AcousticCalibrator = AcousticCalibrator;
})();
