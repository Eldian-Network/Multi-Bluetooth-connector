(() => {
  'use strict';

  const STORAGE_KEY = 'mbc:v1:profiles';
  const PREFS_KEY = 'mbc:v1:prefs';
  const CHANNEL_HUES = [
    '#10B981', // emerald
    '#38BDF8', // sky
    '#F59E0B', // amber
    '#A855F7', // purple
    '#F43F5E', // rose
    '#14B8A6', // teal
    '#6366F1', // indigo
    '#EC4899'  // pink
  ];

  const VIRTUAL_LOOPBACK_RE = /blackhole|loopback|soundflower|vb-cable|cable input|cable output|virtual audio|aggregate/i;

  function cleanLabel(label) {
    if (!label) return 'Audio Output';
    return label
      .replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, '')
      .replace(/^Default\s*-\s*/i, '')
      .replace(/^Communications\s*-\s*/i, '')
      .trim() || 'Audio Output';
  }

  function profileKey(label) {
    return cleanLabel(label).toLowerCase().replace(/\s+/g, ' ');
  }

  function clamp(val, min, max) {
    return Math.min(max, Math.max(min, val));
  }

  function safeJsonParse(raw, fallback) {
    try {
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  class MultiBluetoothEngine {
    constructor() {
      this.capabilities = {
        audioCtxSink: typeof AudioContext !== 'undefined' && typeof AudioContext.prototype.setSinkId === 'function',
        mediaElSink: typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype,
        displayMedia: !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia),
        selectAudioOutput: !!(navigator.mediaDevices && navigator.mediaDevices.selectAudioOutput),
        isSecureContext: window.isSecureContext
      };

      this.profiles = safeJsonParse(localStorage.getItem(STORAGE_KEY), {});
      this.prefs = Object.assign({
        autoLatencyComp: true,
        masterVolume: 1,
        masterMuted: false,
        duckDuringCalib: true,
        driftGuard: true,
        clickBpm: 60
      }, safeJsonParse(localStorage.getItem(PREFS_KEY), {}));

      this.channels = [];
      this.availableOutputs = [];
      this.availableInputs = [];
      this.hueIndex = 0;

      // Active source stream state
      this.sourceMode = null; // 'tab' | 'input' | 'file' | null
      this.sourceLabel = '';
      this.sourceStream = null;

      // Master monitor analyser (runs even with 0 channels so live waveform works)
      this.monitorCtx = null;
      this.monitorStream = null;
      this.monitorAnalyser = null;
      this.monitorFreqData = null;
      this.monitorTimeData = null;

      // Fallback single-context relay (only used if AudioContext.setSinkId is absent)
      this.fallbackCtx = null;
      this.fallbackSource = null;
      this.fallbackMusicGain = null;
      this.fallbackContainer = null;

      // Sync clicks metronome state
      this.clicksActive = false;
      this.clickTimer = null;
      this.clickBeat = 0;

      // Calibration / solo isolation
      this.calibrationActive = false;

      // Telemetry & drift polling
      this.telemetryTimer = null;
      this.listeners = new Set();

      this._startTelemetryLoop();
    }

    on(fn) {
      this.listeners.add(fn);
      return () => this.listeners.delete(fn);
    }

    emit(event, payload = {}) {
      for (const fn of this.listeners) {
        try {
          fn(event, payload);
        } catch (err) {
          console.error('[MBC] Listener error:', err);
        }
      }
    }

    savePrefs() {
      try {
        localStorage.setItem(PREFS_KEY, JSON.stringify(this.prefs));
      } catch {}
    }

    saveChannelProfile(ch) {
      const data = {
        volume: ch.volume,
        manualDelay: ch.manualDelay,
        muted: ch.muted,
        balance: ch.balance,
        measuredLatencyMs: ch.measuredLatencyMs,
        updatedAt: Date.now()
      };
      this.profiles[ch.id] = data;
      if (ch.key) this.profiles['label:' + ch.key] = data;
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(this.profiles));
      } catch {}
    }

    loadChannelProfile(dev) {
      const key = 'label:' + profileKey(dev.label);
      return this.profiles[dev.deviceId] || this.profiles[key] || {};
    }

    isSupported() {
      return this.capabilities.audioCtxSink || this.capabilities.mediaElSink;
    }

    /* ---------------- Device Enumeration ---------------- */

    async refreshDevices() {
      if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
        this.availableOutputs = [];
        this.availableInputs = [];
        return { outputs: [], inputs: [], hasLabels: false };
      }
      let all = [];
      try {
        all = await navigator.mediaDevices.enumerateDevices();
      } catch {
        all = [];
      }

      const outputs = [];
      const seenOut = new Set();
      for (const d of all) {
        if (d.kind !== 'audiooutput' || !d.deviceId) continue;
        if (d.deviceId === 'communications') continue;
        if (seenOut.has(d.deviceId)) continue;
        seenOut.add(d.deviceId);
        outputs.push({
          deviceId: d.deviceId,
          label: cleanLabel(d.label),
          rawLabel: d.label || '',
          isDefault: d.deviceId === 'default',
          isVirtual: VIRTUAL_LOOPBACK_RE.test(d.label || '')
        });
      }

      const inputs = [];
      const seenIn = new Set();
      for (const d of all) {
        if (d.kind !== 'audioinput' || !d.deviceId) continue;
        if (d.deviceId === 'communications') continue;
        if (seenIn.has(d.deviceId)) continue;
        seenIn.add(d.deviceId);
        inputs.push({
          deviceId: d.deviceId,
          label: cleanLabel(d.label),
          rawLabel: d.label || '',
          isDefault: d.deviceId === 'default',
          isVirtual: VIRTUAL_LOOPBACK_RE.test(d.label || ''),
          isBuiltIn: /built-in|macbook|internal|integrated|realtek|microphone array/i.test(d.label || '')
        });
      }

      this.availableOutputs = outputs;
      this.availableInputs = inputs;

      // Update channel disconnect / reconnect status
      let changed = false;
      for (const ch of this.channels) {
        const match = outputs.find(o => o.deviceId === ch.id);
        const wasGone = ch.gone;
        ch.gone = outputs.length > 0 && !match;
        if (match && match.label && match.label !== 'Audio Output') {
          ch.label = match.label;
        }
        if (wasGone && !ch.gone) {
          // Auto-reattach when Bluetooth headset reconnects!
          this._buildChannelGraph(ch).then(() => {
            this.recomputeAutoDelays();
            this.emit('channels');
          });
          changed = true;
        } else if (wasGone !== ch.gone) {
          changed = true;
        }
      }

      const hasLabels = outputs.some(o => o.rawLabel) || inputs.some(i => i.rawLabel);
      this.emit('devices', { outputs, inputs, hasLabels });
      if (changed) this.emit('channels');
      return { outputs, inputs, hasLabels };
    }

    async unlockDeviceLabels() {
      // Request brief mic permission ONLY to reveal hardware device names, then stop tracks immediately
      // so macOS/Windows never switches Bluetooth headphones into low-quality HFP call mode.
      try {
        const s = await navigator.mediaDevices.getUserMedia({ audio: true });
        s.getTracks().forEach(t => t.stop());
      } catch (err) {
        return { ok: false, error: err };
      }
      const res = await this.refreshDevices();
      return { ok: true, ...res };
    }

    async pickAudioOutput() {
      if (this.capabilities.selectAudioOutput) {
        try {
          const dev = await navigator.mediaDevices.selectAudioOutput();
          if (dev) {
            await this.addChannel({
              deviceId: dev.deviceId,
              label: cleanLabel(dev.label),
              rawLabel: dev.label || ''
            });
            await this.refreshDevices();
            return { ok: true, added: true };
          }
        } catch (err) {
          if (err.name === 'NotAllowedError' || err.name === 'AbortError') {
            return { ok: false, cancelled: true };
          }
        }
      }
      // Fallback: unlock labels and show list
      const unlocked = await this.unlockDeviceLabels();
      return { ok: unlocked.ok, unlocked: true, error: unlocked.error };
    }

    /* ---------------- Source Capture ---------------- */

    async startTabCapture() {
      if (!this.capabilities.displayMedia) {
        throw new Error('This browser does not support Chrome Tab Audio Capture. Use Chrome, Edge, or Brave on http://localhost.');
      }

      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          frameRate: 1,
          width: 160,
          height: 90
        },
        audio: {
          suppressLocalAudioPlayback: true,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 2
        },
        preferCurrentTab: false,
        selfBrowserSurface: 'exclude',
        surfaceSwitching: 'include',
        systemAudio: 'include'
      });

      const audioTracks = stream.getAudioTracks();
      if (!audioTracks.length) {
        stream.getTracks().forEach(t => t.stop());
        throw new Error('No audio was shared! In the Chrome picker, select the "Chrome Tab" section, pick your YouTube Music tab, and ensure "Also share tab audio" is toggled ON.');
      }

      // Discard video track immediately to eliminate screen-capture CPU/GPU overhead
      const videoTrack = stream.getVideoTracks()[0];
      const tabTitle = (videoTrack && videoTrack.label) || audioTracks[0].label || 'YouTube Music Tab';
      stream.getVideoTracks().forEach(t => {
        t.stop();
        stream.removeTrack(t);
      });

      const audioOnlyStream = new MediaStream(audioTracks);
      await this.attachSourceStream(audioOnlyStream, 'tab', tabTitle);

      audioTracks[0].addEventListener('ended', () => {
        if (this.sourceStream === audioOnlyStream) {
          this.stopSource('YouTube Music tab sharing ended.');
        }
      });

      return { label: tabTitle };
    }

    async startInputCapture(deviceId, label) {
      if (!deviceId) {
        throw new Error('Select a virtual audio input (such as BlackHole 2ch or VB-Cable) first.');
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: { exact: deviceId },
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 2
        }
      });

      await this.attachSourceStream(stream, 'input', label || 'System Audio Input');

      const track = stream.getAudioTracks()[0];
      if (track) {
        track.addEventListener('ended', () => {
          if (this.sourceStream === stream) {
            this.stopSource('System audio input disconnected.');
          }
        });
      }
      return { label: label || 'System Audio Input' };
    }

    async attachSourceStream(stream, mode, label) {
      this._teardownSourceOnly();
      this.sourceStream = stream;
      this.sourceMode = mode;
      this.sourceLabel = label || 'Live Audio';

      await this._buildMonitorAnalyser();
      await this.rebuildAllChannels();
      this.emit('source', { active: true, mode, label: this.sourceLabel });
    }

    stopSource(reason = '') {
      const hadSource = !!this.sourceStream;
      this._teardownSourceOnly();

      // Keep channels alive if clicks are active, otherwise detach source nodes cleanly
      if (!this.clicksActive) {
        for (const ch of this.channels) {
          this._teardownChannelSourceOnly(ch);
        }
      } else {
        for (const ch of this.channels) {
          this._teardownChannelSourceOnly(ch);
        }
      }

      if (hadSource || reason) {
        this.emit('source', { active: false, mode: null, label: '', reason });
      }
      this.emit('channels');
    }

    _teardownSourceOnly() {
      if (this.monitorStream) {
        this.monitorStream.getTracks().forEach(t => t.stop());
        this.monitorStream = null;
      }
      if (this.monitorCtx) {
        this.monitorCtx.close().catch(() => {});
        this.monitorCtx = null;
      }
      this.monitorAnalyser = null;

      if (this.sourceStream) {
        this.sourceStream.getTracks().forEach(t => t.stop());
        this.sourceStream = null;
      }
      this.sourceMode = null;
      this.sourceLabel = '';
    }

    async _buildMonitorAnalyser() {
      if (!this.sourceStream) return;
      try {
        const opts = this.capabilities.audioCtxSink ? { sinkId: { type: 'none' } } : {};
        this.monitorCtx = new AudioContext(opts);
        this.monitorStream = this.sourceStream.clone();
        const src = this.monitorCtx.createMediaStreamSource(this.monitorStream);
        const analyser = this.monitorCtx.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.78;
        src.connect(analyser);
        this.monitorAnalyser = analyser;
        this.monitorFreqData = new Uint8Array(analyser.frequencyBinCount);
        this.monitorTimeData = new Uint8Array(analyser.fftSize);
        if (this.monitorCtx.state === 'suspended') {
          await this.monitorCtx.resume();
        }
      } catch (err) {
        console.warn('[MBC] Monitor analyser failed:', err);
      }
    }

    /* ---------------- Channels & Graph Management ---------------- */

    async addChannel(dev) {
      if (!dev || !dev.deviceId) return null;
      const existing = this.channels.find(c => c.id === dev.deviceId);
      if (existing) {
        this.emit('note', { text: `${existing.label} is already added.` });
        return existing;
      }

      const saved = this.loadChannelProfile(dev);
      const label = cleanLabel(dev.label || dev.rawLabel);
      const ch = {
        id: dev.deviceId,
        label,
        rawLabel: dev.rawLabel || dev.label || '',
        key: profileKey(label),
        hue: CHANNEL_HUES[this.hueIndex++ % CHANNEL_HUES.length],
        volume: typeof saved.volume === 'number' ? clamp(saved.volume, 0, 1.5) : 1.0,
        manualDelay: typeof saved.manualDelay === 'number' ? clamp(saved.manualDelay, 0, 1000) : 0,
        autoDelay: 0,
        muted: !!saved.muted,
        solo: false,
        balance: typeof saved.balance === 'number' ? clamp(saved.balance, -1, 1) : 0,
        measuredLatencyMs: typeof saved.measuredLatencyMs === 'number' ? saved.measuredLatencyMs : null,
        reportedLatencyMs: 0,
        driftMs: 0,
        driftStreak: 0,
        level: 0,
        gone: false,
        error: null,
        isVirtual: VIRTUAL_LOOPBACK_RE.test(dev.rawLabel || dev.label || ''),
        // Audio graph state
        ctx: null,
        clonedStream: null,
        sourceNode: null,
        musicGain: null,
        delayNode: null,
        pannerNode: null,
        outGain: null,
        limiterNode: null,
        analyser: null,
        analyserBuf: null,
        // Clock anchor for drift tracking
        anchorCtxTime: null,
        anchorPerfTime: null,
        // Fallback relay nodes
        relayEl: null,
        relayDest: null
      };

      this.channels.push(ch);
      await this._buildChannelGraph(ch);
      this.recomputeAutoDelays();
      this.saveChannelProfile(ch);
      this.emit('channels');
      return ch;
    }

    removeChannel(id) {
      const idx = this.channels.findIndex(c => c.id === id);
      if (idx === -1) return;
      const [ch] = this.channels.splice(idx, 1);
      this._teardownChannelGraph(ch);
      this.recomputeAutoDelays();
      this.applyAllGains();
      this.emit('channels');
    }

    _teardownChannelSourceOnly(ch) {
      if (ch.sourceNode) {
        try { ch.sourceNode.disconnect(); } catch {}
        ch.sourceNode = null;
      }
      if (ch.clonedStream) {
        ch.clonedStream.getTracks().forEach(t => t.stop());
        ch.clonedStream = null;
      }
    }

    _teardownChannelGraph(ch) {
      this._teardownChannelSourceOnly(ch);
      if (ch.ctx) {
        ch.ctx.close().catch(() => {});
        ch.ctx = null;
      }
      if (ch.relayEl) {
        ch.relayEl.pause();
        ch.relayEl.srcObject = null;
        ch.relayEl.remove();
        ch.relayEl = null;
      }
      ch.musicGain = null;
      ch.delayNode = null;
      ch.pannerNode = null;
      ch.outGain = null;
      ch.limiterNode = null;
      ch.analyser = null;
      ch.analyserBuf = null;
      ch.relayDest = null;
      ch.anchorCtxTime = null;
      ch.anchorPerfTime = null;
      ch.driftMs = 0;
      ch.driftStreak = 0;
      ch.level = 0;
    }

    async _buildChannelGraph(ch) {
      this._teardownChannelGraph(ch);
      ch.error = null;
      if (ch.gone) return;

      if (this.capabilities.audioCtxSink) {
        await this._buildWebAudioSinkGraph(ch);
      } else if (this.capabilities.mediaElSink) {
        await this._buildFallbackRelayGraph(ch);
      } else {
        ch.error = 'Browser does not support audio output routing (setSinkId).';
      }
    }

    async _buildWebAudioSinkGraph(ch) {
      try {
        const ctx = new AudioContext({ latencyHint: 'playback' });
        await ctx.setSinkId(ch.id);

        const musicGain = ctx.createGain();
        musicGain.gain.value = this._currentMusicDuckGain();

        const delayNode = ctx.createDelay(2.0);
        delayNode.delayTime.value = this.getTotalDelaySec(ch);

        const pannerNode = ctx.createStereoPanner();
        pannerNode.pan.value = ch.balance;

        const outGain = ctx.createGain();
        outGain.gain.value = this._computeEffectiveGain(ch);

        // Gentle safety limiter so boosting quiet earbuds up to 150% won't harsh-clip
        const limiterNode = ctx.createDynamicsCompressor();
        limiterNode.threshold.value = -2;
        limiterNode.knee.value = 6;
        limiterNode.ratio.value = 12;
        limiterNode.attack.value = 0.002;
        limiterNode.release.value = 0.08;

        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.72;

        musicGain.connect(delayNode);
        delayNode.connect(pannerNode);
        pannerNode.connect(outGain);
        outGain.connect(limiterNode);
        limiterNode.connect(analyser);
        analyser.connect(ctx.destination);

        if (this.sourceStream) {
          const cloned = this.sourceStream.clone();
          const srcNode = ctx.createMediaStreamSource(cloned);
          srcNode.connect(musicGain);
          ch.clonedStream = cloned;
          ch.sourceNode = srcNode;
        }

        ch.ctx = ctx;
        ch.musicGain = musicGain;
        ch.delayNode = delayNode;
        ch.pannerNode = pannerNode;
        ch.outGain = outGain;
        ch.limiterNode = limiterNode;
        ch.analyser = analyser;
        ch.analyserBuf = new Uint8Array(analyser.fftSize);

        if (ctx.state === 'suspended') {
          await ctx.resume();
        }
        this._readReportedLatency(ch);
      } catch (err) {
        console.error('[MBC] Failed to build AudioContext sink for', ch.label, err);
        ch.error = 'Could not route audio here. Reconnect this Bluetooth device and click Resync All.';
      }
    }

    async _buildFallbackRelayGraph(ch) {
      try {
        if (!this.fallbackCtx) {
          this.fallbackCtx = new AudioContext({ latencyHint: 'playback' });
        }
        if (this.fallbackCtx.state === 'suspended') {
          await this.fallbackCtx.resume();
        }
        if (!this.fallbackContainer) {
          this.fallbackContainer = document.createElement('div');
          this.fallbackContainer.style.display = 'none';
          document.body.appendChild(this.fallbackContainer);
        }

        const ctx = this.fallbackCtx;
        if (!this.fallbackMusicGain) {
          this.fallbackMusicGain = ctx.createGain();
          this.fallbackMusicGain.gain.value = this._currentMusicDuckGain();
        }
        if (this.sourceStream && !this.fallbackSource) {
          this.fallbackSource = ctx.createMediaStreamSource(this.sourceStream);
          this.fallbackSource.connect(this.fallbackMusicGain);
        }

        const delayNode = ctx.createDelay(2.0);
        delayNode.delayTime.value = this.getTotalDelaySec(ch);
        const pannerNode = ctx.createStereoPanner();
        pannerNode.pan.value = ch.balance;
        const outGain = ctx.createGain();
        outGain.gain.value = this._computeEffectiveGain(ch);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        const dest = ctx.createMediaStreamDestination();

        this.fallbackMusicGain.connect(delayNode);
        delayNode.connect(pannerNode);
        pannerNode.connect(outGain);
        outGain.connect(analyser);
        analyser.connect(dest);

        const audioEl = document.createElement('audio');
        audioEl.autoplay = true;
        audioEl.srcObject = dest.stream;
        await audioEl.setSinkId(ch.id);
        this.fallbackContainer.appendChild(audioEl);
        await audioEl.play();

        ch.ctx = ctx;
        ch.musicGain = this.fallbackMusicGain;
        ch.delayNode = delayNode;
        ch.pannerNode = pannerNode;
        ch.outGain = outGain;
        ch.analyser = analyser;
        ch.analyserBuf = new Uint8Array(analyser.fftSize);
        ch.relayEl = audioEl;
        ch.relayDest = dest;
      } catch (err) {
        console.error('[MBC] Fallback relay failed for', ch.label, err);
        ch.error = 'Could not route audio to this device. Try Chrome 110+ or click Resync All.';
      }
    }

    /**
     * Atomically tear down and rebuild ALL output contexts in parallel so every Bluetooth
     * device starts reading from the live stream at the exact same instant.
     */
    async rebuildAllChannels() {
      const active = this.channels.filter(c => !c.gone);
      if (this.fallbackSource) {
        try { this.fallbackSource.disconnect(); } catch {}
        this.fallbackSource = null;
      }
      for (const ch of this.channels) {
        this._teardownChannelGraph(ch);
      }

      if (this.capabilities.audioCtxSink) {
        // Phase 1: Create and bind all sinks in parallel
        const prepared = await Promise.all(active.map(async (ch) => {
          ch.error = null;
          try {
            const ctx = new AudioContext({ latencyHint: 'playback' });
            await ctx.setSinkId(ch.id);
            return { ch, ctx };
          } catch (err) {
            ch.error = 'Could not route audio here. Reconnect this device and click Resync All.';
            return { ch, ctx: null };
          }
        }));

        // Phase 2: Wire and start all streams synchronously in one tight tick for minimal inter-device start skew
        const resumePromises = [];
        for (const { ch, ctx } of prepared) {
          if (!ctx) continue;
          const musicGain = ctx.createGain();
          musicGain.gain.value = this._currentMusicDuckGain();

          const delayNode = ctx.createDelay(2.0);
          delayNode.delayTime.value = this.getTotalDelaySec(ch);

          const pannerNode = ctx.createStereoPanner();
          pannerNode.pan.value = ch.balance;

          const outGain = ctx.createGain();
          outGain.gain.value = this._computeEffectiveGain(ch);

          const limiterNode = ctx.createDynamicsCompressor();
          limiterNode.threshold.value = -2;
          limiterNode.knee.value = 6;
          limiterNode.ratio.value = 12;
          limiterNode.attack.value = 0.002;
          limiterNode.release.value = 0.08;

          const analyser = ctx.createAnalyser();
          analyser.fftSize = 256;
          analyser.smoothingTimeConstant = 0.72;

          musicGain.connect(delayNode);
          delayNode.connect(pannerNode);
          pannerNode.connect(outGain);
          outGain.connect(limiterNode);
          limiterNode.connect(analyser);
          analyser.connect(ctx.destination);

          if (this.sourceStream) {
            const cloned = this.sourceStream.clone();
            const srcNode = ctx.createMediaStreamSource(cloned);
            srcNode.connect(musicGain);
            ch.clonedStream = cloned;
            ch.sourceNode = srcNode;
          }

          ch.ctx = ctx;
          ch.musicGain = musicGain;
          ch.delayNode = delayNode;
          ch.pannerNode = pannerNode;
          ch.outGain = outGain;
          ch.limiterNode = limiterNode;
          ch.analyser = analyser;
          ch.analyserBuf = new Uint8Array(analyser.fftSize);

          resumePromises.push(ctx.resume().catch(() => {}));
        }

        await Promise.allSettled(resumePromises);
      } else {
        await Promise.allSettled(active.map(ch => this._buildFallbackRelayGraph(ch)));
      }

      // Give OS audio threads ~350ms to populate real hardware outputLatency, then auto-align
      setTimeout(() => {
        for (const ch of this.channels) this._readReportedLatency(ch);
        this.recomputeAutoDelays();
        this.emit('telemetry');
      }, 350);

      this.emit('channels');
    }

    async resyncAll() {
      await this.refreshDevices();
      await this.rebuildAllChannels();
      this.emit('note', { text: 'All Bluetooth devices resynced on a fresh aligned clock.' });
    }

    /* ---------------- Synchronization & Delay Math ---------------- */

    _readReportedLatency(ch) {
      if (!ch.ctx || !this.capabilities.audioCtxSink) {
        ch.reportedLatencyMs = 0;
        return;
      }
      const base = Number.isFinite(ch.ctx.baseLatency) ? ch.ctx.baseLatency : 0;
      const out = Number.isFinite(ch.ctx.outputLatency) ? ch.ctx.outputLatency : 0;
      ch.reportedLatencyMs = Math.round((base + out) * 1000);
    }

    getTotalDelayMs(ch) {
      const auto = this.prefs.autoLatencyComp ? ch.autoDelay : 0;
      return clamp(Math.round(auto + ch.manualDelay), 0, 1950);
    }

    getTotalDelaySec(ch) {
      return this.getTotalDelayMs(ch) / 1000;
    }

    recomputeAutoDelays() {
      const active = this.channels.filter(c => !c.gone && !c.error && c.ctx);
      if (!active.length) return;

      for (const ch of active) this._readReportedLatency(ch);

      const maxReported = Math.max(0, ...active.map(c => c.reportedLatencyMs));
      for (const ch of this.channels) {
        if (!ch.gone && !ch.error && ch.ctx && this.prefs.autoLatencyComp) {
          ch.autoDelay = Math.max(0, maxReported - ch.reportedLatencyMs);
        } else {
          ch.autoDelay = 0;
        }
        this._applyDelayNode(ch);
      }
    }

    _applyDelayNode(ch) {
      if (!ch.delayNode || !ch.ctx) return;
      const sec = this.getTotalDelaySec(ch);
      try {
        ch.delayNode.delayTime.setTargetAtTime(sec, ch.ctx.currentTime, 0.025);
      } catch {
        ch.delayNode.delayTime.value = sec;
      }
    }

    setManualDelay(id, ms) {
      const ch = this.channels.find(c => c.id === id);
      if (!ch) return;
      ch.manualDelay = clamp(Math.round(ms), 0, 1000);
      this._applyDelayNode(ch);
      this.saveChannelProfile(ch);
      this.emit('delayChanged');
    }

    nudgeManualDelay(id, deltaMs) {
      const ch = this.channels.find(c => c.id === id);
      if (!ch) return;
      const next = ch.manualDelay + deltaMs;
      if (next < 0) {
        // Smart negative nudge: shift ALL OTHER channels forward by |next| and clamp this one to 0!
        const shift = Math.abs(next);
        for (const other of this.channels) {
          if (other.id === id) {
            other.manualDelay = 0;
          } else {
            other.manualDelay = clamp(other.manualDelay + shift, 0, 1000);
          }
          this._applyDelayNode(other);
          this.saveChannelProfile(other);
        }
      } else {
        ch.manualDelay = clamp(Math.round(next), 0, 1000);
        this._applyDelayNode(ch);
        this.saveChannelProfile(ch);
      }
      this.emit('delayChanged');
    }

    normalizeDelays() {
      const active = this.channels.filter(c => !c.gone);
      if (!active.length) return;
      const minManual = Math.min(...active.map(c => c.manualDelay));
      if (minManual <= 0) return;
      for (const ch of active) {
        ch.manualDelay = Math.max(0, ch.manualDelay - minManual);
        this._applyDelayNode(ch);
        this.saveChannelProfile(ch);
      }
      this.emit('channels');
      this.emit('note', { text: `Normalized delays by -${minManual} ms to minimize total latency.` });
    }

    resetAllDelays() {
      for (const ch of this.channels) {
        ch.manualDelay = 0;
        ch.measuredLatencyMs = null;
        this._applyDelayNode(ch);
        this.saveChannelProfile(ch);
      }
      this.recomputeAutoDelays();
      this.emit('channels');
    }

    applyMeasuredLatencies(measurementsMap) {
      // measurementsMap: { [channelId]: latencyMs }
      const entries = Object.entries(measurementsMap).filter(([, ms]) => Number.isFinite(ms));
      if (!entries.length) return;

      const maxMeasured = Math.max(...entries.map(([, ms]) => ms));
      // Turn off OS auto-comp when acoustic measurement is applied, because acoustic
      // measurement already captures BOTH OS latency AND real Bluetooth DSP latency!
      this.prefs.autoLatencyComp = false;
      this.savePrefs();

      for (const [id, measuredMs] of entries) {
        const ch = this.channels.find(c => c.id === id);
        if (!ch) continue;
        ch.measuredLatencyMs = Math.round(measuredMs);
        ch.autoDelay = 0;
        ch.manualDelay = clamp(Math.round(maxMeasured - measuredMs), 0, 1000);
        this._applyDelayNode(ch);
        this.saveChannelProfile(ch);
      }

      this.emit('prefs');
      this.emit('channels');
      this.emit('note', { text: 'Acoustic sync offsets applied! All measured devices are now aligned.' });
    }

    /* ---------------- Volume, Mute, Solo, Balance ---------------- */

    _currentMusicDuckGain() {
      if (this.calibrationActive) return 0;
      if (this.clicksActive && this.prefs.duckDuringCalib) return 0.14;
      return 1.0;
    }

    _applyMusicDucking() {
      const target = this._currentMusicDuckGain();
      for (const ch of this.channels) {
        if (ch.musicGain && ch.ctx) {
          ch.musicGain.gain.setTargetAtTime(target, ch.ctx.currentTime, 0.04);
        }
      }
      if (this.fallbackMusicGain && this.fallbackCtx) {
        this.fallbackMusicGain.gain.setTargetAtTime(target, this.fallbackCtx.currentTime, 0.04);
      }
    }

    _computeEffectiveGain(ch) {
      if (this.prefs.masterMuted || ch.muted) return 0;
      const anySolo = this.channels.some(c => c.solo);
      if (anySolo && !ch.solo) return 0;
      return clamp(this.prefs.masterVolume * ch.volume, 0, 1.5);
    }

    applyAllGains() {
      for (const ch of this.channels) {
        if (ch.outGain && ch.ctx) {
          const val = this._computeEffectiveGain(ch);
          ch.outGain.gain.setTargetAtTime(val, ch.ctx.currentTime, 0.02);
        }
      }
    }

    setMasterVolume(vol) {
      this.prefs.masterVolume = clamp(vol, 0, 1.25);
      this.savePrefs();
      this.applyAllGains();
      this.emit('prefs');
    }

    toggleMasterMute() {
      this.prefs.masterMuted = !this.prefs.masterMuted;
      this.savePrefs();
      this.applyAllGains();
      this.emit('prefs');
    }

    setChannelVolume(id, vol) {
      const ch = this.channels.find(c => c.id === id);
      if (!ch) return;
      ch.volume = clamp(vol, 0, 1.5);
      this.applyAllGains();
      this.saveChannelProfile(ch);
    }

    setChannelBalance(id, pan) {
      const ch = this.channels.find(c => c.id === id);
      if (!ch) return;
      ch.balance = clamp(pan, -1, 1);
      if (ch.pannerNode && ch.ctx) {
        ch.pannerNode.pan.setTargetAtTime(ch.balance, ch.ctx.currentTime, 0.02);
      }
      this.saveChannelProfile(ch);
    }

    toggleChannelMute(id) {
      const ch = this.channels.find(c => c.id === id);
      if (!ch) return;
      ch.muted = !ch.muted;
      this.applyAllGains();
      this.saveChannelProfile(ch);
      this.emit('channels');
    }

    toggleChannelSolo(id) {
      const ch = this.channels.find(c => c.id === id);
      if (!ch) return;
      ch.solo = !ch.solo;
      this.applyAllGains();
      this.emit('channels');
    }

    setPref(key, value) {
      this.prefs[key] = value;
      this.savePrefs();
      if (key === 'autoLatencyComp') {
        this.recomputeAutoDelays();
      } else if (key === 'duckDuringCalib') {
        this._applyMusicDucking();
      } else if (key === 'clickBpm' && this.clicksActive) {
        this.stopSyncClicks();
        this.startSyncClicks();
      }
      this.emit('prefs');
      this.emit('channels');
    }

    setCalibrationActive(active) {
      this.calibrationActive = !!active;
      this._applyMusicDucking();
    }

    /* ---------------- In-Pipeline Sync Clicks & Ping ---------------- */

    async ensureChannelsReady() {
      for (const ch of this.channels) {
        if (!ch.gone && !ch.ctx) {
          await this._buildChannelGraph(ch);
        } else if (ch.ctx && ch.ctx.state === 'suspended') {
          await ch.ctx.resume().catch(() => {});
        }
      }
    }

    async startSyncClicks() {
      if (!this.channels.length) {
        this.emit('note', { text: 'Add at least one Bluetooth device before starting Sync Clicks.' });
        return false;
      }
      await this.ensureChannelsReady();
      this.clicksActive = true;
      this.clickBeat = 0;
      this._applyMusicDucking();

      const intervalMs = Math.round(60000 / clamp(this.prefs.clickBpm || 60, 40, 160));
      const fireBeat = () => {
        if (!this.clicksActive) return;
        const isDownbeat = this.clickBeat % 4 === 0;
        this.clickBeat++;
        const freq = isDownbeat ? 1320 : 880;
        const active = this.channels.filter(c => !c.gone && !c.error && c.ctx && c.delayNode);

        // Fire across all active channels in one synchronous JS loop so every click
        // enters each device's DelayNode at the exact same wall-clock instant.
        for (const ch of active) {
          if (ch.ctx.state === 'suspended') ch.ctx.resume().catch(() => {});
          const t0 = ch.ctx.currentTime + 0.035;
          const osc = ch.ctx.createOscillator();
          const env = ch.ctx.createGain();
          osc.type = 'sine';
          osc.frequency.setValueAtTime(freq, t0);
          osc.frequency.exponentialRampToValueAtTime(freq * 0.65, t0 + 0.032);
          env.gain.setValueAtTime(0.0001, t0);
          env.gain.exponentialRampToValueAtTime(0.75, t0 + 0.0015);
          env.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.038);
          osc.connect(env);
          env.connect(ch.delayNode);
          osc.start(t0);
          osc.stop(t0 + 0.045);
        }
        this.emit('clickBeat', { beat: this.clickBeat, isDownbeat });
      };

      fireBeat();
      this.clickTimer = setInterval(fireBeat, intervalMs);
      this.emit('clicks', { active: true });
      return true;
    }

    stopSyncClicks() {
      this.clicksActive = false;
      if (this.clickTimer) {
        clearInterval(this.clickTimer);
        this.clickTimer = null;
      }
      this._applyMusicDucking();
      this.emit('clicks', { active: false });
    }

    async pingChannel(id) {
      const ch = this.channels.find(c => c.id === id);
      if (!ch || ch.gone) return;
      if (!ch.ctx) await this._buildChannelGraph(ch);
      if (!ch.ctx || !ch.outGain) return;
      if (ch.ctx.state === 'suspended') await ch.ctx.resume().catch(() => {});

      const t0 = ch.ctx.currentTime + 0.02;
      const freqs = [587.33, 880.0]; // D5 -> A5 friendly identification chime
      freqs.forEach((f, idx) => {
        const start = t0 + idx * 0.11;
        const osc = ch.ctx.createOscillator();
        const env = ch.ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(f, start);
        env.gain.setValueAtTime(0.0001, start);
        env.gain.exponentialRampToValueAtTime(0.5, start + 0.01);
        env.gain.exponentialRampToValueAtTime(0.0001, start + 0.16);
        osc.connect(env);
        // Connect straight to destination (bypassing mute/solo so user can always identify the headset!)
        env.connect(ch.ctx.destination);
        osc.start(start);
        osc.stop(start + 0.18);
      });
    }

    /**
     * Plays a single crisp calibration chirp ONLY on the target device, bypassing DelayNode
     * so we measure the raw hardware + Bluetooth wireless round-trip latency directly.
     */
    async emitCalibrationChirp(id) {
      const ch = this.channels.find(c => c.id === id);
      if (!ch || ch.gone) throw new Error('Device is not connected.');
      if (!ch.ctx) await this._buildChannelGraph(ch);
      if (!ch.ctx) throw new Error('Audio context unavailable for this device.');
      if (ch.ctx.state === 'suspended') await ch.ctx.resume();

      const t0 = ch.ctx.currentTime + 0.02;
      const emitPerfTime = performance.now() + 20;

      const osc = ch.ctx.createOscillator();
      const env = ch.ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(1600, t0);
      osc.frequency.exponentialRampToValueAtTime(2800, t0 + 0.028);
      env.gain.setValueAtTime(0.0001, t0);
      env.gain.exponentialRampToValueAtTime(0.9, t0 + 0.002);
      env.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.035);

      osc.connect(env);
      env.connect(ch.ctx.destination);
      osc.start(t0);
      osc.stop(t0 + 0.04);

      return emitPerfTime;
    }

    /* ---------------- Telemetry, Level Meters & Drift Guard ---------------- */

    getChannelLevel(ch) {
      if (!ch.analyser || !ch.analyserBuf) return 0;
      ch.analyser.getByteTimeDomainData(ch.analyserBuf);
      let sum = 0;
      for (let i = 0; i < ch.analyserBuf.length; i++) {
        const v = (ch.analyserBuf[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / ch.analyserBuf.length);
      ch.level = clamp(rms * 2.8, 0, 1);
      return ch.level;
    }

    getMasterSpectrum() {
      if (!this.monitorAnalyser || !this.monitorFreqData) return null;
      this.monitorAnalyser.getByteFrequencyData(this.monitorFreqData);
      return this.monitorFreqData;
    }

    _startTelemetryLoop() {
      if (this.telemetryTimer) clearInterval(this.telemetryTimer);
      this.telemetryTimer = setInterval(() => {
        const active = this.channels.filter(c => !c.gone && !c.error && c.ctx);
        if (!active.length) return;

        let latencyChanged = false;
        const skews = [];

        for (const ch of active) {
          const prevLat = ch.reportedLatencyMs;
          this._readReportedLatency(ch);
          if (Math.abs(ch.reportedLatencyMs - prevLat) >= 2) {
            latencyChanged = true;
          }

          // Clock drift tracking using getOutputTimestamp()
          if (this.capabilities.audioCtxSink && typeof ch.ctx.getOutputTimestamp === 'function') {
            const ts = ch.ctx.getOutputTimestamp();
            if (ts && ts.contextTime > 0.5 && ts.performanceTime > 0) {
              if (ch.anchorCtxTime === null) {
                ch.anchorCtxTime = ts.contextTime;
                ch.anchorPerfTime = ts.performanceTime;
                ch.driftMs = 0;
              } else {
                const elapsedPerf = (ts.performanceTime - ch.anchorPerfTime) / 1000;
                const elapsedCtx = ts.contextTime - ch.anchorCtxTime;
                const skewMs = (elapsedCtx - elapsedPerf) * 1000;
                skews.push({ ch, skewMs });
              }
            }
          }

          // Recover suspended contexts automatically if driftGuard is enabled
          if (this.prefs.driftGuard && this.sourceStream && ch.ctx.state === 'suspended') {
            ch.ctx.resume().catch(() => {});
          }
        }

        // Compute relative drift between active Bluetooth devices
        if (skews.length >= 2) {
          const sorted = [...skews].map(s => s.skewMs).sort((a, b) => a - b);
          const median = sorted[Math.floor(sorted.length / 2)];
          let needsResync = false;

          for (const { ch, skewMs } of skews) {
            ch.driftMs = Math.round(skewMs - median);
            if (Math.abs(ch.driftMs) > 45) {
              ch.driftStreak++;
              if (this.prefs.driftGuard && this.sourceStream && ch.driftStreak >= 4) {
                needsResync = true;
              }
            } else {
              ch.driftStreak = 0;
            }
          }

          if (needsResync) {
            for (const ch of active) ch.driftStreak = 0;
            this.rebuildAllChannels().then(() => {
              this.emit('note', { text: 'Auto-drift guard detected Bluetooth clock skew and resynced devices.' });
            });
          }
        } else if (skews.length === 1) {
          skews[0].ch.driftMs = 0;
        }

        if (latencyChanged) {
          this.recomputeAutoDelays();
        }
        this.emit('telemetry');
      }, 600);
    }
  }

  window.MultiBluetoothEngine = MultiBluetoothEngine;
})();
