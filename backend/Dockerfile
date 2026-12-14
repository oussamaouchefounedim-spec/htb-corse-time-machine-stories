# Backend API (FastAPI). Build context = repo root (the seed job also needs data/ and config/).
FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HTB_DB=/app/var/htb.sqlite \
    HTB_TRANSITS_DB=/app/var/transits.sqlite
WORKDIR /app/backend
COPY backend/requirements.txt ./requirements.txt
RUN pip install --no-cache-dir -r requirements.txt \
    && useradd --system --uid 10001 --home /app htb \
    && mkdir -p /app/var && chown htb /app/var
COPY backend/ ./
COPY data/ /app/data/
COPY config/ /app/config/

# Runs without root: it can only write to /app/var (the databases volume).
USER htb
EXPOSE 8000
HEALTHCHECK --interval=10s --timeout=5s --start-period=10s --retries=5 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://localhost:8000/api/health')"
CMD ["python", "-m", "uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
