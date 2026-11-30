"""Historial de investigaciones en SQLite (~/.osint-tool/history.db)."""
from __future__ import annotations

import json
import sqlite3
import threading
from datetime import datetime
from pathlib import Path
from typing import Any

from osint.core.config import CONFIG_DIR
from osint.core.models import SEVERITY_WEIGHT, exposure_level

DB_FILE = CONFIG_DIR / "history.db"


class Store:
    def __init__(self, path: Path = DB_FILE):
        path.parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(path, check_same_thread=False)
        self._db.row_factory = sqlite3.Row
        self._lock = threading.Lock()
        with self._lock:
            self._db.execute("""
                CREATE TABLE IF NOT EXISTS investigations (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    title TEXT NOT NULL,
                    created TEXT NOT NULL,
                    finished TEXT,
                    status TEXT NOT NULL,
                    jobs TEXT NOT NULL,
                    results TEXT NOT NULL
                )""")
            # Investigaciones que quedaron a medias si se cerró el servidor
            self._db.execute("UPDATE investigations SET status='interrupted' WHERE status='running'")
            self._db.commit()

    def create(self, title: str, jobs: list[dict]) -> int:
        with self._lock:
            cur = self._db.execute(
                "INSERT INTO investigations (title, created, status, jobs, results) VALUES (?, ?, 'running', ?, ?)",
                (title, _now(), json.dumps(jobs, ensure_ascii=False), json.dumps([None] * len(jobs))))
            self._db.commit()
            return int(cur.lastrowid)

    def add_jobs(self, inv_id: int, jobs: list[dict]) -> None:
        """Añade jobs descubiertos por el pivotado automático."""
        with self._lock:
            row = self._db.execute("SELECT jobs, results FROM investigations WHERE id=?", (inv_id,)).fetchone()
            if not row:
                return
            all_jobs = json.loads(row["jobs"]) + jobs
            results = json.loads(row["results"]) + [None] * len(jobs)
            self._db.execute("UPDATE investigations SET jobs=?, results=? WHERE id=?",
                             (json.dumps(all_jobs, ensure_ascii=False),
                              json.dumps(results, ensure_ascii=False, default=str), inv_id))
            self._db.commit()

    def set_result(self, inv_id: int, index: int, result: dict) -> None:
        with self._lock:
            row = self._db.execute("SELECT results FROM investigations WHERE id=?", (inv_id,)).fetchone()
            if not row:
                return
            results = json.loads(row["results"])
            results[index] = result
            self._db.execute("UPDATE investigations SET results=? WHERE id=?",
                             (json.dumps(results, ensure_ascii=False, default=str), inv_id))
            self._db.commit()

    def finish(self, inv_id: int, status: str = "done") -> None:
        with self._lock:
            self._db.execute("UPDATE investigations SET status=?, finished=? WHERE id=?", (status, _now(), inv_id))
            self._db.commit()

    def get(self, inv_id: int) -> dict[str, Any] | None:
        with self._lock:
            row = self._db.execute("SELECT * FROM investigations WHERE id=?", (inv_id,)).fetchone()
        if not row:
            return None
        d = dict(row)
        d["jobs"] = json.loads(d["jobs"])
        d["results"] = json.loads(d["results"])
        d.update(_summary(d["results"]))
        return d

    def list(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._db.execute("SELECT * FROM investigations ORDER BY id DESC").fetchall()
        out = []
        for row in rows:
            results = json.loads(row["results"])
            d = {k: row[k] for k in ("id", "title", "created", "finished", "status")}
            d["modules"] = len(results)
            d["done"] = sum(1 for r in results if r)
            d.update(_summary(results))
            out.append(d)
        return out

    def delete(self, inv_id: int) -> bool:
        with self._lock:
            cur = self._db.execute("DELETE FROM investigations WHERE id=?", (inv_id,))
            self._db.commit()
            return cur.rowcount > 0


def _summary(results: list[dict | None]) -> dict[str, Any]:
    counts = {s: 0 for s in ("high", "medium", "low", "info")}
    score = 0
    for r in results:
        for f in (r or {}).get("findings", []):
            counts[f["severity"]] += 1
            score += SEVERITY_WEIGHT[f["severity"]]
    return {"score": score, "level": exposure_level(score), "counts": counts}


def _now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")
