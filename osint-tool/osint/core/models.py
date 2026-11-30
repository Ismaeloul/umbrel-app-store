"""Modelos de datos comunes a todos los módulos.

Todos los módulos devuelven un ModuleResult con una lista de Findings, así la CLI,
los informes y (más adelante) la interfaz web los tratan igual.
"""
from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Any

SEVERITIES = ("info", "low", "medium", "high")
SEVERITY_WEIGHT = {"info": 0, "low": 1, "medium": 3, "high": 8}


@dataclass
class Finding:
    category: str
    title: str
    value: Any = None
    source: str = ""
    severity: str = "info"
    url: str | None = None


@dataclass
class ModuleResult:
    module: str
    target: str
    findings: list[Finding] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)
    duration: float = 0.0
    # Datos estructurados para la ficha de la persona (ver core/correlate.py):
    # {"type": name|account|email|username|location|url|photo|company|bio, "value", "source", ...}
    entities: list[dict] = field(default_factory=list)

    def entity(self, type_: str, value: Any, source: str, **extra: Any) -> None:
        if value in (None, "", [], {}):
            return
        if isinstance(value, str):
            value = " ".join(value.split())[:500]
            if not value:
                return
        self.entities.append({"type": type_, "value": value, "source": source,
                              **{k: v for k, v in extra.items() if v not in (None, "")}})

    def add(
        self,
        category: str,
        title: str,
        value: Any = None,
        *,
        source: str = "",
        severity: str = "info",
        url: str | None = None,
    ) -> None:
        if severity not in SEVERITIES:
            raise ValueError(f"Severidad no válida: {severity}")
        self.findings.append(Finding(category, title, value, source, severity, url))

    def error(self, source: str, exc: Exception | str) -> None:
        if isinstance(exc, Exception):
            msg = f"{exc.__class__.__name__}: {exc}".rstrip(": ")
        else:
            msg = exc
        self.errors.append(f"{source}: {msg}")

    @property
    def score(self) -> int:
        return sum(SEVERITY_WEIGHT[f.severity] for f in self.findings)

    def to_dict(self) -> dict[str, Any]:
        d = asdict(self)
        d["score"] = self.score
        return d


def exposure_level(score: int) -> str:
    if score >= 30:
        return "ALTA"
    if score >= 10:
        return "MEDIA"
    return "BAJA"
