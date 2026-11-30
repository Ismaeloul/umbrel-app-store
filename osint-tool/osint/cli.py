"""Interfaz de línea de comandos."""
from __future__ import annotations

import asyncio
from typing import Any, Optional

import typer
from rich.console import Console
from rich.panel import Panel
from rich.table import Table

from osint.core.models import ModuleResult, exposure_level
from osint.core.report import save
from osint.core.runner import run_jobs

app = typer.Typer(
    help="🔎 Herramienta OSINT modular. Úsala solo sobre objetivos que tengas permiso para investigar.",
    no_args_is_help=True,
    rich_markup_mode="rich",
    add_completion=False,
)
console = Console()

SEV_STYLE = {"high": "bold white on red", "medium": "black on yellow", "low": "black on cyan", "info": "dim"}
ReportOpt = typer.Option(True, "--report/--no-report", help="Guardar informe en ./reports")
FormatOpt = typer.Option("html,json", "--format", "-f", help="Formatos del informe: html, json")
DepthOpt = typer.Option(1, "--depth", "-D", min=0, max=2,
                        help="Pivotado automático: niveles para investigar lo descubierto (0 = desactivado)")
VerboseOpt = typer.Option(False, "--verbose", "-v", help="Mostrar también los hallazgos informativos completos")


def _fmt(value: Any, limit: int = 400) -> str:
    if value is None:
        return ""
    if isinstance(value, dict):
        text = "\n".join(f"{k}: {_fmt(v, 150)}" for k, v in value.items())
    elif isinstance(value, (list, tuple, set)):
        text = ", ".join(_fmt(v, 150) for v in value)
    else:
        text = str(value)
    return text if len(text) <= limit else text[:limit] + " …"


def _show(result: ModuleResult, verbose: bool) -> None:
    table = Table(title=f"[bold]{result.module.upper()}[/] · {result.target}  [dim]({result.duration}s)[/]",
                  title_justify="left", show_lines=True, expand=True)
    table.add_column("Sev.", no_wrap=True)
    table.add_column("Categoría", style="cyan", max_width=14)
    table.add_column("Hallazgo", ratio=2)
    table.add_column("Detalle", ratio=3, overflow="fold")
    for f in result.findings:
        value = f.value
        if result.module == "dorks" and isinstance(value, dict) and not verbose:
            value = list(value)  # solo los nombres; los enlaces están en el informe HTML
        table.add_row(f"[{SEV_STYLE[f.severity]}] {f.severity} [/]", f.category, f.title,
                      _fmt(value, 2000 if verbose else 400))
    console.print(table)
    for e in result.errors:
        console.print(f"  [dim red]⚠ {e}[/]")


def _show_card(results: list[ModuleResult]) -> None:
    from osint.core.correlate import build_card
    card = build_card([r.to_dict() for r in results])
    if not card or not card.get("headline"):
        return
    h = card["headline"]
    lines = []
    if h["name"]:
        lines.append(f"[bold]Nombre probable:[/] {h['name']}  [dim]({h['name_sources']} fuente(s))[/]")
    labels = [("names", "Nombres"), ("locations", "Ubicaciones"), ("companies", "Empresas"), ("emails", "Emails"),
              ("phones", "Teléfonos"), ("usernames", "Usernames"), ("urls", "Webs/enlaces")]
    for key, label in labels:
        items = card.get(key) or []
        if items:
            shown = ", ".join(f"{g['value']} [dim]({g['count']}{' débil' if g['weak'] else ''})[/]" for g in items[:8])
            lines.append(f"[bold]{label}:[/] {shown}")
    if card["accounts"]:
        lines.append("[bold]Cuentas:[/] " + ", ".join(
            f"{a['platform']}" + (f" [dim]({a['name']})[/]" if a.get("name") else "") for a in card["accounts"]))
    console.print(Panel("\n".join(lines), title="👤 Ficha de la persona", expand=False))


def _execute(jobs: list, title: str, report: bool, fmt: str, verbose: bool, depth: int = 0) -> None:
    from osint.core.plans import Job
    from osint.core.runner import run_investigation

    if not jobs:
        console.print("[red]No hay nada que investigar: indica al menos un objetivo.[/]")
        raise typer.Exit(1)
    jobs = [j if isinstance(j, Job) else Job(j[0], j[1], j[2] if len(j) > 2 else {}) for j in jobs]
    with console.status(f"[bold green]Investigando {len(jobs)} objetivo(s)…") as status:
        def added(new):
            status.update(f"[bold green]Pivotando: {len(new)} objetivo(s) nuevos descubiertos…")
            for j in new:
                console.print(f"[magenta]⤷ Pivotado:[/] {j.module} {j.target}  [dim]({j.origin})[/]")
        all_jobs, results = asyncio.run(run_investigation(jobs, depth=depth, on_jobs_added=added))
    results = [r for r in results if r]
    for r in results:
        _show(r, verbose)
    _show_card(results)

    score = sum(r.score for r in results)
    counts = {s: sum(1 for r in results for f in r.findings if f.severity == s) for s in SEV_STYLE}
    console.print(Panel(
        f"Exposición: [bold]{exposure_level(score)}[/] (puntuación {score})   "
        f"[red]alta {counts['high']}[/]  [yellow]media {counts['medium']}[/]  "
        f"[cyan]baja {counts['low']}[/]  [dim]info {counts['info']}[/]",
        title="Resumen", expand=False))

    if report:
        formats = tuple(x.strip().lower() for x in fmt.split(",") if x.strip())
        for p in save(results, title, formats=formats):
            console.print(f"📄 Informe guardado: [link=file:///{p.resolve()}]{p.resolve()}[/]")


@app.command()
def domain(targets: list[str] = typer.Argument(..., help="Uno o varios dominios"),
           web: bool = typer.Option(True, "--web/--no-web", help="Analizar también la web del dominio"),
           report: bool = ReportOpt, fmt: str = FormatOpt, verbose: bool = VerboseOpt):
    """DNS, SPF/DMARC, WHOIS/RDAP, subdominios, AXFR y Wayback Machine."""
    jobs = [("domain", t) for t in targets] + ([("web", t) for t in targets] if web else [])
    _execute(jobs, "dominio " + " ".join(targets), report, fmt, verbose)


@app.command()
def ip(targets: list[str] = typer.Argument(..., help="IPs o hostnames"),
       report: bool = ReportOpt, fmt: str = FormatOpt, verbose: bool = VerboseOpt):
    """Geolocalización, ASN, DNS inverso, puertos y CVEs (Shodan InternetDB)."""
    _execute([("ip", t) for t in targets], "ip " + " ".join(targets), report, fmt, verbose)


@app.command()
def username(targets: list[str] = typer.Argument(..., help="Uno o varios usernames"),
             quick: bool = typer.Option(False, "--quick", "-q", help="Solo la lista curada (~35 sitios, rápido)"),
             depth: int = DepthOpt,
             report: bool = ReportOpt, fmt: str = FormatOpt, verbose: bool = VerboseOpt):
    """Busca el username en cientos de plataformas y extrae los datos públicos de cada perfil."""
    mod = "username-quick" if quick else "username"
    _execute([(mod, t) for t in targets], "username " + " ".join(targets), report, fmt, verbose, depth)


@app.command()
def company(query: str = typer.Argument(..., help="Nombre de empresa, SIREN/SIRET, o \"Nombre Apellido\" con --person"),
            person: bool = typer.Option(False, "--person", "-p", help="Buscar a una persona como directivo"),
            report: bool = ReportOpt, fmt: str = FormatOpt, verbose: bool = VerboseOpt):
    """Registro oficial de empresas francesas (annuaire-entreprises.data.gouv.fr)."""
    mod = "company-person" if person else "company"
    _execute([(mod, query)], f"empresa {query}", report, fmt, verbose)


@app.command("update-sites")
def update_sites():
    """Descarga/actualiza la lista de plataformas de WhatsMyName."""
    from osint.core.http import make_client
    from osint.modules.username import update_wmn

    async def go():
        async with make_client() as client:
            return await update_wmn(client)

    n = asyncio.run(go())
    console.print(f"[green]✔ Lista WhatsMyName actualizada: {n} plataformas[/]")


@app.command()
def email(targets: list[str] = typer.Argument(..., help="Uno o varios emails"),
          pivot: bool = typer.Option(True, "--pivot/--no-pivot", help="Buscar también el usuario del email como username"),
          depth: int = DepthOpt,
          report: bool = ReportOpt, fmt: str = FormatOpt, verbose: bool = VerboseOpt):
    """Desde un email: nombre, cuentas, GitHub, Gravatar, filtraciones y pivotado automático."""
    jobs = [("email", t) for t in targets]
    if pivot:
        jobs += [("username", t.split("@")[0].split("+")[0]) for t in targets]
    _execute(jobs, "email " + " ".join(targets), report, fmt, verbose, depth)


@app.command()
def web(targets: list[str] = typer.Argument(..., help="URLs o dominios"),
        report: bool = ReportOpt, fmt: str = FormatOpt, verbose: bool = VerboseOpt):
    """Cabeceras de seguridad, tecnologías, TLS, robots.txt, emails y redes enlazadas."""
    _execute([("web", t) for t in targets], "web " + " ".join(targets), report, fmt, verbose)


@app.command()
def phone(targets: list[str] = typer.Argument(..., help="Números (mejor con prefijo: +34..., +33...)"),
          report: bool = ReportOpt, fmt: str = FormatOpt, verbose: bool = VerboseOpt):
    """País, operador, tipo de línea y búsquedas sugeridas."""
    _execute([("phone", t) for t in targets], "telefono", report, fmt, verbose)


@app.command()
def meta(paths: list[str] = typer.Argument(..., help="Ficheros o carpetas"),
         report: bool = ReportOpt, fmt: str = FormatOpt, verbose: bool = VerboseOpt):
    """Metadatos de imágenes (EXIF/GPS), PDFs y documentos Office."""
    _execute([("metadata", p) for p in paths], "metadatos", report, fmt, verbose)


@app.command()
def dorks(
    target: str = typer.Argument(..., help="Dominio, email, username, teléfono o \"Nombre Apellido\""),
    kind: Optional[str] = typer.Option(None, "--type", "-t",
                                       help="Forzar tipo: domain, email, username, name, phone"),
    engine: str = typer.Option("google", "--engine", "-E", help="Buscador: google, bing, ddg"),
    ghdb: bool = typer.Option(False, "--ghdb", "-g", help="Añadir dorks de la Google Hacking Database (dominios)"),
    cats: list[str] = typer.Option([], "--cat", "-c",
                                   help="Categoría GHDB (repetible, parcial: password, login, directorios...)"),
    search: Optional[str] = typer.Option(None, "--search", "-s", help="Filtrar la GHDB por palabra (wordpress, sql...)"),
    limit: int = typer.Option(15, "--limit", "-l", help="Máximo de dorks GHDB por categoría"),
    run_search: bool = typer.Option(False, "--run", "-R", help="Ejecutar las búsquedas en SearXNG y mostrar resultados"),
    report: bool = ReportOpt, fmt: str = typer.Option("html", "--format", "-f"), verbose: bool = VerboseOpt,
):
    """Genera dorks para el objetivo (enlaces para abrir a mano). Mejor verlos en el informe HTML."""
    if engine not in ("google", "bing", "ddg"):
        raise typer.BadParameter("engine debe ser google, bing o ddg")
    opts = {"kind": kind, "engine": engine, "ghdb": ghdb, "categories": cats or None,
            "keyword": search, "limit": limit, "execute": run_search}
    _execute([("dorks", target, opts)], f"dorks {target}", report, fmt, verbose)


@app.command("ghdb-cats")
def ghdb_cats():
    """Lista las categorías de la Google Hacking Database."""
    from collections import Counter

    from osint.modules.ghdb import CATEGORY_ES, DEFAULT_CATEGORIES, load_ghdb
    dorks = load_ghdb()
    if not dorks:
        console.print("GHDB no descargada todavía: ejecuta [bold]osint update-dorks[/]")
        return
    counts = Counter(d["category"] for d in dorks)
    t = Table("Categoría", "En español", "Dorks", "Por defecto", title=f"GHDB · {len(dorks)} dorks")
    for cat, n in counts.most_common():
        t.add_row(cat, CATEGORY_ES.get(cat, ""), str(n), "✔" if cat in DEFAULT_CATEGORIES else "")
    console.print(t)


@app.command("update-dorks")
def update_dorks():
    """Descarga/actualiza la Google Hacking Database de Exploit-DB."""
    from osint.core.http import make_client
    from osint.modules.ghdb import update_ghdb

    async def go():
        async with make_client() as client:
            return await update_ghdb(client)

    n = asyncio.run(go())
    console.print(f"[green]✔ GHDB actualizada: {n} dorks[/]")


@app.command()
def footprint(
    name: Optional[str] = typer.Option(None, "--name", "-n", help="Nombre y apellidos"),
    emails: list[str] = typer.Option([], "--email", "-e", help="Email (repetible)"),
    usernames: list[str] = typer.Option([], "--username", "-u", help="Username (repetible)"),
    domains: list[str] = typer.Option([], "--domain", "-d", help="Dominio (repetible)"),
    phones: list[str] = typer.Option([], "--phone", "-p", help="Teléfono (repetible)"),
    files: list[str] = typer.Option([], "--file", help="Fichero o carpeta para revisar metadatos (repetible)"),
    pivot: bool = typer.Option(True, "--pivot/--no-pivot", help="Probar el usuario de cada email como username"),
    depth: int = DepthOpt,
    run_search: bool = typer.Option(False, "--run", "-R", help="Ejecutar los dorks en SearXNG y mostrar resultados"),
    report: bool = ReportOpt, fmt: str = FormatOpt, verbose: bool = VerboseOpt,
):
    """[bold]Mide tu huella digital:[/] combina todos los módulos en un único informe."""
    from osint.core.plans import footprint_jobs
    jobs = footprint_jobs(name=name, emails=emails, usernames=usernames, domains=domains,
                          phones=phones, files=files, pivot=pivot, search=run_search)
    _execute(jobs, f"Huella digital {name or ''}".strip(), report, fmt, verbose, depth)


@app.command()
def ui(port: int = typer.Option(8765, "--port", help="Puerto local"),
       no_browser: bool = typer.Option(False, "--no-browser", help="No abrir el navegador"),
       wait: bool = typer.Option(False, "--wait", hidden=True, help="Esperar a que se libere el puerto (reinicio)"),
       host: str = typer.Option("127.0.0.1", "--host", envvar="OSINT_WEB_HOST",
                                help="Interfaz donde escuchar (0.0.0.0 solo dentro de un contenedor)")):
    """[bold]Arranca la interfaz web[/] (solo accesible desde este PC) y la abre en el navegador."""
    import os
    import socket
    import sys
    import threading
    import time
    import webbrowser

    import httpx

    from osint.core.config import CONFIG_DIR

    if sys.stdout is None:  # lanzado sin consola (pythonw / acceso directo): log a fichero
        CONFIG_DIR.mkdir(parents=True, exist_ok=True)
        sys.stdout = sys.stderr = open(CONFIG_DIR / "web.log", "a", encoding="utf-8", buffering=1)

    url = f"http://127.0.0.1:{port}/"
    if wait:  # reinicio: esperar a que el servidor anterior libere el puerto
        for _ in range(60):
            with socket.socket() as s:
                try:
                    s.bind(("127.0.0.1", port))
                    break
                except OSError:
                    time.sleep(0.5)
    else:
        try:  # ¿ya está arrancada? -> solo abrir el navegador
            if httpx.get(url + "api/ping", timeout=1).json().get("app") == "osint-tool":
                console.print(f"La interfaz ya está en marcha: {url}")
                webbrowser.open(url)
                return
        except Exception:
            pass

    os.environ["OSINT_WEB_PORT"] = str(port)
    import uvicorn

    from osint.web import server as web_server

    console.print(f"[green]🔎 Interfaz web en {url}[/]  (Ctrl+C para apagar)")
    if not no_browser:
        threading.Timer(1.5, webbrowser.open, [url]).start()
    if host != "127.0.0.1" and not web_server.PEERS.restricted and web_server.ALLOWED_HOSTS is None:
        console.print("[yellow]⚠ Escuchando fuera de 127.0.0.1 sin OSINT_TRUSTED_PEERS: cualquiera de la red "
                      "podría entrar. Úsalo solo detrás de una pasarela con login (Umbrel).[/]")
    web_server.SERVER = uvicorn.Server(uvicorn.Config(web_server.app, host=host, port=port, log_level="warning",
                                                      proxy_headers=False))
    web_server.SERVER.run()
    console.print("Servidor apagado.")


@app.command()
def shortcut():
    """Crea un acceso directo «OSINT Tool» en el escritorio que arranca la interfaz web."""
    import subprocess
    import sys
    from pathlib import Path

    from PIL import Image, ImageDraw

    from osint.core.config import CONFIG_DIR

    if sys.platform != "win32":
        console.print("[yellow]Solo disponible en Windows. Usa `osint ui`.[/]")
        raise typer.Exit(1)
    pythonw = Path(sys.executable).with_name("pythonw.exe")
    project = Path(__file__).resolve().parent.parent

    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    icon = CONFIG_DIR / "osint.ico"
    img = Image.new("RGBA", (256, 256), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle((0, 0, 255, 255), radius=56, fill=(13, 17, 23, 255))
    d.ellipse((50, 50, 166, 166), outline=(63, 185, 80, 255), width=24)
    d.line((150, 150, 205, 205), fill=(63, 185, 80, 255), width=30)
    d.ellipse((92, 92, 124, 124), fill=(88, 166, 255, 255))
    img.save(icon, sizes=[(16, 16), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])

    ps = f"""
$desktop = [Environment]::GetFolderPath('Desktop')
$lnk = Join-Path $desktop 'OSINT Tool.lnk'
$s = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
$s.TargetPath = '{pythonw}'
$s.Arguments = '-m osint ui'
$s.WorkingDirectory = '{project}'
$s.IconLocation = '{icon}'
$s.Description = 'Herramienta OSINT - interfaz web'
$s.Save()
Write-Output $lnk
"""
    out = subprocess.run(["powershell", "-NoProfile", "-Command", ps], capture_output=True, text=True)
    if out.returncode != 0:
        console.print(f"[red]No se pudo crear el acceso directo:[/] {out.stderr.strip()}")
        raise typer.Exit(1)
    console.print(f"[green]✔ Acceso directo creado:[/] {out.stdout.strip()}\n"
                  "Doble clic para abrir la interfaz. Se apaga desde Ajustes → «Apagar servidor».")


searx_app = typer.Typer(help="Búsqueda automática con SearXNG (Docker local).", no_args_is_help=True)
app.add_typer(searx_app, name="searx")


@searx_app.command("setup")
def searx_setup():
    """Instala (la primera vez) y arranca SearXNG en Docker, solo accesible desde este PC."""
    from osint.core import search as s
    with console.status("Arrancando SearXNG (la primera vez descarga la imagen)…"):
        try:
            s.setup()
        except RuntimeError as exc:
            console.print(f"[red]{exc}[/]")
            raise typer.Exit(1)
    console.print(f"[green]✔ SearXNG en marcha en {s.searx_url()}[/] (tarda unos segundos en responder)")


@searx_app.command("stop")
def searx_stop():
    """Para el contenedor de SearXNG."""
    from osint.core import search as s
    s.stop()
    console.print("SearXNG parado.")


@searx_app.command("status")
def searx_status():
    """Estado de Docker y SearXNG."""
    from osint.core import search as s
    console.print(s.status())


config_app = typer.Typer(help="API keys opcionales (Shodan, VirusTotal, HIBP...).", invoke_without_command=True)
app.add_typer(config_app, name="config")


@config_app.callback()
def config_show(ctx: typer.Context):
    """Muestra los servicios opcionales y qué keys están configuradas."""
    if ctx.invoked_subcommand:
        return
    from osint.core.config import CONFIG_FILE, get_key, key_source, mask
    from osint.integrations import SERVICES
    t = Table("Servicio", "Nombre", "Estado", "Qué aporta", "Gratis", "Registro",
              title="API keys opcionales: sin ellas todo funciona igual", show_lines=True)
    for s in SERVICES:
        key = get_key(s.name)
        state = f"[green]✔ {mask(key)}[/] ({key_source(s.name)})" if key else "[dim]sin key[/]"
        t.add_row(s.title, s.name, state, s.adds, s.free, s.signup)
    console.print(t)
    console.print(f"Añadir: [bold]osint config set <nombre>[/] (te la pide sin mostrarla) · "
                  f"o variable de entorno OSINT_<NOMBRE>\nFichero: {CONFIG_FILE}")


@config_app.command("set")
def config_set(service: str = typer.Argument(..., help="Nombre del servicio (ver `osint config`)")):
    """Guarda una API key (se pide de forma oculta para que no quede en el historial)."""
    from osint.core.config import CONFIG_FILE, set_key
    from osint.integrations import SERVICES
    names = [s.name for s in SERVICES]
    if service not in names:
        raise typer.BadParameter(f"Servicios válidos: {', '.join(names)}")
    value = typer.prompt(f"API key de {service}", hide_input=True)
    set_key(service, value)
    console.print(f"[green]✔ Key de {service} guardada en {CONFIG_FILE}[/]")


@config_app.command("unset")
def config_unset(service: str = typer.Argument(...)):
    """Elimina una API key guardada."""
    from osint.core.config import unset_key
    console.print("[green]✔ Eliminada[/]" if unset_key(service) else "[yellow]No había key guardada[/]")


@app.command("sites")
def list_sites():
    """Lista las plataformas que comprueba el módulo de usernames."""
    from collections import Counter

    from osint.modules.username import load_sites, load_wmn
    data = load_sites()
    t = Table("Plataforma", "Categoría", "Método", title="Lista curada")
    for s in data["sites"]:
        t.add_row(s["name"], s["category"], s.get("check", "status"))
    console.print(t)
    wmn = load_wmn()
    if wmn:
        cats = Counter(s.get("cat", "?") for s in wmn)
        console.print(f"WhatsMyName: {len(wmn)} plataformas · " + ", ".join(f"{c} {n}" for c, n in cats.most_common()))
    else:
        console.print("WhatsMyName: no descargada todavía (ejecuta [bold]osint update-sites[/])")
    console.print(f"Comprobación manual ({len(data['manual'])}): " + ", ".join(m["name"] for m in data["manual"]))


if __name__ == "__main__":
    app()
