"""Extrae metadatos de ficheros locales (imágenes EXIF/GPS, PDF, Office).
Acepta un fichero o una carpeta (la recorre). Ideal para revisar fotos/documentos antes de publicarlos."""
from __future__ import annotations

import asyncio
import re
import zipfile
from pathlib import Path

from PIL import ExifTags, Image
from pypdf import PdfReader

from osint.core.models import ModuleResult

IMAGE_EXT = {".jpg", ".jpeg", ".tif", ".tiff", ".png", ".webp"}
OFFICE_EXT = {".docx", ".xlsx", ".pptx", ".odt", ".ods", ".odp"}
MAX_FILES = 500


async def run(target: str, client=None) -> ModuleResult:
    return await asyncio.to_thread(_run_sync, target)


def _run_sync(target: str) -> ModuleResult:
    path = Path(target.strip().strip('"')).expanduser()
    res = ModuleResult("metadata", str(path))
    if not path.exists():
        res.error("fichero", "No existe")
        return res

    files = [path] if path.is_file() else [
        p for p in sorted(path.rglob("*")) if p.suffix.lower() in IMAGE_EXT | OFFICE_EXT | {".pdf"}
    ][:MAX_FILES]
    for f in files:
        try:
            ext = f.suffix.lower()
            if ext in IMAGE_EXT:
                _image(f, res)
            elif ext == ".pdf":
                _pdf(f, res)
            elif ext in OFFICE_EXT:
                _office(f, res)
            elif path.is_file():
                res.error(f.name, "Tipo de fichero no soportado")
        except Exception as exc:
            res.error(f.name, exc)
    if path.is_dir():
        res.add("Resumen", f"{len(files)} ficheros analizados", source="metadata")
    return res


def _to_degrees(values, ref) -> float:
    d, m, s = (float(v) for v in values)
    deg = d + m / 60 + s / 3600
    return round(-deg if ref in ("S", "W") else deg, 6)


def _image(f: Path, res: ModuleResult) -> None:
    with Image.open(f) as img:
        exif = img.getexif()
        if not exif:
            res.add(f.name, "Sin metadatos EXIF", source="EXIF")
            return
        tags = {ExifTags.TAGS.get(k, str(k)): v for k, v in exif.items()}
        tags.update({ExifTags.TAGS.get(k, str(k)): v for k, v in exif.get_ifd(0x8769).items()})
        gps = {ExifTags.GPSTAGS.get(k, str(k)): v for k, v in exif.get_ifd(0x8825).items()}

    interesting = {k: str(tags[k])[:200] for k in (
        "Make", "Model", "Software", "DateTime", "DateTimeOriginal", "Artist", "Copyright",
        "HostComputer", "LensModel", "BodySerialNumber", "CameraOwnerName", "ImageDescription",
    ) if k in tags and str(tags[k]).strip()}
    if interesting:
        sev = "medium" if any(k in interesting for k in ("Artist", "CameraOwnerName", "BodySerialNumber")) else "low"
        res.add(f.name, "Metadatos EXIF", interesting, severity=sev, source="EXIF")

    if "GPSLatitude" in gps and "GPSLongitude" in gps:
        lat = _to_degrees(gps["GPSLatitude"], gps.get("GPSLatitudeRef", "N"))
        lon = _to_degrees(gps["GPSLongitude"], gps.get("GPSLongitudeRef", "E"))
        maps = f"https://www.google.com/maps?q={lat},{lon}"
        res.add(f.name, "¡La imagen contiene coordenadas GPS!", {"lat": lat, "lon": lon, "mapa": maps},
                severity="high", source="EXIF", url=maps)


def _pdf(f: Path, res: ModuleResult) -> None:
    meta = PdfReader(f).metadata or {}
    data = {k.lstrip("/"): str(v)[:200] for k, v in meta.items() if str(v).strip()}
    if not data:
        res.add(f.name, "PDF sin metadatos", source="PDF")
        return
    sev = "medium" if data.get("Author") else "low"
    res.add(f.name, "Metadatos PDF", data, severity=sev, source="PDF")


def _office(f: Path, res: ModuleResult) -> None:
    data = {}
    with zipfile.ZipFile(f) as z:
        for name in ("docProps/core.xml", "docProps/app.xml", "meta.xml"):
            if name in z.namelist():
                xml = z.read(name).decode("utf-8", "ignore")
                for tag, value in re.findall(r"<(?:\w+:)?(\w+)[^>/]*>([^<]{1,200})</", xml):
                    if tag in ("creator", "lastModifiedBy", "created", "modified", "Application",
                               "Company", "Manager", "title", "subject", "initial-creator",
                               "creation-date", "date", "generator", "AppVersion", "Template"):
                        data[tag] = value.strip()
    if not data:
        res.add(f.name, "Documento sin metadatos", source="Office")
        return
    sev = "medium" if any(k in data for k in ("creator", "lastModifiedBy", "initial-creator", "Company")) else "low"
    res.add(f.name, "Metadatos del documento", data, severity=sev, source="Office")
