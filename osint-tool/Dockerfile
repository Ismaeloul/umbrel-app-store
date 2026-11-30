# osint-tool para Umbrel.
#
# Etapa «test»: instala, pasa los tests (si fallan, no hay imagen), descarga las listas
# públicas (WhatsMyName y GHDB) para que la app venga completa y construye las wheels.
# Etapa final: solo las wheels instaladas, sin compiladores ni tests. Corre como 1000:1000.
FROM python:3.13-slim-bookworm AS test
WORKDIR /src
ENV PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1 PYTHONDONTWRITEBYTECODE=1

COPY pyproject.toml README.md ./
COPY osint/ ./osint/
COPY tests/ ./tests/
RUN pip install ".[dev]" && python -m pytest -q -p no:cacheprovider

# Listas públicas incluidas en la imagen (se pueden actualizar luego desde Ajustes)
RUN OSINT_HOME=/tmp/seed osint update-sites \
    && OSINT_HOME=/tmp/seed osint update-dorks \
    && cp /tmp/seed/cache/wmn-data.json /tmp/seed/cache/ghdb.json osint/data/ \
    && pip wheel --wheel-dir /wheels .

FROM python:3.13-slim-bookworm AS runtime
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 \
    OSINT_HOME=/data \
    OSINT_CONTAINER=1 \
    OSINT_WEB_HOST=0.0.0.0 \
    OSINT_WEB_PORT=8765 \
    TZ=Europe/Madrid

RUN apt-get update \
    && apt-get install -y --no-install-recommends util-linux \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -o 1000 -g 1000 /data
COPY --from=test /wheels /wheels
RUN pip install --no-index --find-links /wheels osint-tool && rm -rf /wheels
COPY --chmod=0755 docker/entrypoint.sh /usr/local/bin/osint-entrypoint

EXPOSE 8765
ENTRYPOINT ["/usr/local/bin/osint-entrypoint"]
CMD ["osint", "ui", "--no-browser", "--port", "8765"]
