"""Planes de investigación: qué módulos lanzar para cada objetivo.
Compartido por la CLI y la interfaz web."""
from __future__ import annotations

import ipaddress
import re
from dataclasses import asdict, dataclass, field
from typing import Any

from osint.modules import MODULES
from osint.modules.dorks import detect as detect_dork_kind

KINDS = ("domain", "ip", "email", "username", "phone", "name", "company", "url", "file")
KIND_LABELS = {
    "domain": "Dominio", "ip": "IP / host", "email": "Email", "username": "Username",
    "phone": "Teléfono", "name": "Nombre de persona", "company": "Empresa", "url": "URL / web",
    "file": "Fichero / carpeta local",
}
DORK_OPTIONS = {"kind", "engine", "ghdb", "categories", "keyword", "limit", "execute"}


@dataclass
class Job:
    module: str
    target: str
    options: dict[str, Any] = field(default_factory=dict)
    origin: str | None = None  # por qué se añadió (pivotado automático)

    def as_tuple(self):
        return (self.module, self.target, self.options) if self.options else (self.module, self.target)

    def to_dict(self):
        return asdict(self)


def detect(target: str) -> str:
    t = target.strip()
    if re.match(r"^https?://", t, re.I):
        return "url"
    try:
        ipaddress.ip_address(t)
        return "ip"
    except ValueError:
        pass
    if re.match(r"^([A-Za-z]:\\|\\\\|/|~)", t):
        return "file"
    if re.fullmatch(r"\d{9}|\d{14}", re.sub(r"\s", "", t)):
        return "company"  # SIREN / SIRET
    return detect_dork_kind(t)  # email, phone, domain, name, username


def target_jobs(target: str, kind: str | None = None, *, web: bool = True, pivot: bool = True,
                quick: bool = False, ghdb: bool = False, engine: str = "google", search: bool = False) -> list[Job]:
    jobs = _target_jobs(target, kind, web=web, pivot=pivot, quick=quick, ghdb=ghdb, engine=engine)
    if search:  # ejecutar los dorks en SearXNG en vez de solo generar enlaces
        for j in jobs:
            if j.module == "dorks":
                j.options["execute"] = True
    return jobs


def _target_jobs(target: str, kind: str | None, *, web: bool, pivot: bool, quick: bool, ghdb: bool,
                 engine: str) -> list[Job]:
    t = target.strip()
    kind = kind or detect(t)
    user_mod = "username-quick" if quick else "username"
    if kind == "domain":
        jobs = [Job("domain", t)] + ([Job("web", t)] if web else [])
        jobs.append(Job("dorks", t, {"kind": "domain", "ghdb": ghdb, "engine": engine, "limit": 10}))
    elif kind == "ip":
        jobs = [Job("ip", t)]
    elif kind == "email":
        jobs = [Job("email", t), Job("dorks", t, {"kind": "email", "engine": engine})]
        if pivot:
            jobs.append(Job(user_mod, t.split("@")[0].split("+")[0]))
    elif kind == "username":
        jobs = [Job(user_mod, t.lstrip("@")), Job("dorks", t.lstrip("@"), {"kind": "username", "engine": engine})]
    elif kind == "phone":
        jobs = [Job("phone", t), Job("dorks", t, {"kind": "phone", "engine": engine})]
    elif kind == "name":
        jobs = [Job("dorks", t, {"kind": "name", "engine": engine}), Job("company-person", t)]
    elif kind == "company":
        jobs = [Job("company", t)]
    elif kind == "url":
        jobs = [Job("web", t)]
    elif kind == "file":
        jobs = [Job("metadata", t)]
    else:
        raise ValueError(f"Tipo desconocido: {kind}")
    return jobs


def footprint_jobs(*, name: str | None = None, emails=(), usernames=(), domains=(), phones=(), files=(),
                   pivot: bool = True, quick: bool = False, ghdb: bool | None = None,
                   engine: str = "google", search: bool = False) -> list[Job]:
    from osint.modules import ghdb as ghdb_mod

    jobs: list[Job] = []
    if name and name.strip():
        jobs += target_jobs(name, "name", engine=engine, search=search)
    users: dict[str, str] = {}  # sin distinguir mayúsculas (la mayoría de webs no lo hacen)
    for u in (u.strip().lstrip("@") for u in usernames if u.strip()):
        users.setdefault(u.lower(), u)
    for e in (e.strip() for e in emails if e.strip()):
        jobs += target_jobs(e, "email", pivot=False, engine=engine, search=search)
        local = e.split("@")[0].split("+")[0]
        if pivot:
            users.setdefault(local.lower(), local)
    for u in users.values():
        jobs += target_jobs(u, "username", quick=quick, engine=engine, search=search)
    use_ghdb = ghdb_mod.available() if ghdb is None else ghdb
    for d in (d.strip() for d in domains if d.strip()):
        domain_jobs = target_jobs(d, "domain", ghdb=use_ghdb, engine=engine, search=search)
        for j in domain_jobs:
            if j.module == "dorks":
                j.options["limit"] = 5
        jobs += domain_jobs
    for p in (p.strip() for p in phones if p.strip()):
        jobs += target_jobs(p, "phone", engine=engine, search=search)
    jobs += [Job("metadata", f) for f in files if f]
    return jobs


def validate(job: dict) -> Job:
    """Valida un job recibido desde la web."""
    module = job.get("module")
    target = str(job.get("target", "")).strip()
    if module not in MODULES:
        raise ValueError(f"Módulo desconocido: {module}")
    if not target or len(target) > 500:
        raise ValueError("Objetivo vacío o demasiado largo")
    options = job.get("options") or {}
    if module != "dorks" and options:
        raise ValueError(f"El módulo {module} no acepta opciones")
    if set(options) - DORK_OPTIONS:
        raise ValueError(f"Opciones no válidas: {set(options) - DORK_OPTIONS}")
    if "limit" in options:
        options["limit"] = max(1, min(int(options["limit"]), 200))
    return Job(module, target, options)
