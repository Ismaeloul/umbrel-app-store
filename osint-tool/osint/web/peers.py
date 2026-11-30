"""Quién puede conectarse al panel cuando corre en un servidor (p. ej. Umbrel).

En Umbrel el panel se publica detrás de la pasarela de autenticación (app_proxy). Si el
contenedor aceptara cualquier conexión, otra app de la red de Docker podría entrar por detrás
saltándose el login. Con OSINT_TRUSTED_PEERS:

* vacío      -> sin restricción (uso en el PC, donde solo se escucha en 127.0.0.1)
* "auto"     -> loopback + puerta de enlace del contenedor + IPs de OSINT_PROXY_HOST
* lista      -> IPs o redes CIDR separadas por comas
"""
from __future__ import annotations

import ipaddress
import os
import socket
import time

PROC_ROUTE = "/proc/net/route"
AUTO_TTL = 30.0


def default_gateway(routes: str) -> str | None:
    """Puerta de enlace por defecto a partir del texto de /proc/net/route."""
    for line in routes.splitlines()[1:]:
        cols = line.split()
        if len(cols) < 4 or cols[1] != "00000000":
            continue
        try:
            if not int(cols[3], 16) & 0x2:  # RTF_GATEWAY
                continue
            raw = bytes.fromhex(cols[2])
        except ValueError:
            continue
        return ".".join(str(b) for b in reversed(raw))
    return None


class Peers:
    def __init__(self, spec: str = "", proxy_host: str = ""):
        self.spec = spec.strip()
        self.proxy_host = proxy_host.strip()
        self.restricted = bool(self.spec)
        self._fixed = None
        self._cache: tuple[float, list] | None = None
        if self.restricted and self.spec.lower() != "auto":
            self._fixed = [ipaddress.ip_network(p.strip(), strict=False) for p in self.spec.split(",") if p.strip()]

    def _auto(self) -> list:
        now = time.monotonic()
        if self._cache and now - self._cache[0] < AUTO_TTL:
            return self._cache[1]
        nets = [ipaddress.ip_network("127.0.0.0/8"), ipaddress.ip_network("::1/128")]
        try:
            with open(PROC_ROUTE, encoding="ascii") as f:
                gw = default_gateway(f.read())
            if gw:
                nets.append(ipaddress.ip_network(gw + "/32"))
        except OSError:
            pass
        if self.proxy_host:
            try:
                for info in socket.getaddrinfo(self.proxy_host, None):
                    nets.append(ipaddress.ip_network(info[4][0]))
            except OSError:
                pass
        self._cache = (now, nets)
        return nets

    def allows(self, address: str | None) -> bool:
        if not self.restricted:
            return True
        if not address:
            return False
        try:
            ip = ipaddress.ip_address(address.removeprefix("::ffff:"))
        except ValueError:
            return False
        nets = self._fixed if self._fixed is not None else self._auto()
        return any(ip in n for n in nets if n.version == ip.version)

    def describe(self) -> str:
        if not self.restricted:
            return "sin restricción"
        return ", ".join(str(n) for n in (self._fixed if self._fixed is not None else self._auto()))


def from_env() -> Peers:
    return Peers(os.environ.get("OSINT_TRUSTED_PEERS", ""), os.environ.get("OSINT_PROXY_HOST", ""))
