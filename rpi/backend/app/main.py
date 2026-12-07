import asyncio
import os
import re
import sqlite3
import zlib
from contextlib import asynccontextmanager
from typing import Annotated, Any, Literal, TypeVar

from apscheduler.triggers.cron import CronTrigger
from fastapi import FastAPI, HTTPException, Query, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import database as db
from .mqtt_worker import mqtt_worker
from .scheduler import automation_scheduler

T = TypeVar("T")

# --- 한글 음절 로마자 변환 테이블 ---
_CHO = ["g", "kk", "n", "d", "tt", "r", "m", "b", "pp", "s", "ss", "", "j", "jj", "ch", "k", "t", "p", "h"]
_JUNG = ["a", "ae", "ya", "yae", "eo", "e", "yeo", "ye", "o", "wa", "wae", "oe", "yo", "u", "wo", "we", "wi", "yu", "eu", "ui", "i"]
_JONG = ["", "k", "k", "k", "n", "n", "n", "t", "l", "l", "l", "l", "l", "l", "l", "l", "m", "p", "p", "t", "t", "ng", "t", "t", "k", "t", "p", "t"]


# --- WebSocket 연결 관리 ---
class ConnectionManager:
    def __init__(self) -> None:
        self.connections: set[WebSocket] = set()
        self.loop: asyncio.AbstractEventLoop | None = None

    async def broadcast(self, msg: dict[str, Any]) -> None:
        dead: list[WebSocket] = []
        for ws in list(self.connections):
            try:
                await ws.send_json(msg)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.connections.discard(ws)

    def broadcast_threadsafe(self, msg: dict[str, Any]) -> None:
        if self.loop and self.loop.is_running() and self.connections:
            asyncio.run_coroutine_threadsafe(self.broadcast(msg), self.loop)


ws_manager = ConnectionManager()


# --- 공통 헬퍼 ---
def _or_404(item: T | None, detail: str) -> T:
    if not item:
        raise HTTPException(404, detail)
    return item


def _log_event(device_id: str | None, event_type: str, message: str) -> dict:
    ev = db.add_event_log(device_id, event_type, message)
    ws_manager.broadcast_threadsafe({"type": "event_log", "data": ev})
    return ev


def _sync_device_config(device: dict[str, Any]) -> None:
    mqtt_worker.publish_config_update(device["device_id"], device["zone_id"], device["mode"])
    ws_manager.broadcast_threadsafe({"type": "device_config", "data": device})


def _validate_cron_expr(cron_expr: str) -> str:
    cleaned = " ".join(cron_expr.strip().split())
    parts = cleaned.split(" ")
    if len(parts) != 5:
        raise HTTPException(400, "Cron 표현식은 5개 필드(분 시 일 월 요일)여야 합니다.")
    try:
        m, h, d, mo, dow = parts
        CronTrigger(minute=m, hour=h, day=d, month=mo, day_of_week=dow, timezone="Asia/Seoul")
    except ValueError as e:
        raise HTTPException(400, f"유효하지 않은 Cron 표현식입니다: {e}")
    return cleaned


def _validate_policy_targets(is_all: bool, device_ids: list[str], zone_ids: list[str]) -> None:
    if not is_all and not device_ids and not zone_ids:
        raise HTTPException(400, "전체 적용이 아닌 경우 대상 구역 또는 기기를 1개 이상 선택해야 합니다.")


def _generate_zone_id(alias: str, existing_ids: set[str]) -> str:
    out: list[str] = []
    for ch in alias.strip():
        code = ord(ch)
        if 0xAC00 <= code <= 0xD7A3:
            idx = code - 0xAC00
            out.append(_CHO[idx // 588] + _JUNG[(idx % 588) // 28] + _JONG[idx % 28])
        elif ch.isascii() and (ch.isalnum() or ch in "-_"):
            out.append(ch.lower())
        else:
            out.append("_")

    base = re.sub(r"_+", "_", "".join(out)).strip("_-")[:48]
    if not base:
        base = f"zone_{zlib.crc32(alias.encode('utf-8')) & 0xFFFF:04x}"

    candidate = base
    seq = 2
    while candidate in existing_ids or candidate.upper() == "ALL":
        candidate = f"{base}_{seq}"
        seq += 1
    return candidate


def _normalize_alias_path(alias: str) -> str:
    parts = [p.strip() for p in alias.split("/") if p.strip()]
    return "/".join(parts) if parts else alias.strip()


def _ensure_parent_zones(full_alias: str) -> str:
    clean_alias = _normalize_alias_path(full_alias)
    parts = [p.strip() for p in clean_alias.split("/") if p.strip()]
    if len(parts) <= 1:
        return clean_alias

    existing = db.get_all_zones()
    existing_aliases = {_normalize_alias_path(z["alias"]) for z in existing}
    existing_ids = {z["zone_id"] for z in existing}

    for depth in range(1, len(parts)):
        prefix_alias = "/".join(parts[:depth])
        if prefix_alias not in existing_aliases:
            parent_id = _generate_zone_id(prefix_alias, existing_ids)
            db.create_zone(parent_id, prefix_alias)
            existing_aliases.add(prefix_alias)
            existing_ids.add(parent_id)
    return clean_alias


# --- 요청 스키마 ---
ZoneIdStr = Annotated[str, Field(min_length=1, max_length=64, pattern=r"^[a-zA-Z0-9_-]+$")]
LabelStr = Annotated[str, Field(min_length=1, max_length=100)]
DeviceMode = Literal["All", "RemoteOnly"]
PowerLiteral = Literal["ON", "OFF"]
NonEmptyIds = Annotated[list[str], Field(min_length=1)]


class ZoneCreate(BaseModel):
    alias: LabelStr
    zone_id: ZoneIdStr | None = None


class ZoneUpdate(BaseModel):
    alias: LabelStr


class PowerCommand(BaseModel):
    power: PowerLiteral


class DeviceConfigUpdate(BaseModel):
    alias: LabelStr | None = None
    zone_id: ZoneIdStr | None = None
    mode: DeviceMode | None = None


class BulkDeviceUpdateRequest(BaseModel):
    device_ids: NonEmptyIds
    zone_id: ZoneIdStr | None = None
    mode: DeviceMode | None = None


class BulkDevicePowerRequest(BaseModel):
    device_ids: NonEmptyIds
    power: PowerLiteral


class BulkDeviceDeleteRequest(BaseModel):
    device_ids: NonEmptyIds


class PolicyBase(BaseModel):
    name: LabelStr
    is_all: bool = False
    device_ids: list[str] = Field(default_factory=list)
    zone_ids: list[str] = Field(default_factory=list)
    enabled: bool = True


class SchedulePayload(PolicyBase):
    action: Literal["POWER_ON", "POWER_OFF"]
    cron_expr: str = Field(..., min_length=5, max_length=64)


class AutomationRulePayload(PolicyBase):
    condition_type: Literal["UNDER_WATT", "OVER_WATT"]
    threshold_w: float = Field(..., ge=0.0, le=10000.0)
    duration_sec: int = Field(default=60, ge=0, le=86400)
    action: Literal["POWER_OFF"] = "POWER_OFF"


class PolicyToggle(BaseModel):
    enabled: bool


# --- 앱 수명주기 ---
@asynccontextmanager
async def lifespan(app: FastAPI):
    ws_manager.loop = asyncio.get_running_loop()
    mqtt_worker.set_ws_broadcaster(ws_manager.broadcast_threadsafe)
    automation_scheduler.set_ws_broadcaster(ws_manager.broadcast_threadsafe)
    db.init_db()
    for z in db.get_all_zones():
        _ensure_parent_zones(z["alias"])
    mqtt_worker.start()
    automation_scheduler.start()
    yield
    automation_scheduler.shutdown()
    mqtt_worker.stop()


app = FastAPI(title="Smart Plug IoT API", version="1.3.0", lifespan=lifespan)
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])


# --- WebSocket & 헬스체크 ---
@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket):
    await websocket.accept()
    ws_manager.connections.add(websocket)
    try:
        await websocket.send_json(
            {
                "type": "connected",
                "data": {"mqtt_connected": mqtt_worker.is_connected, "server_time": db.now_iso()},
            }
        )
        while True:
            await websocket.receive_text()
    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        ws_manager.connections.discard(websocket)


@app.get("/api/health")
def get_health() -> dict:
    return {
        "status": "ok",
        "mqtt_connected": mqtt_worker.is_connected,
        "ws_clients": len(ws_manager.connections),
        "server_time": db.now_iso(),
    }


@app.get("/api/dashboard/summary")
def get_dashboard_summary() -> dict:
    zones = db.get_zone_summaries()
    devices = db.get_all_devices()
    automations = db.get_all_automations()
    online_devices = [d for d in devices if d["status"] == "ONLINE"]
    return {
        "mqtt_connected": mqtt_worker.is_connected,
        "kpi": {
            "total_power_w": round(sum(z["total_power_w"] for z in zones), 1),
            "today_wh": round(sum(z["today_wh"] for z in zones), 2),
            "total_devices": len(devices),
            "online_devices": len(online_devices),
            "active_devices": sum(1 for d in online_devices if d["power_state"] == "ON"),
        },
        "unassigned_count": sum(1 for d in devices if d["zone_id"] == "default" or d["alias"] == d["device_id"]),
        "policy_summary": {
            "active_schedules": sum(1 for a in automations if a["category"] == "SCHEDULE" and a["enabled"]),
            "active_rules": sum(1 for a in automations if a["category"] == "CONDITION" and a["enabled"]),
            "total_policies": len(automations),
        },
        "zones": zones,
        "recent_events": db.get_recent_events(15),
    }


# --- 구역 API ---
@app.get("/api/zones")
def list_zones() -> list[dict]:
    return db.get_zone_summaries()


@app.post("/api/zones", status_code=201)
def create_zone(payload: ZoneCreate) -> dict:
    clean_alias = _normalize_alias_path(payload.alias)
    if not clean_alias:
        raise HTTPException(400, "구역 표시명을 입력해 주세요.")

    existing = db.get_all_zones()
    if any(_normalize_alias_path(z["alias"]) == clean_alias for z in existing):
        raise HTTPException(409, f"이미 동일한 이름의 구역('{clean_alias}')이 존재합니다.")

    _ensure_parent_zones(clean_alias)
    existing_ids = {z["zone_id"] for z in db.get_all_zones()}
    if payload.zone_id:
        if payload.zone_id in existing_ids or payload.zone_id.upper() == "ALL":
            raise HTTPException(409, "이미 존재하거나 사용할 수 없는 zone_id입니다.")
        zone_id = payload.zone_id
    else:
        zone_id = _generate_zone_id(clean_alias, existing_ids)

    try:
        created = db.create_zone(zone_id, clean_alias)
        ws_manager.broadcast_threadsafe({"type": "zones_updated", "data": created})
        return created
    except sqlite3.IntegrityError:
        raise HTTPException(409, "이미 존재하는 zone_id입니다.")


@app.patch("/api/zones/{zone_id}")
def update_zone(zone_id: str, payload: ZoneUpdate) -> dict:
    clean_alias = _normalize_alias_path(payload.alias)
    if not clean_alias:
        raise HTTPException(400, "구역 표시명을 입력해 주세요.")
    if zone_id == "default" and "/" in clean_alias:
        raise HTTPException(400, "기본 구역 이름에는 '/' 계층 구분자를 사용할 수 없습니다.")

    target = _or_404(db.get_zone(zone_id), "해당 구역을 찾을 수 없습니다.")
    old_alias = target["alias"]
    existing = db.get_all_zones()

    if any(z["zone_id"] != zone_id and _normalize_alias_path(z["alias"]) == clean_alias for z in existing):
        raise HTTPException(409, f"이미 동일한 이름의 구역('{clean_alias}')이 존재합니다.")

    # 상위 구역 이름 변경 시 하위 구역 경로 충돌 사전 차단
    if old_alias != clean_alias:
        moving_ids = {zone_id}
        projected = set()
        for z in existing:
            if z["alias"].startswith(f"{old_alias}/"):
                moving_ids.add(z["zone_id"])
                projected.add(f"{clean_alias}{z['alias'][len(old_alias):]}")
        for z in existing:
            if z["zone_id"] not in moving_ids and _normalize_alias_path(z["alias"]) in projected:
                raise HTTPException(409, f"하위 구역 경로('{z['alias']}')가 기존 구역과 중복됩니다.")

    _ensure_parent_zones(clean_alias)
    updated = _or_404(db.update_zone_alias(zone_id, clean_alias), "해당 구역을 찾을 수 없습니다.")
    ws_manager.broadcast_threadsafe({"type": "zones_updated", "data": updated})
    return updated


@app.delete("/api/zones/{zone_id}")
def delete_zone(zone_id: str) -> dict:
    if zone_id == "default":
        raise HTTPException(400, "기본 구역('default')은 삭제할 수 없습니다.")
    _or_404(db.delete_zone(zone_id), "해당 구역을 찾을 수 없습니다.")
    ws_manager.broadcast_threadsafe({"type": "zones_updated", "data": {"zone_id": zone_id, "deleted": True}})
    return {"deleted": True, "zone_id": zone_id}


@app.post("/api/zones/{zone_id}/power")
def control_zone_power(zone_id: str, payload: PowerCommand) -> dict:
    if not mqtt_worker.is_connected:
        raise HTTPException(503, "MQTT 브로커에 연결되어 있지 않습니다.")

    action = f"POWER_{payload.power}"
    online_devices = [d for d in db.get_all_devices() if d["status"] == "ONLINE"]
    resolved_zones = db.resolve_target_zone_ids(zone_id)

    if resolved_zones is None:
        target_label = "전체 구역 (ALL)"
        target_zone_ids = sorted({d["zone_id"] for d in online_devices})
        dispatched_ids = [d["device_id"] for d in online_devices]
    else:
        if not resolved_zones:
            raise HTTPException(404, "해당 구역을 찾을 수 없습니다.")
        target_zone_ids = resolved_zones
        zone_set = set(target_zone_ids)
        if zone_id.startswith("group:"):
            target_label = f"상위 구역({zone_id[6:].strip()})"
        else:
            zone = db.get_zone(zone_id)
            target_label = zone["alias"] if zone else zone_id
        dispatched_ids = [d["device_id"] for d in online_devices if d["zone_id"] in zone_set]

    for zid in target_zone_ids:
        mqtt_worker.publish_command(topic=f"zones/{zid}/command", action=action, wait_ack=False)

    _log_event(
        None,
        "MANUAL",
        f"구역 브로드캐스트 제어({target_label} · {len(target_zone_ids)}개 구역) -> {payload.power} (대상 {len(dispatched_ids)}대)",
    )
    return {
        "zone_id": zone_id,
        "action": action,
        "target_zones": target_zone_ids,
        "target_count": len(dispatched_ids),
        "dispatched_ids": dispatched_ids,
    }


@app.get("/api/zones/{zone_id}/telemetry")
def get_zone_telemetry(zone_id: str, minutes: int = Query(60, ge=5, le=1440)) -> list[dict]:
    return db.get_zone_telemetry_history(zone_id=zone_id, minutes=minutes)


# --- 기기 API ---
@app.get("/api/devices")
def list_devices(zone_id: str | None = None) -> list[dict]:
    devices = db.get_all_devices()
    targets = db.resolve_target_zone_ids(zone_id)
    if targets is None:
        return devices
    target_set = set(targets)
    return [d for d in devices if d["zone_id"] in target_set]


@app.post("/api/devices/{device_id}/power")
def control_device_power(device_id: str, payload: PowerCommand) -> dict:
    dev = _or_404(db.get_device(device_id), "기기를 찾을 수 없습니다.")
    if dev["status"] != "ONLINE":
        raise HTTPException(409, "기기가 현재 오프라인 상태입니다.")
    if not mqtt_worker.is_connected:
        raise HTTPException(503, "MQTT 브로커에 연결되어 있지 않습니다.")

    res = mqtt_worker.publish_command(
        f"devices/{device_id}/command",
        f"POWER_{payload.power}",
        expected_devices=[device_id],
        wait_ack=True,
    )
    resp = res.get("responses", {}).get(device_id)
    if not resp:
        raise HTTPException(504, "기기 응답 시간 초과 (Timeout 3s)")
    if resp.get("action") == "NACK":
        raise HTTPException(409, f"제어 거부됨: {resp.get('reason') or '조건 불일치'}")
    return {"device_id": device_id, "action": resp["action"], "power_state": resp["power_state"]}


@app.patch("/api/devices/bulk")
def bulk_update_devices(payload: BulkDeviceUpdateRequest) -> dict:
    if payload.zone_id is None and payload.mode is None:
        raise HTTPException(400, "변경할 구역(zone_id) 또는 모드(mode)를 지정해 주세요.")
    if payload.zone_id is not None and not db.get_zone(payload.zone_id):
        raise HTTPException(404, "대상 구역을 찾을 수 없습니다.")

    updated = db.bulk_update_devices(payload.device_ids, payload.zone_id, payload.mode)
    for item in updated:
        _sync_device_config(item)
    _log_event(None, "MANUAL", f"기기 {len(updated)}대 일괄 설정 변경")
    return {"updated_count": len(updated), "devices": updated}


@app.post("/api/devices/bulk-power", status_code=202)
def bulk_control_devices_power(payload: BulkDevicePowerRequest) -> dict:
    if not mqtt_worker.is_connected:
        raise HTTPException(503, "MQTT 브로커에 연결되어 있지 않습니다.")

    action = f"POWER_{payload.power}"
    online_set = {d["device_id"] for d in db.get_all_devices() if d["status"] == "ONLINE"}
    dispatched = [did for did in payload.device_ids if did in online_set]
    skipped = [did for did in payload.device_ids if did not in online_set]

    for did in dispatched:
        mqtt_worker.publish_command(f"devices/{did}/command", action, wait_ack=False)

    _log_event(None, "MANUAL", f"선택 기기 {len(dispatched)}대 일괄 전원 제어 -> {payload.power}")
    return {"action": action, "dispatched_ids": dispatched, "skipped_offline_ids": skipped}


@app.post("/api/devices/bulk-delete")
def bulk_remove_devices(payload: BulkDeviceDeleteRequest) -> dict:
    cnt = db.bulk_delete_devices(payload.device_ids)
    _log_event(None, "MANUAL", f"선택 기기 {cnt}대 일괄 삭제")
    ws_manager.broadcast_threadsafe({"type": "devices_deleted", "data": {"device_ids": payload.device_ids}})
    return {"deleted_count": cnt, "device_ids": payload.device_ids}


@app.patch("/api/devices/{device_id}/config")
def update_device_config(device_id: str, payload: DeviceConfigUpdate) -> dict:
    if payload.zone_id is not None and not db.get_zone(payload.zone_id):
        raise HTTPException(404, "대상 구역을 찾을 수 없습니다.")

    updated = _or_404(
        db.update_device_config(device_id, payload.alias, payload.zone_id, payload.mode),
        "기기를 찾을 수 없습니다.",
    )
    if payload.zone_id is not None or payload.mode is not None:
        _sync_device_config(updated)
    else:
        ws_manager.broadcast_threadsafe({"type": "device_config", "data": updated})
    return updated


@app.delete("/api/devices/{device_id}")
def remove_device(device_id: str) -> dict:
    _or_404(db.delete_device(device_id), "기기를 찾을 수 없습니다.")
    ws_manager.broadcast_threadsafe({"type": "devices_deleted", "data": {"device_ids": [device_id]}})
    return {"deleted": True, "device_id": device_id}


@app.get("/api/devices/{device_id}/telemetry")
def get_device_telemetry(device_id: str, minutes: int = Query(60, ge=5, le=1440)) -> list[dict]:
    return db.get_telemetry_history(device_id, minutes)


# --- 자동화 & 예약 API ---
@app.get("/api/automations")
def list_all_automations() -> list[dict]:
    return db.get_all_automations()


@app.post("/api/schedules", status_code=201)
def create_schedule(p: SchedulePayload) -> dict:
    cron_expr = _validate_cron_expr(p.cron_expr)
    _validate_policy_targets(p.is_all, p.device_ids, p.zone_ids)
    res = db.create_schedule(p.name, p.action, cron_expr, p.is_all, p.device_ids, p.zone_ids, p.enabled)
    automation_scheduler.reload_schedules()
    return res


@app.put("/api/schedules/{schedule_id}")
def update_schedule(schedule_id: int, p: SchedulePayload) -> dict:
    cron_expr = _validate_cron_expr(p.cron_expr)
    _validate_policy_targets(p.is_all, p.device_ids, p.zone_ids)
    res = _or_404(
        db.update_schedule(schedule_id, p.name, p.action, cron_expr, p.is_all, p.device_ids, p.zone_ids, p.enabled),
        "예약 스케줄을 찾을 수 없습니다.",
    )
    automation_scheduler.reload_schedules()
    return res


@app.patch("/api/schedules/{schedule_id}/toggle")
def toggle_schedule(schedule_id: int, p: PolicyToggle) -> dict:
    res = _or_404(db.toggle_schedule(schedule_id, p.enabled), "예약 스케줄을 찾을 수 없습니다.")
    automation_scheduler.reload_schedules()
    return res


@app.delete("/api/schedules/{schedule_id}")
def delete_schedule(schedule_id: int) -> dict:
    _or_404(db.delete_schedule(schedule_id), "예약 스케줄을 찾을 수 없습니다.")
    automation_scheduler.reload_schedules()
    return {"deleted": True, "id": schedule_id}


@app.post("/api/automation-rules", status_code=201)
def create_rule(p: AutomationRulePayload) -> dict:
    _validate_policy_targets(p.is_all, p.device_ids, p.zone_ids)
    return db.create_automation_rule(
        p.name, p.condition_type, p.threshold_w, p.duration_sec, p.action, p.is_all, p.device_ids, p.zone_ids, p.enabled
    )


@app.put("/api/automation-rules/{rule_id}")
def update_rule(rule_id: int, p: AutomationRulePayload) -> dict:
    _validate_policy_targets(p.is_all, p.device_ids, p.zone_ids)
    res = _or_404(
        db.update_automation_rule(
            rule_id, p.name, p.condition_type, p.threshold_w, p.duration_sec, p.action, p.is_all, p.device_ids, p.zone_ids, p.enabled
        ),
        "자동 차단 규칙을 찾을 수 없습니다.",
    )
    automation_scheduler.reset_rule_state(rule_id)
    return res


@app.patch("/api/automation-rules/{rule_id}/toggle")
def toggle_rule(rule_id: int, p: PolicyToggle) -> dict:
    res = _or_404(db.toggle_automation_rule(rule_id, p.enabled), "자동 차단 규칙을 찾을 수 없습니다.")
    automation_scheduler.reset_rule_state(rule_id)
    return res


@app.delete("/api/automation-rules/{rule_id}")
def delete_rule(rule_id: int) -> dict:
    _or_404(db.delete_automation_rule(rule_id), "자동 차단 규칙을 찾을 수 없습니다.")
    automation_scheduler.reset_rule_state(rule_id)
    return {"deleted": True, "id": rule_id}


# --- 리포트 & 정적 대시보드 ---
@app.get("/api/reports/daily")
def get_daily_report(days: int = Query(30, ge=1, le=365), zone_id: str | None = None) -> list[dict]:
    return db.get_daily_energy_report(days=days, zone_id=None if (not zone_id or zone_id == "ALL") else zone_id)


@app.get("/api/events")
def list_recent_events(limit: int = Query(50, ge=1, le=500)) -> list[dict]:
    return db.get_recent_events(limit)


STATIC_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")
os.makedirs(STATIC_DIR, exist_ok=True)
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


@app.get("/")
def serve_dashboard():
    index_path = os.path.join(STATIC_DIR, "index.html")
    if not os.path.exists(index_path):
        raise HTTPException(404, "대시보드 페이지(index.html)를 찾을 수 없습니다.")
    return FileResponse(index_path)