FROM python:3.12-slim
WORKDIR /app
COPY pyproject.toml README.md LICENSE ./
COPY server/ ./server/
RUN pip install --no-cache-dir '.[production]' \
    && mkdir -p /data \
    && chown -R 10001:10001 /data \
    && chmod 700 /data
USER 10001:10001
ENV MCB_DATABASE=/data/minicodebridge.sqlite3 \
    PYTHONUNBUFFERED=1
EXPOSE 8000
CMD ["gunicorn", "--bind", "0.0.0.0:8000", "--workers", "1", "--threads", "32", "--timeout", "120", "minicodebridge:create_app()"]
