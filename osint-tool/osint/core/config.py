"""API keys opcionales.

Orden de búsqueda: variable de entorno OSINT_<SERVICIO> (p. ej. OSINT_SHODAN) y después el
fichero ~/.osint-tool/config.toml (fuera del repositorio, para que nunca acabe en un commit).
"""
from __future__ import annotations

import os
import tomllib
from pathlib import Path

# OSINT_HOME permite mover todos los datos (en el contenedor de Umbrel: /data)
CONFIG_DIR = Path(os.environ.get("OSINT_HOME") or Path.home() / ".osint-tool")
CONFIG_FILE = CONFIG_DIR / "config.toml"
PACKAGE_DATA = Path(__file__).resolve().parent.parent / "data"


def cache_path(name: str) -> Path:
    """Dónde se guarda una lista descargable (WhatsMyName, GHDB) al actualizarla: siempre escribible."""
    return CONFIG_DIR / "cache" / name


def data_path(name: str) -> Path:
    """La copia actualizada por el usuario si existe; si no, la que viene con la aplicación."""
    cached = cache_path(name)
    return cached if cached.exists() else PACKAGE_DATA / name


def in_container() -> bool:
    return os.environ.get("OSINT_CONTAINER") == "1"


def _read_file() -> dict[str, str]:
    if not CONFIG_FILE.exists():
        return {}
    data = tomllib.loads(CONFIG_FILE.read_text(encoding="utf-8"))
    return {k: str(v) for k, v in data.get("keys", {}).items() if v}


def get_key(service: str) -> str | None:
    return os.environ.get(f"OSINT_{service.upper()}") or _read_file().get(service) or None


def key_source(service: str) -> str | None:
    if os.environ.get(f"OSINT_{service.upper()}"):
        return "variable de entorno"
    if service in _read_file():
        return "config.toml"
    return None


def _write(keys: dict[str, str]) -> None:
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    lines = ["# API keys de osint-tool (no compartir)", "[keys]"]
    for k, v in sorted(keys.items()):
        escaped = v.replace("\\", "\\\\").replace('"', '\\"')
        lines.append(f'{k} = "{escaped}"')
    CONFIG_FILE.write_text("\n".join(lines) + "\n", encoding="utf-8")


def set_key(service: str, value: str) -> None:
    keys = _read_file()
    keys[service] = value.strip()
    _write(keys)


def unset_key(service: str) -> bool:
    keys = _read_file()
    if service not in keys:
        return False
    del keys[service]
    _write(keys)
    return True


def mask(value: str) -> str:
    return value[:4] + "…" + value[-2:] if len(value) > 8 else "****"
