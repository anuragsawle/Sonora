"""Audio processing, waveform analysis, YouTube fetching, and crossfade mixing engine."""

from __future__ import annotations

import array
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
import wave
from pathlib import Path
from typing import Callable, Dict, List, Optional, Tuple
from urllib.parse import urlparse

SAMPLE_RATE = 44100
CHANNELS = 2
SAMPLE_WIDTH = 2  # 16-bit signed PCM
FRAME_BYTES = CHANNELS * SAMPLE_WIDTH  # 4 bytes per stereo frame
CHUNK_FRAMES = 65536

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
TRACKS_DIR = DATA_DIR / "tracks"
EXPORTS_DIR = DATA_DIR / "exports"
META_FILE = DATA_DIR / "tracks.json"

TRACKS_DIR.mkdir(parents=True, exist_ok=True)
EXPORTS_DIR.mkdir(parents=True, exist_ok=True)

_meta_lock = threading.Lock()


def _detect_media_binaries() -> Tuple[Optional[str], Optional[str], Dict[str, str]]:
    """Locate ffmpeg/ffprobe on PATH or inside the parent Remotion node_modules."""
    env = os.environ.copy()
    ffmpeg = shutil.which("ffmpeg")
    ffprobe = shutil.which("ffprobe")

    if not ffmpeg or not ffprobe:
        candidates = [
            BASE_DIR.parent / "node_modules" / "@remotion" / "compositor-darwin-arm64",
            BASE_DIR.parent / "node_modules" / "@remotion" / "compositor-darwin-x64",
            BASE_DIR.parent / "node_modules" / "@remotion" / "compositor-linux-x64-gnu",
            BASE_DIR.parent / "node_modules" / "@remotion" / "compositor-linux-arm64-gnu",
        ]
        for folder in candidates:
            cand_ffmpeg = folder / "ffmpeg"
            cand_ffprobe = folder / "ffprobe"
            if cand_ffmpeg.exists() and cand_ffprobe.exists():
                ffmpeg = str(cand_ffmpeg)
                ffprobe = str(cand_ffprobe)
                existing_dyld = env.get("DYLD_LIBRARY_PATH", "")
                env["DYLD_LIBRARY_PATH"] = f"{folder}:{existing_dyld}" if existing_dyld else str(folder)
                existing_ld = env.get("LD_LIBRARY_PATH", "")
                env["LD_LIBRARY_PATH"] = f"{folder}:{existing_ld}" if existing_ld else str(folder)
                break

    return ffmpeg, ffprobe, env


FFMPEG_BIN, FFPROBE_BIN, MEDIA_ENV = _detect_media_binaries()


def get_system_status() -> dict:
    """Return availability info for ffmpeg and yt-dlp."""
    ffmpeg_ok = bool(FFMPEG_BIN and Path(FFMPEG_BIN).exists())
    ffmpeg_version = None
    if ffmpeg_ok:
        try:
            proc = subprocess.run(
                [FFMPEG_BIN, "-version"],
                env=MEDIA_ENV,
                capture_output=True,
                text=True,
                timeout=5,
            )
            if proc.returncode == 0 and proc.stdout:
                ffmpeg_version = proc.stdout.splitlines()[0].strip()
        except Exception:
            ffmpeg_ok = False

    ytdlp_ok = False
    ytdlp_version = None
    try:
        import yt_dlp.version  # fast in-process check (avoids 5s cold subprocess on low-CPU containers)
        ytdlp_ok = True
        ytdlp_version = getattr(yt_dlp.version, "__version__", None) or "installed"
    except Exception:
        try:
            proc = subprocess.run(
                [sys.executable, "-m", "yt_dlp", "--version"],
                capture_output=True,
                text=True,
                timeout=15,
            )
            if proc.returncode == 0 and proc.stdout:
                ytdlp_ok = True
                ytdlp_version = proc.stdout.strip()
        except Exception:
            ytdlp_ok = False

    return {
        "ffmpeg": {
            "available": ffmpeg_ok,
            "path": FFMPEG_BIN,
            "version": ffmpeg_version,
            "bundled": bool(FFMPEG_BIN and "node_modules" in FFMPEG_BIN),
        },
        "ytdlp": {
            "available": ytdlp_ok,
            "version": ytdlp_version,
        },
        "encoders": _available_audio_encoders() if ffmpeg_ok else [],
    }


def _available_audio_encoders() -> List[str]:
    if not FFMPEG_BIN:
        return []
    try:
        proc = subprocess.run(
            [FFMPEG_BIN, "-encoders"],
            env=MEDIA_ENV,
            capture_output=True,
            text=True,
            timeout=5,
        )
        out = proc.stdout
        found = []
        for enc in ("libmp3lame", "libfdk_aac", "aac", "pcm_s16le", "libopus"):
            if re.search(rf"\b{re.escape(enc)}\b", out):
                found.append(enc)
        return found
    except Exception:
        return ["pcm_s16le"]


def is_valid_youtube_url(url: str) -> bool:
    """Validate that a string looks like a YouTube / YouTube Music URL."""
    url = (url or "").strip()
    if not url:
        return False
    try:
        parsed = urlparse(url)
    except Exception:
        return False
    if parsed.scheme not in ("http", "https"):
        return False
    host = (parsed.hostname or "").lower()
    allowed_hosts = (
        "youtube.com",
        "www.youtube.com",
        "m.youtube.com",
        "music.youtube.com",
        "youtu.be",
        "www.youtu.be",
        "youtube-nocookie.com",
        "www.youtube-nocookie.com",
    )
    return host in allowed_hosts


def parse_timestamp(value: object) -> Optional[float]:
    """Parse flexible timestamp strings (SS, MM:SS, HH:MM:SS, with optional decimals) into seconds."""
    if value is None:
        return None
    if isinstance(value, (int, float)):
        if math.isnan(value) or math.isinf(value) or value < 0:
            raise ValueError(f"Invalid timestamp: {value}")
        return round(float(value), 3)
    text = str(value).strip()
    if not text:
        return None
    if ":" in text:
        parts = text.split(":")
        if len(parts) > 3:
            raise ValueError(f"Invalid timestamp format: '{text}' (use MM:SS or HH:MM:SS)")
        try:
            nums = [float(p) for p in parts]
        except ValueError:
            raise ValueError(f"Invalid timestamp format: '{text}' (use MM:SS or HH:MM:SS)")
        if any(n < 0 or math.isnan(n) or math.isinf(n) for n in nums):
            raise ValueError(f"Invalid timestamp: '{text}'")
        if len(nums) == 2:
            return round(nums[0] * 60.0 + nums[1], 3)
        return round(nums[0] * 3600.0 + nums[1] * 60.0 + nums[2], 3)
    try:
        num = float(text)
    except ValueError:
        raise ValueError(f"Invalid timestamp format: '{text}' (use seconds or MM:SS)")
    if num < 0 or math.isnan(num) or math.isinf(num):
        raise ValueError(f"Invalid timestamp: '{text}'")
    return round(num, 3)


def extract_youtube_items(raw_text: str) -> List[dict]:
    """Extract YouTube URLs with optional inline start/end timestamps from multiline text.

    Supports formats like:
      https://youtu.be/xxxx
      https://youtu.be/xxxx 0:30 1:45
      https://youtu.be/xxxx 0:30-1:45
      https://youtu.be/xxxx | 0:30 | 1:45
    """
    items: List[dict] = []
    time_token = r"\d+(?::\d+){0,2}(?:\.\d+)?"
    range_re = re.compile(rf"^\s*({time_token})\s*(?:-|–|to)\s*({time_token})\s*$", re.IGNORECASE)
    single_time_re = re.compile(rf"^{time_token}$")

    for line in (raw_text or "").splitlines():
        line = line.strip()
        if not line:
            continue
        # Normalize pipe/comma separators into whitespace for easy parsing
        tokens = [t.strip().strip("\"'<>") for t in re.split(r"[\s,|]+", line) if t.strip()]
        # Walk tokens; whenever we hit a YouTube URL, consume up to two trailing time tokens or a range
        i = 0
        while i < len(tokens):
            tok = tokens[i]
            cand = tok
            if not cand.startswith(("http://", "https://")) and (
                "youtube.com/" in cand or "youtu.be/" in cand or "music.youtube.com/" in cand
            ):
                cand = "https://" + cand
            if is_valid_youtube_url(cand):
                start_sec: Optional[float] = None
                end_sec: Optional[float] = None
                # Look ahead for optional range or start/end tokens before next URL
                if i + 1 < len(tokens):
                    nxt = tokens[i + 1]
                    m_range = range_re.match(nxt)
                    if m_range:
                        start_sec = parse_timestamp(m_range.group(1))
                        end_sec = parse_timestamp(m_range.group(2))
                        i += 1
                    elif single_time_re.match(nxt):
                        start_sec = parse_timestamp(nxt)
                        i += 1
                        if i + 1 < len(tokens) and single_time_re.match(tokens[i + 1]):
                            end_sec = parse_timestamp(tokens[i + 1])
                            i += 1
                items.append({"url": cand, "start": start_sec, "end": end_sec})
            i += 1
    return items


def extract_youtube_urls(raw_text: str) -> List[str]:
    """Extract unique valid YouTube URLs from free-form multiline/comma text."""
    seen = set()
    urls = []
    for item in extract_youtube_items(raw_text):
        u = item["url"]
        if u not in seen:
            seen.add(u)
            urls.append(u)
    return urls


def load_tracks_index() -> List[dict]:
    with _meta_lock:
        if not META_FILE.exists():
            return []
        try:
            data = json.loads(META_FILE.read_text(encoding="utf-8"))
            if isinstance(data, list):
                # Filter out tracks whose files are missing
                valid = [t for t in data if (TRACKS_DIR / t["id"] / "audio.wav").exists()]
                return valid
        except Exception:
            return []
        return []


def save_tracks_index(tracks: List[dict]) -> None:
    with _meta_lock:
        META_FILE.write_text(json.dumps(tracks, indent=2, ensure_ascii=False), encoding="utf-8")


def register_track(track_meta: dict) -> dict:
    with _meta_lock:
        tracks = []
        if META_FILE.exists():
            try:
                loaded = json.loads(META_FILE.read_text(encoding="utf-8"))
                if isinstance(loaded, list):
                    tracks = [t for t in loaded if t.get("id") != track_meta["id"]]
            except Exception:
                tracks = []
        tracks.append(track_meta)
        META_FILE.write_text(json.dumps(tracks, indent=2, ensure_ascii=False), encoding="utf-8")
    return track_meta


def get_track(track_id: str) -> Optional[dict]:
    if not re.fullmatch(r"[a-zA-Z0-9_-]{6,64}", track_id or ""):
        return None
    for track in load_tracks_index():
        if track.get("id") == track_id:
            return track
    return None


def delete_track(track_id: str) -> bool:
    if not re.fullmatch(r"[a-zA-Z0-9_-]{6,64}", track_id or ""):
        return False
    removed = False
    with _meta_lock:
        tracks = []
        if META_FILE.exists():
            try:
                loaded = json.loads(META_FILE.read_text(encoding="utf-8"))
                if isinstance(loaded, list):
                    for t in loaded:
                        if t.get("id") == track_id:
                            removed = True
                        else:
                            tracks.append(t)
            except Exception:
                pass
        META_FILE.write_text(json.dumps(tracks, indent=2, ensure_ascii=False), encoding="utf-8")
    folder = TRACKS_DIR / track_id
    if folder.exists() and folder.is_dir():
        shutil.rmtree(folder, ignore_errors=True)
        removed = True
    return removed


def compute_waveform_peaks(wav_path: Path, num_bins: int = 1200) -> Tuple[List[float], float]:
    """Compute normalized waveform peak envelope and exact duration from a 16-bit PCM WAV."""
    with wave.open(str(wav_path), "rb") as wf:
        n_channels = wf.getnchannels()
        sample_rate = wf.getframerate()
        n_frames = wf.getnframes()
        duration = n_frames / float(sample_rate) if sample_rate > 0 else 0.0
        if n_frames == 0:
            return [0.0] * num_bins, 0.0

        frames_per_bin = max(1, n_frames // num_bins)
        peaks: List[float] = []
        # Sub-sample inside large bins so peak extraction stays fast (<150ms for 5 min tracks)
        stride_frames = max(1, frames_per_bin // 240)

        remaining_frames = n_frames
        for bin_idx in range(num_bins):
            if remaining_frames <= 0:
                peaks.append(0.0)
                continue
            read_count = frames_per_bin if bin_idx < num_bins - 1 else remaining_frames
            read_count = min(read_count, remaining_frames)
            raw = wf.readframes(read_count)
            remaining_frames -= read_count
            if not raw:
                peaks.append(0.0)
                continue
            samples = array.array("h")
            samples.frombytes(raw)
            if sys.byteorder != "little":
                samples.byteswap()
            step = max(1, stride_frames * n_channels)
            max_abs = 0
            # Sample both left and right channels when stereo
            for idx in range(0, len(samples), step):
                v = abs(samples[idx])
                if v > max_abs:
                    max_abs = v
                if n_channels > 1 and idx + 1 < len(samples):
                    v2 = abs(samples[idx + 1])
                    if v2 > max_abs:
                        max_abs = v2
            peaks.append(max_abs / 32768.0)

    # Normalize gently against track peak so quiet tracks still look crisp
    global_max = max(peaks) if peaks else 0.0
    if global_max > 0.02:
        scale = 1.0 / global_max
        peaks = [round(min(1.0, p * scale), 4) for p in peaks]
    else:
        peaks = [round(p, 4) for p in peaks]

    return peaks, round(duration, 3)


def _run_ffmpeg(args: List[str], timeout: int = 300) -> None:
    if not FFMPEG_BIN:
        raise RuntimeError("FFmpeg is not available. Please install ffmpeg or keep the workspace node_modules intact.")
    cmd = [FFMPEG_BIN, "-y", "-hide_banner", "-loglevel", "error", *args]
    proc = subprocess.run(cmd, env=MEDIA_ENV, capture_output=True, text=True, timeout=timeout)
    if proc.returncode != 0:
        err = (proc.stderr or "").strip() or f"FFmpeg exited with code {proc.returncode}"
        raise RuntimeError(err)


def prepare_track_from_file(
    source_path: Path,
    title: str,
    author: str = "",
    source_url: str = "",
    source_type: str = "upload",
    thumbnail: str = "",
    progress_cb: Optional[Callable[[str, int, str], None]] = None,
) -> dict:
    """Decode input audio into canonical WAV, preview MP3, and waveform peaks JSON."""
    track_id = f"trk_{uuid.uuid4().hex[:12]}"
    track_dir = TRACKS_DIR / track_id
    track_dir.mkdir(parents=True, exist_ok=True)
    wav_path = track_dir / "audio.wav"
    preview_path = track_dir / "preview.mp3"
    peaks_path = track_dir / "peaks.json"

    try:
        if progress_cb:
            progress_cb("converting", 70, "Decoding audio to 44.1 kHz stereo WAV…")
        _run_ffmpeg(
            [
                "-i", str(source_path),
                "-vn",
                "-acodec", "pcm_s16le",
                "-ar", str(SAMPLE_RATE),
                "-ac", str(CHANNELS),
                str(wav_path),
            ]
        )

        if progress_cb:
            progress_cb("converting", 82, "Creating fast streaming preview…")
        encoders = _available_audio_encoders()
        if "libmp3lame" in encoders:
            _run_ffmpeg(
                [
                    "-i", str(wav_path),
                    "-vn",
                    "-codec:a", "libmp3lame",
                    "-b:a", "192k",
                    "-ar", str(SAMPLE_RATE),
                    "-ac", str(CHANNELS),
                    str(preview_path),
                ]
            )
            preview_mime = "audio/mpeg"
            preview_ext = "mp3"
        else:
            shutil.copy2(wav_path, track_dir / "preview.wav")
            preview_mime = "audio/wav"
            preview_ext = "wav"

        if progress_cb:
            progress_cb("analyzing", 92, "Generating waveform envelope…")
        peaks, duration = compute_waveform_peaks(wav_path, num_bins=1200)
        if duration <= 0.05:
            raise RuntimeError("Audio file is empty or unreadable.")

        peaks_path.write_text(json.dumps(peaks), encoding="utf-8")

        meta = {
            "id": track_id,
            "title": (title or "Untitled Track").strip()[:160],
            "author": (author or "").strip()[:120],
            "duration": duration,
            "sourceUrl": source_url,
            "sourceType": source_type,
            "thumbnail": thumbnail,
            "audioUrl": f"/api/audio/{track_id}",
            "peaksUrl": f"/api/peaks/{track_id}",
            "previewExt": preview_ext,
            "previewMime": preview_mime,
            "createdAt": int(time.time()),
        }
        register_track(meta)
        return {**meta, "peaks": peaks}
    except Exception:
        shutil.rmtree(track_dir, ignore_errors=True)
        raise


def fetch_youtube_audio(
    url: str,
    progress_cb: Optional[Callable[[str, int, str], None]] = None,
) -> dict:
    """Download audio from a YouTube URL using yt-dlp and prepare it for editing."""
    if not is_valid_youtube_url(url):
        raise ValueError(f"Invalid YouTube URL: {url}")

    with tempfile.TemporaryDirectory(prefix="yt_fetch_") as tmp:
        tmp_dir = Path(tmp)
        output_tmpl = str(tmp_dir / "source.%(ext)s")

        if progress_cb:
            progress_cb("fetching", 10, "Fetching YouTube video info…")

        ytdlp_env = MEDIA_ENV.copy()
        try:
            import certifi
            ca_bundle = certifi.where()
            ytdlp_env.setdefault("SSL_CERT_FILE", ca_bundle)
            ytdlp_env.setdefault("REQUESTS_CA_BUNDLE", ca_bundle)
        except Exception:
            pass

        cookies_path: Optional[Path] = None
        env_cookies_file = (os.environ.get("YOUTUBE_COOKIES_FILE") or "").strip()
        env_cookies_raw = (os.environ.get("YOUTUBE_COOKIES") or "").strip()
        if env_cookies_file and Path(env_cookies_file).is_file():
            cookies_path = Path(env_cookies_file)
        elif env_cookies_raw:
            cookies_path = tmp_dir / "cookies.txt"
            cookies_path.write_text(env_cookies_raw + "\n", encoding="utf-8")
            try:
                os.chmod(cookies_path, 0o600)
            except Exception:
                pass

        # Attempt 1: bestaudio; Attempt 2/3 (fallback on 403 or format unavailable): web_safari/web (supports cookies) and android_vr/ios HLS
        attempts = [
            ("bestaudio/best", None),
            ("234/233/140/251/bestaudio/best", "youtube:player_client=web_safari,web,default"),
            ("234/233/140/bestaudio/best", "youtube:player_client=android_vr,web_safari,ios,default"),
        ]
        last_error = ""
        for attempt_idx, (fmt_spec, extractor_args) in enumerate(attempts):
            # Clean partial files before retry
            for leftover in list(tmp_dir.iterdir()):
                if leftover.name.startswith("source.") and not leftover.name.endswith(".info.json"):
                    try:
                        leftover.unlink()
                    except Exception:
                        pass

            cmd = [
                sys.executable,
                "-m",
                "yt_dlp",
                "--no-playlist",
                "--no-warnings",
                "--newline",
                "--write-info-json",
                "-f", fmt_spec,
                "-o", output_tmpl,
            ]
            if cookies_path:
                cmd.extend(["--cookies", str(cookies_path)])
            if shutil.which("deno"):
                cmd.extend(["--js-runtimes", "deno"])
            elif shutil.which("node"):
                cmd.extend(["--js-runtimes", "node"])
            if extractor_args:
                cmd.extend(["--extractor-args", extractor_args])
                if progress_cb:
                    progress_cb("downloading", 12, "Retrying with alternate audio stream…")
            if FFMPEG_BIN:
                cmd.extend(["--ffmpeg-location", str(Path(FFMPEG_BIN).parent)])
            cmd.append(url)

            proc = subprocess.Popen(
                cmd,
                env=ytdlp_env,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                bufsize=1,
            )

            output_lines: List[str] = []
            pct_re = re.compile(r"\[download\]\s+(\d+(?:\.\d+)?)%")
            assert proc.stdout is not None
            for line in proc.stdout:
                line = line.strip()
                if not line:
                    continue
                output_lines.append(line)
                match = pct_re.search(line)
                if match and progress_cb:
                    raw_pct = float(match.group(1))
                    mapped = 15 + int(min(100.0, raw_pct) * 0.5)  # 15%..65%
                    progress_cb("downloading", mapped, f"Downloading audio… {raw_pct:.0f}%")
                elif "Destination:" in line and progress_cb:
                    progress_cb("downloading", 15, "Starting audio stream download…")

            ret = proc.wait()
            if ret == 0:
                last_error = ""
                break

            tail = " | ".join(output_lines[-4:]) if output_lines else f"yt-dlp exited with code {ret}"
            tail = re.sub(r"ERROR:\s*", "", tail)
            last_error = tail
            # Only retry on 403 / forbidden / format stream errors, not unavailable/private videos
            retryable = any(tok in tail.lower() for tok in ("403", "forbidden", "unable to download video data", "requested format"))
            if not retryable or attempt_idx == len(attempts) - 1:
                break

        if last_error:
            if "confirm you" in last_error.lower() and "not a bot" in last_error.lower():
                raise RuntimeError(
                    "YouTube requested sign-in verification from this server IP. "
                    "Set YOUTUBE_COOKIES in your Render environment variables (using your exported Netscape cookies.txt), "
                    "or run ./start.sh locally / upload an audio file."
                )
            raise RuntimeError(f"Could not download from YouTube: {last_error}")

        # Locate downloaded audio file and metadata json
        info = {}
        audio_file = None
        for item in tmp_dir.iterdir():
            if item.name.endswith(".info.json"):
                try:
                    info = json.loads(item.read_text(encoding="utf-8"))
                except Exception:
                    info = {}
            elif item.name.startswith("source.") and not item.name.endswith((".part", ".ytdl", ".json")):
                audio_file = item

        if not audio_file or not audio_file.exists():
            raise RuntimeError("Download finished but no audio file was found.")

        title = info.get("title") or info.get("fulltitle") or "YouTube Track"
        author = info.get("artist") or info.get("channel") or info.get("uploader") or ""
        thumbnail = info.get("thumbnail") or ""
        # Prefer compact thumbnail URL if available
        thumbs = info.get("thumbnails") or []
        if thumbs and not thumbnail:
            thumbnail = thumbs[-1].get("url", "")

        return prepare_track_from_file(
            source_path=audio_file,
            title=title,
            author=author,
            source_url=info.get("webpage_url") or url,
            source_type="youtube",
            thumbnail=thumbnail,
            progress_cb=progress_cb,
        )


def _fade_gains(t: float, curve: str) -> Tuple[float, float]:
    """Return (gain_out, gain_in) for normalized progress t in [0.0, 1.0]."""
    t = max(0.0, min(1.0, t))
    if curve == "linear":
        return (1.0 - t, t)
    if curve == "exponential":
        return ((1.0 - t) ** 2, t ** 2)
    if curve == "s-curve":
        g_out = 0.5 * (1.0 + math.cos(math.pi * t))
        g_in = 0.5 * (1.0 - math.cos(math.pi * t))
        return (g_out, g_in)
    # Default: equal-power (constant perceived loudness)
    angle = t * (math.pi * 0.5)
    return (math.cos(angle), math.sin(angle))


def _clamp_int16_soft(val: float) -> int:
    """Soft-limit samples exceeding ±32767 to avoid harsh digital clipping."""
    if val > 32767.0:
        return int(32767.0 * math.tanh(val / 32767.0))
    if val < -32768.0:
        return int(32767.0 * math.tanh(val / 32767.0))
    return int(val)


def _scale_pcm_bytes(raw: bytes, gain: float) -> bytes:
    """Multiply 16-bit signed stereo PCM bytes by a constant gain."""
    if not raw or abs(gain - 1.0) < 1e-4:
        return raw
    samples = array.array("h")
    samples.frombytes(raw)
    if sys.byteorder != "little":
        samples.byteswap()
    for i in range(len(samples)):
        samples[i] = _clamp_int16_soft(samples[i] * gain)
    if sys.byteorder != "little":
        samples.byteswap()
    return samples.tobytes()


def _apply_single_fade(raw: bytes, start_frame_offset: int, total_fade_frames: int, is_fade_in: bool, volume: float, curve: str = "equal-power") -> bytes:
    """Apply a fade-in or fade-out envelope over a chunk of stereo 16-bit PCM bytes."""
    if not raw or total_fade_frames <= 0:
        return _scale_pcm_bytes(raw, volume)
    samples = array.array("h")
    samples.frombytes(raw)
    if sys.byteorder != "little":
        samples.byteswap()
    n_frames = len(samples) // CHANNELS
    denom = float(max(1, total_fade_frames - 1))
    for f in range(n_frames):
        pos = start_frame_offset + f
        t = max(0.0, min(1.0, pos / denom))
        g_out, g_in = _fade_gains(t, curve)
        g = (g_in if is_fade_in else g_out) * volume
        idx = f * 2
        samples[idx] = _clamp_int16_soft(samples[idx] * g)
        samples[idx + 1] = _clamp_int16_soft(samples[idx + 1] * g)
    if sys.byteorder != "little":
        samples.byteswap()
    return samples.tobytes()


def _mix_overlap(raw_a: bytes, raw_b: bytes, vol_a: float, vol_b: float, curve: str) -> bytes:
    """Blend tail PCM bytes of track A with head PCM bytes of track B with chosen crossfade curve."""
    samples_a = array.array("h")
    samples_b = array.array("h")
    samples_a.frombytes(raw_a)
    samples_b.frombytes(raw_b)
    if sys.byteorder != "little":
        samples_a.byteswap()
        samples_b.byteswap()

    n_frames = min(len(samples_a), len(samples_b)) // CHANNELS
    out = array.array("h", [0] * (n_frames * CHANNELS))
    if n_frames <= 0:
        return b""

    denom = float(max(1, n_frames - 1))
    for f in range(n_frames):
        t = f / denom
        g_out, g_in = _fade_gains(t, curve)
        ga = g_out * vol_a
        gb = g_in * vol_b
        idx = f * 2
        out[idx] = _clamp_int16_soft(samples_a[idx] * ga + samples_b[idx] * gb)
        out[idx + 1] = _clamp_int16_soft(samples_a[idx + 1] * ga + samples_b[idx + 1] * gb)

    if sys.byteorder != "little":
        out.byteswap()
    return out.tobytes()


def _read_frames_exact(wf: wave.Wave_read, start_frame: int, count: int) -> bytes:
    """Read exactly `count` stereo frames starting at `start_frame` (zero-padding if short)."""
    if count <= 0:
        return b""
    total = wf.getnframes()
    clamped_start = max(0, min(start_frame, total))
    wf.setpos(clamped_start)
    raw = wf.readframes(count)
    expected = count * FRAME_BYTES
    if len(raw) < expected:
        raw += b"\x00" * (expected - len(raw))
    return raw


def compute_timeline_layout(
    clips: List[dict],
    transitions: List[dict],
    cushion: bool = False,
) -> Tuple[List[dict], List[dict], float]:
    """Compute exact clamped overlap durations, optional crossfade cushions, and timeline positions.

    When cushion=True, each clip's renderStart/renderEnd is extended into surrounding source audio
    by up to the adjacent crossfade duration so the user's chosen [start, end] lyrics stay completely
    untouched at 100% volume during transitions.
    """
    resolved_clips = []
    for c in clips:
        track = get_track(c["id"])
        if not track:
            raise ValueError(f"Track not found: {c.get('id')}")
        dur = float(track["duration"])
        core_start = max(0.0, min(float(c.get("start", 0.0)), max(0.0, dur - 0.1)))
        core_end = max(core_start + 0.1, min(float(c.get("end", dur)), dur))
        volume = max(0.0, min(1.5, float(c.get("volume", 1.0))))
        fade_in = max(0.0, min(15.0, float(c.get("fadeIn", 0.0))))
        fade_out = max(0.0, min(15.0, float(c.get("fadeOut", 0.0))))
        resolved_clips.append({
            "id": track["id"],
            "title": track["title"],
            "wavPath": TRACKS_DIR / track["id"] / "audio.wav",
            "trackDuration": dur,
            "coreStart": core_start,
            "coreEnd": core_end,
            "start": core_start,
            "end": core_end,
            "length": core_end - core_start,
            "padLeft": 0.0,
            "padRight": 0.0,
            "volume": volume,
            "fadeIn": fade_in,
            "fadeOut": fade_out,
        })

    n = len(resolved_clips)
    # First pass: compute desired cushions on adjacent boundaries when cushion=True
    for i in range(n - 1):
        tr = transitions[i] if i < len(transitions) else {}
        req_dur = max(0.0, float(tr.get("duration", 0.0)))
        if cushion and req_dur >= 0.02:
            avail_right = max(0.0, resolved_clips[i]["trackDuration"] - resolved_clips[i]["coreEnd"])
            avail_left = max(0.0, resolved_clips[i + 1]["coreStart"])
            resolved_clips[i]["padRight"] = min(req_dur, avail_right)
            resolved_clips[i + 1]["padLeft"] = min(req_dur, avail_left)

    for c in resolved_clips:
        c["start"] = max(0.0, c["coreStart"] - c["padLeft"])
        c["end"] = min(c["trackDuration"], c["coreEnd"] + c["padRight"])
        c["length"] = max(0.1, c["end"] - c["start"])

    resolved_transitions = []
    prev_xf = 0.0
    cursor = 0.0

    for i in range(n):
        resolved_clips[i]["timelineStart"] = cursor
        if i < n - 1:
            tr = transitions[i] if i < len(transitions) else {}
            req_dur = max(0.0, float(tr.get("duration", 0.0)))
            curve = str(tr.get("curve", "equal-power"))
            if curve not in ("equal-power", "linear", "exponential", "s-curve"):
                curve = "equal-power"
            avail_left = max(0.0, resolved_clips[i]["length"] - prev_xf)
            avail_right = max(0.0, resolved_clips[i + 1]["length"] * 0.95)
            xf_dur = min(req_dur, avail_left, avail_right)
            if xf_dur < 0.02:
                xf_dur = 0.0
            resolved_transitions.append({
                "duration": xf_dur,
                "curve": curve,
                "padLeft": resolved_clips[i]["padRight"],
                "padRight": resolved_clips[i + 1]["padLeft"],
            })
            cursor += resolved_clips[i]["length"] - xf_dur
            prev_xf = xf_dur

    total_duration = resolved_clips[-1]["timelineStart"] + resolved_clips[-1]["length"] if resolved_clips else 0.0
    return resolved_clips, resolved_transitions, total_duration


def _safe_filename(name: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9._-]+", "_", (name or "").strip()).strip("._-")
    return cleaned[:80] if cleaned else "Merged_Mix"


def render_mix(payload: dict) -> dict:
    """Render trimmed, reordered, crossfaded audio clips into a downloadable MP3/M4A/WAV."""
    clips_in = payload.get("clips") or payload.get("tracks") or []
    transitions_in = payload.get("transitions") or []
    if not clips_in:
        raise ValueError("Add at least one song to the timeline before exporting.")

    fmt = str(payload.get("format", "mp3")).lower()
    if fmt not in ("mp3", "wav", "m4a"):
        fmt = "mp3"
    bitrate = str(payload.get("bitrate", "192k"))
    if bitrate not in ("128k", "192k", "256k", "320k"):
        bitrate = "192k"
    normalize = bool(payload.get("normalize", False))
    cushion = bool(payload.get("cushion", False))
    base_name = _safe_filename(payload.get("title", "Merged_Mix"))

    resolved_clips, resolved_transitions, total_duration = compute_timeline_layout(
        clips_in,
        transitions_in,
        cushion=cushion,
    )
    n = len(resolved_clips)

    export_id = uuid.uuid4().hex[:8]
    out_filename = f"{base_name}_{export_id}.{fmt}"
    out_path = EXPORTS_DIR / out_filename

    with tempfile.TemporaryDirectory(prefix="mix_render_") as tmp:
        mixed_wav = Path(tmp) / "mixed.wav"
        readers: List[wave.Wave_read] = []
        try:
            for c in resolved_clips:
                readers.append(wave.open(str(c["wavPath"]), "rb"))

            with wave.open(str(mixed_wav), "wb") as out_wf:
                out_wf.setnchannels(CHANNELS)
                out_wf.setsampwidth(SAMPLE_WIDTH)
                out_wf.setframerate(SAMPLE_RATE)

                for i in range(n):
                    clip = resolved_clips[i]
                    wf = readers[i]
                    total_src_frames = wf.getnframes()

                    start_frame = max(0, min(int(round(clip["start"] * SAMPLE_RATE)), total_src_frames))
                    end_frame = max(start_frame + 1, min(int(round(clip["end"] * SAMPLE_RATE)), total_src_frames))
                    clip_frames = end_frame - start_frame

                    in_xf_frames = (
                        int(round(resolved_transitions[i - 1]["duration"] * SAMPLE_RATE))
                        if i > 0 else 0
                    )
                    out_xf_frames = (
                        int(round(resolved_transitions[i]["duration"] * SAMPLE_RATE))
                        if i < n - 1 else 0
                    )
                    # Guard against rounding overflowing clip length by a sample
                    if in_xf_frames + out_xf_frames > clip_frames:
                        out_xf_frames = max(0, clip_frames - in_xf_frames)

                    body_start = start_frame + in_xf_frames
                    body_end = end_frame - out_xf_frames
                    body_frames = max(0, body_end - body_start)

                    # Optional manual fade-in/out only on non-crossfaded boundaries
                    fade_in_frames = (
                        min(body_frames, int(round(clip["fadeIn"] * SAMPLE_RATE)))
                        if in_xf_frames == 0 and clip["fadeIn"] > 0.02 else 0
                    )
                    fade_out_frames = (
                        min(max(0, body_frames - fade_in_frames), int(round(clip["fadeOut"] * SAMPLE_RATE)))
                        if out_xf_frames == 0 and clip["fadeOut"] > 0.02 else 0
                    )

                    # Write body in fast chunks
                    written_body = 0
                    wf.setpos(body_start)
                    vol = clip["volume"]
                    while written_body < body_frames:
                        take = min(CHUNK_FRAMES, body_frames - written_body)
                        raw = wf.readframes(take)
                        if len(raw) < take * FRAME_BYTES:
                            raw += b"\x00" * (take * FRAME_BYTES - len(raw))

                        chunk_start = written_body
                        chunk_end = written_body + take

                        in_fade_in = fade_in_frames > 0 and chunk_start < fade_in_frames
                        in_fade_out = fade_out_frames > 0 and chunk_end > (body_frames - fade_out_frames)

                        if not in_fade_in and not in_fade_out:
                            out_wf.writeframes(_scale_pcm_bytes(raw, vol))
                        else:
                            # Process sample-accurate fades for chunks overlapping fade-in or fade-out
                            samples = array.array("h")
                            samples.frombytes(raw)
                            if sys.byteorder != "little":
                                samples.byteswap()
                            fi_denom = float(max(1, fade_in_frames - 1))
                            fo_start = body_frames - fade_out_frames
                            fo_denom = float(max(1, fade_out_frames - 1))
                            for f in range(take):
                                bpos = chunk_start + f
                                g = vol
                                if fade_in_frames > 0 and bpos < fade_in_frames:
                                    _, gi = _fade_gains(bpos / fi_denom, "equal-power")
                                    g *= gi
                                if fade_out_frames > 0 and bpos >= fo_start:
                                    go, _ = _fade_gains((bpos - fo_start) / fo_denom, "equal-power")
                                    g *= go
                                idx = f * 2
                                samples[idx] = _clamp_int16_soft(samples[idx] * g)
                                samples[idx + 1] = _clamp_int16_soft(samples[idx + 1] * g)
                            if sys.byteorder != "little":
                                samples.byteswap()
                            out_wf.writeframes(samples.tobytes())

                        written_body += take

                    # Write crossfade overlap between clip i tail and clip i+1 head
                    if out_xf_frames > 0 and i < n - 1:
                        next_clip = resolved_clips[i + 1]
                        next_wf = readers[i + 1]
                        next_start_frame = max(
                            0,
                            min(int(round(next_clip["start"] * SAMPLE_RATE)), next_wf.getnframes()),
                        )
                        raw_a = _read_frames_exact(wf, body_end, out_xf_frames)
                        raw_b = _read_frames_exact(next_wf, next_start_frame, out_xf_frames)
                        mixed_overlap = _mix_overlap(
                            raw_a,
                            raw_b,
                            clip["volume"],
                            next_clip["volume"],
                            resolved_transitions[i]["curve"],
                        )
                        out_wf.writeframes(mixed_overlap)
        finally:
            for r in readers:
                try:
                    r.close()
                except Exception:
                    pass

        # Encode final file via FFmpeg (with optional loudness normalization)
        encoders = _available_audio_encoders()
        ff_args = ["-i", str(mixed_wav)]
        if normalize:
            ff_args.extend(["-af", "loudnorm=I=-14:TP=-1.5:LRA=11"])

        if fmt == "mp3":
            if "libmp3lame" not in encoders:
                raise RuntimeError("MP3 encoder (libmp3lame) is unavailable in FFmpeg.")
            ff_args.extend(["-codec:a", "libmp3lame", "-b:a", bitrate, "-ar", str(SAMPLE_RATE), "-ac", str(CHANNELS)])
        elif fmt == "m4a":
            aac_enc = "libfdk_aac" if "libfdk_aac" in encoders else "aac"
            ff_args.extend(["-codec:a", aac_enc, "-b:a", bitrate, "-ar", str(SAMPLE_RATE), "-ac", str(CHANNELS), "-movflags", "+faststart", "-f", "mp4"])
        else:
            if not normalize:
                shutil.copy2(mixed_wav, out_path)
                ff_args = []
            else:
                ff_args.extend(["-codec:a", "pcm_s16le", "-ar", str(SAMPLE_RATE), "-ac", str(CHANNELS)])

        if ff_args:
            ff_args.append(str(out_path))
            _run_ffmpeg(ff_args, timeout=600)

    size_bytes = out_path.stat().st_size if out_path.exists() else 0
    return {
        "filename": out_filename,
        "downloadUrl": f"/api/exports/{out_filename}",
        "format": fmt,
        "bitrate": bitrate if fmt != "wav" else "1411k PCM",
        "sizeBytes": size_bytes,
        "duration": round(total_duration, 3),
        "trackCount": n,
        "crossfadeCount": sum(1 for tr in resolved_transitions if tr["duration"] > 0),
    }
