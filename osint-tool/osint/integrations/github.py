"""GitHub REST API con token personal (https://docs.github.com/rest/search).
La búsqueda de código exige autenticación; basta un token sin ningún permiso."""
from __future__ import annotations

from osint.core.models import ModuleResult

API = "https://api.github.com"


def _headers(key: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {key}", "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28"}


async def domain(target: str, res: ModuleResult, client, key: str) -> None:
    r = await client.get(f"{API}/search/code", params={"q": f'"{target}"', "per_page": 30},
                         headers=_headers(key), timeout=30)
    r.raise_for_status()
    data = r.json()
    items = {f"{i['repository']['full_name']}/{i['path']}": i["html_url"] for i in data.get("items", [])}
    if items:
        res.add("Fugas en código", f"GitHub: {data.get('total_count', len(items))} ficheros de código mencionan el dominio",
                items, severity="low", source="GitHub API",
                url=f"https://github.com/search?type=code&q=%22{target}%22")
    else:
        res.add("Fugas en código", "GitHub: ningún código público menciona el dominio", source="GitHub API")


async def email(target: str, res: ModuleResult, client, key: str) -> None:
    r = await client.get(f"{API}/search/commits", params={"q": f"author-email:{target}", "per_page": 30},
                         headers=_headers(key), timeout=30)
    r.raise_for_status()
    data = r.json()
    items = data.get("items", [])
    if not items:
        res.add("Código", "GitHub: no hay commits públicos con este email", source="GitHub API")
        return
    names = sorted({i["commit"]["author"]["name"] for i in items if i.get("commit", {}).get("author")})
    repos = sorted({i["repository"]["full_name"] for i in items if i.get("repository")})
    res.add("Código", f"GitHub: {data.get('total_count', len(items))} commits públicos firmados con este email",
            {"nombres usados": names, "repositorios": repos}, severity="medium", source="GitHub API")
