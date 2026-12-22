FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    SONORA_HOST=0.0.0.0 \
    PORT=8765

COPY --from=denoland/deno:bin /deno /usr/local/bin/deno

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY audio_engine.py server.py ./
COPY static ./static

RUN mkdir -p data/tracks data/exports

EXPOSE 8765

CMD ["sh", "-c", "HOST=0.0.0.0 SONORA_HOST=0.0.0.0 python server.py"]
