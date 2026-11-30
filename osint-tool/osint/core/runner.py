"""Ejecuta módulos en paralelo compartiendo un único cliente HTTP, con pivotado automático."""
from __future__ import annotations

import asyncio
import sys
import time
from typing import Any, Callable

from osint.core.http import make_client
from osint.core.models import ModuleResult
from osint.modules import MODULES

if sys.platform == "win32":
    # El bucle Proactor de Windows lanza "WinError 10022" al cerrar muchas conexiones
    asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())

# Un job es (modulo, objetivo) o (modulo, objetivo, {opciones})
Job = tuple[str, str] | tuple[str, str, dict[str, Any]]


async def run_module(name: str, target: str, client, options: dict[str, Any] | None = None) -> ModuleResult:
    start = time.perf_counter()
    try:
        result = await MODULES[name](target, client, **(options or {}))
    except Exception as exc:  # un módulo roto no debe tumbar el resto
        result = ModuleResult(name, target)
        result.error("módulo", exc)
    result.duration = round(time.perf_counter() - start, 2)
    return result


async def run_jobs(jobs: list[Job]) -> list[ModuleResult]:
    async with make_client() as client:
        return list(await asyncio.gather(*(run_module(*job[:2], client, *job[2:]) for job in jobs)))


async def run_investigation(jobs: list, *, depth: int = 1, max_pivots: int = 8,
                            on_result: Callable[[int, ModuleResult], None] | None = None,
                            on_jobs_added: Callable[[list], None] | None = None):
    """Ejecuta los jobs (plans.Job) y, por cada nivel de `depth`, investiga automáticamente los
    emails, usernames y webs nuevos descubiertos en los perfiles. Devuelve (jobs, resultados)."""
    from osint.core.correlate import pivot_jobs

    all_jobs = list(jobs)
    results: list[ModuleResult | None] = [None] * len(all_jobs)

    async with make_client() as client:
        async def one(i: int, job) -> None:
            r = await run_module(job.module, job.target, client, job.options or None)
            results[i] = r
            if on_result:
                on_result(i, r)

        await asyncio.gather(*(one(i, j) for i, j in enumerate(all_jobs)))
        for _ in range(depth):
            new = pivot_jobs([r.to_dict() for r in results if r], all_jobs, max_pivots)
            if not new:
                break
            start = len(all_jobs)
            all_jobs += new
            results += [None] * len(new)
            if on_jobs_added:
                on_jobs_added(new)
            await asyncio.gather(*(one(start + k, j) for k, j in enumerate(new)))
    return all_jobs, results
