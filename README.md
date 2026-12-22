# Sonora

A local web-based song editor for pulling audio from YouTube links or local files, trimming exact start and end times, reordering clips, and blending them with sample-accurate crossfades.

## Features

- **Multi-link YouTube import:** Paste one or multiple YouTube, `youtu.be`, YouTube Music, or Shorts URLs in **Rows** or **Bulk paste** mode with optional `Start` and `End` timestamps. Reusing the same URL with different ranges is supported.
- **Local audio uploads:** Drag and drop `MP3`, `WAV`, `M4A`, `AAC`, `FLAC`, `OGG`, `OPUS`, `WebM`, or `MP4` files.
- **Non-destructive trimming:** Full decoded 44.1 kHz stereo WAV is cached locally so you can drag waveform handles or nudge in `0.1s` / `0.5s` steps without re-downloading.
- **A/B staggered timeline & reordering:** Drag clip tiles in the sequence strip (or use arrow buttons) to arrange songs in any order, duplicate clips, or remove them.
- **Crossfade transitions & cushion protection:** Choose transition durations (`0s` hard cut to `15s`) and curves (**Equal power**, **S-curve**, **Linear**, **Exponential**). **Cushion** (enabled by default) automatically extends audio before `Start` and after `End` so transitions blend outside your selected lines instead of overlapping them.
- **Real-time browser playback:** Web Audio API previews trims, per-clip volume (`0–150%`), fade-in/out, and exact crossfade curves live with a reactive 7-bar audio meter.
- **Export mix:** Render sample-accurate merged mixes to **MP3** (`128 / 192 / 320 kbps`), **M4A (AAC)**, or lossless **WAV** (`16-bit PCM`) with optional **`-14 LUFS` loudness normalization**.
- **Built-in interactive guide:** Visit `/guide.html` for an animated **How to use** page with a live crossfade preview, keyboard shortcuts, and FAQ.
- **Reliability:** Includes `certifi` CA certificates for macOS Python SSL verification and automatic HLS/M4A fallback streams when YouTube returns `HTTP 403` on format `251`.

## Requirements

- **Python 3.10+** (standard library server; `yt-dlp` and `certifi` are installed automatically inside `.venv` by `start.sh`)
- **FFmpeg & ffprobe** on your `PATH` (if not installed globally, Sonora also checks sibling Remotion `node_modules/@remotion/compositor-*` binaries automatically)

Install FFmpeg on macOS if needed:

```bash
brew install ffmpeg
```

## Quick Start

```bash
git clone https://github.com/anuragsawle/Sonora.git
cd Sonora
./start.sh
```

Then open **http://127.0.0.1:8765** in Chrome or Safari.

> To use a different port: `PORT=9000 ./start.sh`

## Deploy from GitHub

Because Sonora runs `yt-dlp` and `FFmpeg` on the server, **GitHub Pages (static-only) cannot run the backend**. Instead, connect this GitHub repo to any Docker-capable host:

### Option 1: Render (Free / Auto-deploys on push)
1. Sign in to [Render](https://render.com) with GitHub.
2. Click **New + → Blueprint** (uses [`render.yaml`](render.yaml)) or **New + → Web Service** and select **`anuragsawle/Sonora`**.
3. Render detects the [`Dockerfile`](Dockerfile) automatically, exposes `$PORT`, and checks `/api/status`.

### Option 2: Railway
1. Sign in to [Railway](https://railway.app) with GitHub.
2. **New Project → Deploy from GitHub repo → `anuragsawle/Sonora`**.
3. Railway builds the `Dockerfile` and assigns a public URL automatically.

### Option 3: Docker (Any VPS)
```bash
docker build -t sonora .
docker run -d -p 8765:8765 --name sonora sonora
```

> **Note on YouTube in the cloud:** Cloud datacenter IPs often trigger YouTube's sign-in verification (`confirm you're not a bot`). To authenticate on Render using your own YouTube session, export your browser's `cookies.txt` (Netscape format) and add it as a secret environment variable named **`YOUTUBE_COOKIES`** in Render's **Environment** tab, then redeploy. Alternatively, run `./start.sh` locally on your computer or upload audio files directly.

## Bulk Paste Format

Supports seconds, `MM:SS`, `MM:SS.d`, and `HH:MM:SS` with space, dash, or pipe separators:

```text
https://youtu.be/VIDEO_1 0:30 1:45
https://youtu.be/VIDEO_2 1:10-2:20
https://music.youtube.com/watch?v=VIDEO_3 | 15 | 90
```

## How Crossfade Cushion Works

When **Cushion** is checked and you select two clips with a `4.0s` crossfade:

- Clip 1 selected `0:30 → 1:45` extends its tail to `1:49` (`+4.0s` cushion).
- Clip 2 selected `0:15 → 1:20` extends its lead to `0:11` (`-4.0s` cushion).
- Only `1:45–1:49` and `0:11–0:15` overlap during the blend, leaving both selected ranges at 100% volume.

## Keyboard Shortcuts

| Key | Action |
| --- | --- |
| `Space` | Play or pause mix |
| `←` / `→` | Skip back / forward 2 seconds |
| `⌘ + Enter` | Fetch entered YouTube links |
| `Esc` | Close transition popover or modal |

## Project Structure

```text
.
├── audio_engine.py   # yt-dlp fetching, SSL/403 fallback, waveform peaks, PCM crossfade mixer
├── server.py         # Multi-threaded HTTP server with Range streaming and async job queue
├── start.sh          # One-command venv setup and launcher
├── requirements.txt  # yt-dlp, certifi
└── static/
    ├── index.html    # Main editor UI
    ├── styles.css    # Warm beige daylight studio theme
    ├── app.js        # Timeline, waveform trimmer, Web Audio crossfade engine
    ├── guide.html    # Animated "How to use" page
    ├── guide.css     # Guide styles
    └── guide.js      # Interactive crossfade preview and scroll reveals
```

Cached tracks and exported files are stored locally under `data/` (git-ignored).

## License

For personal/local use. Make sure you have the rights to download and edit any audio you import.
