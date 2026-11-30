"""Integraciones con servicios que requieren API key. Todas son OPCIONALES:
si no hay key configurada, simplemente no se ejecutan.

Cada servicio define funciones `async def <tipo>(target, res, client, key)` para los tipos
de objetivo que soporta: domain, ip, email.
"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from typing import Awaitable, Callable

import httpx

from osint.core.config import get_key
from osint.core.models import ModuleResult
from osint.integrations import github, hibp, hunter, leakix, securitytrails, shodan, virustotal

Handler = Callable[[str, ModuleResult, httpx.AsyncClient, str], Awaitable[None]]


@dataclass
class Service:
    name: str
    title: str
    adds: str
    free: str
    signup: str
    handlers: dict[str, Handler] = field(default_factory=dict)


SERVICES: list[Service] = [
    Service("shodan", "Shodan", "IP: servicios, banners, versiones, SO y CVEs", "Sí (cuenta gratuita, límites bajos)",
            "https://account.shodan.io/register", {"ip": shodan.ip}),
    Service("virustotal", "VirusTotal", "Dominio/IP: reputación, detecciones de malware, subdominios",
            "Sí (4 peticiones/min, 500/día)", "https://www.virustotal.com/gui/join-us",
            {"domain": virustotal.domain, "ip": virustotal.ip}),
    Service("leakix", "LeakIX", "Dominio/IP: servicios expuestos y fugas de datos detectadas", "Sí",
            "https://leakix.net/auth/register", {"domain": leakix.domain, "ip": leakix.ip}),
    Service("hunter", "Hunter.io", "Dominio: emails públicos de empleados · Email: webs donde aparece publicado",
            "Sí (25 búsquedas/mes)", "https://hunter.io/users/sign_up",
            {"domain": hunter.domain, "email": hunter.email}),
    Service("securitytrails", "SecurityTrails", "Dominio: subdominios históricos", "Sí (50 consultas/mes)",
            "https://securitytrails.com/app/signup", {"domain": securitytrails.domain}),
    Service("hibp", "Have I Been Pwned", "Email: filtraciones con detalle y pastes", "No (desde ~4 $/mes)",
            "https://haveibeenpwned.com/API/Key", {"email": hibp.email}),
    Service("github", "GitHub (token)",
            "Dominio: menciones en código público · Más límite para commits por email y perfiles",
            "Sí (token personal sin permisos)", "https://github.com/settings/tokens",
            {"domain": github.domain}),
]


async def enrich(kind: str, target: str, res: ModuleResult, client: httpx.AsyncClient) -> None:
    """Ejecuta las integraciones con key configurada que soportan este tipo de objetivo."""
    tasks = []
    for svc in SERVICES:
        handler = svc.handlers.get(kind)
        key = get_key(svc.name) if handler else None
        if handler and key:
            tasks.append(_safe(svc, handler, target, res, client, key))
    await asyncio.gather(*tasks)


async def _safe(svc: Service, handler: Handler, target, res, client, key) -> None:
    try:
        await handler(target, res, client, key)
    except httpx.HTTPStatusError as exc:
        code = exc.response.status_code
        if code in (401, 403):
            res.error(svc.title, f"API key inválida o sin permisos (HTTP {code})")
        elif code == 429:
            res.error(svc.title, "Límite de peticiones alcanzado (HTTP 429)")
        else:
            res.error(svc.title, f"HTTP {code}")
    except Exception as exc:
        res.error(svc.title, exc)
