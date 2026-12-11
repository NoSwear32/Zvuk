FROM python:3.12-slim

# ffmpeg converts songs on the fly for phones on mobile data
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY zvuk ./zvuk

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    ZVUK_MUSIC_DIR=/music \
    ZVUK_DATA_DIR=/data \
    ZVUK_PORT=4747

RUN mkdir -p /data /music && chown 568:568 /data
# 568 is the "apps" user of TrueNAS SCALE; the compose file can override it.
USER 568:568
EXPOSE 4747
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD python -c "import os,urllib.request; urllib.request.urlopen('http://127.0.0.1:%s/healthz' % os.environ.get('ZVUK_PORT','4747'), timeout=4)" || exit 1

CMD ["python", "-m", "zvuk"]
