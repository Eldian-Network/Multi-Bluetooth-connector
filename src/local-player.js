(() => {
  'use strict';

  /**
   * LocalFilePlayer decodes local audio files (or direct audio URLs) into a silent-sink
   * MediaStream so local tracks route through the EXACT same MultiBluetoothEngine sync
   * pipeline and Bluetooth delay calibrations as YouTube Music Tab Capture.
   */
  class LocalFilePlayer {
    constructor(engine) {
      this.engine = engine;
      this.tracks = [];
      this.currentIndex = -1;
      this.playing = false;

      this.audioEl = document.createElement('audio');
      this.audioEl.preload = 'auto';
      this.audioEl.crossOrigin = 'anonymous';
      this.audioEl.style.display = 'none';
      document.body.appendChild(this.audioEl);

      this.bridgeCtx = null;
      this.bridgeSource = null;
      this.bridgeDest = null;
      this.listeners = new Set();

      this.audioEl.addEventListener('ended', () => this.step(1, true));
      this.audioEl.addEventListener('timeupdate', () => this.emit('time'));
      this.audioEl.addEventListener('loadedmetadata', () => this.emit('time'));
      this.audioEl.addEventListener('error', () => {
        if (this.audioEl.getAttribute('src')) {
          this.playing = false;
          this.emit('state');
          this.emit('error', { message: 'Could not decode that audio track.' });
        }
      });
    }

    on(fn) {
      this.listeners.add(fn);
      return () => this.listeners.delete(fn);
    }

    emit(event, payload = {}) {
      for (const fn of this.listeners) {
        try { fn(event, payload); } catch {}
      }
    }

    addTracks(list, autoLoad = true) {
      const startIdx = this.tracks.length;
      for (const item of list) {
        this.tracks.push(item);
      }
      this.emit('playlist');
      if (this.currentIndex < 0 && autoLoad && this.tracks.length) {
        this.loadTrack(startIdx, false);
      }
    }

    removeTrack(index) {
      if (index < 0 || index >= this.tracks.length) return;
      const [removed] = this.tracks.splice(index, 1);
      if (removed && removed.isObjectUrl) {
        try { URL.revokeObjectURL(removed.url); } catch {}
      }
      if (index === this.currentIndex) {
        this.pause();
        if (this.tracks.length) {
          this.loadTrack(Math.min(index, this.tracks.length - 1), false);
        } else {
          this.currentIndex = -1;
          this.audioEl.removeAttribute('src');
          this.audioEl.load();
        }
      } else if (index < this.currentIndex) {
        this.currentIndex--;
      }
      this.emit('playlist');
      this.emit('state');
    }

    loadTrack(index, autoplay = false) {
      if (index < 0 || index >= this.tracks.length) return;
      this.currentIndex = index;
      const t = this.tracks[index];
      this.audioEl.loop = !!t.loop;
      this.audioEl.src = t.url;
      this.audioEl.load();
      this.emit('playlist');
      this.emit('state');
      if (autoplay) {
        this.play();
      } else {
        this.playing = false;
        this.emit('state');
      }
    }

    async _ensureBridge() {
      if (!this.bridgeCtx) {
        const opts = this.engine.capabilities.audioCtxSink ? { sinkId: { type: 'none' } } : {};
        this.bridgeCtx = new AudioContext(opts);
        this.bridgeSource = this.bridgeCtx.createMediaElementSource(this.audioEl);
        this.bridgeDest = this.bridgeCtx.createMediaStreamDestination();
        this.bridgeSource.connect(this.bridgeDest);
      }
      if (this.bridgeCtx.state === 'suspended') {
        await this.bridgeCtx.resume();
      }
      if (this.engine.sourceMode !== 'file' || !this.engine.sourceStream) {
        const name = this.tracks[this.currentIndex]?.name || 'Local Audio';
        await this.engine.attachSourceStream(this.bridgeDest.stream.clone(), 'file', name);
      }
    }

    async play() {
      if (!this.tracks[this.currentIndex]) {
        this.emit('error', { message: 'Add an audio file first.' });
        return;
      }
      if (!this.engine.channels.length) {
        this.emit('error', { message: 'Add at least one Bluetooth output device first.' });
        return;
      }
      await this._ensureBridge();
      await this.audioEl.play();
      this.playing = true;
      this.engine.sourceLabel = this.tracks[this.currentIndex].name;
      this.emit('state');
    }

    pause() {
      this.audioEl.pause();
      this.playing = false;
      this.emit('state');
    }

    togglePlay() {
      return this.playing ? this.pause() : this.play();
    }

    seekTo(sec) {
      if (!Number.isFinite(sec)) return;
      this.audioEl.currentTime = Math.max(0, Math.min(this.audioEl.duration || 0, sec));
      this.emit('time');
    }

    step(dir, auto = false) {
      if (!this.tracks.length) return;
      const next = this.currentIndex + dir;
      if (next >= 0 && next < this.tracks.length) {
        this.loadTrack(next, this.playing || auto);
      } else if (auto) {
        this.pause();
        this.seekTo(0);
      } else {
        this.seekTo(0);
      }
    }

    getCurrentTrack() {
      return this.tracks[this.currentIndex] || null;
    }

    getProgress() {
      return {
        currentTime: this.audioEl.currentTime || 0,
        duration: Number.isFinite(this.audioEl.duration) ? this.audioEl.duration : 0
      };
    }
  }

  window.LocalFilePlayer = LocalFilePlayer;
})();
