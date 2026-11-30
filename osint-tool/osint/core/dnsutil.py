"""Utilidades DNS compartidas."""
from __future__ import annotations

import dns.asyncresolver
import dns.exception
import dns.name
import dns.resolver

PUBLIC_NAMESERVERS = ["1.1.1.1", "8.8.8.8", "9.9.9.9"]


def make_resolver() -> dns.asyncresolver.Resolver:
    r = dns.asyncresolver.Resolver(configure=False)
    r.nameservers = PUBLIC_NAMESERVERS
    r.timeout = 4
    r.lifetime = 8
    return r


async def resolve(name: str, rtype: str, resolver: dns.asyncresolver.Resolver) -> list[str]:
    """Devuelve los registros como texto, o lista vacía si no existen."""
    try:
        answer = await resolver.resolve(name, rtype)
        return [a.to_text() for a in answer]
    except (
        dns.resolver.NXDOMAIN,
        dns.resolver.NoAnswer,
        dns.resolver.NoNameservers,
        dns.resolver.LifetimeTimeout,
        dns.exception.Timeout,
        dns.name.EmptyLabel,
        dns.name.LabelTooLong,
    ):
        return []
