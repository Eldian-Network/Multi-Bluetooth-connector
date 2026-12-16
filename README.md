# Multi-Bluetooth Connector

Play **YouTube Music** (or system audio / local files) **simultaneously and in sync across multiple Bluetooth headphones, earbuds, and speakers** right from Google Chrome — running 100% locally with zero cloud servers and zero driver setup required.

[![Live Demo](https://img.shields.io/badge/Live%20App-multi--bluetooth--connector.vercel.app-0ea5e9?logo=vercel)](https://multi-bluetooth-connector.vercel.app)
[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg)](LICENSE)

> **Live Web App (Zero Install):** Open **[https://multi-bluetooth-connector.vercel.app](https://multi-bluetooth-connector.vercel.app)** directly in Google Chrome, Edge, or Brave — all audio processing runs 100% locally in your browser!

---

## Why This Exists

Operating systems normally restrict audio output to a single Bluetooth device at a time — and even when you aggregate multiple Bluetooth devices, different models (e.g., AirPods, Sony WH-1000XM5, JBL speakers, Bose QC) use different Bluetooth codecs and internal DSP buffers, creating an annoying echo or beat lag of **50–300 ms**.

**Multi-Bluetooth Connector** solves both problems directly inside Chrome:
1. **Captures your YouTube Music Chrome tab cleanly** using `getDisplayMedia` with `suppressLocalAudioPlayback: true` (automatically muting the original tab so your laptop speakers never echo).
2. **Fans the stereo stream out to every connected Bluetooth device** via isolated Web Audio `AudioContext.setSinkId()` pipelines (`stream.clone()` per output).
3. **Keeps every Bluetooth device locked in sync** with a 3-layer synchronization system:
   - **Auto-Sync on Connect** (automatically phase-locks clocks, settles hardware latency, and restores saved acoustic profiles the moment any speaker connects or reconnects)
   - **Glitch-Free Dual-Delay Crossfader & Integer-Sample Quantization** (eliminates vocal crackling, Doppler pitch-warp, and high-frequency muffling)
   - **Continuous PLL Drift Lock & Anti-Pause Watchdog** (smoothly tracks Bluetooth clock skew within ±2–3 ms without audio cutouts and auto-recovers stalled/paused speakers)
   - **1-Click Hands-Free Acoustic Auto-Calibrator** (records sample-accurate PCM with bandpass matched-filter chirp detection to reject room echoes)
   - **In-Pipeline Sync Click Metronome** (with automatic music ducking and ±1 ms nudge controls)

---

## Features

- **Zero-Install YouTube Music Mode (Recommended):** Capture any YouTube Music Chrome tab directly — works on macOS, Windows, and Linux without installing BlackHole or virtual cables.
- **System Audio / Virtual Cable Mode:** Optional support for **BlackHole 2ch** (macOS) or **VB-Cable** (Windows) if you want to route YouTube Music Desktop, Spotify, or full OS audio.
- **Local Audio Files Mode:** Drag-and-drop MP3, WAV, FLAC, M4A, or direct audio URLs — routed through the exact same calibrated Bluetooth sync engine.
- **Sound Mixer, Vocal Clarity & True L/R Stereo Balancer:**
  - **3-Band EQ Mixer** (Bass `110 Hz`, Mid `1.1 kHz`, Treble `5.5 kHz`, `-12 dB` to `+12 dB`) with 1-click presets (`Vocal Clear`, `Flat`, `Bass + Vocals`, `Warm`, `Crisp`)
  - **Vocal Clarity Engine** (cuts multi-speaker room mud at `260 Hz`, lifts vocal articulation at `3.1 kHz`, restores Bluetooth air at `9.5 kHz`, plus integer-sample delay quantization)
  - **Phase-Pure Left ↔ Right Balancer & 1-Click Stereo Pair (L/R):** True `ChannelSplitter`/`ChannelMerger` stereo balancing across Master and each individual speaker, plus 1-click Left/Right stereo speaker pairing
- **Per-Device Studio Mixer:**
  - Gentle lower starting volume (45% Master · 65% per speaker) with individual gain (`0%–150%`) and transparent peak safety limiter
  - Mute, Solo (`S`), dedicated L/R Balance (`L` / `C` / `R` + slider), and **Ping** (plays a quick chime on *only* that headset so you know which device is which)
  - Live per-device VU level meter & master stereo spectrum visualizer
  - Real-time latency telemetry (`OS`, `Auto`, `PLL`, `Total`, `Mic`) and visual **Sync Alignment Chart**
- **Persistent Device Profiles:** Sync offsets and volume settings are automatically saved in `localStorage` by device name, so your calibrated Bluetooth delays restore automatically every session.
- **100% Local & Private:** Zero dependencies, zero build step, and no audio ever leaves your computer.

---

## Requirements

- **Browser:** Google Chrome 110+ (or Edge / Brave — any Chromium browser supporting `setSinkId` and Tab Audio Capture)
- **Local Runtime:** Node.js 16+ **or** Python 3 (to serve on `http://localhost:8765` so Chrome grants Secure Context permissions)
- **Bluetooth:** Pair and connect 2 or more Bluetooth headphones/speakers in your macOS / Windows / Linux Bluetooth settings first.

---

## Quick Start

### Option A: Use Online (Instant — Hosted on Vercel)

Open **[https://multi-bluetooth-connector.vercel.app](https://multi-bluetooth-connector.vercel.app)** in Google Chrome, Edge, or Brave — no download or install needed (all audio stays 100% local in your browser).

### Option B: Run Locally

#### 1. Clone the repository

```bash
git clone https://github.com/Eldian-Network/Multi-Bluetooth-connector.git
cd Multi-Bluetooth-connector
```

### 2. Start the local server

Using Node.js (zero `npm install` needed):

```bash
npm start
```

Or using the included launcher script (auto-falls back to Python 3 if Node isn't installed):

```bash
# macOS / Linux
./start.sh

# Windows
start.bat
```

Chrome will open automatically at **`http://localhost:8765`**.

> **Note:** Always open the app through `http://localhost:8765` rather than double-clicking `index.html` (`file://`), because Chrome requires a secure origin (`localhost`) for Tab Audio Capture and Bluetooth output selection.

---

## How to Play YouTube Music in Sync

1. **Connect your Bluetooth devices** in your OS Bluetooth settings (macOS System Settings → Bluetooth, or Windows Settings → Bluetooth & devices).
2. Open **`http://localhost:8765`** in Chrome and click **`+ Add Device`** (top-right) to unlock and add each Bluetooth headphone or speaker.
3. Click **`Open YouTube Music ↗`** (or open [music.youtube.com](https://music.youtube.com) in another Chrome tab) and start playing a song.
4. Back in **Multi-Bluetooth Connector**, click **`Capture YouTube Music Tab`**:
   - Switch to the **Chrome Tab** section in Chrome's picker.
   - Select your **YouTube Music** tab.
   - Make sure **"Also share tab audio"** is toggled **ON**, then click **Share**.
5. **Sync all devices:**
   - **Automatic on Connect:** Speakers automatically phase-lock and align OS latency the moment they connect or reconnect, while **Continuous PLL Drift Lock** keeps them locked within ±2–3 ms.
   - **1-Click Hands-Free Mic Sync:** Click **`Auto-Sync All (Mic)`** to automatically measure all connected speakers in one sweep (or use **`Per-Device Mic…`** for headphones/earbuds held near the mic individually).
   - **By Ear (Manual Precision):** Click **`Start Sync Clicks`** (music automatically ducks to 14%). Raise the **Sync Delay** slider (or use the `-10 / -5 / -1 / +1 / +5 / +10 ms` nudge buttons) on whichever device sounds *earlier* until all clicks merge into one sharp beat. Leave the slowest device at `0 ms`.
6. Stop Sync Clicks and enjoy perfectly synced YouTube Music across every connected Bluetooth device!

---

## Architecture Overview

```text
                       ┌─────────────────────────────┐
  YouTube Music Tab ──►│ getDisplayMedia (audio-only)│──┐
  (suppressLocalAudio) └─────────────────────────────┘  │
                                                        │   stream.clone() per output
  BlackHole / VB-Cable ─────────────────────────────────┼──► ┌──────────────────────────┐
                                                        │    │ Device 1 AudioContext    │
  Local Audio Files ────────────────────────────────────┘    │ setSinkId(bt_device_1)   │
                                                             │ DelayNode (auto + trim)  │
                                                             │ Panner → Gain → Limiter  │
                                                             └──────────────────────────┘
                                                        │
                                                        └──► ┌──────────────────────────┐
                                                             │ Device N AudioContext    │
                                                             │ setSinkId(bt_device_N)   │
                                                             │ DelayNode (auto + trim)  │
                                                             │ Panner → Gain → Limiter  │
                                                             └──────────────────────────┘
```

### Project Structure

```text
Multi-Bluetooth-connector/
├── index.html          # Main studio mixer UI and calibration modal
├── styles.css          # Dark studio theme, responsive layout, level meters
├── src/
│   ├── audio-engine.js # Multi-sink Web Audio router, auto-latency, drift guard, sync clicks
│   ├── calibrator.js   # Acoustic mic latency calibrator (bandpass chirp detection)
│   ├── local-player.js # Local audio file queue bridged into the sync engine
│   └── app.js          # UI bindings, 60fps spectrum/VU loop, device management
├── server.js           # Zero-dependency local HTTP server (auto-opens Chrome)
├── start.sh            # macOS / Linux one-command launcher
├── start.bat           # Windows one-click launcher
├── package.json        # npm start script & metadata
└── LICENSE             # MIT License
```

---

## Troubleshooting & Pro Tips

- **Why does one Bluetooth headset sound slightly ahead of another?**
  Every Bluetooth headphone model buffers wireless packets differently (often 100–280 ms). Because OS audio drivers don't always know a headset's internal wireless DSP buffer, run **Auto-Calibrate (Mic)** or **Sync Clicks** once per headset pair — the app remembers your exact millisecond offset for future sessions.
- **Why does Bluetooth audio sound muffled/mono ("call quality")?**
  macOS and Windows drop Bluetooth headsets from high-quality stereo (**A2DP**) into mono call mode (**HFP/HSP**) if *any* app activates the headset's microphone. Keep your OS Sound Input set to your **Built-in Laptop Microphone** (and in the Acoustic Calibrator modal, always choose your built-in mic, never a Bluetooth mic).
- **I hear an echo from my laptop speakers while playing YouTube Music.**
  Make sure you captured the **Chrome Tab** (not "Entire Screen" or "Window") so Chrome applies `suppressLocalAudioPlayback: true`, and verify your laptop's Built-in Speakers are not also added to the Connected Output Devices list.
- **Audio drifted slightly after an hour of playback.**
  Two independent Bluetooth chips run on slightly different quartz crystals. Keep **Auto Drift Guard** enabled or press **Resync All** at any time to re-align all audio clocks instantly.
- **Custom port:**
  Run `PORT=9000 npm start` if port `8765` is already in use.

---

## Credits

- **Updates & Community:** [@Eldian_bot_update](https://t.me/Eldian_bot_update)
- **Website:** [https://info.eldian-network.tech](https://info.eldian-network.tech)
- **Developer:** [t.me/egomaniacme](https://t.me/egomaniacme)

---

## License

This project is licensed under the **MIT License** — see the [LICENSE](LICENSE) file for details.
