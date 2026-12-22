"""HTTP server for Sonora — YouTube Song Editor & Crossfade Studio."""

from __future__ import annotations

import json
import mimetypes
import os
import re
import shutil
import socket
import sys
import tempfile
import threading
import time
import urllib.parse
import uuid
from concurrent.futures import ThreadPoolExecutor
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Dict, List

import audio_engine

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"

_jobs_lock = threading.Lock()
_jobs: Dict[str, dict] = {}
_executor = ThreadPoolExecutor(max_workers=3, thread_name_prefix="yt-fetch")

ALLOWED_UPLOAD_EXTS = {
    ".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg", ".opus", ".webm", ".mp4", ".mov", ".caf",
}


def _update_job(job_id: str, **fields) -> None:
    with _jobs_lock:
        if job_id in _jobs:
            _jobs[job_id].update(fields)
            _jobs[job_id]["updatedAt"] = time.time()


def _run_fetch_job(
    job_id: str,
    url: str,
    start_sec: float | None = None,
    end_sec: float | None = None,
) -> None:
    def on_progress(status: str, progress: int, message: str) -> None:
        _update_job(job_id, status=status, progress=progress, message=message)

    try:
        track = audio_engine.fetch_youtube_audio(url, progress_cb=on_progress)
        dur = float(track["duration"])
        applied_start = max(0.0, min(start_sec, max(0.0, dur - 0.1))) if start_sec is not None else 0.0
        applied_end = max(applied_start + 0.1, min(end_sec, dur)) if end_sec is not None else dur
        if end_sec is not None and start_sec is not None and applied_end <= applied_start + 0.05:
            applied_start = 0.0
            applied_end = dur
        track["requestedStart"] = round(applied_start, 3) if start_sec is not None else None
        track["requestedEnd"] = round(applied_end, 3) if end_sec is not None else None
        _update_job(
            job_id,
            status="ready",
            progress=100,
            message="Ready to edit",
            track=track,
            title=track["title"],
            author=track["author"],
            thumbnail=track["thumbnail"],
        )
    except Exception as exc:
        _update_job(
            job_id,
            status="error",
            progress=0,
            message=str(exc),
            error=str(exc),
        )


def _list_recent_jobs() -> List[dict]:
    now = time.time()
    with _jobs_lock:
        # Keep recent jobs (last 2 hours)
        stale = [jid for jid, j in _jobs.items() if now - j.get("createdAt", now) > 7200]
        for jid in stale:
            _jobs.pop(jid, None)
        return sorted(_jobs.values(), key=lambda j: j.get("createdAt", 0), reverse=True)


def _safe_header_filename(name: str) -> str:
    return re.sub(r'[^a-zA-Z0-9._-]', "_", name)


class SongEditorHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args) -> None:
        # Quiet routine polling logs
        if self.path.startswith("/api/jobs"):
            return
        sys.stderr.write(f"[server] {self.address_string()} - {format % args}\n")

    def _send_cors_headers(self) -> None:
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Range")
        self.send_header("Access-Control-Expose-Headers", "Content-Range, Accept-Ranges, Content-Length")

    def do_OPTIONS(self) -> None:
        self.send_response(HTTPStatus.NO_CONTENT)
        self._send_cors_headers()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _send_json(self, data: dict | list, status: int = 200) -> None:
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self._send_cors_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _send_error_json(self, message: str, status: int = 400) -> None:
        self._send_json({"error": message}, status=status)

    def _read_json_body(self) -> dict:
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > 10 * 1024 * 1024:
            return {}
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def _serve_file_with_ranges(self, file_path: Path, content_type: str, download_name: str | None = None) -> None:
        if not file_path.exists() or not file_path.is_file():
            self._send_error_json("File not found", 404)
            return

        file_size = file_path.stat().st_size
        range_header = self.headers.get("Range")
        start = 0
        end = file_size - 1
        status = HTTPStatus.OK

        if range_header and file_size > 0:
            match = re.match(r"bytes=(\d*)-(\d*)", range_header.strip())
            if match:
                s_str, e_str = match.groups()
                if s_str:
                    start = int(s_str)
                    end = int(e_str) if e_str else file_size - 1
                elif e_str:
                    suffix = int(e_str)
                    start = max(0, file_size - suffix)
                    end = file_size - 1
                end = min(end, file_size - 1)
                if start > end or start >= file_size:
                    self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                    self.send_header("Content-Range", f"bytes */{file_size}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                status = HTTPStatus.PARTIAL_CONTENT

        content_length = max(0, end - start + 1) if file_size > 0 else 0
        self.send_response(status)
        self._send_cors_headers()
        self.send_header("Content-Type", content_type)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(content_length))
        if status == HTTPStatus.PARTIAL_CONTENT:
            self.send_header("Content-Range", f"bytes {start}-{end}/{file_size}")
        if download_name:
            safe_name = _safe_header_filename(download_name)
            self.send_header("Content-Disposition", f'attachment; filename="{safe_name}"')
            self.send_header("Cache-Control", "no-store")
        else:
            self.send_header("Cache-Control", "public, max-age=3600")
        self.end_headers()

        if content_length == 0:
            return
        try:
            with open(file_path, "rb") as f:
                f.seek(start)
                remaining = content_length
                while remaining > 0:
                    chunk = f.read(min(65536, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _serve_static(self, rel_path: str) -> None:
        if rel_path in ("", "/"):
            rel_path = "index.html"
        else:
            rel_path = rel_path.lstrip("/")
        candidate = (STATIC_DIR / rel_path).resolve()
        try:
            candidate.relative_to(STATIC_DIR.resolve())
        except ValueError:
            self._send_error_json("Forbidden", 403)
            return
        if not candidate.exists() or not candidate.is_file():
            self._send_error_json("Not found", 404)
            return
        ctype, _ = mimetypes.guess_type(str(candidate))
        if not ctype:
            ctype = "application/octet-stream"
        if ctype.startswith(("text/", "application/javascript", "application/json")):
            ctype = f"{ctype}; charset=utf-8"
        data = candidate.read_bytes()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/api/status":
            status = audio_engine.get_system_status()
            status["trackCount"] = len(audio_engine.load_tracks_index())
            self._send_json(status)
            return

        if path == "/api/tracks":
            tracks = audio_engine.load_tracks_index()
            self._send_json({"tracks": tracks})
            return

        if path == "/api/jobs":
            self._send_json({"jobs": _list_recent_jobs()})
            return

        m_audio = re.fullmatch(r"/api/audio/([a-zA-Z0-9_-]+)", path)
        if m_audio:
            track_id = m_audio.group(1)
            track = audio_engine.get_track(track_id)
            if not track:
                self._send_error_json("Track not found", 404)
                return
            ext = track.get("previewExt", "mp3")
            mime = track.get("previewMime", "audio/mpeg")
            audio_path = audio_engine.TRACKS_DIR / track_id / f"preview.{ext}"
            if not audio_path.exists():
                audio_path = audio_engine.TRACKS_DIR / track_id / "audio.wav"
                mime = "audio/wav"
            self._serve_file_with_ranges(audio_path, mime)
            return

        m_peaks = re.fullmatch(r"/api/peaks/([a-zA-Z0-9_-]+)", path)
        if m_peaks:
            track_id = m_peaks.group(1)
            peaks_path = audio_engine.TRACKS_DIR / track_id / "peaks.json"
            if not peaks_path.exists():
                self._send_error_json("Peaks not found", 404)
                return
            data = peaks_path.read_bytes()
            self.send_response(HTTPStatus.OK)
            self._send_cors_headers()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "public, max-age=86400")
            self.end_headers()
            self.wfile.write(data)
            return

        m_export = re.fullmatch(r"/api/exports/([a-zA-Z0-9._-]+)", path)
        if m_export:
            filename = m_export.group(1)
            export_path = (audio_engine.EXPORTS_DIR / filename).resolve()
            try:
                export_path.relative_to(audio_engine.EXPORTS_DIR.resolve())
            except ValueError:
                self._send_error_json("Forbidden", 403)
                return
            qs = urllib.parse.parse_qs(parsed.query)
            force_download = qs.get("download", ["0"])[0] in ("1", "true", "yes")
            ctype, _ = mimetypes.guess_type(str(export_path))
            if export_path.suffix.lower() == ".m4a":
                ctype = "audio/mp4"
            elif export_path.suffix.lower() == ".mp3":
                ctype = "audio/mpeg"
            self._serve_file_with_ranges(
                export_path,
                ctype or "application/octet-stream",
                download_name=filename if force_download else None,
            )
            return

        self._serve_static(path)

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/api/fetch":
            try:
                body = self._read_json_body()
            except Exception:
                self._send_error_json("Invalid JSON body", 400)
                return

            items: List[dict] = []
            try:
                raw_items = body.get("items")
                if isinstance(raw_items, list):
                    for idx, entry in enumerate(raw_items, start=1):
                        if not isinstance(entry, dict):
                            continue
                        raw_url = str(entry.get("url", "")).strip()
                        if not raw_url:
                            continue
                        if not raw_url.startswith(("http://", "https://")) and (
                            "youtube.com/" in raw_url or "youtu.be/" in raw_url or "music.youtube.com/" in raw_url
                        ):
                            raw_url = "https://" + raw_url
                        if not audio_engine.is_valid_youtube_url(raw_url):
                            self._send_error_json(f"Link #{idx} is not a valid YouTube URL: {raw_url}", 400)
                            return
                        s_sec = audio_engine.parse_timestamp(entry.get("start"))
                        e_sec = audio_engine.parse_timestamp(entry.get("end"))
                        if s_sec is not None and e_sec is not None and e_sec <= s_sec:
                            self._send_error_json(f"Link #{idx}: End time must be greater than Start time.", 400)
                            return
                        items.append({"url": raw_url, "start": s_sec, "end": e_sec})

                raw_urls = body.get("urls")
                raw_text = body.get("text", "")
                if isinstance(raw_urls, list):
                    for u in raw_urls:
                        items.extend(audio_engine.extract_youtube_items(str(u)))
                elif isinstance(raw_urls, str):
                    items.extend(audio_engine.extract_youtube_items(raw_urls))
                if raw_text:
                    items.extend(audio_engine.extract_youtube_items(str(raw_text)))
            except ValueError as exc:
                self._send_error_json(str(exc), 400)
                return

            # Validate any inline ranges extracted from raw text
            for idx, it in enumerate(items, start=1):
                if it["start"] is not None and it["end"] is not None and it["end"] <= it["start"]:
                    self._send_error_json(f"Link #{idx}: End time must be greater than Start time.", 400)
                    return

            if not items:
                self._send_error_json(
                    "No valid YouTube URLs found. Paste links like https://www.youtube.com/watch?v=... or https://youtu.be/...",
                    400,
                )
                return

            if len(items) > 25:
                self._send_error_json("Please fetch up to 25 links at a time.", 400)
                return

            created_jobs = []
            now = time.time()
            batch_id = f"bat_{uuid.uuid4().hex[:8]}"
            for order_idx, it in enumerate(items):
                job_id = f"job_{uuid.uuid4().hex[:10]}"
                s_sec = it["start"]
                e_sec = it["end"]
                range_note = ""
                if s_sec is not None or e_sec is not None:
                    s_lbl = f"{int(s_sec // 60)}:{s_sec % 60:04.1f}" if s_sec is not None else "0:00.0"
                    e_lbl = f"{int(e_sec // 60)}:{e_sec % 60:04.1f}" if e_sec is not None else "end"
                    range_note = f" ({s_lbl} → {e_lbl})"
                job = {
                    "id": job_id,
                    "batchId": batch_id,
                    "batchOrder": order_idx,
                    "url": it["url"],
                    "requestedStart": s_sec,
                    "requestedEnd": e_sec,
                    "status": "queued",
                    "progress": 2,
                    "message": f"Queued…{range_note}",
                    "title": it["url"],
                    "author": "",
                    "thumbnail": "",
                    "createdAt": now,
                    "updatedAt": now,
                    "track": None,
                    "error": None,
                }
                with _jobs_lock:
                    _jobs[job_id] = job
                _executor.submit(_run_fetch_job, job_id, it["url"], s_sec, e_sec)
                created_jobs.append(job)

            self._send_json({"jobs": created_jobs}, status=202)
            return

        if path == "/api/upload":
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                length = 0
            if length <= 0:
                self._send_error_json("Empty upload body.", 400)
                return
            if length > 250 * 1024 * 1024:
                self._send_error_json("File too large (max 250 MB).", 413)
                return

            qs = urllib.parse.parse_qs(parsed.query)
            raw_name = (qs.get("filename", ["audio.mp3"])[0] or "audio.mp3").strip()
            safe_name = os.path.basename(raw_name)
            ext = Path(safe_name).suffix.lower() or ".mp3"
            if ext not in ALLOWED_UPLOAD_EXTS:
                self._send_error_json(f"Unsupported file format '{ext}'. Supported: MP3, WAV, M4A, AAC, FLAC, OGG, WebM.", 400)
                return

            title = Path(safe_name).stem.replace("_", " ").replace("-", " ").strip() or "Uploaded Song"
            with tempfile.TemporaryDirectory(prefix="song_upload_") as tmp:
                tmp_path = Path(tmp) / f"upload{ext}"
                remaining = length
                with open(tmp_path, "wb") as f:
                    while remaining > 0:
                        chunk = self.rfile.read(min(65536, remaining))
                        if not chunk:
                            break
                        f.write(chunk)
                        remaining -= len(chunk)

                try:
                    track = audio_engine.prepare_track_from_file(
                        source_path=tmp_path,
                        title=title,
                        author="Local file",
                        source_type="upload",
                    )
                except Exception as exc:
                    self._send_error_json(f"Could not process audio file: {exc}", 500)
                    return

            self._send_json({"track": track}, status=201)
            return

        if path == "/api/export":
            try:
                body = self._read_json_body()
            except Exception:
                self._send_error_json("Invalid JSON body", 400)
                return

            try:
                result = audio_engine.render_mix(body)
            except ValueError as exc:
                self._send_error_json(str(exc), 400)
                return
            except Exception as exc:
                self._send_error_json(f"Export failed: {exc}", 500)
                return

            self._send_json(result, status=200)
            return

        if path == "/api/jobs/clear":
            with _jobs_lock:
                to_del = [jid for jid, j in _jobs.items() if j.get("status") in ("ready", "error")]
                for jid in to_del:
                    _jobs.pop(jid, None)
            self._send_json({"ok": True})
            return

        self._send_error_json("Endpoint not found", 404)

    def do_DELETE(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        m_track = re.fullmatch(r"/api/tracks/([a-zA-Z0-9_-]+)", parsed.path)
        if m_track:
            track_id = m_track.group(1)
            removed = audio_engine.delete_track(track_id)
            if not removed:
                self._send_error_json("Track not found", 404)
                return
            self._send_json({"deleted": track_id})
            return
        self._send_error_json("Endpoint not found", 404)


def _find_free_port(host: str = "127.0.0.1", preferred: int = 8765) -> int:
    for port in (preferred, *range(preferred + 1, preferred + 20)):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind((host, port))
                return port
            except OSError:
                continue
    return 0


def main() -> None:
    preferred_port = int(os.environ.get("PORT", "8765"))
    default_host = "0.0.0.0" if "PORT" in os.environ else "127.0.0.1"
    host = (os.environ.get("SONORA_HOST") or os.environ.get("HOST") or default_host).strip() or default_host
    port = preferred_port if "PORT" in os.environ else _find_free_port(host, preferred_port)
    try:
        server = ThreadingHTTPServer((host, port), SongEditorHandler)
    except OSError as exc:
        print(f"Warning: could not bind ({host}, {port}): {exc}; falling back to 0.0.0.0:{preferred_port}")
        host = "0.0.0.0"
        port = preferred_port
        server = ThreadingHTTPServer((host, port), SongEditorHandler)
    actual_port = server.server_address[1]
    sys_status = audio_engine.get_system_status()
    print(f"Sonora Song Editor running at http://{host}:{actual_port}")
    print(f"  FFmpeg: {'OK' if sys_status['ffmpeg']['available'] else 'MISSING'} ({sys_status['ffmpeg'].get('path') or 'not found'})")
    print(f"  yt-dlp: {'OK' if sys_status['ytdlp']['available'] else 'MISSING'} ({sys_status['ytdlp'].get('version') or 'not installed'})")
    sys.stdout.flush()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down...")
        server.server_close()


if __name__ == "__main__":
    main()
