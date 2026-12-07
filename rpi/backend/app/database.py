import os
import sqlite3
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone

KST = timezone(timedelta(hours=9))
BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH = os.getenv("DB_PATH", os.path.join(BASE_DIR, "data", "smartplug.db"))
_write_lock = threading.Lock()


def now_kst() -> datetime:
    return datetime.now(KST)


def now_iso() -> str:
    return now_kst().isoformat(timespec="seconds")


def get_connection() -> sqlite3.Connection:
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    conn = sqlite3.connect(DB_PATH, timeout=10.0, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA synchronous=NORMAL;")
    conn.execute("PRAGMA foreign_keys=ON;")
    conn.execute("PRAGMA busy_timeout=5000;")
    return conn


@contextmanager
def _read_conn() -> Iterator[sqlite3.Connection]:
    conn = get_connection()
    try:
        yield conn
    finally:
        conn.close()


@contextmanager
def _write_conn() -> Iterator[sqlite3.Connection]:
    with _write_lock:
        conn = get_connection()
        try:
            yield conn
            conn.commit()
        finally:
            conn.close()


def init_db() -> None:
    with _write_conn() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS zones (
                zone_id TEXT PRIMARY KEY,
                alias TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS devices (
                device_id TEXT PRIMARY KEY,
                alias TEXT NOT NULL,
                zone_id TEXT NOT NULL DEFAULT 'default',
                mode TEXT NOT NULL DEFAULT 'All',
                power_state TEXT NOT NULL DEFAULT 'OFF',
                status TEXT NOT NULL DEFAULT 'OFFLINE',
                last_power_w REAL NOT NULL DEFAULT 0.0,
                last_current_a REAL NOT NULL DEFAULT 0.0,
                last_voltage_v REAL NOT NULL DEFAULT 220.0,
                last_seen_at TEXT,
                created_at TEXT NOT NULL,
                FOREIGN KEY (zone_id) REFERENCES zones(zone_id) ON DELETE SET DEFAULT
            );
            CREATE TABLE IF NOT EXISTS telemetry (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                device_id TEXT NOT NULL,
                current_a REAL NOT NULL,
                power_w REAL NOT NULL,
                voltage_v REAL NOT NULL,
                energy_wh REAL NOT NULL DEFAULT 0.0,
                timestamp TEXT NOT NULL,
                FOREIGN KEY (device_id) REFERENCES devices(device_id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_telemetry_device_time ON telemetry (device_id, timestamp DESC);
            CREATE INDEX IF NOT EXISTS idx_telemetry_time_dev_power ON telemetry (timestamp, device_id, power_w);
            CREATE TABLE IF NOT EXISTS daily_energy (
                device_id TEXT NOT NULL,
                date TEXT NOT NULL,
                total_wh REAL NOT NULL DEFAULT 0.0,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (device_id, date),
                FOREIGN KEY (device_id) REFERENCES devices(device_id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS schedules (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                action TEXT NOT NULL,
                cron_expr TEXT NOT NULL,
                is_all INTEGER NOT NULL DEFAULT 0,
                enabled INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS schedule_targets (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                schedule_id INTEGER NOT NULL,
                device_id TEXT,
                zone_id TEXT,
                FOREIGN KEY (schedule_id) REFERENCES schedules(id) ON DELETE CASCADE,
                FOREIGN KEY (device_id) REFERENCES devices(device_id) ON DELETE CASCADE,
                FOREIGN KEY (zone_id) REFERENCES zones(zone_id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS automation_rules (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                condition_type TEXT NOT NULL,
                threshold_w REAL NOT NULL,
                duration_sec INTEGER NOT NULL DEFAULT 60,
                action TEXT NOT NULL DEFAULT 'POWER_OFF',
                is_all INTEGER NOT NULL DEFAULT 0,
                enabled INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS automation_rule_targets (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                rule_id INTEGER NOT NULL,
                device_id TEXT,
                zone_id TEXT,
                FOREIGN KEY (rule_id) REFERENCES automation_rules(id) ON DELETE CASCADE,
                FOREIGN KEY (device_id) REFERENCES devices(device_id) ON DELETE CASCADE,
                FOREIGN KEY (zone_id) REFERENCES zones(zone_id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS event_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                device_id TEXT,
                event_type TEXT NOT NULL,
                message TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_event_logs_created ON event_logs (created_at DESC);
            """
        )
        conn.execute(
            "INSERT OR IGNORE INTO zones (zone_id, alias, created_at) VALUES ('default', '미지정 구역', ?)",
            (now_iso(),),
        )


# --- 구역(Zone) ---
def create_zone(zone_id: str, alias: str) -> dict:
    with _write_conn() as conn:
        ts = now_iso()
        conn.execute("INSERT INTO zones (zone_id, alias, created_at) VALUES (?, ?, ?)", (zone_id, alias, ts))
        return {"zone_id": zone_id, "alias": alias, "created_at": ts}


def get_zone(zone_id: str) -> dict | None:
    with _read_conn() as conn:
        row = conn.execute("SELECT * FROM zones WHERE zone_id = ?", (zone_id,)).fetchone()
        return dict(row) if row else None


def get_all_zones() -> list[dict]:
    with _read_conn() as conn:
        rows = conn.execute(
            "SELECT * FROM zones ORDER BY CASE WHEN zone_id = 'default' THEN 0 ELSE 1 END, alias ASC"
        ).fetchall()
        return [dict(r) for r in rows]


def update_zone_alias(zone_id: str, alias: str) -> dict | None:
    with _write_conn() as conn:
        old_row = conn.execute("SELECT alias FROM zones WHERE zone_id = ?", (zone_id,)).fetchone()
        if not old_row:
            return None
        old_alias = old_row["alias"]
        conn.execute("UPDATE zones SET alias = ? WHERE zone_id = ?", (alias, zone_id))

        # 상위 구역 이름 변경 시 하위 구역 경로 접두사 연쇄 동기화
        if old_alias != alias:
            children = conn.execute(
                "SELECT zone_id, alias FROM zones WHERE alias LIKE ?",
                (f"{old_alias}/%",),
            ).fetchall()
            for child in children:
                suffix = child["alias"][len(old_alias) :]
                conn.execute(
                    "UPDATE zones SET alias = ? WHERE zone_id = ?",
                    (f"{alias}{suffix}", child["zone_id"]),
                )

        row = conn.execute("SELECT * FROM zones WHERE zone_id = ?", (zone_id,)).fetchone()
        return dict(row) if row else None


def delete_zone(zone_id: str) -> bool:
    if zone_id == "default":
        return False
    with _write_conn() as conn:
        old_row = conn.execute("SELECT alias FROM zones WHERE zone_id = ?", (zone_id,)).fetchone()
        if not old_row:
            return False

        old_alias = old_row["alias"]
        descendants = conn.execute(
            "SELECT zone_id FROM zones WHERE alias LIKE ?",
            (f"{old_alias}/%",),
        ).fetchall()
        target_ids = [zone_id, *(r["zone_id"] for r in descendants)]
        ph = ",".join("?" for _ in target_ids)

        conn.execute(f"UPDATE devices SET zone_id = 'default' WHERE zone_id IN ({ph})", target_ids)
        cur = conn.execute(f"DELETE FROM zones WHERE zone_id IN ({ph})", target_ids)
        return cur.rowcount > 0


def get_zone_summaries() -> list[dict]:
    with _read_conn() as conn:
        today = now_kst().strftime("%Y-%m-%d")
        rows = conn.execute(
            """
            SELECT
                z.zone_id,
                z.alias AS zone_alias,
                COUNT(d.device_id) AS total_devices,
                COALESCE(SUM(CASE WHEN d.status = 'ONLINE' THEN 1 ELSE 0 END), 0) AS online_devices,
                COALESCE(SUM(CASE WHEN d.status = 'ONLINE' AND d.power_state = 'ON' THEN 1 ELSE 0 END), 0) AS active_devices,
                ROUND(COALESCE(SUM(CASE WHEN d.status = 'ONLINE' THEN d.last_power_w ELSE 0 END), 0), 1) AS total_power_w,
                ROUND(COALESCE(SUM(de.total_wh), 0), 2) AS today_wh
            FROM zones z
            LEFT JOIN devices d ON d.zone_id = z.zone_id
            LEFT JOIN daily_energy de ON de.device_id = d.device_id AND de.date = ?
            GROUP BY z.zone_id, z.alias
            ORDER BY CASE WHEN z.zone_id = 'default' THEN 0 ELSE 1 END, z.alias ASC
            """,
            (today,),
        ).fetchall()
        return [dict(r) for r in rows]


def resolve_target_zone_ids(zone_id: str | None) -> list[str] | None:
    """'ALL' -> None, 'group:<상위경로>' -> 하위 포함 zone_id 목록, 단일 ID -> [zone_id]."""
    if not zone_id or zone_id == "ALL":
        return None
    if not zone_id.startswith("group:"):
        return [zone_id]
    prefix = zone_id[len("group:") :].strip()
    with _read_conn() as conn:
        rows = conn.execute("SELECT zone_id, alias FROM zones").fetchall()
        return [r["zone_id"] for r in rows if r["alias"] == prefix or r["alias"].startswith(f"{prefix}/")]


def expand_zone_with_descendants(zone_id: str) -> list[str]:
    """단일 zone_id가 상위 경로('3층')에 해당하는 경우 하위 구역 ID까지 함께 확장."""
    if zone_id.startswith("group:"):
        return resolve_target_zone_ids(zone_id) or []
    with _read_conn() as conn:
        row = conn.execute("SELECT alias FROM zones WHERE zone_id = ?", (zone_id,)).fetchone()
        if not row:
            return [zone_id]
        alias = row["alias"]
        descendants = conn.execute(
            "SELECT zone_id FROM zones WHERE alias LIKE ?",
            (f"{alias}/%",),
        ).fetchall()
        return [zone_id, *(r["zone_id"] for r in descendants)]


# --- 기기(Device) ---
def get_or_create_device_config(device_id: str) -> dict:
    with _write_conn() as conn:
        row = conn.execute(
            """
            SELECT d.device_id, d.alias, d.zone_id AS zone, z.alias AS zone_alias, d.mode, d.power_state
            FROM devices d LEFT JOIN zones z ON d.zone_id = z.zone_id
            WHERE d.device_id = ?
            """,
            (device_id,),
        ).fetchone()
        if row:
            return dict(row)
        conn.execute(
            "INSERT INTO devices (device_id, alias, zone_id, mode, power_state, status, created_at) VALUES (?, ?, 'default', 'All', 'OFF', 'ONLINE', ?)",
            (device_id, device_id, now_iso()),
        )
        return {
            "device_id": device_id,
            "alias": device_id,
            "zone": "default",
            "zone_alias": "미지정 구역",
            "mode": "All",
            "power_state": "OFF",
        }


def get_device(device_id: str) -> dict | None:
    with _read_conn() as conn:
        today = now_kst().strftime("%Y-%m-%d")
        row = conn.execute(
            """
            SELECT d.*, z.alias AS zone_alias, ROUND(COALESCE(de.total_wh, 0), 2) AS today_wh
            FROM devices d
            LEFT JOIN zones z ON d.zone_id = z.zone_id
            LEFT JOIN daily_energy de ON de.device_id = d.device_id AND de.date = ?
            WHERE d.device_id = ?
            """,
            (today, device_id),
        ).fetchone()
        return dict(row) if row else None


def get_all_devices() -> list[dict]:
    with _read_conn() as conn:
        today = now_kst().strftime("%Y-%m-%d")
        rows = conn.execute(
            """
            SELECT d.*, z.alias AS zone_alias, ROUND(COALESCE(de.total_wh, 0), 2) AS today_wh
            FROM devices d
            LEFT JOIN zones z ON d.zone_id = z.zone_id
            LEFT JOIN daily_energy de ON de.device_id = d.device_id AND de.date = ?
            ORDER BY d.zone_id ASC, d.alias ASC
            """,
            (today,),
        ).fetchall()
        return [dict(r) for r in rows]


def get_online_devices_by_zone(zone_id: str) -> list[str]:
    return get_online_devices_by_zones([zone_id])


def get_online_devices_by_zones(zone_ids: list[str]) -> list[str]:
    if not zone_ids:
        return []
    with _read_conn() as conn:
        ph = ",".join("?" for _ in zone_ids)
        rows = conn.execute(
            f"SELECT device_id FROM devices WHERE status = 'ONLINE' AND zone_id IN ({ph})",
            zone_ids,
        ).fetchall()
        return [r["device_id"] for r in rows]


def update_device_status(device_id: str, status: str, power_state: str | None = None) -> None:
    with _write_conn() as conn:
        ts = now_iso()
        conn.execute(
            "INSERT OR IGNORE INTO devices (device_id, alias, zone_id, mode, power_state, status, created_at) VALUES (?, ?, 'default', 'All', 'OFF', ?, ?)",
            (device_id, device_id, status, ts),
        )
        if status == "OFFLINE":
            conn.execute(
                "UPDATE devices SET status = 'OFFLINE', last_power_w = 0.0, last_current_a = 0.0, last_seen_at = ? WHERE device_id = ?",
                (ts, device_id),
            )
        elif power_state in ("ON", "OFF"):
            conn.execute(
                "UPDATE devices SET status = ?, power_state = ?, last_seen_at = ? WHERE device_id = ?",
                (status, power_state, ts, device_id),
            )
        else:
            conn.execute("UPDATE devices SET status = ?, last_seen_at = ? WHERE device_id = ?", (status, ts, device_id))


def update_device_config(
    device_id: str,
    alias: str | None = None,
    zone_id: str | None = None,
    mode: str | None = None,
) -> dict | None:
    with _write_conn() as conn:
        if not conn.execute("SELECT 1 FROM devices WHERE device_id = ?", (device_id,)).fetchone():
            return None
        if zone_id is not None:
            conn.execute("INSERT OR IGNORE INTO zones (zone_id, alias, created_at) VALUES (?, ?, ?)", (zone_id, zone_id, now_iso()))
        updates = [(col, val) for col, val in (("alias", alias), ("zone_id", zone_id), ("mode", mode)) if val is not None]
        if updates:
            set_clause = ", ".join(f"{col} = ?" for col, _ in updates)
            params = [val for _, val in updates] + [device_id]
            conn.execute(f"UPDATE devices SET {set_clause} WHERE device_id = ?", params)
    return get_device(device_id)


def bulk_update_devices(device_ids: list[str], zone_id: str | None = None, mode: str | None = None) -> list[dict]:
    if not device_ids or (zone_id is None and mode is None):
        return []
    with _write_conn() as conn:
        if zone_id is not None:
            conn.execute("INSERT OR IGNORE INTO zones (zone_id, alias, created_at) VALUES (?, ?, ?)", (zone_id, zone_id, now_iso()))
        updates = [(col, val) for col, val in (("zone_id", zone_id), ("mode", mode)) if val is not None]
        set_clause = ", ".join(f"{col} = ?" for col, _ in updates)
        params = [val for _, val in updates]
        ph = ",".join("?" for _ in device_ids)
        conn.execute(f"UPDATE devices SET {set_clause} WHERE device_id IN ({ph})", [*params, *device_ids])
        rows = conn.execute(f"SELECT device_id, zone_id, mode FROM devices WHERE device_id IN ({ph})", device_ids).fetchall()
        return [dict(r) for r in rows]


def delete_device(device_id: str) -> bool:
    return bulk_delete_devices([device_id]) > 0


def bulk_delete_devices(device_ids: list[str]) -> int:
    if not device_ids:
        return 0
    with _write_conn() as conn:
        ph = ",".join("?" for _ in device_ids)
        cur = conn.execute(f"DELETE FROM devices WHERE device_id IN ({ph})", device_ids)
        return cur.rowcount


# --- 텔레메트리 및 전력 통계 ---
def insert_telemetry_batch(records: list[dict]) -> list[dict]:
    if not records:
        return []
    results: list[dict] = []
    with _write_conn() as conn:
        current_dt = now_kst()
        ts = current_dt.isoformat(timespec="seconds")
        today_str = current_dt.strftime("%Y-%m-%d")

        for rec in records:
            dev_id = rec["device_id"]
            cur_a = max(0.0, float(rec["current_a"]))
            pwr_w = max(0.0, float(rec["power_w"]))
            volt_v = float(rec["voltage_v"])
            pwr_state = rec["power_state"]

            row = conn.execute(
                "SELECT zone_id, last_power_w, last_seen_at, status FROM devices WHERE device_id = ?",
                (dev_id,),
            ).fetchone()
            zone_id, energy_wh = "default", 0.0

            if row is None:
                conn.execute(
                    "INSERT INTO devices (device_id, alias, zone_id, mode, power_state, status, last_power_w, last_current_a, last_voltage_v, last_seen_at, created_at) VALUES (?, ?, 'default', 'All', ?, 'ONLINE', ?, ?, ?, ?, ?)",
                    (dev_id, dev_id, pwr_state, pwr_w, cur_a, volt_v, ts, ts),
                )
            else:
                zone_id = row["zone_id"]
                if row["last_seen_at"] and row["status"] == "ONLINE":
                    try:
                        dt_sec = (current_dt - datetime.fromisoformat(row["last_seen_at"])).total_seconds()
                        # 10초 하트비트 및 일시적 네트워크 지연(최대 30초) 구간 전력량(Wh) 적분
                        if 0 < dt_sec <= 30.0:
                            energy_wh = (float(row["last_power_w"]) * dt_sec) / 3600.0
                    except ValueError:
                        pass
                conn.execute(
                    "UPDATE devices SET status = 'ONLINE', power_state = ?, last_power_w = ?, last_current_a = ?, last_voltage_v = ?, last_seen_at = ? WHERE device_id = ?",
                    (pwr_state, pwr_w, cur_a, volt_v, ts, dev_id),
                )

            r_wh = round(energy_wh, 6)
            conn.execute(
                "INSERT INTO telemetry (device_id, current_a, power_w, voltage_v, energy_wh, timestamp) VALUES (?, ?, ?, ?, ?, ?)",
                (dev_id, cur_a, pwr_w, volt_v, r_wh, ts),
            )
            conn.execute(
                "INSERT INTO daily_energy (device_id, date, total_wh, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(device_id, date) DO UPDATE SET total_wh = total_wh + excluded.total_wh, updated_at = excluded.updated_at",
                (dev_id, today_str, r_wh, ts),
            )
            d_row = conn.execute(
                "SELECT total_wh FROM daily_energy WHERE device_id = ? AND date = ?",
                (dev_id, today_str),
            ).fetchone()
            results.append(
                {
                    "device_id": dev_id,
                    "zone_id": zone_id,
                    "power_w": pwr_w,
                    "current_a": cur_a,
                    "voltage_v": volt_v,
                    "power_state": pwr_state,
                    "status": "ONLINE",
                    "today_wh": float(d_row["total_wh"]) if d_row else 0.0,
                    "timestamp": ts,
                }
            )
        return results


def get_telemetry_history(device_id: str, minutes: int = 60) -> list[dict]:
    with _read_conn() as conn:
        since = (now_kst() - timedelta(minutes=minutes)).isoformat(timespec="seconds")
        rows = conn.execute(
            "SELECT timestamp, power_w, current_a, voltage_v FROM telemetry WHERE device_id = ? AND timestamp >= ? ORDER BY timestamp ASC",
            (device_id, since),
        ).fetchall()
        return [dict(r) for r in rows]


def get_zone_telemetry_history(zone_id: str | None = None, minutes: int = 60) -> list[dict]:
    target_zones = resolve_target_zone_ids(zone_id)
    if target_zones is not None and not target_zones:
        return []

    # ISO 문자열 접두사 길이: 18=10초 버킷, 16=1분 버킷, 15=10분 버킷
    bucket_len = 18 if minutes <= 60 else (16 if minutes <= 360 else 15)
    since_iso = (now_kst() - timedelta(minutes=minutes)).isoformat(timespec="seconds")
    zone_clause = ""
    params: list[object] = [since_iso]
    if target_zones is not None:
        ph = ",".join("?" for _ in target_zones)
        zone_clause = f"AND device_id IN (SELECT device_id FROM devices WHERE zone_id IN ({ph}))"
        params.extend(target_zones)

    with _read_conn() as conn:
        rows = conn.execute(
            f"""
            SELECT
                SUBSTR(t.timestamp, 1, {bucket_len}) AS time_bucket,
                ROUND(SUM(avg_w), 1) AS total_power_w
            FROM (
                SELECT
                    device_id,
                    SUBSTR(timestamp, 1, {bucket_len}) AS timestamp,
                    AVG(power_w) AS avg_w
                FROM telemetry
                WHERE timestamp >= ?
                  {zone_clause}
                GROUP BY device_id, SUBSTR(timestamp, 1, {bucket_len})
            ) t
            GROUP BY time_bucket
            ORDER BY time_bucket ASC
            """,
            params,
        ).fetchall()
        return [dict(r) for r in rows]


def get_daily_energy_report(days: int = 30, zone_id: str | None = None) -> list[dict]:
    target_zones = resolve_target_zone_ids(zone_id)
    if target_zones is not None and not target_zones:
        return []

    since_date = (now_kst() - timedelta(days=days)).strftime("%Y-%m-%d")
    with _read_conn() as conn:
        if target_zones is not None:
            ph = ",".join("?" for _ in target_zones)
            rows = conn.execute(
                f"SELECT de.date, ROUND(SUM(de.total_wh), 2) AS total_wh FROM daily_energy de JOIN devices d ON de.device_id = d.device_id WHERE de.date >= ? AND d.zone_id IN ({ph}) GROUP BY de.date ORDER BY de.date ASC",
                [since_date, *target_zones],
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT date, ROUND(SUM(total_wh), 2) AS total_wh FROM daily_energy WHERE date >= ? GROUP BY date ORDER BY date ASC",
                (since_date,),
            ).fetchall()
        return [dict(r) for r in rows]


# --- 스케줄 및 자동화 규칙 ---
def _save_targets(
    conn: sqlite3.Connection,
    table: str,
    fk_col: str,
    parent_id: int,
    is_all: bool,
    device_ids: list[str] | None,
    zone_ids: list[str] | None,
) -> None:
    conn.execute(f"DELETE FROM {table} WHERE {fk_col} = ?", (parent_id,))
    if is_all:
        return
    if device_ids:
        conn.executemany(
            f"INSERT OR IGNORE INTO {table} ({fk_col}, device_id) VALUES (?, ?)",
            [(parent_id, d) for d in dict.fromkeys(device_ids)],
        )
    if zone_ids:
        conn.executemany(
            f"INSERT OR IGNORE INTO {table} ({fk_col}, zone_id) VALUES (?, ?)",
            [(parent_id, z) for z in dict.fromkeys(zone_ids)],
        )


def _fetch_policies(table: str, target_table: str, fk_col: str, only_enabled: bool = False) -> list[dict]:
    with _read_conn() as conn:
        where = "WHERE enabled = 1 " if only_enabled else ""
        rows = [dict(r) for r in conn.execute(f"SELECT * FROM {table} {where}ORDER BY id DESC").fetchall()]
        if not rows:
            return []
        ids = [r["id"] for r in rows]
        ph = ",".join("?" for _ in ids)
        tgt_rows = conn.execute(
            f"""
            SELECT t.{fk_col}, t.device_id, d.alias AS device_alias, t.zone_id, z.alias AS zone_alias
            FROM {target_table} t
            LEFT JOIN devices d ON t.device_id = d.device_id
            LEFT JOIN zones z ON t.zone_id = z.zone_id
            WHERE t.{fk_col} IN ({ph})
            """,
            ids,
        ).fetchall()
        by_parent: dict[int, list[dict]] = {pid: [] for pid in ids}
        for t in tgt_rows:
            by_parent[t[fk_col]].append(
                {
                    "device_id": t["device_id"],
                    "device_alias": t["device_alias"],
                    "zone_id": t["zone_id"],
                    "zone_alias": t["zone_alias"],
                }
            )
        for r in rows:
            r["targets"] = by_parent[r["id"]]
        return rows


def _toggle_policy(table: str, policy_id: int, enabled: bool) -> bool:
    with _write_conn() as conn:
        cur = conn.execute(f"UPDATE {table} SET enabled = ? WHERE id = ?", (int(enabled), policy_id))
        return cur.rowcount > 0


def _delete_by_id(table: str, row_id: int) -> bool:
    with _write_conn() as conn:
        cur = conn.execute(f"DELETE FROM {table} WHERE id = ?", (row_id,))
        return cur.rowcount > 0


def create_schedule(
    name: str,
    action: str,
    cron_expr: str,
    is_all: bool = False,
    device_ids: list[str] | None = None,
    zone_ids: list[str] | None = None,
    enabled: bool = True,
) -> dict:
    with _write_conn() as conn:
        cur = conn.execute(
            "INSERT INTO schedules (name, action, cron_expr, is_all, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            (name, action, cron_expr, int(is_all), int(enabled), now_iso()),
        )
        sid = int(cur.lastrowid or 0)
        _save_targets(conn, "schedule_targets", "schedule_id", sid, is_all, device_ids, zone_ids)
    return next(s for s in get_schedules() if s["id"] == sid)


def update_schedule(
    schedule_id: int,
    name: str,
    action: str,
    cron_expr: str,
    is_all: bool = False,
    device_ids: list[str] | None = None,
    zone_ids: list[str] | None = None,
    enabled: bool = True,
) -> dict | None:
    with _write_conn() as conn:
        cur = conn.execute(
            "UPDATE schedules SET name = ?, action = ?, cron_expr = ?, is_all = ?, enabled = ? WHERE id = ?",
            (name, action, cron_expr, int(is_all), int(enabled), schedule_id),
        )
        if cur.rowcount == 0:
            return None
        _save_targets(conn, "schedule_targets", "schedule_id", schedule_id, is_all, device_ids, zone_ids)
    return next((s for s in get_schedules() if s["id"] == schedule_id), None)


def get_schedules(only_enabled: bool = False) -> list[dict]:
    return _fetch_policies("schedules", "schedule_targets", "schedule_id", only_enabled)


def toggle_schedule(schedule_id: int, enabled: bool) -> dict | None:
    if not _toggle_policy("schedules", schedule_id, enabled):
        return None
    return next((s for s in get_schedules() if s["id"] == schedule_id), None)


def delete_schedule(schedule_id: int) -> bool:
    return _delete_by_id("schedules", schedule_id)


def create_automation_rule(
    name: str,
    condition_type: str,
    threshold_w: float,
    duration_sec: int = 60,
    action: str = "POWER_OFF",
    is_all: bool = False,
    device_ids: list[str] | None = None,
    zone_ids: list[str] | None = None,
    enabled: bool = True,
) -> dict:
    with _write_conn() as conn:
        cur = conn.execute(
            "INSERT INTO automation_rules (name, condition_type, threshold_w, duration_sec, action, is_all, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (name, condition_type, threshold_w, duration_sec, action, int(is_all), int(enabled), now_iso()),
        )
        rid = int(cur.lastrowid or 0)
        _save_targets(conn, "automation_rule_targets", "rule_id", rid, is_all, device_ids, zone_ids)
    return next(r for r in get_automation_rules() if r["id"] == rid)


def update_automation_rule(
    rule_id: int,
    name: str,
    condition_type: str,
    threshold_w: float,
    duration_sec: int = 60,
    action: str = "POWER_OFF",
    is_all: bool = False,
    device_ids: list[str] | None = None,
    zone_ids: list[str] | None = None,
    enabled: bool = True,
) -> dict | None:
    with _write_conn() as conn:
        cur = conn.execute(
            "UPDATE automation_rules SET name = ?, condition_type = ?, threshold_w = ?, duration_sec = ?, action = ?, is_all = ?, enabled = ? WHERE id = ?",
            (name, condition_type, threshold_w, duration_sec, action, int(is_all), int(enabled), rule_id),
        )
        if cur.rowcount == 0:
            return None
        _save_targets(conn, "automation_rule_targets", "rule_id", rule_id, is_all, device_ids, zone_ids)
    return next((r for r in get_automation_rules() if r["id"] == rule_id), None)


def get_automation_rules(only_enabled: bool = False) -> list[dict]:
    return _fetch_policies("automation_rules", "automation_rule_targets", "rule_id", only_enabled)


def toggle_automation_rule(rule_id: int, enabled: bool) -> dict | None:
    if not _toggle_policy("automation_rules", rule_id, enabled):
        return None
    return next((r for r in get_automation_rules() if r["id"] == rule_id), None)


def delete_automation_rule(rule_id: int) -> bool:
    return _delete_by_id("automation_rules", rule_id)


def get_all_automations() -> list[dict]:
    merged = [{"category": "SCHEDULE", **s} for s in get_schedules()] + [
        {"category": "CONDITION", **r} for r in get_automation_rules()
    ]
    merged.sort(key=lambda x: x["created_at"], reverse=True)
    return merged


# --- 이벤트 로그 & 유지보수 ---
def add_event_log(device_id: str | None, event_type: str, message: str) -> dict:
    with _write_conn() as conn:
        ts = now_iso()
        cur = conn.execute(
            "INSERT INTO event_logs (device_id, event_type, message, created_at) VALUES (?, ?, ?, ?)",
            (device_id, event_type, message, ts),
        )
        return {
            "id": int(cur.lastrowid or 0),
            "device_id": device_id,
            "event_type": event_type,
            "message": message,
            "created_at": ts,
        }


def get_recent_events(limit: int = 20) -> list[dict]:
    with _read_conn() as conn:
        rows = conn.execute("SELECT * FROM event_logs ORDER BY id DESC LIMIT ?", (limit,)).fetchall()
        return [dict(r) for r in rows]


def cleanup_old_records(retention_days: int = 30) -> int:
    with _write_conn() as conn:
        cutoff = (now_kst() - timedelta(days=retention_days)).isoformat(timespec="seconds")
        cur = conn.execute("DELETE FROM telemetry WHERE timestamp < ?", (cutoff,))
        conn.execute("DELETE FROM event_logs WHERE created_at < ?", (cutoff,))
        return cur.rowcount


def optimize_db() -> None:
    with _write_lock:
        conn = sqlite3.connect(DB_PATH, timeout=10.0, isolation_level=None)
        try:
            conn.execute("PRAGMA optimize;")
            conn.execute("VACUUM;")
        finally:
            conn.close()