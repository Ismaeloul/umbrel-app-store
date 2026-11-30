"""Empresas francesas (registro oficial) vía la API pública de annuaire-entreprises.data.gouv.fr
(https://recherche-entreprises.api.gouv.fr, gratis, sin API key, ~7 peticiones/s).

* run()        -> busca empresas por nombre, SIREN (9 cifras) o SIRET (14 cifras)
* run_person() -> busca en qué empresas aparece una persona como directivo
"""
from __future__ import annotations

import asyncio
import re
import unicodedata
from urllib.parse import quote_plus

from osint.core.http import get_json
from osint.core.models import ModuleResult

API = "https://recherche-entreprises.api.gouv.fr/search"
ESTADO = {"A": "activa", "C": "cesada", "F": "cerrada"}


def _norm(s: str | None) -> str:
    s = unicodedata.normalize("NFKD", s or "").encode("ascii", "ignore").decode()
    return re.sub(r"\s+", " ", s).strip().upper()


def _summary(c: dict) -> dict:
    siege = c.get("siege") or {}
    return {
        "nombre": c.get("nom_complet"),
        "SIREN": c.get("siren"),
        "estado": ESTADO.get(c.get("etat_administratif"), c.get("etat_administratif")),
        "creación": c.get("date_creation"),
        "cierre": c.get("date_fermeture"),
        "actividad (NAF)": c.get("activite_principale"),
        "dirección sede": siege.get("adresse"),
        "empleados (tramo)": "sin asalariados" if c.get("tranche_effectif_salarie") == "NN"
                             else c.get("tranche_effectif_salarie"),
        "ficha oficial": f"https://annuaire-entreprises.data.gouv.fr/entreprise/{c.get('siren')}",
        "Pappers": f"https://www.pappers.fr/entreprise/{c.get('siren')}",
    }


async def run(target: str, client) -> ModuleResult:
    query = target.strip()
    res = ModuleResult("company", query)
    digits = re.sub(r"\s", "", query)
    try:
        data = await get_json(client, API, params={"q": digits if digits.isdigit() else query,
                                                   "per_page": 10}, timeout=30)
    except Exception as exc:
        res.error("recherche-entreprises", exc)
        return res

    res.add("Resumen", f"{data.get('total_results', 0)} empresas coinciden (se muestran hasta 10)",
            source="recherche-entreprises")
    for c in data.get("results", []):
        info = _summary(c)
        info = {k: v for k, v in info.items() if v}
        directivos = [
            f"{d.get('prenoms') or ''} {d.get('nom') or d.get('denomination') or ''}".strip()
            + (f" ({d.get('qualite')})" if d.get("qualite") else "")
            + (f" · nac. {d.get('annee_de_naissance')}" if d.get("annee_de_naissance") else "")
            for d in c.get("dirigeants", [])
        ]
        if directivos:
            info["directivos"] = directivos
        res.add("Empresas", c.get("nom_complet") or c.get("siren"), info,
                source="recherche-entreprises", url=info.get("ficha oficial"))
    return res


async def run_person(target: str, client) -> ModuleResult:
    """target = 'Nombre Apellido(s)'. El primer término se usa como nombre, el resto como apellido."""
    full = target.strip()
    res = ModuleResult("company-person", full)
    parts = full.split()
    if len(parts) < 2:
        res.error("validación", "Indica nombre y apellido(s), por ejemplo \"Jean Dupont\"")
        return res
    first, rest = parts[0], parts[1:]
    # Con varios apellidos (habitual en España) el registro francés suele guardar solo el primero
    surnames = list(dict.fromkeys([" ".join(rest), rest[0]] + ([" ".join(rest[:2])] if len(rest) > 2 else [])))

    results: dict[str, dict] = {}
    total = 0
    try:
        for last in surnames:
            for page in (1, 2):  # hasta 50 empresas por variante
                data = await get_json(client, API, params={
                    "nom_personne": last, "prenoms_personne": first,
                    "type_personne": "dirigeant", "per_page": 25, "page": page,
                }, timeout=30)
                total += data.get("total_results", 0)
                for c in data.get("results", []):
                    results.setdefault(c.get("siren"), c)
                if page >= data.get("total_pages", 1):
                    break
            await asyncio.sleep(0.2)  # límite de la API: ~7 peticiones/s
    except Exception as exc:
        res.error("recherche-entreprises", exc)
        return res
    if len(surnames) > 1:
        res.add("Resumen", "Variantes de apellido buscadas", surnames, source="recherche-entreprises")

    n_first = _norm(first)
    n_lasts = {_norm(s) for s in surnames}
    matches = 0
    for c in results.values():
        mine = [d for d in c.get("dirigeants", [])
                if _norm(d.get("nom")) in n_lasts and n_first in _norm(d.get("prenoms")).split()]
        if not mine:
            continue
        matches += 1
        info = {k: v for k, v in _summary(c).items() if v}
        info["como directivo"] = [
            {k: v for k, v in {"nombre": f"{d.get('prenoms')} {d.get('nom')}",
                               "cargo": d.get("qualite"),
                               "nacimiento": d.get("date_de_naissance") or d.get("annee_de_naissance")}.items() if v}
            for d in mine
        ]
        res.add("Directivo en empresas", c.get("nom_complet") or c.get("siren"), info,
                severity="medium", source="recherche-entreprises", url=info.get("ficha oficial"))
        res.entity("company", c.get("nom_complet"), "registro de empresas (FR)", url=info.get("ficha oficial"),
                   weak=True)

    if matches:
        # Agrupar por fecha de nacimiento para separar homónimos
        people: dict[str, list[str]] = {}
        for f in res.findings:
            if f.category != "Directivo en empresas":
                continue
            for d in f.value.get("como directivo", []):
                people.setdefault(str(d.get("nacimiento", "fecha desconocida")), []).append(f.title)
        if len(people) > 1:
            # Varias personas con el mismo nombre: no inflar la puntuación con homónimos
            for f in res.findings:
                if f.category == "Directivo en empresas":
                    f.severity = "info"
            res.add("Resumen", f"Posibles homónimos: {len(people)} personas distintas según su fecha de nacimiento "
                    "(identifica cuál eres tú)",
                    {k: sorted(set(v)) for k, v in sorted(people.items())}, severity="medium", source="análisis")
        res.add("Resumen",
                f"Aparece como directivo en {matches} empresa(s) del registro francés "
                f"(nombre, mes/año de nacimiento y empresas son públicos)",
                source="recherche-entreprises")
    else:
        res.add("Resumen", "No aparece como directivo en el registro de empresas francés",
                f"{total} resultados para el apellido, ninguno con ese nombre exacto" if total else None,
                source="recherche-entreprises")
    q = quote_plus(full)
    res.add("Comprobación manual", "Otros registros (revisar a mano)", {
        "Pappers (directivos)": f"https://www.pappers.fr/recherche-dirigeants?q={q}",
        "Societe.com": f"https://www.societe.com/cgi-bin/search?champs={q}",
        "OpenCorporates (internacional)": f"https://opencorporates.com/officers?q={q}",
        "Librebor (España, BORME)": f"https://librebor.me/buscar/?q={q}",
        "Offshore Leaks (ICIJ)": f"https://offshoreleaks.icij.org/search?q={q}",
    }, source="enlaces")
    return res
