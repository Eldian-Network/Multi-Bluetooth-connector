(() => {
  'use strict';

  const $ = (sel) => document.querySelector(sel);

  const engine = new window.MultiBluetoothEngine();
  const calibrator = new window.AcousticCalibrator(engine);
  const filePlayer = new window.LocalFilePlayer(engine);

  let uiMode = 'tab'; // 'tab' | 'input' | 'file'
  let seeking = false;
  let toastTimer = null;

  /* ---------------- Utilities ---------------- */

  function fmtTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '0:00';
    const s = Math.floor(sec);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  function showToast(text, durationMs = 5500) {
    const el = $('#toast');
    el.textContent = text || '';
    if (toastTimer) clearTimeout(toastTimer);
    if (text && durationMs > 0) {
      toastTimer = setTimeout(() => {
        if (el.textContent === text) el.textContent = '';
      }, durationMs);
    }
  }

  function checkEnvironment() {
    const banner = $('#envBanner');
    if (location.protocol === 'file:') {
      banner.hidden = false;
      banner.innerHTML =
        '<strong>Local server required:</strong> You opened this page via <code>file://</code>. Chrome requires <code>http://localhost</code> for YouTube Music Tab Capture and Bluetooth output routing. Run <code>npm start</code> or <code>./start.sh</code> in the project folder and open <code>http://localhost:8765</code>.';
      return;
    }
    if (!engine.isSupported()) {
      banner.hidden = false;
      banner.innerHTML =
        '<strong>Unsupported browser:</strong> This browser cannot route audio to multiple output devices (<code>setSinkId</code>). Open this page in <strong>Google Chrome</strong>, <strong>Edge</strong>, or <strong>Brave</strong>.';
      $('#addDeviceBtn').disabled = true;
      $('#captureTabBtn').disabled = true;
    }
  }

  /* ---------------- Mode Switching ---------------- */

  function setUiMode(mode) {
    uiMode = mode;
    document.querySelectorAll('.seg-btn').forEach(btn => {
      const active = btn.dataset.mode === mode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    $('#panelTab').hidden = mode !== 'tab';
    $('#panelInput').hidden = mode !== 'input';
    $('#panelFile').hidden = mode !== 'file';

    if (mode === 'input') {
      engine.refreshDevices();
    }
  }

  document.querySelectorAll('.seg-btn').forEach(btn => {
    btn.addEventListener('click', () => setUiMode(btn.dataset.mode));
  });

  /* ---------------- Header & Master Controls ---------------- */

  function renderHeader() {
    const pill = $('#livePill');
    const status = $('#headerStatus');
    const activeCount = engine.channels.filter(c => !c.gone && !c.error).length;
    const totalCount = engine.channels.length;
    const isLive = !!engine.sourceStream;

    pill.dataset.state = isLive ? 'live' : 'idle';

    const devText = totalCount === 0
      ? 'No devices added'
      : `${activeCount}/${totalCount} device${totalCount === 1 ? '' : 's'}`;

    if (isLive) {
      const srcName = engine.sourceMode === 'tab'
        ? 'YouTube Music'
        : engine.sourceMode === 'input'
          ? 'System Audio'
          : 'Local Audio';
      status.textContent = `LIVE · ${srcName} · ${devText}`;
    } else if (engine.clicksActive) {
      status.textContent = `Calibrating · ${devText}`;
    } else {
      status.textContent = `Ready · ${devText}`;
    }

    const badge = $('#sourceBadge');
    badge.classList.toggle('active', isLive);
    badge.textContent = isLive ? `Streaming: ${engine.sourceLabel}` : 'No audio source active';

    const engineLabel = engine.capabilities.audioCtxSink ? 'Web Audio Multi-Sink' : 'MediaElement Relay';
    $('#sourceMeta').textContent = engineLabel;

    // Source action buttons visibility
    const tabActive = isLive && engine.sourceMode === 'tab';
    $('#stopTabBtn').hidden = !tabActive;
    $('#captureTabBtn').querySelector('span').textContent = tabActive
      ? 'Switch YouTube Music Tab'
      : 'Capture YouTube Music Tab';

    const inputActive = isLive && engine.sourceMode === 'input';
    $('#stopInputBtn').hidden = !inputActive;
    $('#startInputBtn').textContent = inputActive ? 'Restart System Capture' : 'Start System Audio Capture';
  }

  function fmtDb(db) {
    const v = Number(db) || 0;
    return `${v > 0 ? '+' : ''}${v.toFixed(1)} dB`;
  }

  function fmtBalanceShort(b) {
    const v = Math.round((Number(b) || 0) * 100);
    if (v === 0) return 'Center';
    return v < 0 ? `L ${Math.abs(v)}%` : `R ${v}%`;
  }

  function fmtMasterBalance(b) {
    const v = Number(b) || 0;
    const pctL = Math.round((v > 0 ? Math.cos(v * Math.PI * 0.5) : 1) * 100);
    const pctR = Math.round((v < 0 ? Math.cos(-v * Math.PI * 0.5) : 1) * 100);
    if (Math.abs(v) < 0.01) return `Center (L 100% · R 100%)`;
    const side = v < 0 ? `Left ${Math.round(-v * 100)}%` : `Right ${Math.round(v * 100)}%`;
    return `${side} (L ${pctL}% · R ${pctR}%)`;
  }

  function renderPrefs() {
    $('#masterVol').value = engine.prefs.masterVolume;
    $('#masterVolOut').textContent = Math.round(engine.prefs.masterVolume * 100) + '%';
    $('#masterMuteBtn').setAttribute('aria-pressed', String(engine.prefs.masterMuted));
    $('#autoSyncConnectToggle').checked = !!engine.prefs.autoSyncOnConnect;
    $('#autoMicConnectToggle').checked = !!engine.prefs.autoMicCalibOnConnect;
    $('#autoCompToggle').checked = !!engine.prefs.autoLatencyComp;
    $('#duckToggle').checked = !!engine.prefs.duckDuringCalib;
    $('#driftGuardToggle').checked = !!engine.prefs.driftGuard;
    $('#bpmSelect').value = String(engine.prefs.clickBpm || 60);

    // Sound Mixer (3-Band EQ, Vocal Clarity & Master L/R Balancer)
    $('#vocalClarityToggle').checked = !!engine.prefs.vocalClarity;
    $('#eqBassSlider').value = String(engine.prefs.eqBass || 0);
    $('#eqBassOut').textContent = fmtDb(engine.prefs.eqBass);
    $('#eqMidSlider').value = String(engine.prefs.eqMid || 0);
    $('#eqMidOut').textContent = fmtDb(engine.prefs.eqMid);
    $('#eqTrebleSlider').value = String(engine.prefs.eqTreble || 0);
    $('#eqTrebleOut').textContent = fmtDb(engine.prefs.eqTreble);

    const mb = engine.prefs.masterBalance || 0;
    $('#masterBalSlider').value = String(mb);
    $('#masterBalOut').textContent = fmtMasterBalance(mb);

    // Highlight active preset button if EQ matches one
    const presetDefs = {
      vocal:  [0, 1.5, 2, true],
      flat:   [0, 0, 0, false],
      bass:   [5, 0, 1.5, true],
      warm:   [3, 1, -1, true],
      bright: [-1, 2, 4.5, true]
    };
    document.querySelectorAll('.preset-btn').forEach(btn => {
      const def = presetDefs[btn.dataset.preset];
      const match = def &&
        Number(engine.prefs.eqBass) === def[0] &&
        Number(engine.prefs.eqMid) === def[1] &&
        Number(engine.prefs.eqTreble) === def[2] &&
        Boolean(engine.prefs.vocalClarity) === def[3];
      btn.classList.toggle('active', !!match);
    });
  }

  function renderSyncLockPill() {
    const pill = $('#syncLockPill');
    if (!pill) return;
    const health = engine.getSyncHealth();
    pill.dataset.state = health.state;
    if (health.state === 'syncing') {
      pill.textContent = 'Auto-Syncing…';
    } else if (health.state === 'recovering') {
      pill.textContent = 'Recovering…';
    } else if (health.state === 'locked') {
      pill.textContent = `PLL Locked (±${health.maxSpreadMs} ms)`;
    } else if (health.state === 'tracking') {
      pill.textContent = `Locking (${health.maxSpreadMs} ms)`;
    } else {
      pill.textContent = health.activeCount >= 2 ? 'Ready' : 'Idle';
    }
  }

  $('#masterVol').addEventListener('input', (e) => {
    engine.setMasterVolume(parseFloat(e.target.value));
  });
  $('#masterMuteBtn').addEventListener('click', () => engine.toggleMasterMute());
  $('#autoSyncConnectToggle').addEventListener('change', (e) => engine.setPref('autoSyncOnConnect', e.target.checked));
  $('#autoMicConnectToggle').addEventListener('change', (e) => engine.setPref('autoMicCalibOnConnect', e.target.checked));
  $('#autoCompToggle').addEventListener('change', (e) => engine.setPref('autoLatencyComp', e.target.checked));
  $('#duckToggle').addEventListener('change', (e) => engine.setPref('duckDuringCalib', e.target.checked));
  $('#driftGuardToggle').addEventListener('change', (e) => engine.setPref('driftGuard', e.target.checked));
  $('#bpmSelect').addEventListener('change', (e) => engine.setPref('clickBpm', parseInt(e.target.value, 10)));

  // Sound Mixer & Master L/R Balancer handlers
  $('#vocalClarityToggle').addEventListener('change', (e) => engine.setVocalClarity(e.target.checked));
  $('#eqBassSlider').addEventListener('input', (e) => engine.setEqBand('eqBass', parseFloat(e.target.value)));
  $('#eqMidSlider').addEventListener('input', (e) => engine.setEqBand('eqMid', parseFloat(e.target.value)));
  $('#eqTrebleSlider').addEventListener('input', (e) => engine.setEqBand('eqTreble', parseFloat(e.target.value)));
  $('#eqBassSlider').addEventListener('dblclick', () => engine.setEqBand('eqBass', 0));
  $('#eqMidSlider').addEventListener('dblclick', () => engine.setEqBand('eqMid', 0));
  $('#eqTrebleSlider').addEventListener('dblclick', () => engine.setEqBand('eqTreble', 0));

  document.querySelectorAll('.preset-btn').forEach(btn => {
    btn.addEventListener('click', () => engine.applyEqPreset(btn.dataset.preset));
  });

  $('#masterBalSlider').addEventListener('input', (e) => engine.setMasterBalance(parseFloat(e.target.value)));
  $('#masterBalSlider').addEventListener('dblclick', () => engine.setMasterBalance(0));
  $('#masterBalLeftBtn').addEventListener('click', () => engine.setMasterBalance(-1));
  $('#masterBalRightBtn').addEventListener('click', () => engine.setMasterBalance(1));
  $('#stereoPairBtn').addEventListener('click', () => engine.applyStereoPair());
  $('#centerBalBtn').addEventListener('click', () => engine.centerAllBalances());

  /* ---------------- Source Capture Handlers ---------------- */

  $('#captureTabBtn').addEventListener('click', async () => {
    try {
      if (filePlayer.playing) filePlayer.pause();
      const { label } = await engine.startTabCapture();
      showToast(`Capturing "${label}" — audio routed to ${engine.channels.length} device(s).`);
      if (!engine.channels.length) {
        showToast('Audio captured! Now click "+ Add Device" on the right to add your Bluetooth headphones/speakers.', 7000);
      }
    } catch (err) {
      if (err && err.name !== 'NotAllowedError' && err.name !== 'AbortError') {
        showToast(err.message || 'Could not start YouTube Music tab capture.', 7000);
      }
    }
  });

  $('#stopTabBtn').addEventListener('click', () => {
    engine.stopSource('YouTube Music tab capture stopped.');
  });

  $('#refreshInputsBtn').addEventListener('click', async () => {
    const res = await engine.refreshDevices();
    if (!res.hasLabels) {
      await engine.unlockDeviceLabels();
    }
    showToast('Audio inputs refreshed.');
  });

  $('#startInputBtn').addEventListener('click', async () => {
    try {
      if (filePlayer.playing) filePlayer.pause();
      let res = await engine.refreshDevices();
      if (!res.hasLabels) {
        const unlocked = await engine.unlockDeviceLabels();
        if (!unlocked.ok) {
          showToast('Allow microphone permission so Chrome can read your virtual audio cable (BlackHole / VB-Cable).', 7000);
          return;
        }
      }
      const sel = $('#virtualInputSelect');
      if (!sel.value) {
        showToast('Choose a virtual input (like BlackHole 2ch or VB-Cable) first.', 6000);
        return;
      }
      const label = sel.options[sel.selectedIndex]?.textContent || 'System Audio';
      await engine.startInputCapture(sel.value, label);
      showToast(`Capturing system audio from "${label}".`);
    } catch (err) {
      showToast(err.message || 'Could not open that audio input.', 7000);
    }
  });

  $('#stopInputBtn').addEventListener('click', () => {
    engine.stopSource('System audio capture stopped.');
  });

  /* ---------------- Local Files Handlers ---------------- */

  function renderPlaylist() {
    const ol = $('#playlist');
    ol.replaceChildren();
    const cur = filePlayer.getCurrentTrack();
    $('#trackTitle').textContent = cur ? cur.name : 'No track loaded';
    $('#trackSub').textContent = cur
      ? `Track ${filePlayer.currentIndex + 1} of ${filePlayer.tracks.length}`
      : 'Drop audio files anywhere or click + Add Files.';

    if (!filePlayer.tracks.length) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = 'Queue is empty. Drag & drop MP3, WAV, M4A, or FLAC files anywhere on this page.';
      ol.append(li);
      return;
    }

    filePlayer.tracks.forEach((t, i) => {
      const li = document.createElement('li');
      if (i === filePlayer.currentIndex) li.className = 'cur';

      const btn = document.createElement('button');
      btn.className = 'track-btn';
      btn.textContent = `${i + 1}. ${t.name}`;
      btn.addEventListener('click', () => filePlayer.loadTrack(i, true));

      const rm = document.createElement('button');
      rm.className = 'rm-track';
      rm.innerHTML = '&times;';
      rm.title = 'Remove track';
      rm.addEventListener('click', () => filePlayer.removeTrack(i));

      li.append(btn, rm);
      ol.append(li);
    });
  }

  function renderFileTransport() {
    const icon = $('#playTrackIcon');
    icon.innerHTML = filePlayer.playing
      ? '<path d="M6 5h4v14H6zm8 0h4v14h-4z"/>'
      : '<path d="M8 5v14l11-7z"/>';
    $('#playTrackBtn').setAttribute('aria-label', filePlayer.playing ? 'Pause' : 'Play');
  }

  function renderFileTime() {
    const { currentTime, duration } = filePlayer.getProgress();
    $('#timeCur').textContent = fmtTime(currentTime);
    $('#timeDur').textContent = fmtTime(duration);
    if (!seeking && duration > 0) {
      $('#seekBar').value = String(Math.round((currentTime / duration) * 1000));
    }
  }

  $('#addFilesBtn').addEventListener('click', () => $('#fileInput').click());
  $('#fileInput').addEventListener('change', (e) => {
    const files = [...e.target.files].filter(f =>
      f.type.startsWith('audio/') || /\.(mp3|m4a|aac|wav|flac|ogg|opus|webm)$/i.test(f.name)
    );
    if (files.length) {
      filePlayer.addTracks(files.map(f => ({
        name: f.name.replace(/\.[^.]+$/, ''),
        url: URL.createObjectURL(f),
        isObjectUrl: true
      })));
      showToast(`Added ${files.length} audio file(s).`);
    }
    e.target.value = '';
  });

  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    const files = [...(e.dataTransfer?.files || [])].filter(f =>
      f.type.startsWith('audio/') || /\.(mp3|m4a|aac|wav|flac|ogg|opus)$/i.test(f.name)
    );
    if (files.length) {
      setUiMode('file');
      filePlayer.addTracks(files.map(f => ({
        name: f.name.replace(/\.[^.]+$/, ''),
        url: URL.createObjectURL(f),
        isObjectUrl: true
      })));
      showToast(`Added ${files.length} dropped track(s).`);
    }
  });

  $('#urlForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const raw = $('#urlInput').value.trim();
    try {
      const u = new URL(raw);
      if (!/^https?:$/.test(u.protocol)) throw new Error();
      const name = decodeURIComponent(u.pathname.split('/').pop() || u.hostname);
      filePlayer.addTracks([{ name, url: raw }]);
      $('#urlInput').value = '';
      showToast(`Added "${name}".`);
    } catch {
      showToast('Enter a valid http:// or https:// direct audio link.');
    }
  });

  $('#playTrackBtn').addEventListener('click', () => filePlayer.togglePlay());
  $('#prevTrackBtn').addEventListener('click', () => {
    const { currentTime } = filePlayer.getProgress();
    if (currentTime > 3) filePlayer.seekTo(0);
    else filePlayer.step(-1);
  });
  $('#nextTrackBtn').addEventListener('click', () => filePlayer.step(1));

  $('#seekBar').addEventListener('input', () => { seeking = true; });
  $('#seekBar').addEventListener('change', (e) => {
    seeking = false;
    const { duration } = filePlayer.getProgress();
    if (duration > 0) filePlayer.seekTo((parseFloat(e.target.value) / 1000) * duration);
  });

  document.addEventListener('keydown', (e) => {
    if (uiMode === 'file' && e.code === 'Space' && !/^(INPUT|BUTTON|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) {
      e.preventDefault();
      filePlayer.togglePlay();
    }
  });

  filePlayer.on((ev, payload) => {
    if (ev === 'playlist') renderPlaylist();
    if (ev === 'state') { renderFileTransport(); renderHeader(); }
    if (ev === 'time') renderFileTime();
    if (ev === 'error') showToast(payload.message, 5000);
  });

  /* ---------------- Devices & Channel Strips ---------------- */

  function renderVirtualInputs() {
    const sel = $('#virtualInputSelect');
    const prev = sel.value;
    sel.replaceChildren(new Option('Choose virtual audio input…', ''));

    const inputs = engine.availableInputs.filter(d => d.deviceId !== 'default');
    inputs.forEach(d => {
      const label = d.isVirtual ? `${d.label} (Virtual Loopback)` : d.label;
      sel.append(new Option(label, d.deviceId));
    });

    const autoPick = inputs.find(d => d.isVirtual);
    if (prev && inputs.some(d => d.deviceId === prev)) {
      sel.value = prev;
    } else if (autoPick) {
      sel.value = autoPick.deviceId;
    }
  }

  function renderAvailableOutputs() {
    const wrap = $('#availableWrap');
    const ul = $('#availableList');
    ul.replaceChildren();

    const candidates = engine.availableOutputs.filter(d =>
      d.rawLabel && !engine.channels.some(c => c.id === d.deviceId)
    );

    wrap.hidden = candidates.length === 0;
    if (!candidates.length) return;

    for (const dev of candidates) {
      const li = document.createElement('li');
      const left = document.createElement('div');
      left.className = 'avail-label';

      const name = document.createElement('span');
      name.textContent = dev.label;
      left.append(name);

      if (dev.isVirtual) {
        const tag = document.createElement('span');
        tag.className = 'tag virtual';
        tag.textContent = 'Loopback';
        left.append(tag);
      } else if (dev.isDefault) {
        const tag = document.createElement('span');
        tag.className = 'tag default';
        tag.textContent = 'System Default';
        left.append(tag);
      }

      const btn = document.createElement('button');
      btn.className = 'btn xs';
      btn.textContent = '+ Add';
      btn.addEventListener('click', () => engine.addChannel(dev));

      li.append(left, btn);
      ul.append(li);
    }
  }

  function channelStatusInfo(ch) {
    if (ch.gone) return { text: 'Disconnected', cls: 'bad' };
    if (ch.recovering) return { text: 'Recovering…', cls: 'warn' };
    if (ch.error) return { text: 'Retrying…', cls: 'warn' };
    if (ch.muted) return { text: 'Muted', cls: 'warn' };
    if (ch.solo) return { text: 'Solo', cls: 'warn' };
    if (Math.abs(ch.driftMs) > 15) {
      return { text: `Locking ${ch.driftMs > 0 ? '+' : ''}${ch.driftMs} ms`, cls: 'warn' };
    }
    if (engine.sourceStream) {
      const total = engine.getTotalDelayMs(ch);
      return { text: total > 0 ? `Locked (+${total} ms)` : 'Locked (Ref)', cls: '' };
    }
    return { text: 'Ready', cls: '' };
  }

  function renderChannels() {
    const ul = $('#channelList');
    ul.replaceChildren();

    const n = engine.channels.length;
    $('#deviceCountSub').textContent = n === 0
      ? 'Add your Bluetooth headphones, earbuds, or speakers'
      : `${n} output device${n === 1 ? '' : 's'} configured · profiles auto-saved`;

    if (!n) {
      const li = document.createElement('li');
      li.className = 'empty-channels';
      li.innerHTML =
        '<strong>No Bluetooth devices added yet</strong>Click <em>+ Add Device</em> above to unlock and pick your connected Bluetooth headphones or speakers.';
      ul.append(li);
      renderSyncChart();
      return;
    }

    for (const ch of engine.channels) {
      const li = document.createElement('li');
      li.className = 'ch-card' + (ch.gone || ch.error ? ' off' : '');
      li.dataset.id = ch.id;
      li.style.setProperty('--hue', ch.hue);

      const st = channelStatusInfo(ch);
      const totalDelay = engine.getTotalDelayMs(ch);

      li.innerHTML = `
        <div class="ch-top">
          <div class="ch-name"></div>
          <span class="ch-status ${st.cls}"></span>
          <button class="ch-mini-btn ping" title="Play identification chime on this device only">Ping</button>
          <button class="ch-mini-btn solo" title="Solo this device" aria-pressed="${ch.solo}">S</button>
          <button class="ch-mini-btn mute" title="Mute this device" aria-pressed="${ch.muted}">M</button>
          <button class="ch-mini-btn rm" title="Remove device">&times;</button>
        </div>

        <div class="vu-track"><div class="vu-fill"></div></div>

        <label class="ch-row">
          <span class="ch-row-label">Volume</span>
          <input class="vol-slider" type="range" min="0" max="1.5" step="0.01" value="${ch.volume}">
          <output class="mono vol-out">${Math.round(ch.volume * 100)}%</output>
        </label>

        <label class="ch-row">
          <span class="ch-row-label">Sync Delay</span>
          <input class="delay-slider" type="range" min="0" max="1000" step="1" value="${ch.manualDelay}">
          <output class="mono delay-out">+${ch.manualDelay} ms</output>
        </label>

        <div class="ch-bal-row">
          <span class="ch-row-label">L/R Balance</span>
          <div class="ch-bal-quick">
            <button type="button" class="bal-chip ${ch.balance <= -0.95 ? 'active' : ''}" data-bal="-1" title="Left channel only">L</button>
            <button type="button" class="bal-chip ${Math.abs(ch.balance) < 0.05 ? 'active' : ''}" data-bal="0" title="Center stereo">C</button>
            <button type="button" class="bal-chip ${ch.balance >= 0.95 ? 'active' : ''}" data-bal="1" title="Right channel only">R</button>
          </div>
          <input class="bal-slider" type="range" min="-1" max="1" step="0.05" value="${ch.balance}" title="Double-click to center">
          <span></span>
          <output class="mono bal-out">${fmtBalanceShort(ch.balance)}</output>
        </div>

        <div class="nudge-row">
          <div class="nudge-btns" aria-label="Fine delay nudge">
            <button class="nudge-btn mono" data-delta="-10">-10ms</button>
            <button class="nudge-btn mono" data-delta="-5">-5ms</button>
            <button class="nudge-btn mono" data-delta="-1">-1ms</button>
            <button class="nudge-btn mono" data-delta="1">+1ms</button>
            <button class="nudge-btn mono" data-delta="5">+5ms</button>
            <button class="nudge-btn mono" data-delta="10">+10ms</button>
          </div>
        </div>

        <div class="ch-telemetry mono">
          <span class="tel-os">OS: ${ch.reportedLatencyMs} ms</span>
          <span class="tel-auto">Auto: +${engine.prefs.autoLatencyComp ? ch.autoDelay : 0} ms</span>
          <span class="tel-pll">PLL: +${Math.round(engine.prefs.driftGuard ? ch.driftCompMs : 0)} ms</span>
          <span class="tel-total">Total: ${totalDelay} ms</span>
          ${ch.measuredLatencyMs !== null ? `<span class="tel-meas">Mic: ${ch.measuredLatencyMs} ms</span>` : ''}
        </div>
        <p class="ch-err" ${ch.error ? '' : 'hidden'}></p>
      `;

      li.querySelector('.ch-name').textContent = ch.label;
      li.querySelector('.ch-status').textContent = st.text;
      li.querySelector('.ch-err').textContent = ch.error || '';

      // Wire controls
      li.querySelector('.ping').addEventListener('click', () => {
        engine.pingChannel(ch.id);
        showToast(`Pinged "${ch.label}".`, 2000);
      });
      li.querySelector('.solo').addEventListener('click', () => engine.toggleChannelSolo(ch.id));
      li.querySelector('.mute').addEventListener('click', () => engine.toggleChannelMute(ch.id));
      li.querySelector('.rm').addEventListener('click', () => engine.removeChannel(ch.id));

      const volSlider = li.querySelector('.vol-slider');
      const volOut = li.querySelector('.vol-out');
      volSlider.addEventListener('input', () => {
        const v = parseFloat(volSlider.value);
        volOut.textContent = Math.round(v * 100) + '%';
        engine.setChannelVolume(ch.id, v);
      });

      const delaySlider = li.querySelector('.delay-slider');
      const delayOut = li.querySelector('.delay-out');
      delaySlider.addEventListener('input', () => {
        const ms = parseInt(delaySlider.value, 10);
        delayOut.textContent = `+${ms} ms`;
        engine.setManualDelay(ch.id, ms);
      });

      li.querySelectorAll('.nudge-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          engine.nudgeManualDelay(ch.id, parseInt(btn.dataset.delta, 10));
        });
      });

      const balSlider = li.querySelector('.bal-slider');
      const balOut = li.querySelector('.bal-out');
      const updateBalUi = (val) => {
        balSlider.value = String(val);
        if (balOut) balOut.textContent = fmtBalanceShort(val);
        li.querySelectorAll('.bal-chip').forEach(c => {
          const target = parseFloat(c.dataset.bal);
          const isAct = target === 0 ? Math.abs(val) < 0.05 : (target < 0 ? val <= -0.95 : val >= 0.95);
          c.classList.toggle('active', isAct);
        });
      };
      balSlider.addEventListener('input', () => {
        const val = parseFloat(balSlider.value);
        updateBalUi(val);
        engine.setChannelBalance(ch.id, val);
      });
      balSlider.addEventListener('dblclick', () => {
        updateBalUi(0);
        engine.setChannelBalance(ch.id, 0);
      });
      li.querySelectorAll('.bal-chip').forEach(chip => {
        chip.addEventListener('click', () => {
          const val = parseFloat(chip.dataset.bal);
          updateBalUi(val);
          engine.setChannelBalance(ch.id, val);
        });
      });

      ul.append(li);
    }

    renderSyncChart();
  }

  function updateChannelTelemetryDom() {
    for (const ch of engine.channels) {
      const li = document.querySelector(`.ch-card[data-id="${CSS.escape(ch.id)}"]`);
      if (!li) continue;
      const st = channelStatusInfo(ch);
      const stEl = li.querySelector('.ch-status');
      stEl.textContent = st.text;
      stEl.className = 'ch-status ' + st.cls;

      const delaySlider = li.querySelector('.delay-slider');
      const delayOut = li.querySelector('.delay-out');
      if (delaySlider && document.activeElement !== delaySlider) {
        delaySlider.value = String(ch.manualDelay);
      }
      if (delayOut) delayOut.textContent = `+${ch.manualDelay} ms`;

      const totalDelay = engine.getTotalDelayMs(ch);
      li.querySelector('.tel-os').textContent = `OS: ${ch.reportedLatencyMs} ms`;
      li.querySelector('.tel-auto').textContent = `Auto: +${engine.prefs.autoLatencyComp ? ch.autoDelay : 0} ms`;
      const pllEl = li.querySelector('.tel-pll');
      if (pllEl) pllEl.textContent = `PLL: +${Math.round(engine.prefs.driftGuard ? ch.driftCompMs : 0)} ms`;
      li.querySelector('.tel-total').textContent = `Total: ${totalDelay} ms`;
    }
    renderSyncChart();
    renderSyncLockPill();
  }

  function renderSyncChart() {
    const box = $('#syncChart');
    const active = engine.channels.filter(c => !c.gone);
    if (active.length < 1) {
      box.innerHTML = '<div class="sync-empty">Add your Bluetooth devices to visualize latency &amp; sync alignment.</div>';
      return;
    }

    const rows = active.map(ch => {
      const hw = ch.measuredLatencyMs !== null ? ch.measuredLatencyMs : Math.max(15, ch.reportedLatencyMs);
      const added = engine.getTotalDelayMs(ch);
      return { ch, hw, added, total: hw + added };
    });

    const maxTotal = Math.max(120, ...rows.map(r => r.total));
    box.innerHTML = rows.map(r => {
      const hwPct = (r.hw / maxTotal) * 100;
      const addPct = (r.added / maxTotal) * 100;
      return `
        <div class="sync-row">
          <span class="sync-row-name" title="${escapeHtml(r.ch.label)}">${escapeHtml(r.ch.label)}</span>
          <div class="sync-bar-track">
            <div class="sync-seg-hw" style="width:${hwPct.toFixed(1)}%;background:${r.ch.hue}"></div>
            <div class="sync-seg-delay" style="width:${addPct.toFixed(1)}%;background:${r.ch.hue}"></div>
          </div>
          <span class="sync-row-val mono">${r.total} ms</span>
        </div>
      `;
    }).join('') + `
      <div class="sync-legend">
        <span>Faded bar = Hardware/BT latency · Solid bar = Sync Delay added</span>
        <span class="mono">Sync Line: ${maxTotal} ms</span>
      </div>
    `;
  }

  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, m => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[m]));
  }

  /* ---------------- Device Discovery Buttons ---------------- */

  $('#addDeviceBtn').addEventListener('click', async () => {
    const res = await engine.pickAudioOutput();
    if (res.cancelled) return;
    if (!res.ok) {
      showToast('Allow audio permission so Chrome can display your Bluetooth device names (nothing is recorded).', 6000);
      return;
    }
    if (res.unlocked && !res.added) {
      const unadded = engine.availableOutputs.filter(d => d.rawLabel && !engine.channels.some(c => c.id === d.deviceId));
      if (unadded.length) {
        showToast(`Found ${unadded.length} output device(s). Click "+ Add" next to each Bluetooth device you want to sync.`);
      } else {
        showToast('No additional outputs detected. Connect your Bluetooth headphones in OS settings, then click Scan.');
      }
    }
  });

  $('#scanDevicesBtn').addEventListener('click', async () => {
    const res = await engine.refreshDevices();
    if (!res.hasLabels) {
      await engine.unlockDeviceLabels();
    }
    showToast(`Scanned: ${engine.availableOutputs.length} audio output(s) detected.`);
  });

  $('#addAllDetectedBtn').addEventListener('click', async () => {
    const toAdd = engine.availableOutputs.filter(d =>
      d.rawLabel && !d.isVirtual && !d.isDefault && !engine.channels.some(c => c.id === d.deviceId)
    );
    const list = toAdd.length
      ? toAdd
      : engine.availableOutputs.filter(d => d.rawLabel && !d.isVirtual && !engine.channels.some(c => c.id === d.deviceId));

    for (const dev of list) {
      await engine.addChannel(dev);
    }
    if (list.length) showToast(`Added ${list.length} output device(s).`);
  });

  /* ---------------- Sync Lab Controls ---------------- */

  async function runAutoSyncAllMic({ silentIfUnheard = false, micDeviceId = '' } = {}) {
    if (calibrator.busy) return;
    const active = engine.channels.filter(c => !c.gone && !c.error);
    if (active.length < 2) {
      if (!silentIfUnheard) {
        showToast('Connect at least 2 Bluetooth speakers before running Auto-Sync All (Mic).', 5500);
      }
      return;
    }

    if (engine.clicksActive) engine.stopSyncClicks();
    const res = await engine.refreshDevices();
    if (!res.hasLabels && !silentIfUnheard) {
      await engine.unlockDeviceLabels();
    }

    const btn = $('#autoSyncAllBtn');
    const modalBtn = $('#measureAllModalBtn');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Auto-Syncing…';
    }
    if (modalBtn) modalBtn.disabled = true;

    try {
      const summary = await calibrator.calibrateAll(
        active.map(c => c.id),
        micDeviceId || calibrator.pickBestMicId(),
        (msg) => {
          showToast(msg, 0);
          const statusEl = $('#calibStatusText');
          if (statusEl) statusEl.textContent = msg;
        }
      );

      if (summary.applied) {
        const count = Object.keys(summary.results).length;
        const trimNote = summary.fineTrimmed
          ? ` (Pass-2 closed-loop trimmed ${summary.residualBeforeTrimMs} ms residual)`
          : '';
        const warnPart = summary.failed.length
          ? ` · ${summary.failed.length} speaker couldn't be heard`
          : '';
        showToast(`Auto-Synced ${count} speaker(s) via mic${trimNote}!${warnPart}`, 6500);
        if (!$('#calibModal').hidden) {
          renderCalibModal();
        }
        // Play one crisp synchronized confirmation ping across all speakers so user hears the lock
        setTimeout(() => engine.pingAllSynced(), 220);
      } else if (!silentIfUnheard) {
        showToast('Could not hear at least 2 speakers via laptop mic. Turn speaker volume up or use Per-Device Mic / Sync Clicks.', 7500);
      } else {
        showToast('Speakers stayed on instant clock + PLL auto-sync (mic could not hear both speakers).', 5000);
      }
    } catch (err) {
      if (!silentIfUnheard) {
        showToast(err.message || 'Auto-Sync (Mic) failed.', 6500);
      }
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Auto-Sync All (Mic)';
      }
      if (modalBtn) modalBtn.disabled = false;
      if (!$('#calibModal').hidden) renderCalibModal();
    }
  }

  $('#autoSyncAllBtn').addEventListener('click', () => runAutoSyncAllMic());

  $('#syncClicksBtn').addEventListener('click', async () => {
    if (engine.clicksActive) {
      engine.stopSyncClicks();
    } else {
      const ok = await engine.startSyncClicks();
      if (ok) {
        showToast('Sync Clicks running — raise Sync Delay on any device that sounds early until all clicks land together!', 7000);
      }
    }
  });

  $('#pingAllBtn').addEventListener('click', () => {
    engine.pingAllSynced();
    showToast('Fired hardware-clock-locked Sync Ping across all speakers.', 2200);
  });
  $('#resyncBtn').addEventListener('click', () => engine.resyncAll());
  $('#normalizeBtn').addEventListener('click', () => engine.normalizeDelays());
  $('#resetDelaysBtn').addEventListener('click', () => {
    engine.resetAllDelays();
    showToast('Manual sync delays reset to 0 ms.');
  });

  /* ---------------- Acoustic Mic Auto-Calibrator Modal ---------------- */

  function renderCalibModal() {
    const micSel = $('#calibMicSelect');
    const prev = micSel.value;
    micSel.replaceChildren();

    const inputs = engine.availableInputs.filter(d => !d.isVirtual);
    if (!inputs.length) {
      micSel.append(new Option('Default Microphone', ''));
    } else {
      inputs.forEach(d => {
        micSel.append(new Option(d.label + (d.isBuiltIn ? ' (Recommended)' : ''), d.deviceId));
      });
      const builtIn = inputs.find(d => d.isBuiltIn);
      micSel.value = (prev && inputs.some(d => d.deviceId === prev))
        ? prev
        : (builtIn ? builtIn.deviceId : inputs[0].deviceId);
    }
    updateMicWarning();

    const ul = $('#calibDeviceList');
    ul.replaceChildren();

    const active = engine.channels.filter(c => !c.gone);
    for (const ch of active) {
      const m = calibrator.getMeasurement(ch.id);
      const li = document.createElement('li');

      const info = document.createElement('div');
      const title = document.createElement('div');
      title.style.fontWeight = '600';
      title.textContent = ch.label;

      const meta = document.createElement('div');
      meta.className = 'calib-dev-meta mono';
      meta.textContent = m
        ? `Measured: ${m.ms} ms (${m.hits}/${m.trials} hits · ${m.confidence} confidence)`
        : 'Not measured yet';
      info.append(title, meta);

      const btn = document.createElement('button');
      btn.className = 'btn sm';
      btn.textContent = m ? 'Re-measure' : 'Measure';
      btn.disabled = calibrator.busy;
      btn.addEventListener('click', async () => {
        $('#calibStatusText').textContent = `Measuring "${ch.label}"… hold it near your laptop mic.`;
        try {
          btn.disabled = true;
          const res = await calibrator.measureChannel(ch.id, micSel.value, (msg) => {
            $('#calibStatusText').textContent = `${ch.label}: ${msg}`;
          });
          $('#calibStatusText').textContent = `${ch.label}: ${res.ms} ms detected (${res.confidence} confidence).`;
        } catch (err) {
          $('#calibStatusText').textContent = err.message || 'Measurement failed.';
        } finally {
          renderCalibModal();
        }
      });

      li.append(info, btn);
      ul.append(li);
    }

    const measuredCount = Object.keys(calibrator.getMeasuredMap()).length;
    $('#applyCalibBtn').disabled = measuredCount < 2 || calibrator.busy;
    $('#applyCalibBtn').textContent = measuredCount >= 2
      ? `Apply Sync Offsets (${measuredCount} devices)`
      : 'Measure at least 2 devices';
  }

  function updateMicWarning() {
    const sel = $('#calibMicSelect');
    const txt = sel.options[sel.selectedIndex]?.textContent || '';
    const looksBluetooth = /airpods|buds|pods|sony|bose|jbl|beats|headset|bluetooth|hands-free|wh-|wf-|qc/i.test(txt);
    $('#calibMicWarn').hidden = !looksBluetooth;
  }

  $('#calibMicSelect').addEventListener('change', updateMicWarning);

  $('#openMicCalibBtn').addEventListener('click', async () => {
    if (engine.channels.filter(c => !c.gone).length < 2) {
      showToast('Add at least 2 connected Bluetooth devices before running Auto-Calibrate.', 5000);
      return;
    }
    if (engine.clicksActive) engine.stopSyncClicks();
    const res = await engine.refreshDevices();
    if (!res.hasLabels) await engine.unlockDeviceLabels();
    $('#calibStatusText').textContent = '';
    $('#calibModal').hidden = false;
    renderCalibModal();
  });

  $('#closeCalibModal').addEventListener('click', () => {
    if (!calibrator.busy) $('#calibModal').hidden = true;
  });

  $('#calibModal').addEventListener('click', (e) => {
    if (e.target === $('#calibModal') && !calibrator.busy) {
      $('#calibModal').hidden = true;
    }
  });

  $('#clearCalibBtn').addEventListener('click', () => {
    calibrator.clear();
    $('#calibStatusText').textContent = 'Measurements cleared.';
    renderCalibModal();
  });

  $('#measureAllModalBtn').addEventListener('click', () => {
    runAutoSyncAllMic({ micDeviceId: $('#calibMicSelect').value });
  });

  $('#applyCalibBtn').addEventListener('click', () => {
    engine.applyMeasuredLatencies(calibrator.getMeasuredMap());
    $('#calibModal').hidden = true;
  });

  /* ---------------- Engine Events ---------------- */

  engine.on((event, payload) => {
    switch (event) {
      case 'devices':
        renderAvailableOutputs();
        renderVirtualInputs();
        break;
      case 'channels':
        renderChannels();
        renderAvailableOutputs();
        renderHeader();
        renderSyncLockPill();
        break;
      case 'source':
        renderHeader();
        renderSyncLockPill();
        if (payload.reason) showToast(payload.reason);
        break;
      case 'prefs':
        renderPrefs();
        updateChannelTelemetryDom();
        break;
      case 'clicks':
        $('#syncClicksBtn').textContent = payload.active ? 'Stop Sync Clicks' : 'Start Sync Clicks';
        $('#syncClicksBtn').classList.toggle('danger', payload.active);
        $('#syncClicksBtn').classList.toggle('accent', !payload.active);
        renderHeader();
        break;
      case 'clickBeat': {
        const led = $('#beatLed');
        led.classList.add(payload.isDownbeat ? 'downbeat' : 'flash');
        setTimeout(() => led.classList.remove('flash', 'downbeat'), 140);
        break;
      }
      case 'autoSync':
        renderSyncLockPill();
        break;
      case 'autoMicNeeded':
        runAutoSyncAllMic({ silentIfUnheard: true });
        break;
      case 'telemetry':
      case 'delayChanged':
        updateChannelTelemetryDom();
        break;
      case 'note':
        if (payload.text) showToast(payload.text);
        break;
    }
  });

  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
    navigator.mediaDevices.addEventListener('devicechange', () => engine.handleDeviceChange());
  }

  /* ---------------- 60fps Visualizer & Per-Device VU Loop ---------------- */

  const canvas = $('#spectrumCanvas');
  const ctx2d = canvas.getContext('2d');

  function drawFrame() {
    // 1. Master Spectrum Canvas
    const w = canvas.width;
    const h = canvas.height;
    ctx2d.clearRect(0, 0, w, h);

    // Subtle grid line
    ctx2d.fillStyle = 'rgba(35, 49, 72, 0.35)';
    ctx2d.fillRect(0, h - 1, w, 1);

    const freq = engine.getMasterSpectrum();
    const bars = 48;
    const gap = 3;
    const barW = (w - gap * (bars + 1)) / bars;

    for (let i = 0; i < bars; i++) {
      let val = 0.04;
      if (freq) {
        const bin = Math.floor((i / bars) * (freq.length * 0.72));
        val = Math.max(0.04, freq[bin] / 255);
      }
      const barH = Math.max(3, val * (h - 24));
      const x = gap + i * (barW + gap);
      const y = h - barH;

      const grad = ctx2d.createLinearGradient(0, y, 0, h);
      grad.addColorStop(0, '#38bdf8');
      grad.addColorStop(1, '#10b981');
      ctx2d.fillStyle = freq ? grad : 'rgba(93, 112, 140, 0.25)';
      ctx2d.beginPath();
      ctx2d.roundRect(x, y, barW, barH, [3, 3, 0, 0]);
      ctx2d.fill();
    }

    // 2. Per-channel VU level meters
    for (const ch of engine.channels) {
      const level = engine.getChannelLevel(ch);
      const fill = document.querySelector(`.ch-card[data-id="${CSS.escape(ch.id)}"] .vu-fill`);
      if (fill) {
        fill.style.width = `${Math.round(level * 100)}%`;
      }
    }

    requestAnimationFrame(drawFrame);
  }

  /* ---------------- Bootstrap ---------------- */

  checkEnvironment();
  renderPrefs();
  renderPlaylist();
  renderChannels();
  renderHeader();
  renderSyncLockPill();
  engine.refreshDevices();
  requestAnimationFrame(drawFrame);
})();
