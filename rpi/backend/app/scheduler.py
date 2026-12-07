import threading
import time
from collections.abc import Callable
from typing import Any
from apscheduler.schedulers.background import BackgroundScheduler
from apscheduler.triggers.cron import CronTrigger

from . import database as db
from .mqtt_worker import mqtt_worker

WsBroadcaster = Callable[[dict[str, Any]], None]


class AutomationScheduler:
    def __init__(self) -> None:
        self.scheduler = BackgroundScheduler(timezone="Asia/Seoul")
        self._state_lock = threading.Lock()
        self._condition_started: dict[tuple[int, str], float] = {}
        self._device_turned_on_at: dict[str, float] = {}
        self._last_power_state: dict[str, str] = {}
        self._cached_rules: list[dict] = []
        self._rules_cached_at: float = 0.0
        self._broadcast: WsBroadcaster = lambda _: None

    def set_ws_broadcaster(self, broadcaster: WsBroadcaster) -> None:
        self._broadcast = broadcaster

    def start(self) -> None:
        mqtt_worker.set_telemetry_callback(self.evaluate_automation_rules)
        if not self.scheduler.running:
            self.scheduler.start()
        self.scheduler.add_job(lambda: db.cleanup_old_records(30), CronTrigger(hour=3, minute=0, timezone="Asia/Seoul"), id="sys_cleanup", replace_existing=True)
        self.scheduler.add_job(db.optimize_db, CronTrigger(day_of_week="sun", hour=4, minute=0, timezone="Asia/Seoul"), id="sys_optimize", replace_existing=True)
        self.reload_schedules()

    def shutdown(self) -> None:
        if self.scheduler.running:
            self.scheduler.shutdown(wait=False)

    def reset_rule_state(self, rule_id: int) -> None:
        self._rules_cached_at = 0.0
        with self._state_lock:
            for k in [k for k in self._condition_started if k[0] == rule_id]:
                del self._condition_started[k]

    def reload_schedules(self) -> None:
        for job in self.scheduler.get_jobs():
            if job.id.startswith("user_schedule_"):
                job.remove()
        for sched in db.get_schedules(only_enabled=True):
            parts = sched["cron_expr"].strip().split()
            if len(parts) != 5:
                continue
            try:
                m, h, d, mo, dow = parts
                self.scheduler.add_job(
                    self._execute_schedule,
                    CronTrigger(minute=m, hour=h, day=d, month=mo, day_of_week=dow, timezone="Asia/Seoul"),
                    args=[sched["id"]],
                    id=f"user_schedule_{sched['id']}",
                    replace_existing=True,
                )
            except Exception as e:
                print(f"[SCHEDULER] 스케줄 등록 실패(ID={sched['id']}): {e}")

    def _execute_schedule(self, schedule_id: int) -> None:
        sched = next((s for s in db.get_schedules(only_enabled=True) if s["id"] == schedule_id), None)
        if not sched:
            return
        action = sched["action"]
        p_val = "ON" if action == "POWER_ON" else "OFF"

        if sched["is_all"]:
            for dev in db.get_all_devices():
                if dev["status"] == "ONLINE":
                    mqtt_worker.publish_command(f"devices/{dev['device_id']}/command", action, wait_ack=False)
            ev = db.add_event_log(None, "SCHEDULE", f"[예약 실행] '{sched['name']}' -> 전체 기기 {p_val}")
            self._broadcast({"type": "event_log", "data": ev})
            return

        for tgt in sched.get("targets", []):
            if tgt.get("zone_id"):
                mqtt_worker.publish_command(f"zones/{tgt['zone_id']}/command", action, wait_ack=False)
                ev = db.add_event_log(None, "SCHEDULE", f"[예약 실행] '{sched['name']}' -> 구역({tgt['zone_id']}) {p_val}")
                self._broadcast({"type": "event_log", "data": ev})
            elif tgt.get("device_id"):
                mqtt_worker.publish_command(f"devices/{tgt['device_id']}/command", action, wait_ack=False)
                ev = db.add_event_log(tgt["device_id"], "SCHEDULE", f"[예약 실행] '{sched['name']}' -> {p_val}")
                self._broadcast({"type": "event_log", "data": ev})

    def evaluate_automation_rules(self, device_id: str, zone_id: str, power_w: float, power_state: str) -> None:
        now_mono = time.monotonic()
        with self._state_lock:
            if power_state == "ON" and self._last_power_state.get(device_id) != "ON":
                self._device_turned_on_at[device_id] = now_mono
            self._last_power_state[device_id] = power_state
            if power_state != "ON":
                for k in [k for k in self._condition_started if k[1] == device_id]:
                    del self._condition_started[k]
                return

        if (now_mono - self._rules_cached_at) >= 3.0:
            self._cached_rules = db.get_automation_rules(only_enabled=True)
            self._rules_cached_at = now_mono

        for rule in self._cached_rules:
            rid = rule["id"]
            applies = bool(rule["is_all"]) or any(
                t.get("device_id") == device_id or t.get("zone_id") == zone_id for t in rule.get("targets", [])
            )
            key = (rid, device_id)
            if not applies:
                with self._state_lock:
                    self._condition_started.pop(key, None)
                continue

            cond, threshold, dur = rule["condition_type"], float(rule["threshold_w"]), int(rule["duration_sec"])
            matched = (
                (cond == "UNDER_WATT" and (now_mono - self._device_turned_on_at.get(device_id, 0.0)) >= 15.0 and power_w < threshold)
                or (cond == "OVER_WATT" and power_w > threshold)
            )
            if not matched:
                with self._state_lock:
                    self._condition_started.pop(key, None)
                continue

            trigger = False
            with self._state_lock:
                started = self._condition_started.get(key)
                if started is None:
                    self._condition_started[key] = now_mono
                elif (now_mono - started) >= dur:
                    trigger = True
                    self._condition_started.pop(key, None)

            if trigger:
                reason = "대기전력" if cond == "UNDER_WATT" else "과전력 보호"
                mqtt_worker.publish_command(f"devices/{device_id}/command", "POWER_OFF", wait_ack=False)
                ev = db.add_event_log(device_id, "AUTO_OFF", f"[{reason} 자동 차단] '{rule['name']}' (측정: {power_w:.1f}W / 기준: {threshold:.1f}W)")
                self._broadcast({"type": "event_log", "data": ev})


automation_scheduler = AutomationScheduler()