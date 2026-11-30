"""Cliente HTTP compartido (asíncrono) con User-Agent genérico y límites de conexión."""
from __future__ import annotations

from typing import Any

import httpx

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)


def make_client(timeout: float = 20.0) -> httpx.AsyncClient:
    return httpx.AsyncClient(
        headers={
            "User-Agent": USER_AGENT,
            "Accept-Language": "es-ES,es;q=0.9,en;q=0.8",
        },
        timeout=timeout,
        follow_redirects=True,
        limits=httpx.Limits(max_connections=30, max_keepalive_connections=10),
    )


async def get_json(client: httpx.AsyncClient, url: str, **kwargs: Any) -> Any:
    """GET que devuelve JSON o lanza excepción si el estado no es 2xx."""
    r = await client.get(url, **kwargs)
    r.raise_for_status()
    return r.json()
