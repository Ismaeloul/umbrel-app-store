"""Generación de informes JSON y HTML."""
from __future__ import annotations

import json
import re
from datetime import datetime
from pathlib import Path
from typing import Any

from jinja2 import Environment, FileSystemLoader, select_autoescape

from osint import __version__
from osint.core.models import SEVERITY_WEIGHT, ModuleResult, exposure_level

TEMPLATES = Path(__file__).resolve().parent.parent / "templates"


def _slug(text: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]+", "_", text).strip("_")[:60] or "informe"


def _as_dict(r: ModuleResult | dict) -> dict:
    if isinstance(r, ModuleResult):
        return r.to_dict()
    d = dict(r)
    d.setdefault("score", sum(SEVERITY_WEIGHT[f["severity"]] for f in d.get("findings", [])))
    return d


def build_payload(results: list[ModuleResult | dict], title: str, generated: str | None = None) -> dict:
    dicts = [_as_dict(r) for r in results]
    score = sum(d["score"] for d in dicts)
    counts = {s: 0 for s in ("high", "medium", "low", "info")}
    for d in dicts:
        for f in d.get("findings", []):
            counts[f["severity"]] += 1
    from osint.core.correlate import build_card

    return {
        "title": title,
        "generated": generated or datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "version": __version__,
        "score": score,
        "level": exposure_level(score),
        "counts": counts,
        "card": build_card(dicts),
        "results": dicts,
    }


def render_html(payload: dict[str, Any]) -> str:
    env = Environment(loader=FileSystemLoader(TEMPLATES), autoescape=select_autoescape(["html", "j2"]))
    return env.get_template("report.html.j2").render(**payload)


def render_json(payload: dict[str, Any]) -> str:
    return json.dumps(payload, ensure_ascii=False, indent=2, default=str)


def save(results: list[ModuleResult], title: str, outdir: str | Path = "reports",
         formats: tuple[str, ...] = ("html", "json")) -> list[Path]:
    outdir = Path(outdir)
    outdir.mkdir(parents=True, exist_ok=True)
    stem = f"{datetime.now():%Y%m%d-%H%M%S}_{_slug(title)}"
    payload = build_payload(results, title)
    written = []
    if "json" in formats:
        p = outdir / f"{stem}.json"
        p.write_text(render_json(payload), encoding="utf-8")
        written.append(p)
    if "html" in formats:
        p = outdir / f"{stem}.html"
        p.write_text(render_html(payload), encoding="utf-8")
        written.append(p)
    return written
