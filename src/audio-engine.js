(() => {
  'use strict';

  const STORAGE_KEY = 'mbc:v3:profiles';
  const LEGACY_STORAGE_KEYS = ['mbc:v2:profiles', 'mbc:v1:profiles'];
  const PREFS_KEY = 'mbc:v3:prefs';
  const LEGACY_PREFS_KEYS = ['mbc:v2:prefs', 'mbc:v1:prefs'];

  // Ear-friendly lower starter volumes (safe for first connect, smooth headroom up to 125%/150%)
  const DEFAULT_MASTER_VOLUME = 0.45;
  const DEFAULT_CHANNEL_VOLUME = 0.65;

  // Fixed floor delay added equally to every channel so Chromium's DelayNode never
  // hits the 0.000s passthrough/interpolation boundary (eliminating edge clicks).
  const BASE_DELAY_MS = 25;
  const MAX_DELAY_SEC = 2.0;

  // Musical 3-band EQ + Vocal Clarity presets
  const EQ_PRESETS = {
    vocal:  { eqBass: 0,  eqMid: 1.5, eqTreble: 2.0, vocalClarity: true,  label: 'Vocal Clear' },
    flat:   { eqBass: 0,  eqMid: 0,   eqTreble: 0,   vocalClarity: false, label: 'Flat' },
    bass:   { eqBass: 5,  eqMid: 0,   eqTreble: 1.5, vocalClarity: true,  label: 'Bass + Clear Vocals' },
    warm:   { eqBass: 3,  eqMid: 1.0, eqTreble: -1,  vocalClarity: true,  label: 'Studio Warm' },
    bright: { eqBass: -1, eqMid: 2.0, eqTreble: 4.5, vocalClarity: true,  label: 'Crisp & Bright' }
  };

  // Raised-cosine 33-point S-curves for glitch-free dual-delay crossfading
  const FADE_CURVE_LEN = 33;
  const FADE_OUT_CURVE = new Float32Array(FADE_CURVE_LEN);
  const FADE_IN_CURVE = new Float32Array(FADE_CURVE_LEN);
  for (let i = 0; i < FADE_CURVE_LEN; i++) {
    const t = i / (FADE_CURVE_LEN - 1);
    FADE_OUT_CURVE[i] = 0.5 * (1 + Math.cos(Math.PI * t));
    FADE_IN_CURVE[i] = 0.5 * (1 - Math.cos(Math.PI * t));
  }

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

  function median(arr) {
    if (!arr.length) return 0;
    const s = [...arr].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  function safeJsonParse(raw, fallback) {
    try {
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function createSinkAudioContext(sinkId) {
    // Opening AudioContext directly with sinkId lets Chrome/CoreAudio match the
    // Bluetooth device's native sample rate and optimal buffer immediately.
    try {
      return { ctx: new AudioContext({ sinkId, latencyHint: 'playback' }), boundInCtor: true };
    } catch {
      return { ctx: new AudioContext({ latencyHint: 'playback' }), boundInCtor: false };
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

      let savedProfiles = safeJsonParse(localStorage.getItem(STORAGE_KEY), null);
      let migratedProfiles = false;
      if (!savedProfiles) {
        for (const k of LEGACY_STORAGE_KEYS) {
          const legacy = safeJsonParse(localStorage.getItem(k), null);
          if (legacy) {
            savedProfiles = {};
            for (const [pk, pv] of Object.entries(legacy)) {
              // Keep sync calibrations intact, lower old default 1.0 starter volumes to 0.65
              savedProfiles[pk] = Object.assign({}, pv, {
                volume: (typeof pv.volume === 'number' && pv.volume === 1) ? DEFAULT_CHANNEL_VOLUME : pv.volume
              });
            }
            migratedProfiles = true;
            break;
          }
        }
      }
      this.profiles = savedProfiles || {};
      if (migratedProfiles) {
        try { localStorage.setItem(STORAGE_KEY, JSON.stringify(this.profiles)); } catch {}
      }

      let savedPrefs = safeJsonParse(localStorage.getItem(PREFS_KEY), null);
      if (!savedPrefs) {
        for (const k of LEGACY_PREFS_KEYS) {
          const legacy = safeJsonParse(localStorage.getItem(k), null);
          if (legacy) {
            savedPrefs = Object.assign({}, legacy);
            // Reset legacy 100% default master volume to gentle lower starter level on upgrade
            if (savedPrefs.masterVolume === 1) savedPrefs.masterVolume = DEFAULT_MASTER_VOLUME;
            break;
          }
        }
      }
      this.prefs = Object.assign({
        autoLatencyComp: true,
        masterVolume: DEFAULT_MASTER_VOLUME,
        masterMuted: false,
        masterBalance: 0,
        eqBass: 0,
        eqMid: 1.5,
        eqTreble: 2.0,
        vocalClarity: true,
        duckDuringCalib: true,
        driftGuard: true,
        autoSyncOnConnect: true,
        autoMicCalibOnConnect: false,
        clickBpm: 60
      }, savedPrefs || {});
      this.savePrefs();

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
      this.verifyChannelId = null;

      // Concurrency guards & timers
      this._rebuildChain = Promise.resolve();
      this._isSyncing = false;
      this._autoSyncTimer = null;
      this._settleTimers = [];
      this._deviceChangeTimer = null;
      this._lastPairHash = '';
      this._buildCounter = 0;

      // Telemetry & PLL watchdog
      this.telemetryTimer = null;
      this.listeners = new Set();

      this._startTelemetryLoop();
      this._bindVisibilityGuard();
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

    _activePairHash() {
      return this.channels
        .filter(c => !c.gone)
        .map(c => c.key)
        .sort()
        .join('|');
    }

    saveChannelProfile(ch) {
      const data = {
        volume: ch.volume,
        manualDelay: ch.manualDelay,
        muted: ch.muted,
        balance: ch.balance,
        measuredLatencyMs: ch.measuredLatencyMs,
        pairHash: this._activePairHash(),
        updatedAt: Date.now()
      };
      this.profiles[ch.id] = data;
      if (ch.key) this.profiles['label:' + ch.key] = data;
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(this.profiles));
      } catch {}
    }

    loadChannelProfile(dev) {
      const key = 'label:' + profileKey(dev.label || dev.rawLabel);
      return this.profiles[dev.deviceId] || this.profiles[key] || {};
    }

    isSupported() {
      return this.capabilities.audioCtxSink || this.capabilities.mediaElSink;
    }

    getSyncHealth() {
      const active = this.channels.filter(c => !c.gone && !c.error && c.ctx);
      const recovering = this.channels.some(c => c.recovering);
      if (this._isSyncing) {
        return { state: 'syncing', maxSpreadMs: 0, activeCount: active.length };
      }
      if (recovering) {
        return { state: 'recovering', maxSpreadMs: 0, activeCount: active.length };
      }
      if (!this.sourceStream || active.length < 2) {
        return { state: 'idle', maxSpreadMs: 0, activeCount: active.length };
      }
      const maxSpreadMs = Math.max(0, ...active.map(c => Math.abs(c.driftMs)));
      return {
        state: maxSpreadMs <= 8 ? 'locked' : 'tracking',
        maxSpreadMs,
        activeCount: active.length
      };
    }

    _bindVisibilityGuard() {
      if (typeof document === 'undefined') return;
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden && (this.sourceStream || this.clicksActive)) {
          for (const ch of this.channels) {
            if (!ch.gone && ch.ctx && (ch.ctx.state === 'suspended' || ch.ctx.state === 'interrupted')) {
              ch.ctx.resume().catch(() => {});
            }
            if (ch.relayEl && ch.relayEl.paused) {
              ch.relayEl.play().catch(() => {});
            }
          }
        }
      });
    }

    /* ---------------- Device Enumeration & Self-Healing Reconnect ---------------- */

    handleDeviceChange() {
      // Debounce rapid macOS CoreAudio / Bluetooth devicechange bursts
      if (this._deviceChangeTimer) clearTimeout(this._deviceChangeTimer);
      this._deviceChangeTimer = setTimeout(() => {
        this._deviceChangeTimer = null;
        this.refreshDevices();
      }, 350);
    }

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

      // Update channel disconnect / reconnect status with grace period & label fallback
      let changed = false;
      let anyReconnected = false;
      const usedIds = new Set(this.channels.map(c => c.id));

      for (const ch of this.channels) {
        let match = outputs.find(o => o.deviceId === ch.id);

        // If Chrome assigned a new deviceId after Bluetooth reconnect, match by device name
        if (!match && ch.key && outputs.length > 0) {
          const byName = outputs.find(o =>
            o.rawLabel && profileKey(o.label) === ch.key && !usedIds.has(o.deviceId)
          );
          if (byName) {
            usedIds.delete(ch.id);
            ch.id = byName.deviceId;
            usedIds.add(ch.id);
            match = byName;
            changed = true;
          }
        }

        if (match) {
          ch.missingScans = 0;
          if (match.label && match.label !== 'Audio Output') {
            ch.label = match.label;
          }
          if (ch.gone) {
            ch.gone = false;
            ch.error = null;
            ch.retryCount = 0;
            anyReconnected = true;
            changed = true;
            // Give Bluetooth/CoreAudio ~500ms to finish A2DP handshake before attaching
            setTimeout(() => {
              if (!ch.gone && this.channels.includes(ch)) {
                this._recoverSingleChannel(ch, 'reconnected');
              }
            }, 500);
          }
        } else if (outputs.length > 0) {
          // Grace period: require 3 consecutive missing checks (~2s) before marking gone
          // so transient CoreAudio/BT hiccups don't drop a playing speaker.
          ch.missingScans = (ch.missingScans || 0) + 1;
          if (!ch.gone && ch.missingScans >= 3) {
            ch.gone = true;
            this._teardownChannelGraph(ch);
            changed = true;
            this.emit('note', { text: `"${ch.label}" disconnected. It will auto-reconnect & auto-sync when back in range.` });
          }
        }
      }

      const hasLabels = outputs.some(o => o.rawLabel) || inputs.some(i => i.rawLabel);
      this.emit('devices', { outputs, inputs, hasLabels });
      if (changed) {
        this.emit('channels');
      }
      if (anyReconnected && this.prefs.autoSyncOnConnect) {
        this.scheduleAutoSync('reconnected', { delayMs: 850, phaseLock: true });
      }
      return { outputs, inputs, hasLabels };
    }

    async unlockDeviceLabels() {
      // Skip mic request if labels are already visible (prevents poking macOS Bluetooth HFP mic mode)
      const current = await this.refreshDevices();
      if (current.hasLabels) {
        return { ok: true, ...current };
      }
      // Request brief mic permission ONLY to reveal hardware device names, then stop tracks immediately.
      try {
        const s = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false
          }
        });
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
          channelCount: 2,
          sampleRate: { ideal: 48000 }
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
      await this.rebuildAllChannels({ reason: 'source-start' });
      this.emit('source', { active: true, mode, label: this.sourceLabel });
    }

    stopSource(reason = '') {
      const hadSource = !!this.sourceStream;
      this._teardownSourceOnly();

      for (const ch of this.channels) {
        this._teardownChannelSourceOnly(ch);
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

    /* ---------------- Channels & Glitch-Free Dual-Delay Graph ---------------- */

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
        volume: typeof saved.volume === 'number' ? clamp(saved.volume, 0, 1.5) : DEFAULT_CHANNEL_VOLUME,
        manualDelay: typeof saved.manualDelay === 'number' ? clamp(saved.manualDelay, 0, 1000) : 0,
        autoDelay: 0,
        driftCompMs: 0,
        muted: !!saved.muted,
        solo: false,
        balance: typeof saved.balance === 'number' ? clamp(saved.balance, -1, 1) : 0,
        measuredLatencyMs: typeof saved.measuredLatencyMs === 'number' ? saved.measuredLatencyMs : null,
        savedPairHash: saved.pairHash || '',
        reportedLatencyMs: 0,
        latencySamples: [],
        driftMs: 0,
        rawDriftMs: 0,
        smoothSkewMs: null,
        severeDriftStreak: 0,
        level: 0,
        gone: false,
        missingScans: 0,
        error: null,
        retryCount: 0,
        retryTimer: null,
        recovering: false,
        buildSeq: 0,
        isVirtual: VIRTUAL_LOOPBACK_RE.test(dev.rawLabel || dev.label || ''),
        // Audio graph state (Dual-Delay Crossfader)
        ctx: null,
        clonedStream: null,
        sourceNode: null,
        keepaliveNode: null,
        keepaliveGain: null,
        musicGain: null,
        delayIn: null,
        delayA: null,
        delayB: null,
        fadeA: null,
        fadeB: null,
        activeBranch: 'A',
        appliedDelaySec: BASE_DELAY_MS / 1000,
        crossfadeEndCtxTime: 0,
        crossfadePendingSec: null,
        crossfadeTimer: null,
        // EQ, Vocal Clarity & True Stereo L/R Balancer nodes
        subCleanHPF: null,
        eqBassNode: null,
        eqMidNode: null,
        eqTrebleNode: null,
        vocalMudNode: null,
        vocalPresenceNode: null,
        vocalAirNode: null,
        balSplitter: null,
        balGainL: null,
        balGainR: null,
        balMerger: null,
        outGain: null,
        limiterNode: null,
        analyser: null,
        analyserBuf: null,
        // Clock anchor & stall detection
        anchorCtxTime: null,
        anchorPerfTime: null,
        lastWatchCtxTime: -1,
        stallTicks: 0,
        suspendedTicks: 0,
        // Fallback relay nodes
        relayEl: null,
        relayDest: null
      };

      this.channels.push(ch);

      // Apply saved acoustic alignment if a new combination of previously calibrated speakers is formed
      this._maybeAutoApplyAcousticProfiles();

      const activeCount = this.channels.filter(c => !c.gone).length;

      if (this.prefs.autoSyncOnConnect && activeCount >= 2) {
        // When connecting a 2nd+ device, schedule an atomic debounced phase-lock across all
        // devices so all speakers tap the stream on the exact same tick & settle together.
        // Build this channel quickly if there's no source yet, or let debounced phase-lock align all.
        this.emit('channels');
        this.scheduleAutoSync('device-added', { delayMs: 220, phaseLock: true });
      } else {
        await this._buildChannelGraph(ch);
        this.recomputeAutoDelays({ force: true });
        this._scheduleLatencySettleSweep();
        this.saveChannelProfile(ch);
        this.emit('channels');
      }

      return ch;
    }

    removeChannel(id) {
      const idx = this.channels.findIndex(c => c.id === id);
      if (idx === -1) return;
      const [ch] = this.channels.splice(idx, 1);
      if (ch.retryTimer) {
        clearTimeout(ch.retryTimer);
        ch.retryTimer = null;
      }
      this._teardownChannelGraph(ch);
      this._maybeAutoApplyAcousticProfiles();
      this.recomputeAutoDelays({ force: true });
      this.applyAllGains();
      this.emit('channels');
    }

    _maybeAutoApplyAcousticProfiles() {
      const active = this.channels.filter(c => !c.gone);
      if (active.length < 2) return false;

      const pairHash = this._activePairHash();
      if (pairHash === this._lastPairHash) return false;
      this._lastPairHash = pairHash;

      // Only auto-recompute from saved acoustic profiles if EVERY active device has been
      // measured before AND they aren't already carrying saved fine-tuned manualDelays for this exact pair.
      const allMeasured = active.every(c => Number.isFinite(c.measuredLatencyMs));
      if (!allMeasured) return false;

      const exactPairSaved = active.every(c => c.savedPairHash === pairHash);
      if (exactPairSaved) {
        // Keep the user's exact fine-tuned delays for this pair, disable OS auto-comp
        if (this.prefs.autoLatencyComp) {
          this.prefs.autoLatencyComp = false;
          this.savePrefs();
          this.emit('prefs');
        }
        return false;
      }

      const maxMeasured = Math.max(...active.map(c => c.measuredLatencyMs));
      this.prefs.autoLatencyComp = false;
      this.savePrefs();
      for (const ch of active) {
        ch.autoDelay = 0;
        ch.manualDelay = clamp(Math.round(maxMeasured - ch.measuredLatencyMs), 0, 1000);
        ch.savedPairHash = pairHash;
        this._applyDelayNode(ch, 'crossfade');
        this.saveChannelProfile(ch);
      }
      this.emit('prefs');
      this.emit('note', { text: 'Auto-synced using saved acoustic latency profiles for these devices.' });
      return true;
    }

    scheduleAutoSync(reason = 'auto', { delayMs = 240, phaseLock = true } = {}) {
      if (this._autoSyncTimer) clearTimeout(this._autoSyncTimer);
      this._autoSyncTimer = setTimeout(async () => {
        this._autoSyncTimer = null;
        const active = this.channels.filter(c => !c.gone);
        if (!active.length) return;

        this._isSyncing = true;
        this.emit('autoSync', { state: 'syncing', reason });

        try {
          this._maybeAutoApplyAcousticProfiles();
          if (phaseLock) {
            await this.rebuildAllChannels({ reason });
          } else {
            this.recomputeAutoDelays({ force: true });
            this._scheduleLatencySettleSweep();
          }

          if (active.length >= 2) {
            this.emit('note', {
              text: reason === 'reconnected'
                ? 'Reconnected speaker auto-synced and phase-locked.'
                : 'Connected speakers auto-synced and clock-locked.'
            });

            // If user opted into automatic mic calibration for newly connected uncalibrated speakers
            if (this.prefs.autoMicCalibOnConnect && !this.calibrationActive) {
              const hasUncalibrated = active.some(c => !Number.isFinite(c.measuredLatencyMs));
              if (hasUncalibrated) {
                setTimeout(() => {
                  if (!this.calibrationActive && this.channels.filter(c => !c.gone && !c.error).length >= 2) {
                    this.emit('autoMicNeeded', { reason });
                  }
                }, 1400);
              }
            }
          }
        } finally {
          this._isSyncing = false;
          this.emit('autoSync', { state: 'done', reason });
          this.emit('telemetry');
        }
      }, delayMs);
    }

    _clearSettleTimers() {
      for (const id of this._settleTimers) clearTimeout(id);
      this._settleTimers = [];
    }

    _scheduleLatencySettleSweep() {
      this._clearSettleTimers();
      // Chrome/CoreAudio populates true Bluetooth outputLatency asynchronously over ~0.2-1.8s.
      // Sample across the settle window and then reset PLL clock anchors once stable.
      const stages = [220, 550, 1050, 1750];
      stages.forEach((ms, idx) => {
        const t = setTimeout(() => {
          const active = this.channels.filter(c => !c.gone && !c.error && c.ctx);
          if (!active.length) return;
          for (const ch of active) {
            this._readReportedLatency(ch, true);
          }
          this.recomputeAutoDelays({ force: true });
          if (idx === stages.length - 1) {
            // Reset PLL anchors cleanly once hardware latency has settled
            for (const ch of active) {
              ch.anchorCtxTime = null;
              ch.anchorPerfTime = null;
              ch.smoothSkewMs = null;
              ch.driftMs = 0;
              ch.rawDriftMs = 0;
              ch.severeDriftStreak = 0;
            }
          }
          this.emit('telemetry');
        }, ms);
        this._settleTimers.push(t);
      });
    }

    _teardownChannelSourceOnly(ch) {
      if (ch.sourceNode) {
        try { ch.sourceNode.disconnect(); } catch {}
        ch.sourceNode = null;
      }
      if (ch.clonedStream) {
        ch.clonedStream.getTracks().forEach(t => {
          t.onended = null;
          t.onmute = null;
          try { t.stop(); } catch {}
        });
        ch.clonedStream = null;
      }
    }

    _teardownChannelGraph(ch) {
      ch.buildSeq++;
      if (ch.crossfadeTimer) {
        clearTimeout(ch.crossfadeTimer);
        ch.crossfadeTimer = null;
      }
      ch.crossfadePendingSec = null;
      ch.crossfadeEndCtxTime = 0;

      this._teardownChannelSourceOnly(ch);

      if (ch.keepaliveNode) {
        try { ch.keepaliveNode.stop(); } catch {}
        try { ch.keepaliveNode.disconnect(); } catch {}
        ch.keepaliveNode = null;
      }
      if (ch.keepaliveGain) {
        try { ch.keepaliveGain.disconnect(); } catch {}
        ch.keepaliveGain = null;
      }
      if (ch.ctx && !ch.relayEl) {
        const oldCtx = ch.ctx;
        oldCtx.onstatechange = null;
        oldCtx.close().catch(() => {});
        ch.ctx = null;
      } else {
        ch.ctx = null;
      }
      if (ch.relayEl) {
        ch.relayEl.onpause = null;
        ch.relayEl.pause();
        ch.relayEl.srcObject = null;
        ch.relayEl.remove();
        ch.relayEl = null;
      }
      ch.musicGain = null;
      ch.delayIn = null;
      ch.delayA = null;
      ch.delayB = null;
      ch.fadeA = null;
      ch.fadeB = null;
      ch.activeBranch = 'A';
      ch.subCleanHPF = null;
      ch.eqBassNode = null;
      ch.eqMidNode = null;
      ch.eqTrebleNode = null;
      ch.vocalMudNode = null;
      ch.vocalPresenceNode = null;
      ch.vocalAirNode = null;
      ch.balSplitter = null;
      ch.balGainL = null;
      ch.balGainR = null;
      ch.balMerger = null;
      ch.outGain = null;
      ch.limiterNode = null;
      ch.analyser = null;
      ch.analyserBuf = null;
      ch.relayDest = null;
      ch.anchorCtxTime = null;
      ch.anchorPerfTime = null;
      ch.smoothSkewMs = null;
      ch.driftMs = 0;
      ch.rawDriftMs = 0;
      ch.driftCompMs = 0;
      ch.severeDriftStreak = 0;
      ch.lastWatchCtxTime = -1;
      ch.stallTicks = 0;
      ch.suspendedTicks = 0;
      ch.latencySamples = [];
      ch.level = 0;
    }

    _attachSourceTrackToChannel(ch) {
      this._teardownChannelSourceOnly(ch);
      if (!this.sourceStream || !ch.ctx || !ch.musicGain) return;

      const srcTracks = this.sourceStream.getAudioTracks();
      if (!srcTracks.length || srcTracks[0].readyState !== 'live') return;

      const cloned = this.sourceStream.clone();
      const srcNode = ch.ctx.createMediaStreamSource(cloned);
      srcNode.connect(ch.musicGain);
      ch.clonedStream = cloned;
      ch.sourceNode = srcNode;

      const track = cloned.getAudioTracks()[0];
      if (track) {
        track.onended = () => {
          // If the master sourceStream is still live, seamlessly re-clone ONLY this channel's track!
          if (ch.clonedStream === cloned && this.sourceStream && !ch.gone) {
            const masterTrack = this.sourceStream.getAudioTracks()[0];
            if (masterTrack && masterTrack.readyState === 'live') {
              setTimeout(() => {
                if (ch.ctx && !ch.gone && this.sourceStream) {
                  this._attachSourceTrackToChannel(ch);
                  ch.anchorCtxTime = null;
                  ch.anchorPerfTime = null;
                  ch.smoothSkewMs = null;
                }
              }, 120);
            }
          }
        };
      }
    }

    _createToneAndBalanceChain(ch, ctx) {
      // Explicit stereo stage so mono sources upmix cleanly and stereo channels stay phase-pure
      const subCleanHPF = ctx.createBiquadFilter();
      subCleanHPF.type = 'highpass';
      subCleanHPF.frequency.value = 32;
      subCleanHPF.Q.value = 0.707;
      subCleanHPF.channelCount = 2;
      subCleanHPF.channelCountMode = 'explicit';
      subCleanHPF.channelInterpretation = 'speakers';

      // 3-Band Musical EQ Mixer (Bass / Mid / Treble)
      const eqBassNode = ctx.createBiquadFilter();
      eqBassNode.type = 'lowshelf';
      eqBassNode.frequency.value = 110;
      eqBassNode.gain.value = clamp(this.prefs.eqBass || 0, -12, 12);

      const eqMidNode = ctx.createBiquadFilter();
      eqMidNode.type = 'peaking';
      eqMidNode.frequency.value = 1100;
      eqMidNode.Q.value = 0.85;
      eqMidNode.gain.value = clamp(this.prefs.eqMid || 0, -12, 12);

      const eqTrebleNode = ctx.createBiquadFilter();
      eqTrebleNode.type = 'highshelf';
      eqTrebleNode.frequency.value = 5500;
      eqTrebleNode.gain.value = clamp(this.prefs.eqTreble || 0, -12, 12);

      // Dedicated Vocal Clarity Engine:
      // - Cuts 260 Hz multi-speaker room mud/boom
      // - Lifts 3.1 kHz vocal intelligibility & consonant articulation
      // - Restores 9.5 kHz Bluetooth A2DP high-frequency air
      const vc = !!this.prefs.vocalClarity;
      const vocalMudNode = ctx.createBiquadFilter();
      vocalMudNode.type = 'peaking';
      vocalMudNode.frequency.value = 260;
      vocalMudNode.Q.value = 1.1;
      vocalMudNode.gain.value = vc ? -2.5 : 0;

      const vocalPresenceNode = ctx.createBiquadFilter();
      vocalPresenceNode.type = 'peaking';
      vocalPresenceNode.frequency.value = 3100;
      vocalPresenceNode.Q.value = 1.15;
      vocalPresenceNode.gain.value = vc ? 3.4 : 0;

      const vocalAirNode = ctx.createBiquadFilter();
      vocalAirNode.type = 'highshelf';
      vocalAirNode.frequency.value = 9500;
      vocalAirNode.gain.value = vc ? 2.0 : 0;

      // True Stereo L/R Balancer (never cross-mixes L & R, zero phase cancellation!)
      const balSplitter = ctx.createChannelSplitter(2);
      const balGainL = ctx.createGain();
      const balGainR = ctx.createGain();
      const balMerger = ctx.createChannelMerger(2);
      const { gainL, gainR } = this._computeBalanceGains(ch);
      balGainL.gain.value = gainL;
      balGainR.gain.value = gainR;

      subCleanHPF.connect(eqBassNode);
      eqBassNode.connect(eqMidNode);
      eqMidNode.connect(eqTrebleNode);
      eqTrebleNode.connect(vocalMudNode);
      vocalMudNode.connect(vocalPresenceNode);
      vocalPresenceNode.connect(vocalAirNode);
      vocalAirNode.connect(balSplitter);
      balSplitter.connect(balGainL, 0);
      balSplitter.connect(balGainR, 1);
      balGainL.connect(balMerger, 0, 0);
      balGainR.connect(balMerger, 0, 1);

      ch.subCleanHPF = subCleanHPF;
      ch.eqBassNode = eqBassNode;
      ch.eqMidNode = eqMidNode;
      ch.eqTrebleNode = eqTrebleNode;
      ch.vocalMudNode = vocalMudNode;
      ch.vocalPresenceNode = vocalPresenceNode;
      ch.vocalAirNode = vocalAirNode;
      ch.balSplitter = balSplitter;
      ch.balGainL = balGainL;
      ch.balGainR = balGainR;
      ch.balMerger = balMerger;

      return { input: subCleanHPF, output: balMerger };
    }

    _wireWebAudioNodes(ch, ctx) {
      const initDelaySec = this._computeHardwareDelaySec(ch, ctx);

      const musicGain = ctx.createGain();
      musicGain.gain.value = this._currentMusicDuckGain();

      // Silent 0-gain keepalive prevents Chrome/CoreAudio from suspending idle Bluetooth sinks
      // between tracks or when the user switches back to the YouTube Music tab.
      const keepaliveNode = ctx.createConstantSource();
      keepaliveNode.offset.value = 0;
      const keepaliveGain = ctx.createGain();
      keepaliveGain.gain.value = 0;
      keepaliveNode.connect(keepaliveGain);
      keepaliveGain.connect(musicGain);
      keepaliveNode.start();

      // Dual-Delay Crossfade Stage (integer-sample quantized so vocals stay 100% crisp with zero HF rolloff)
      const delayIn = ctx.createGain();
      delayIn.gain.value = 1.0;

      const delayA = ctx.createDelay(MAX_DELAY_SEC);
      delayA.delayTime.value = initDelaySec;
      const delayB = ctx.createDelay(MAX_DELAY_SEC);
      delayB.delayTime.value = initDelaySec;

      const fadeA = ctx.createGain();
      fadeA.gain.value = 1.0;
      const fadeB = ctx.createGain();
      fadeB.gain.value = 0.0;

      const toneAndBal = this._createToneAndBalanceChain(ch, ctx);

      const outGain = ctx.createGain();
      outGain.gain.value = this._computeEffectiveGain(ch);

      // Transparent peak safety limiter (untouched at normal listening volumes; protects against clipping when EQ/vol boosted)
      const limiterNode = ctx.createDynamicsCompressor();
      limiterNode.threshold.value = -0.3;
      limiterNode.knee.value = 2;
      limiterNode.ratio.value = 20;
      limiterNode.attack.value = 0.005;
      limiterNode.release.value = 0.15;

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.72;

      musicGain.connect(delayIn);
      delayIn.connect(delayA);
      delayIn.connect(delayB);
      delayA.connect(fadeA);
      delayB.connect(fadeB);
      fadeA.connect(toneAndBal.input);
      fadeB.connect(toneAndBal.input);
      toneAndBal.output.connect(outGain);
      outGain.connect(limiterNode);
      limiterNode.connect(analyser);
      analyser.connect(ctx.destination);

      ch.ctx = ctx;
      ch.keepaliveNode = keepaliveNode;
      ch.keepaliveGain = keepaliveGain;
      ch.musicGain = musicGain;
      ch.delayIn = delayIn;
      ch.delayA = delayA;
      ch.delayB = delayB;
      ch.fadeA = fadeA;
      ch.fadeB = fadeB;
      ch.activeBranch = 'A';
      ch.appliedDelaySec = initDelaySec;
      ch.crossfadeEndCtxTime = 0;
      ch.crossfadePendingSec = null;
      ch.outGain = outGain;
      ch.limiterNode = limiterNode;
      ch.analyser = analyser;
      ch.analyserBuf = new Uint8Array(analyser.fftSize);

      // Instant self-healing on OS audio interruption / Bluetooth suspend
      ctx.onstatechange = () => {
        if (ch.ctx !== ctx || ch.gone) return;
        if ((ctx.state === 'suspended' || ctx.state === 'interrupted') && (this.sourceStream || this.clicksActive)) {
          ctx.resume().catch(() => {});
        }
      };

      if (this.sourceStream) {
        this._attachSourceTrackToChannel(ch);
      }
    }

    async _buildChannelGraph(ch) {
      this._teardownChannelGraph(ch);
      const seq = ch.buildSeq;
      ch.error = null;
      if (ch.gone) return false;

      if (this.capabilities.audioCtxSink) {
        return this._buildWebAudioSinkGraph(ch, seq);
      } else if (this.capabilities.mediaElSink) {
        return this._buildFallbackRelayGraph(ch, seq);
      } else {
        ch.error = 'Browser does not support audio output routing (setSinkId).';
        return false;
      }
    }

    async _buildWebAudioSinkGraph(ch, seq) {
      let ctx = null;
      try {
        const created = createSinkAudioContext(ch.id);
        ctx = created.ctx;
        if (!created.boundInCtor) {
          await ctx.setSinkId(ch.id);
        }

        // Abort cleanly if channel was torn down or rebuilt while awaiting setSinkId
        if (ch.buildSeq !== seq || ch.gone || !this.channels.includes(ch)) {
          ctx.close().catch(() => {});
          return false;
        }

        this._wireWebAudioNodes(ch, ctx);

        if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
          await ctx.resume();
        }
        this._readReportedLatency(ch, true);
        ch.retryCount = 0;
        return true;
      } catch (err) {
        if (ctx) ctx.close().catch(() => {});
        if (ch.buildSeq !== seq) return false;
        console.error('[MBC] Failed to build AudioContext sink for', ch.label, err);
        ch.error = 'Bluetooth sink busy — auto-retrying…';
        this._scheduleChannelRetry(ch);
        return false;
      }
    }

    async _buildFallbackRelayGraph(ch, seq) {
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

        const initDelaySec = this._computeHardwareDelaySec(ch, ctx);
        const delayIn = ctx.createGain();
        delayIn.gain.value = 1.0;
        const delayA = ctx.createDelay(MAX_DELAY_SEC);
        delayA.delayTime.value = initDelaySec;
        const delayB = ctx.createDelay(MAX_DELAY_SEC);
        delayB.delayTime.value = initDelaySec;
        const fadeA = ctx.createGain();
        fadeA.gain.value = 1.0;
        const fadeB = ctx.createGain();
        fadeB.gain.value = 0.0;

        const toneAndBal = this._createToneAndBalanceChain(ch, ctx);
        const outGain = ctx.createGain();
        outGain.gain.value = this._computeEffectiveGain(ch);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        const dest = ctx.createMediaStreamDestination();

        this.fallbackMusicGain.connect(delayIn);
        delayIn.connect(delayA);
        delayIn.connect(delayB);
        delayA.connect(fadeA);
        delayB.connect(fadeB);
        fadeA.connect(toneAndBal.input);
        fadeB.connect(toneAndBal.input);
        toneAndBal.output.connect(outGain);
        outGain.connect(analyser);
        analyser.connect(dest);

        const audioEl = document.createElement('audio');
        audioEl.autoplay = true;
        audioEl.srcObject = dest.stream;
        await audioEl.setSinkId(ch.id);

        if (ch.buildSeq !== seq || ch.gone || !this.channels.includes(ch)) {
          audioEl.srcObject = null;
          return false;
        }

        this.fallbackContainer.appendChild(audioEl);
        await audioEl.play();

        audioEl.onpause = () => {
          if (ch.relayEl === audioEl && !ch.gone && (this.sourceStream || this.clicksActive)) {
            audioEl.play().catch(() => {});
          }
        };

        ch.ctx = ctx;
        ch.musicGain = this.fallbackMusicGain;
        ch.delayIn = delayIn;
        ch.delayA = delayA;
        ch.delayB = delayB;
        ch.fadeA = fadeA;
        ch.fadeB = fadeB;
        ch.activeBranch = 'A';
        ch.appliedDelaySec = initDelaySec;
        ch.outGain = outGain;
        ch.analyser = analyser;
        ch.analyserBuf = new Uint8Array(analyser.fftSize);
        ch.relayEl = audioEl;
        ch.relayDest = dest;
        ch.retryCount = 0;
        return true;
      } catch (err) {
        if (ch.buildSeq !== seq) return false;
        console.error('[MBC] Fallback relay failed for', ch.label, err);
        ch.error = 'Could not route audio — auto-retrying…';
        this._scheduleChannelRetry(ch);
        return false;
      }
    }

    _scheduleChannelRetry(ch) {
      if (ch.retryTimer) clearTimeout(ch.retryTimer);
      if (ch.gone || !this.channels.includes(ch)) return;
      if (ch.retryCount >= 6) {
        ch.error = 'Could not connect to this device. Check Bluetooth connection and click Resync All.';
        this.emit('channels');
        return;
      }
      const delays = [800, 1500, 2500, 4000, 6000, 8000];
      const wait = delays[Math.min(ch.retryCount, delays.length - 1)];
      ch.retryCount++;
      ch.retryTimer = setTimeout(async () => {
        ch.retryTimer = null;
        if (ch.gone || !this.channels.includes(ch)) return;
        const ok = await this._buildChannelGraph(ch);
        if (ok) {
          this.recomputeAutoDelays({ force: true });
          this._scheduleLatencySettleSweep();
          this.emit('channels');
          this.emit('note', { text: `"${ch.label}" recovered and synced automatically.` });
        }
      }, wait);
    }

    /**
     * Self-heals a single stalled or reconnected speaker WITHOUT interrupting
     * other healthy playing Bluetooth speakers!
     */
    async _recoverSingleChannel(ch, reason = 'stall') {
      if (ch.recovering || ch.gone || !this.channels.includes(ch)) return;
      ch.recovering = true;
      this.emit('telemetry');
      try {
        const ok = await this._buildChannelGraph(ch);
        if (ok) {
          // Reset all anchors so PLL measures relative clock cleanly from the recovered state
          for (const c of this.channels) {
            c.anchorCtxTime = null;
            c.anchorPerfTime = null;
            c.smoothSkewMs = null;
            c.driftMs = 0;
            c.rawDriftMs = 0;
            c.severeDriftStreak = 0;
          }
          this.recomputeAutoDelays({ force: true });
          this._scheduleLatencySettleSweep();
          if (reason === 'stall') {
            this.emit('note', { text: `Auto-recovered paused speaker "${ch.label}" without interrupting other speakers.` });
          }
        } else {
          // Device may have disconnected or reconnected under a new deviceId — re-scan to re-match by name
          await this.refreshDevices();
        }
      } finally {
        ch.recovering = false;
        this.emit('channels');
      }
    }

    async recoverChannel(id) {
      const ch = this.channels.find(c => c.id === id);
      if (ch) await this._recoverSingleChannel(ch, 'manual');
    }

    /**
     * Serialized atomic teardown & parallel rebuild of ALL active output contexts so every
     * Bluetooth device taps the live stream within the exact same JS tick (< 1ms skew).
     */
    rebuildAllChannels(opts = {}) {
      const run = () => this._rebuildAllChannelsImpl(opts);
      this._rebuildChain = this._rebuildChain.then(run, run);
      return this._rebuildChain;
    }

    async _rebuildAllChannelsImpl({ reason = 'resync' } = {}) {
      this._clearSettleTimers();
      const buildId = ++this._buildCounter;
      const active = this.channels.filter(c => !c.gone);

      if (this.fallbackSource) {
        try { this.fallbackSource.disconnect(); } catch {}
        this.fallbackSource = null;
      }
      for (const ch of this.channels) {
        if (ch.retryTimer) {
          clearTimeout(ch.retryTimer);
          ch.retryTimer = null;
        }
        this._teardownChannelGraph(ch);
      }

      if (this.capabilities.audioCtxSink) {
        // Phase 1: Create and bind all hardware sinks in parallel
        const prepared = await Promise.all(active.map(async (ch) => {
          const seq = ch.buildSeq;
          ch.error = null;
          let ctx = null;
          try {
            const created = createSinkAudioContext(ch.id);
            ctx = created.ctx;
            if (!created.boundInCtor) {
              await ctx.setSinkId(ch.id);
            }
            if (buildId !== this._buildCounter || ch.buildSeq !== seq || ch.gone || !this.channels.includes(ch)) {
              ctx.close().catch(() => {});
              return { ch, ctx: null, stale: true };
            }
            return { ch, ctx, stale: false };
          } catch (err) {
            if (ctx) ctx.close().catch(() => {});
            console.error('[MBC] Parallel sink open failed for', ch.label, err);
            ch.error = 'Bluetooth sink busy — auto-retrying…';
            this._scheduleChannelRetry(ch);
            return { ch, ctx: null, stale: false };
          }
        }));

        if (buildId !== this._buildCounter) {
          for (const item of prepared) {
            if (item.ctx) item.ctx.close().catch(() => {});
          }
          return;
        }

        // Phase 2: Wire every graph & clone sourceStream synchronously in one tight tick
        // for minimal inter-device start skew.
        const resumePromises = [];
        for (const { ch, ctx } of prepared) {
          if (!ctx) continue;
          this._wireWebAudioNodes(ch, ctx);
          ch.retryCount = 0;
          resumePromises.push(ctx.resume().catch(() => {}));
        }

        await Promise.allSettled(resumePromises);
      } else {
        await Promise.allSettled(active.map(ch => this._buildFallbackRelayGraph(ch, ch.buildSeq)));
      }

      // Immediately read initial latency + run multi-stage settle sweep (220ms -> 1750ms)
      for (const ch of this.channels) {
        if (ch.ctx) this._readReportedLatency(ch, true);
      }
      this.recomputeAutoDelays({ force: true });
      this._scheduleLatencySettleSweep();
      this.emit('channels');
    }

    async resyncAll() {
      this._isSyncing = true;
      this.emit('autoSync', { state: 'syncing', reason: 'manual' });
      try {
        await this.refreshDevices();
        await this.rebuildAllChannels({ reason: 'manual' });
        this.emit('note', { text: 'All Bluetooth devices resynced on a fresh phase-locked clock.' });
      } finally {
        this._isSyncing = false;
        this.emit('autoSync', { state: 'done', reason: 'manual' });
      }
    }

    /* ---------------- Synchronization, Dual-Delay Crossfade & PLL Math ---------------- */

    _readReportedLatency(ch, immediate = false) {
      if (!ch.ctx || !this.capabilities.audioCtxSink) {
        ch.reportedLatencyMs = 0;
        return false;
      }
      const base = Number.isFinite(ch.ctx.baseLatency) ? ch.ctx.baseLatency : 0;
      const out = Number.isFinite(ch.ctx.outputLatency) ? ch.ctx.outputLatency : 0;
      const sampleMs = Math.round((base + out) * 1000);

      ch.latencySamples.push(sampleMs);
      if (ch.latencySamples.length > 5) ch.latencySamples.shift();

      const smoothed = Math.round(median(ch.latencySamples));
      const prev = ch.reportedLatencyMs;

      // Hysteresis: ignore tiny 1-4ms OS outputLatency jitter during playback so audio never warbles
      if (immediate || prev === 0 || Math.abs(smoothed - prev) >= 5) {
        ch.reportedLatencyMs = smoothed;
        return smoothed !== prev;
      }
      return false;
    }

    getTotalDelayMs(ch) {
      const auto = this.prefs.autoLatencyComp ? ch.autoDelay : 0;
      const pll = this.prefs.driftGuard ? ch.driftCompMs : 0;
      return clamp(Math.round(auto + ch.manualDelay + pll), 0, 1920);
    }

    getTotalDelaySec(ch) {
      return this.getTotalDelayMs(ch) / 1000;
    }

    _quantizeToSampleSec(ctx, sec) {
      // Quantizing DelayNode delayTime to an exact integer number of samples avoids Chromium's
      // fractional linear-interpolation low-pass rolloff (which muffles vocals at 44.1/48 kHz!).
      const sr = (ctx && Number.isFinite(ctx.sampleRate) && ctx.sampleRate > 0) ? ctx.sampleRate : 48000;
      const clamped = clamp(sec, 0.005, MAX_DELAY_SEC - 0.02);
      return Math.round(clamped * sr) / sr;
    }

    _computeHardwareDelaySec(ch, ctxOverride = null) {
      const auto = this.prefs.autoLatencyComp ? ch.autoDelay : 0;
      const pll = this.prefs.driftGuard ? ch.driftCompMs : 0;
      const totalMs = BASE_DELAY_MS + auto + ch.manualDelay + pll;
      return this._quantizeToSampleSec(ctxOverride || ch.ctx, totalMs / 1000);
    }

    recomputeAutoDelays({ force = false } = {}) {
      const active = this.channels.filter(c => !c.gone && !c.error && c.ctx);
      if (!active.length) return;

      if (force) {
        for (const ch of active) this._readReportedLatency(ch, true);
      }

      const maxReported = Math.max(0, ...active.map(c => c.reportedLatencyMs));
      for (const ch of this.channels) {
        const nextAuto = (!ch.gone && !ch.error && ch.ctx && this.prefs.autoLatencyComp)
          ? Math.max(0, maxReported - ch.reportedLatencyMs)
          : 0;

        if (force || Math.abs(nextAuto - ch.autoDelay) >= 4) {
          ch.autoDelay = nextAuto;
          this._applyDelayNode(ch, 'crossfade');
        }
      }
    }

    /**
     * Glitch-free delay update:
     * - 'pll' mode (small <= 6ms continuous clock drift): ultra-gentle linear ramp (<= 0.3% speed shift,
     *   completely inaudible, zero phase jump, zero crackle).
     * - 'crossfade' mode (slider, nudge, auto-sync, calibration): writes exact target to the silent
     *   DelayNode branch, waits 8ms to settle, then performs a 36ms raised-cosine crossfade between
     *   branch A and B (zero Doppler pitch screech, zero vocal crackling!).
     */
    _applyDelayNode(ch, mode = 'crossfade') {
      if (!ch.ctx || !ch.delayA || !ch.delayB || !ch.fadeA || !ch.fadeB) return;

      const targetSec = this._computeHardwareDelaySec(ch);
      const deltaMs = Math.abs(targetSec - ch.appliedDelaySec) * 1000;
      if (deltaMs < 0.35) return;

      const ctx = ch.ctx;
      const now = ctx.currentTime;

      const activeDelay = ch.activeBranch === 'A' ? ch.delayA : ch.delayB;
      const silentDelay = ch.activeBranch === 'A' ? ch.delayB : ch.delayA;
      const activeFade = ch.activeBranch === 'A' ? ch.fadeA : ch.fadeB;
      const silentFade = ch.activeBranch === 'A' ? ch.fadeB : ch.fadeA;

      // Mode 1: Ultra-slow PLL micro-slew (<= 6ms) — completely transparent on vocals
      if (mode === 'pll' && deltaMs <= 6 && now >= ch.crossfadeEndCtxTime) {
        const rampSec = clamp(deltaMs / 2.2, 0.4, 2.0);
        try {
          activeDelay.delayTime.cancelScheduledValues(now);
          activeDelay.delayTime.setValueAtTime(ch.appliedDelaySec, now);
          activeDelay.delayTime.linearRampToValueAtTime(targetSec, now + rampSec);
          // Keep silent branch primed
          silentDelay.delayTime.cancelScheduledValues(now);
          silentDelay.delayTime.setValueAtTime(targetSec, now);
        } catch {
          activeDelay.delayTime.value = targetSec;
          silentDelay.delayTime.value = targetSec;
        }
        ch.appliedDelaySec = targetSec;
        return;
      }

      // Mode 2: Dual-Delay Raised-Cosine Crossfade
      if (now < ch.crossfadeEndCtxTime) {
        // Coalesce rapid updates (e.g. slider drag) until current 36ms crossfade finishes
        ch.crossfadePendingSec = targetSec;
        return;
      }

      const settleSec = 0.008;
      const fadeDurSec = 0.036;
      const tStart = now + settleSec;
      const tEnd = tStart + fadeDurSec;

      try {
        // 1. Move ONLY the silent delay line to the new delay (zero audio artifact!)
        silentDelay.delayTime.cancelScheduledValues(now);
        silentDelay.delayTime.setValueAtTime(targetSec, now);

        // 2. Smoothly crossfade from active branch to newly positioned silent branch
        activeFade.gain.cancelScheduledValues(now);
        activeFade.gain.setValueAtTime(1.0, now);
        activeFade.gain.setValueCurveAtTime(FADE_OUT_CURVE, tStart, fadeDurSec);

        silentFade.gain.cancelScheduledValues(now);
        silentFade.gain.setValueAtTime(0.0, now);
        silentFade.gain.setValueCurveAtTime(FADE_IN_CURVE, tStart, fadeDurSec);
      } catch {
        // Fallback linear crossfade
        silentDelay.delayTime.value = targetSec;
        activeFade.gain.cancelScheduledValues(now);
        activeFade.gain.setValueAtTime(1.0, tStart);
        activeFade.gain.linearRampToValueAtTime(0.0, tEnd);
        silentFade.gain.cancelScheduledValues(now);
        silentFade.gain.setValueAtTime(0.0, tStart);
        silentFade.gain.linearRampToValueAtTime(1.0, tEnd);
      }

      ch.activeBranch = ch.activeBranch === 'A' ? 'B' : 'A';
      ch.appliedDelaySec = targetSec;
      ch.crossfadeEndCtxTime = tEnd + 0.008;
      ch.crossfadePendingSec = null;

      if (ch.crossfadeTimer) clearTimeout(ch.crossfadeTimer);
      ch.crossfadeTimer = setTimeout(() => {
        ch.crossfadeTimer = null;
        if (ch.crossfadePendingSec !== null) {
          ch.crossfadePendingSec = null;
          this._applyDelayNode(ch, 'crossfade');
        }
      }, Math.ceil((settleSec + fadeDurSec + 0.015) * 1000));
    }

    setManualDelay(id, ms) {
      const ch = this.channels.find(c => c.id === id);
      if (!ch) return;
      ch.manualDelay = clamp(Math.round(ms), 0, 1000);
      ch.savedPairHash = this._activePairHash();
      this._applyDelayNode(ch, 'crossfade');
      this.saveChannelProfile(ch);
      this.emit('delayChanged');
    }

    nudgeManualDelay(id, deltaMs) {
      const ch = this.channels.find(c => c.id === id);
      if (!ch) return;
      const next = ch.manualDelay + deltaMs;
      const pairHash = this._activePairHash();
      if (next < 0) {
        const shift = Math.abs(next);
        for (const other of this.channels) {
          if (other.id === id) {
            other.manualDelay = 0;
          } else {
            other.manualDelay = clamp(other.manualDelay + shift, 0, 1000);
          }
          other.savedPairHash = pairHash;
          this._applyDelayNode(other, 'crossfade');
          this.saveChannelProfile(other);
        }
      } else {
        ch.manualDelay = clamp(Math.round(next), 0, 1000);
        ch.savedPairHash = pairHash;
        this._applyDelayNode(ch, 'crossfade');
        this.saveChannelProfile(ch);
      }
      this.emit('delayChanged');
    }

    normalizeDelays() {
      const active = this.channels.filter(c => !c.gone);
      if (!active.length) return;
      const minManual = Math.min(...active.map(c => c.manualDelay));
      if (minManual <= 0) return;
      const pairHash = this._activePairHash();
      for (const ch of active) {
        ch.manualDelay = Math.max(0, ch.manualDelay - minManual);
        ch.savedPairHash = pairHash;
        this._applyDelayNode(ch, 'crossfade');
        this.saveChannelProfile(ch);
      }
      this.emit('channels');
      this.emit('note', { text: `Normalized delays by -${minManual} ms to minimize total latency.` });
    }

    resetAllDelays() {
      for (const ch of this.channels) {
        ch.manualDelay = 0;
        ch.driftCompMs = 0;
        ch.measuredLatencyMs = null;
        ch.savedPairHash = '';
        this._applyDelayNode(ch, 'crossfade');
        this.saveChannelProfile(ch);
      }
      this.prefs.autoLatencyComp = true;
      this.savePrefs();
      this.recomputeAutoDelays({ force: true });
      this.emit('prefs');
      this.emit('channels');
    }

    applyMeasuredLatencies(measurementsMap) {
      const entries = Object.entries(measurementsMap).filter(([, ms]) => Number.isFinite(ms));
      if (!entries.length) return;

      const maxMeasured = Math.max(...entries.map(([, ms]) => ms));
      const pairHash = this._activePairHash();

      // Turn off OS auto-comp when acoustic measurement is applied, because acoustic
      // measurement already captures BOTH OS latency AND real Bluetooth DSP latency!
      this.prefs.autoLatencyComp = false;
      this.savePrefs();

      for (const [id, measuredMs] of entries) {
        const ch = this.channels.find(c => c.id === id);
        if (!ch) continue;
        ch.measuredLatencyMs = Math.round(measuredMs);
        ch.autoDelay = 0;
        ch.driftCompMs = 0;
        ch.manualDelay = clamp(Math.round(maxMeasured - measuredMs), 0, 1000);
        ch.savedPairHash = pairHash;
        // Reset PLL anchors from this newly calibrated baseline
        ch.anchorCtxTime = null;
        ch.anchorPerfTime = null;
        ch.smoothSkewMs = null;
        ch.driftMs = 0;
        ch.rawDriftMs = 0;
        this._applyDelayNode(ch, 'crossfade');
        this.saveChannelProfile(ch);
      }

      this.emit('prefs');
      this.emit('channels');
      this.emit('note', { text: 'Acoustic sync offsets applied! All measured devices are now locked in sync.' });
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
          const now = ch.ctx.currentTime;
          ch.musicGain.gain.cancelScheduledValues(now);
          ch.musicGain.gain.setTargetAtTime(target, now, 0.03);
        }
      }
      if (this.fallbackMusicGain && this.fallbackCtx) {
        const now = this.fallbackCtx.currentTime;
        this.fallbackMusicGain.gain.cancelScheduledValues(now);
        this.fallbackMusicGain.gain.setTargetAtTime(target, now, 0.03);
      }
      // Also silence outGain during calibration so DelayNode tails cut off in 20ms
      // (calibration chirps connect directly to ctx.destination, bypassing outGain!)
      this.applyAllGains();
    }

    _computeEffectiveGain(ch) {
      if (this.calibrationActive) {
        return this.verifyChannelId === ch.id ? 0.85 : 0;
      }
      if (this.prefs.masterMuted || ch.muted) return 0;
      const anySolo = this.channels.some(c => c.solo);
      if (anySolo && !ch.solo) return 0;
      return clamp(this.prefs.masterVolume * ch.volume, 0, 1.5);
    }

    applyAllGains() {
      for (const ch of this.channels) {
        if (ch.outGain && ch.ctx) {
          const now = ch.ctx.currentTime;
          const val = this._computeEffectiveGain(ch);
          ch.outGain.gain.cancelScheduledValues(now);
          ch.outGain.gain.setTargetAtTime(val, now, 0.018);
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

    /* ---------------- Volume, EQ Mixer, Vocal Clarity & Stereo L/R Balancer ---------------- */

    _computeBalanceGains(ch) {
      const mb = clamp(this.prefs.masterBalance || 0, -1, 1);
      const cb = clamp(ch.balance || 0, -1, 1);
      const mL = mb > 0 ? Math.cos(mb * Math.PI * 0.5) : 1.0;
      const mR = mb < 0 ? Math.cos(-mb * Math.PI * 0.5) : 1.0;
      const cL = cb > 0 ? Math.cos(cb * Math.PI * 0.5) : 1.0;
      const cR = cb < 0 ? Math.cos(-cb * Math.PI * 0.5) : 1.0;
      return { gainL: mL * cL, gainR: mR * cR };
    }

    _applyBalanceToChannel(ch) {
      if (!ch.ctx || !ch.balGainL || !ch.balGainR) return;
      const now = ch.ctx.currentTime;
      const { gainL, gainR } = this._computeBalanceGains(ch);
      ch.balGainL.gain.cancelScheduledValues(now);
      ch.balGainL.gain.setTargetAtTime(gainL, now, 0.02);
      ch.balGainR.gain.cancelScheduledValues(now);
      ch.balGainR.gain.setTargetAtTime(gainR, now, 0.02);
    }

    applyAllBalances() {
      for (const ch of this.channels) {
        this._applyBalanceToChannel(ch);
      }
    }

    applyAllEq() {
      const bass = clamp(this.prefs.eqBass || 0, -12, 12);
      const mid = clamp(this.prefs.eqMid || 0, -12, 12);
      const treble = clamp(this.prefs.eqTreble || 0, -12, 12);
      const vc = !!this.prefs.vocalClarity;

      for (const ch of this.channels) {
        if (!ch.ctx) continue;
        const now = ch.ctx.currentTime;
        if (ch.eqBassNode) {
          ch.eqBassNode.gain.cancelScheduledValues(now);
          ch.eqBassNode.gain.setTargetAtTime(bass, now, 0.025);
        }
        if (ch.eqMidNode) {
          ch.eqMidNode.gain.cancelScheduledValues(now);
          ch.eqMidNode.gain.setTargetAtTime(mid, now, 0.025);
        }
        if (ch.eqTrebleNode) {
          ch.eqTrebleNode.gain.cancelScheduledValues(now);
          ch.eqTrebleNode.gain.setTargetAtTime(treble, now, 0.025);
        }
        if (ch.vocalMudNode) {
          ch.vocalMudNode.gain.cancelScheduledValues(now);
          ch.vocalMudNode.gain.setTargetAtTime(vc ? -2.5 : 0, now, 0.03);
        }
        if (ch.vocalPresenceNode) {
          ch.vocalPresenceNode.gain.cancelScheduledValues(now);
          ch.vocalPresenceNode.gain.setTargetAtTime(vc ? 3.4 : 0, now, 0.03);
        }
        if (ch.vocalAirNode) {
          ch.vocalAirNode.gain.cancelScheduledValues(now);
          ch.vocalAirNode.gain.setTargetAtTime(vc ? 2.0 : 0, now, 0.03);
        }
      }
    }

    setEqBand(band, db) {
      if (!['eqBass', 'eqMid', 'eqTreble'].includes(band)) return;
      this.prefs[band] = clamp(Math.round(db * 2) / 2, -12, 12);
      this.savePrefs();
      this.applyAllEq();
      this.emit('prefs');
    }

    setVocalClarity(enabled) {
      this.prefs.vocalClarity = !!enabled;
      this.savePrefs();
      this.applyAllEq();
      this.emit('prefs');
    }

    applyEqPreset(name) {
      const p = EQ_PRESETS[name];
      if (!p) return;
      this.prefs.eqBass = p.eqBass;
      this.prefs.eqMid = p.eqMid;
      this.prefs.eqTreble = p.eqTreble;
      this.prefs.vocalClarity = p.vocalClarity;
      this.savePrefs();
      this.applyAllEq();
      this.emit('prefs');
      this.emit('note', { text: `Applied "${p.label}" sound profile.` });
    }

    setMasterBalance(pan) {
      this.prefs.masterBalance = clamp(Math.round(pan * 20) / 20, -1, 1);
      this.savePrefs();
      this.applyAllBalances();
      this.emit('prefs');
    }

    applyStereoPair() {
      const active = this.channels.filter(c => !c.gone);
      if (active.length < 2) {
        this.emit('note', { text: 'Connect at least 2 speakers to assign a Left / Right stereo pair.' });
        return;
      }
      this.prefs.masterBalance = 0;
      this.savePrefs();
      active.forEach((ch, idx) => {
        ch.balance = idx === 0 ? -1 : (idx === 1 ? 1 : 0);
        this._applyBalanceToChannel(ch);
        this.saveChannelProfile(ch);
      });
      this.emit('prefs');
      this.emit('channels');
      this.emit('note', { text: `True Stereo L/R assigned: "${active[0].label}" = Left, "${active[1].label}" = Right.` });
    }

    centerAllBalances() {
      this.prefs.masterBalance = 0;
      this.savePrefs();
      for (const ch of this.channels) {
        ch.balance = 0;
        this._applyBalanceToChannel(ch);
        this.saveChannelProfile(ch);
      }
      this.emit('prefs');
      this.emit('channels');
      this.emit('note', { text: 'All Left/Right balances centered.' });
    }

    setChannelBalance(id, pan) {
      const ch = this.channels.find(c => c.id === id);
      if (!ch) return;
      ch.balance = clamp(Math.round(pan * 20) / 20, -1, 1);
      this._applyBalanceToChannel(ch);
      this.saveChannelProfile(ch);
      this.emit('balanceChanged', { id, balance: ch.balance });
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
        // Reset PLL anchors when switching latency compensation mode so there is no step jump
        for (const ch of this.channels) {
          ch.anchorCtxTime = null;
          ch.anchorPerfTime = null;
          ch.smoothSkewMs = null;
          ch.driftCompMs = 0;
        }
        this.recomputeAutoDelays({ force: true });
      } else if (key === 'driftGuard') {
        if (!value) {
          for (const ch of this.channels) {
            ch.driftCompMs = 0;
            this._applyDelayNode(ch, 'crossfade');
          }
        }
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
      if (!active) this.verifyChannelId = null;
      this._applyMusicDucking();
    }

    setVerifyChannel(id) {
      this.verifyChannelId = id || null;
      this.applyAllGains();
    }

    /**
     * Applies closed-loop Pass-2 fine delay trim (in ms) on top of current manualDelay,
     * normalizes minimum manualDelay back to 0, and smoothly crossfades every speaker.
     */
    applyFineTrimDelays(trimMap) {
      const entries = Object.entries(trimMap).filter(([, delta]) => Number.isFinite(delta));
      if (!entries.length) return;

      const pairHash = this._activePairHash();
      const updated = [];
      for (const [id, deltaMs] of entries) {
        const ch = this.channels.find(c => c.id === id);
        if (!ch) continue;
        ch.manualDelay = clamp(Math.round(ch.manualDelay + deltaMs), 0, 1000);
        ch.savedPairHash = pairHash;
        updated.push(ch);
      }

      if (updated.length >= 2) {
        const minManual = Math.min(...updated.map(c => c.manualDelay));
        for (const ch of updated) {
          ch.manualDelay = Math.max(0, ch.manualDelay - minManual);
          ch.driftCompMs = 0;
          ch.anchorCtxTime = null;
          ch.anchorPerfTime = null;
          ch.smoothSkewMs = null;
          ch.driftMs = 0;
          ch.rawDriftMs = 0;
          this._applyDelayNode(ch, 'crossfade');
          this.saveChannelProfile(ch);
        }
      }

      this.emit('channels');
      this.emit('telemetry');
    }

    /**
     * Converts a shared wall-clock timestamp (performance.now() ms) into the exact AudioContext
     * graph-entry time `t0` for channel `ch` using hardware-locked getOutputTimestamp().
     * Eliminates 10-40ms CoreAudio/Bluetooth buffer-phase jitter between separate AudioContexts!
     */
    _wallClockToGraphCtxTime(ch, targetPerfMs) {
      const ctx = ch.ctx;
      const nowPerf = performance.now();
      const leadSec = (targetPerfMs - nowPerf) / 1000;

      if (this.capabilities.audioCtxSink && typeof ctx.getOutputTimestamp === 'function') {
        const ts = ctx.getOutputTimestamp();
        if (ts && ts.contextTime > 0 && ts.performanceTime > 0) {
          const osLatSec = (Number.isFinite(ctx.baseLatency) ? ctx.baseLatency : 0)
            + (Number.isFinite(ctx.outputLatency) ? ctx.outputLatency : 0);
          const dacAtTarget = ts.contextTime + (targetPerfMs - ts.performanceTime) / 1000;
          const t0 = dacAtTarget + osLatSec;
          if (Number.isFinite(t0) && t0 >= ctx.currentTime + 0.004 && t0 <= ctx.currentTime + 1.5) {
            return { t0, locked: true, osLatSec };
          }
        }
      }
      return {
        t0: Math.max(ctx.currentTime + 0.008, ctx.currentTime + leadSec),
        locked: false,
        osLatSec: 0
      };
    }

    /* ---------------- In-Pipeline Sync Clicks & Ping ---------------- */

    async ensureChannelsReady() {
      for (const ch of this.channels) {
        if (!ch.gone && !ch.ctx) {
          await this._buildChannelGraph(ch);
        } else if (ch.ctx && (ch.ctx.state === 'suspended' || ch.ctx.state === 'interrupted')) {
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
        const active = this.channels.filter(c => !c.gone && !c.error && c.ctx && c.delayIn);

        // Lock every speaker's click to ONE shared hardware-timestamped wall-clock instant
        // so separate Bluetooth AudioContexts fire with < 0.5 ms inter-context jitter.
        const targetPerfMs = performance.now() + 110;
        for (const ch of active) {
          if (ch.ctx.state === 'suspended' || ch.ctx.state === 'interrupted') {
            ch.ctx.resume().catch(() => {});
          }
          const { t0 } = this._wallClockToGraphCtxTime(ch, targetPerfMs);
          const osc = ch.ctx.createOscillator();
          const env = ch.ctx.createGain();
          osc.type = 'sine';
          osc.frequency.setValueAtTime(freq, t0);
          osc.frequency.exponentialRampToValueAtTime(freq * 0.65, t0 + 0.032);
          env.gain.setValueAtTime(0.0001, t0);
          env.gain.exponentialRampToValueAtTime(0.82, t0 + 0.0015);
          env.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.038);
          osc.connect(env);
          env.connect(ch.delayIn);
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
      if (!ch.ctx) return;
      if (ch.ctx.state === 'suspended' || ch.ctx.state === 'interrupted') {
        await ch.ctx.resume().catch(() => {});
      }

      const targetPerfMs = performance.now() + 80;
      const { t0 } = this._wallClockToGraphCtxTime(ch, targetPerfMs);
      const freqs = [587.33, 880.0]; // D5 -> A5 identification chime
      const useSyncedPath = !!(ch.delayIn && this._computeEffectiveGain(ch) > 0.05);

      freqs.forEach((f, idx) => {
        const start = t0 + idx * 0.11;
        const osc = ch.ctx.createOscillator();
        const env = ch.ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(f, start);
        env.gain.setValueAtTime(0.0001, start);
        env.gain.exponentialRampToValueAtTime(useSyncedPath ? 0.72 : 0.45, start + 0.008);
        env.gain.exponentialRampToValueAtTime(0.0001, start + 0.16);
        osc.connect(env);
        env.connect(useSyncedPath ? ch.delayIn : ch.ctx.destination);
        osc.start(start);
        osc.stop(start + 0.18);
      });
    }

    /**
     * Fires a razor-sharp synchronized test ping across ALL active speakers simultaneously
     * through their exact calibrated delay pipelines using hardware-locked wall-clock timing.
     */
    async pingAllSynced() {
      const active = this.channels.filter(c => !c.gone && !c.error);
      if (!active.length) {
        this.emit('note', { text: 'Add at least one Bluetooth speaker before testing Ping All.' });
        return;
      }
      await this.ensureChannelsReady();

      const ready = this.channels.filter(c => !c.gone && !c.error && c.ctx && c.delayIn);
      if (!ready.length) return;

      const targetPerfMs = performance.now() + 115;
      const freqs = [659.25, 1046.5]; // E5 -> C6 crisp sync-check chime

      for (const ch of ready) {
        if (ch.ctx.state === 'suspended' || ch.ctx.state === 'interrupted') {
          ch.ctx.resume().catch(() => {});
        }
        const { t0 } = this._wallClockToGraphCtxTime(ch, targetPerfMs);
        const effGain = this._computeEffectiveGain(ch);
        const peak = effGain > 0.05 ? Math.min(0.95, 0.42 / Math.max(0.25, effGain)) : 0.45;

        freqs.forEach((f, idx) => {
          const start = t0 + idx * 0.12;
          const osc = ch.ctx.createOscillator();
          const env = ch.ctx.createGain();
          osc.type = 'sine';
          osc.frequency.setValueAtTime(f, start);
          env.gain.setValueAtTime(0.0001, start);
          env.gain.exponentialRampToValueAtTime(peak, start + 0.002);
          env.gain.exponentialRampToValueAtTime(0.0001, start + 0.075);
          osc.connect(env);
          env.connect(ch.delayIn);
          osc.start(start);
          osc.stop(start + 0.09);
        });
      }
    }

    /**
     * Plays a single crisp 35ms exponential chirp (1400 -> 3400 Hz) ONLY on the target device,
     * scheduled via hardware-locked getOutputTimestamp() so emitPerfTime has < 0.5 ms jitter.
     * - throughDelay=false (Pass 1): measures raw hardware + Bluetooth wireless latency directly.
     * - throughDelay=true  (Pass 2): routes through delayIn -> EQ -> outGain for closed-loop verification.
     * - warmUp=true: soft wake-up pulse so Bluetooth A2DP DSP exits idle sleep before trial 1.
     */
    async emitCalibrationChirp(id, { throughDelay = false, warmUp = false } = {}) {
      const ch = this.channels.find(c => c.id === id);
      if (!ch || ch.gone) throw new Error('Device is not connected.');
      if (!ch.ctx) await this._buildChannelGraph(ch);
      if (!ch.ctx) throw new Error('Audio context unavailable for this device.');
      if (ch.ctx.state === 'suspended' || ch.ctx.state === 'interrupted') {
        await ch.ctx.resume();
      }

      const durSec = warmUp ? 0.025 : 0.035;
      const targetPerfMs = performance.now() + 95;
      const { t0 } = this._wallClockToGraphCtxTime(ch, targetPerfMs);

      const osc = ch.ctx.createOscillator();
      const env = ch.ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(warmUp ? 900 : 1400, t0);
      osc.frequency.exponentialRampToValueAtTime(warmUp ? 1400 : 3400, t0 + durSec);

      const peak = warmUp ? 0.35 : 0.92;
      env.gain.setValueAtTime(0.0001, t0);
      env.gain.linearRampToValueAtTime(peak, t0 + 0.004);
      env.gain.setValueAtTime(peak, t0 + durSec - 0.006);
      env.gain.linearRampToValueAtTime(0.0001, t0 + durSec);

      osc.connect(env);
      env.connect(throughDelay && ch.delayIn ? ch.delayIn : ch.ctx.destination);
      osc.start(t0);
      osc.stop(t0 + durSec + 0.008);

      return { emitPerfTime: targetPerfMs, durMs: durSec * 1000 };
    }

    /* ---------------- Telemetry, Level Meters, Anti-Stall & Continuous PLL Lock ---------------- */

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
        if (this.calibrationActive) return;

        const livePlayback = !!(this.sourceStream || this.clicksActive);
        const active = this.channels.filter(c => !c.gone && !c.error && c.ctx && !c.recovering);
        if (!active.length) return;

        let latencyChanged = false;
        const skews = [];

        for (const ch of active) {
          // 1. Auto-resume suspended / interrupted AudioContexts
          if (livePlayback) {
            if (ch.ctx.state === 'suspended' || ch.ctx.state === 'interrupted') {
              ch.suspendedTicks++;
              ch.ctx.resume().catch(() => {});
              if (ch.suspendedTicks >= 4) {
                ch.suspendedTicks = 0;
                this._recoverSingleChannel(ch, 'stall');
                continue;
              }
            } else {
              ch.suspendedTicks = 0;
            }

            // 2. Fallback <audio> pause guard
            if (ch.relayEl && ch.relayEl.paused) {
              ch.relayEl.play().catch(() => {});
            }

            // 3. Cloned MediaStreamTrack health check
            if (this.sourceStream && !ch.relayEl) {
              const masterTrack = this.sourceStream.getAudioTracks()[0];
              const cloneTrack = ch.clonedStream ? ch.clonedStream.getAudioTracks()[0] : null;
              if (masterTrack && masterTrack.readyState === 'live' && (!cloneTrack || cloneTrack.readyState !== 'live')) {
                this._attachSourceTrackToChannel(ch);
              }
            }

            // 4. Silent CoreAudio/Bluetooth Render-Thread Stall Detector
            if (ch.ctx.state === 'running' && !ch.relayEl) {
              const ct = ch.ctx.currentTime;
              if (ch.lastWatchCtxTime >= 0) {
                if (ct - ch.lastWatchCtxTime < 0.04) {
                  ch.stallTicks++;
                  if (ch.stallTicks >= 3) {
                    ch.stallTicks = 0;
                    ch.lastWatchCtxTime = -1;
                    this._recoverSingleChannel(ch, 'stall');
                    continue;
                  }
                } else {
                  ch.stallTicks = 0;
                }
              }
              ch.lastWatchCtxTime = ct;
            }
          } else {
            ch.stallTicks = 0;
            ch.suspendedTicks = 0;
          }

          // 5. Smoothed OS Latency monitoring (with hysteresis to avoid jitter)
          if (this._readReportedLatency(ch, false)) {
            latencyChanged = true;
          }

          // 6. Continuous PLL Clock Skew Tracking via getOutputTimestamp()
          if (this.capabilities.audioCtxSink && typeof ch.ctx.getOutputTimestamp === 'function' && ch.ctx.state === 'running') {
            const ts = ch.ctx.getOutputTimestamp();
            // Wait for 1.5s warm-up after context start so Bluetooth startup transient has settled
            if (ts && ts.contextTime > 1.5 && ts.performanceTime > 0) {
              // When autoLatencyComp is ON, strip ctx.outputLatency so PLL tracks pure crystal
              // clock drift & render stalls without double-compensating OS buffer changes.
              const outLat = (this.prefs.autoLatencyComp && Number.isFinite(ch.ctx.outputLatency))
                ? ch.ctx.outputLatency
                : 0;
              const effectiveCtxTime = ts.contextTime + outLat;

              if (ch.anchorCtxTime === null) {
                ch.anchorCtxTime = effectiveCtxTime;
                ch.anchorPerfTime = ts.performanceTime;
                ch.smoothSkewMs = 0;
                ch.driftMs = 0;
                ch.rawDriftMs = 0;
              } else {
                const elapsedPerf = (ts.performanceTime - ch.anchorPerfTime) / 1000;
                const elapsedCtx = effectiveCtxTime - ch.anchorCtxTime;
                const rawSkewMs = (elapsedCtx - elapsedPerf) * 1000;

                // Reject absurd single-tick timestamp glitches (> 2s jump from sleep/wake)
                if (Math.abs(rawSkewMs) > 2500) {
                  ch.anchorCtxTime = effectiveCtxTime;
                  ch.anchorPerfTime = ts.performanceTime;
                  ch.smoothSkewMs = 0;
                } else {
                  ch.smoothSkewMs = ch.smoothSkewMs === null
                    ? rawSkewMs
                    : ch.smoothSkewMs * 0.72 + rawSkewMs * 0.28;
                  skews.push({ ch, skewMs: ch.smoothSkewMs });
                }
              }
            }
          }
        }

        // 7. Continuous Glitch-Free PLL Drift Compensation across all active speakers
        if (skews.length >= 2) {
          const vals = skews.map(s => s.skewMs);
          const minSkew = Math.min(...vals);
          const medSkew = median(vals);

          let worstLagCh = null;
          let maxRelativeDrift = 0;

          for (const { ch, skewMs } of skews) {
            ch.rawDriftMs = Math.round(skewMs - medSkew);
            const targetCompMs = Math.max(0, skewMs - minSkew);

            if (targetCompMs > maxRelativeDrift) {
              maxRelativeDrift = targetCompMs;
            }
            if (skewMs === minSkew) {
              worstLagCh = ch;
            }

            if (this.prefs.driftGuard && this.sourceStream) {
              const residual = targetCompMs - ch.driftCompMs;
              ch.driftMs = Math.round(residual);

              // Deadband of 2.5ms prevents hunting/micro-jitter
              if (Math.abs(residual) >= 2.5) {
                if (Math.abs(residual) <= 22) {
                  // Ultra-gentle continuous PLL micro-slew (zero crackle, inaudible!)
                  const step = clamp(residual * 0.45, -2.5, 2.5);
                  ch.driftCompMs = clamp(ch.driftCompMs + step, 0, 220);
                  this._applyDelayNode(ch, 'pll');
                } else if (targetCompMs <= 200) {
                  // Larger step (e.g. brief BT RF retry): glitch-free dual-delay crossfade!
                  ch.driftCompMs = clamp(targetCompMs, 0, 220);
                  this._applyDelayNode(ch, 'crossfade');
                }
              }
            } else {
              ch.driftMs = ch.rawDriftMs;
            }
          }

          // Normalize PLL driftCompMs so total latency never creeps upward over hours
          if (this.prefs.driftGuard && this.sourceStream) {
            const minComp = Math.min(...skews.map(s => s.ch.driftCompMs));
            if (minComp >= 5) {
              for (const { ch } of skews) {
                ch.driftCompMs = Math.max(0, ch.driftCompMs - minComp);
                this._applyDelayNode(ch, 'pll');
              }
            }

            // Only if a speaker suffered a massive >220ms stall for 4 consecutive ticks (~2s),
            // softly recover ONLY that lagging speaker instead of tearing down healthy speakers!
            if (maxRelativeDrift > 220 && worstLagCh) {
              worstLagCh.severeDriftStreak++;
              if (worstLagCh.severeDriftStreak >= 4) {
                worstLagCh.severeDriftStreak = 0;
                this._recoverSingleChannel(worstLagCh, 'stall');
              }
            } else {
              for (const { ch } of skews) ch.severeDriftStreak = 0;
            }
          }
        } else if (skews.length === 1) {
          skews[0].ch.driftMs = 0;
          skews[0].ch.rawDriftMs = 0;
        }

        if (latencyChanged) {
          this.recomputeAutoDelays({ force: false });
        }
        this.emit('telemetry');
      }, 500);
    }
  }

  window.MultiBluetoothEngine = MultiBluetoothEngine;
})();
