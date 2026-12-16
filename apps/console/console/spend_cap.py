"""User intent: a provider key's monthly allowance stops NEW paid work, never a running job (operator
ruling 2026-12-01: the allowance is the buffer below the provider-side cap). One rule, shared with the Eval
Lab: apps/web/lib/spendAllowance.ts mirrors this file and both are pinned by
apps/web/lib/__fixtures__/spendAllowanceCases.json, so the panel's bar and the refusal never disagree.
"""
from __future__ import annotations

import json
import os
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Iterable

DEFAULT_SLOT = "default"

ROUTE_NAMES = {"anthropic": "Anthropic", "openai": "OpenAI", "google": "Google", "openrouter": "OpenRouter"}

_RUN_STAMP = re.compile(r"__(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$")
_EPSILON = 1e-9


def month_key(now: datetime) -> str:
    return now.astimezone(timezone.utc).strftime("%Y-%m")


def run_started_at(run_id: str, started_at) -> datetime | None:
    """When a run started: metrics started_at, else the run_id's trailing YYYYMMDD-HHMMSS stamp (UTC)."""
    if isinstance(started_at, str) and started_at:
        try:
            parsed = datetime.fromisoformat(started_at.replace("Z", "+00:00"))
            return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
        except ValueError:
            pass
    match = _RUN_STAMP.search(run_id)
    if not match:
        return None
    try:
        return datetime(*(int(part) for part in match.groups()), tzinfo=timezone.utc)
    except ValueError:
        return None


def bucket_id(provider_key) -> str:
    """The key a run billed: its recorded slot (matched by name, like the panel) or the route's default key."""
    if not isinstance(provider_key, dict) or not provider_key.get("name") or provider_key.get("id") in (None, DEFAULT_SLOT):
        return DEFAULT_SLOT
    return "name:" + str(provider_key["name"]).strip().lower()


def month_spend(rows: Iterable[dict], now: datetime) -> dict[tuple[str, str], float]:
    """Month-to-date recorded USD per (route, key bucket), over every run whatever its status."""
    month = month_key(now)
    totals: dict[tuple[str, str], float] = {}
    for row in rows:
        cost = row.get("cost_usd")
        if isinstance(cost, bool) or not isinstance(cost, (int, float)) or cost != cost or cost in (float("inf"), float("-inf")):
            continue
        started = run_started_at(str(row.get("run_id") or ""), row.get("started_at"))
        if started is None or month_key(started) != month:
            continue
        key = (row.get("provider_route") or "openrouter", bucket_id(row.get("provider_key")))
        totals[key] = totals.get(key, 0.0) + float(cost)
    return totals


def _money(value: float) -> str:
    return f"${value:.2f}"


def _allowance_text(value: float) -> str:
    return f"${int(value)}" if float(value).is_integer() else f"${value:.2f}"


def key_status(route: str, active_key: dict | None, slots: list[dict], totals: dict[tuple[str, str], float],
               fleet: dict[tuple[str, str], float] | None = None) -> dict:
    """Allowance state of the key a new run on `route` would bill: active_key {id, name} (None = the route's
    default key), slots = that route's slots [{id, name, allowance_usd}]. Only an allowance explicitly set on the
    slot is enforced (the Eval Lab's default-key bar is a display guide, never a refusal). blocked = month >=
    allowance; 0 blocks all paid work; None means no limit. The key is shared across runners, so `fleet` (the
    Eval Lab's fleet-wide month totals, see load_fleet) raises the spend this console enforces above what its own
    runs show: max(local, fleet), and the reason says which number decided."""
    default = next((s for s in slots if s.get("id") == DEFAULT_SLOT), None)
    bucket = bucket_id(active_key)
    if bucket == DEFAULT_SLOT:
        name = (default or {}).get("name") or "default key"
        allowance = (default or {}).get("allowance_usd")
    else:
        wanted = bucket[len("name:"):]
        named = next((s for s in slots if s.get("id") != DEFAULT_SLOT
                      and str(s.get("name", "")).strip().lower() == wanted), None)
        name = (active_key or {}).get("name") or wanted
        allowance = (named or {}).get("allowance_usd")
    local = totals.get((route, bucket), 0.0)
    pushed = (fleet or {}).get((route, bucket), 0.0)
    spent, decided_by = (pushed, "fleet") if pushed > local else (local, "local")
    blocked = allowance is not None and spent + _EPSILON >= allowance
    label = ROUTE_NAMES.get(route, route)
    reason = None
    if blocked:
        seen = (f"{_money(spent)} recorded this month" if decided_by == "local" else
                f"{_money(spent)} this month across all runners, pushed by the Eval Lab; this runner recorded {_money(local)}")
        if allowance == 0:
            reason = f"{label} key '{name}' has a $0 monthly allowance, which blocks all paid runs on it ({seen})"
        else:
            verb = "over" if spent > allowance + _EPSILON else "at"
            reason = f"{label} key '{name}' is {verb} its {_allowance_text(allowance)} monthly allowance ({seen})"
    return {"route": route, "key_name": name, "allowance_usd": allowance, "month_usd": round(spent, 6),
            "local_month_usd": round(local, 6), "decided_by": decided_by, "blocked": blocked, "reason": reason}


# --- Fleet floor ---------------------------------------------------------------------------------------------
# A key is shared by every runner but each console only sees its own runs. The Eval Lab sees them all, so it
# pushes the fleet's month totals per (route, key) here; they count as long as they are from the current UTC month
# and under a day old (a stale push must never hold or release work on old numbers).
FLEET_NAME = "spend-fleet.json"
FLEET_MAX_AGE_S = 24 * 3600


def save_fleet(path: Path, month: str, totals: list[dict], now: datetime) -> None:
    """Replace the stored fleet totals. totals: [{route, key ("default" | "name:<lower name>"), usd}]."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps({"month": month, "pushed_at": now.astimezone(timezone.utc).isoformat(),
                               "totals": totals}), encoding="utf-8")
    os.replace(tmp, path)


def read_fleet(path: Path) -> dict | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def load_fleet(path: Path, now: datetime) -> dict[tuple[str, str], float] | None:
    """The pushed totals that may still be enforced (current month, under 24 h old), else None."""
    data = read_fleet(path)
    if data is None or data.get("month") != month_key(now):
        return None
    try:
        pushed = datetime.fromisoformat(str(data.get("pushed_at")))
    except ValueError:
        return None
    if pushed.tzinfo is None:
        pushed = pushed.replace(tzinfo=timezone.utc)
    age = (now - pushed).total_seconds()
    if age > FLEET_MAX_AGE_S or age < -300:  # a clock far in the future is as untrustworthy as an old push
        return None
    totals: dict[tuple[str, str], float] = {}
    for entry in data.get("totals") or []:
        if isinstance(entry, dict) and isinstance(entry.get("route"), str) and isinstance(entry.get("key"), str) and _finite(entry.get("usd")):
            totals[(entry["route"], entry["key"])] = float(entry["usd"])
    return totals


_ROW_FIELDS = ("run_id", "started_at", "cost_usd", "provider_route", "provider_key")

# --- What still counts after a run leaves the live listing ------------------------------------------------
# Archived runs (runs/_archive/) were billed and stay in the month's spend. A DELETED run's cost lives only in
# the append-only ledger (.runner/spend-ledger.jsonl), written BEFORE its directory is removed. Both reach the
# rule as plain spend rows; one run_id counts once (live, else archived, else ledger).
LEDGER_NAME = "spend-ledger.jsonl"


def _finite(value) -> bool:
    return (not isinstance(value, bool) and isinstance(value, (int, float)) and value == value
            and value not in (float("inf"), float("-inf")))


def ledger_entry(run_id: str, metrics: dict, deleted_at: datetime) -> dict | None:
    """The ledger line for a run about to be deleted; None when it recorded no cost (nothing to keep)."""
    cost = metrics.get("cost_usd")
    if not _finite(cost):
        return None
    started = run_started_at(run_id, metrics.get("started_at"))
    key = metrics.get("provider_key")
    return {"run_id": run_id, "route": metrics.get("provider_route") or "openrouter",
            "key_slot": (key.get("name") if isinstance(key, dict) and key.get("name") else DEFAULT_SLOT),
            "provider_key": key if isinstance(key, dict) else None,
            "cost_usd": float(cost), "started_at": metrics.get("started_at") or (started.isoformat() if started else None),
            "month": month_key(started) if started else None,
            "deleted_at": deleted_at.astimezone(timezone.utc).isoformat()}


def append_ledger(path: Path, entries: list[dict]) -> None:
    """Append-only: one JSON line per deleted run, flushed to disk before the caller removes anything."""
    if not entries:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as handle:
        for entry in entries:
            handle.write(json.dumps(entry, ensure_ascii=False) + "\n")
        handle.flush()
        os.fsync(handle.fileno())


def read_ledger(path: Path) -> list[dict]:
    """Ledger lines as spend rows (run_id, started_at, cost_usd, provider_route, provider_key), one per run_id.
    A torn or foreign line is skipped, never fatal."""
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return []
    rows: dict[str, dict] = {}
    for line in text.splitlines():
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        if not isinstance(entry, dict) or not isinstance(entry.get("run_id"), str) or not _finite(entry.get("cost_usd")):
            continue
        key = entry.get("provider_key")
        rows.setdefault(entry["run_id"], {
            "run_id": entry["run_id"], "started_at": entry.get("started_at"), "cost_usd": float(entry["cost_usd"]),
            "provider_route": entry.get("route"), "provider_key": key if isinstance(key, dict) else None})
    return list(rows.values())


def merge_rows(*groups: Iterable[dict]) -> list[dict]:
    """Rows from several sources, one per run_id: the earlier group wins (live, then archived, then ledger)."""
    seen: dict[str, dict] = {}
    for group in groups:
        for row in group:
            seen.setdefault(row["run_id"], row)
    return list(seen.values())



class RunSpendIndex:
    """Run rows for the spend rule, re-read only when a run's metrics.json changes (hundreds of runs, asked on
    every scheduler pass). iter_dirs() yields the run dirs, the same set the console lists."""

    def __init__(self) -> None:
        self._rows: dict[str, tuple[tuple[int, int] | None, dict | None]] = {}

    def rows(self, iter_dirs: Callable[[], Iterable[Path]]) -> list[dict]:
        out: list[dict] = []
        seen: set[str] = set()
        for run_dir in iter_dirs():
            seen.add(run_dir.name)
            path = run_dir / "metrics.json"
            try:
                st = path.stat()
            except OSError:
                continue
            sig = (st.st_mtime_ns, st.st_size)
            hit = self._rows.get(run_dir.name)
            if hit is None or hit[0] != sig:
                try:
                    metrics = json.loads(path.read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    metrics = None
                row = ({"run_id": run_dir.name, **{f: metrics.get(f) for f in _ROW_FIELDS if f != "run_id"}}
                       if isinstance(metrics, dict) else None)
                hit = (sig, row)
                self._rows[run_dir.name] = hit
            if hit[1] is not None:
                out.append(hit[1])
        for gone in set(self._rows) - seen:
            del self._rows[gone]
        return out
