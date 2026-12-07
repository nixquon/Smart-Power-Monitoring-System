import json
import os
import queue
import threading
import time
import uuid
from collections.abc import Callable
from typing import Any

import paho.mqtt.client as mqtt
import paho.mqtt.enums as mqtt_enums

from . import database as db

MQTT_BROKER_HOST = os.getenv("MQTT_BROKER_HOST", "localhost")
MQTT_BROKER_PORT = int(os.getenv("MQTT_BROKER_PORT", "1883"))
MQTT_CLIENT_ID = os.getenv("MQTT_CLIENT_ID", f"smartplug_backend_{uuid.uuid4().hex[:6]}")

TelemetryCallback = Callable[[str, str, float, str], None]
WsBroadcaster = Callable[[dict[str, Any]], None]


class MqttWorker:
    def __init__(self) -> None:
        self.client = mqtt.Client(
            callback_api_version=mqtt_enums.CallbackAPIVersion.VERSION2,
            client_id=MQTT_CLIENT_ID,
            clean_session=True,
        )
        self.client.on_connect = self._on_connect
        self.client.on_disconnect = self._on_disconnect
        self.client.on_message = self._on_message

        self._ack_lock = threading.Lock()
        self._pending_acks: dict[tuple[str, str], dict] = {}
        self.is_connected = False
        self._on_telemetry: TelemetryCallback | None = None
        self._broadcast: WsBroadcaster = lambda _: None

        self._priority_queue: queue.Queue[tuple[str | None, bytes | None]] = queue.Queue()
        self._telemetry_queue: queue.Queue[tuple[str, bytes]] = queue.Queue(maxsize=1000)
        self._running = False
        self._thread: threading.Thread | None = None

    def set_telemetry_callback(self, cb: TelemetryCallback) -> None:
        self._on_telemetry = cb

    def set_ws_broadcaster(self, broadcaster: WsBroadcaster) -> None:
        self._broadcast = broadcaster

    def start(self) -> None:
        if not self._running:
            self._running = True
            self._thread = threading.Thread(target=self._process_queues, name="mqtt-db-worker", daemon=True)
            self._thread.start()
        self.client.reconnect_delay_set(min_delay=1, max_delay=30)
        try:
            self.client.connect_async(MQTT_BROKER_HOST, MQTT_BROKER_PORT, keepalive=60)
            self.client.loop_start()
        except Exception as e:
            print(f"[MQTT] 초기 연결 오류: {e}")

    def stop(self) -> None:
        self._running = False
        self._priority_queue.put((None, None))
        if self._thread and self._thread.is_alive():
            self._thread.join(timeout=2.0)
        self.client.loop_stop()
        try:
            self.client.disconnect()
        except Exception:
            pass

    def _on_connect(self, client, userdata, flags, reason_code, properties) -> None:
        if reason_code == 0:
            self.is_connected = True
            print(f"[MQTT] 브로커 연결 성공 ({MQTT_BROKER_HOST}:{MQTT_BROKER_PORT})")
            client.subscribe("devices/+/status", qos=1)
            client.subscribe("sensors/+/telemetry", qos=0)
            client.subscribe("devices/+/config_request", qos=1)
            self._broadcast({"type": "mqtt_status", "data": {"mqtt_connected": True}})
        else:
            self.is_connected = False
            print(f"[MQTT] 브로커 연결 실패 (code={reason_code})")
            self._broadcast({"type": "mqtt_status", "data": {"mqtt_connected": False}})

    def _on_disconnect(self, client, userdata, flags, reason_code, properties) -> None:
        self.is_connected = False
        print(f"[MQTT] 브로커 연결 끊김 (code={reason_code}) - 자동 재연결 대기")
        self._broadcast({"type": "mqtt_status", "data": {"mqtt_connected": False}})

    def _on_message(self, client, userdata, msg) -> None:
        parts = msg.topic.split("/")
        if len(parts) != 3 or parts[0] not in ("devices", "sensors"):
            return
        if parts[0] == "sensors" and parts[2] == "telemetry":
            if self._telemetry_queue.full():
                try:
                    self._telemetry_queue.get_nowait()
                except queue.Empty:
                    pass
            try:
                self._telemetry_queue.put_nowait((msg.topic, msg.payload))
            except queue.Full:
                pass
        else:
            self._priority_queue.put((msg.topic, msg.payload))

    @staticmethod
    def _parse_json(raw: bytes, topic: str = "") -> dict | None:
        try:
            text = raw.decode("utf-8").strip()
            return json.loads(text) if text else {}
        except Exception as e:
            print(f"[MQTT] JSON 파싱 오류 ({topic}): {e}")
            return None

    def _process_queues(self) -> None:
        while self._running:
            try:
                while self._running:
                    try:
                        topic, raw = self._priority_queue.get_nowait()
                    except queue.Empty:
                        break
                    if topic is None or raw is None:
                        return
                    self._dispatch_priority(topic, raw)

                batch: list[tuple[str, dict]] = []
                try:
                    t0, r0 = self._telemetry_queue.get(timeout=0.05)
                    p0 = self._parse_json(r0, t0)
                    if p0 is not None:
                        batch.append((t0, p0))
                except queue.Empty:
                    continue

                deadline = time.monotonic() + 0.10
                while len(batch) < 64 and time.monotonic() < deadline and self._priority_queue.empty():
                    try:
                        t, r = self._telemetry_queue.get_nowait()
                        p = self._parse_json(r, t)
                        if p is not None:
                            batch.append((t, p))
                    except queue.Empty:
                        break

                self._handle_telemetry_batch(batch)
            except Exception as e:
                print(f"[MQTT] 워커 루프 예외: {e}")

    def _dispatch_priority(self, topic: str, raw: bytes) -> None:
        parts = topic.split("/")
        payload = self._parse_json(raw, topic)
        if len(parts) != 3 or payload is None:
            return
        _, device_id, subtopic = parts
        if subtopic == "status":
            self._handle_status(device_id, payload)
        elif subtopic == "config_request":
            self._handle_config_request(device_id)

    def _handle_telemetry_batch(self, batch: list[tuple[str, dict]]) -> None:
        records: list[dict] = []
        for topic, payload in batch:
            parts = topic.split("/")
            if len(parts) != 3:
                continue
            try:
                pwr_w = max(0.0, float(payload.get("power", payload.get("power_w", 0.0))))
                cur_a = max(0.0, float(payload.get("current", payload.get("current_a", 0.0))))
                volt_v = float(payload.get("voltage", payload.get("voltage_v", 220.0)))
                pwr_state = str(payload.get("power_state", "ON" if pwr_w > 0.5 else "OFF")).upper()
                if pwr_state == "OFF":
                    pwr_w, cur_a = 0.0, 0.0
                records.append(
                    {
                        "device_id": parts[1],
                        "current_a": cur_a,
                        "power_w": pwr_w,
                        "voltage_v": volt_v,
                        "power_state": pwr_state,
                    }
                )
            except Exception as e:
                print(f"[MQTT] 텔레메트리 파싱 오류 ({parts[1]}): {e}")

        for item in db.insert_telemetry_batch(records):
            self._broadcast(
                {
                    "type": "telemetry",
                    "data": {
                        k: item[k]
                        for k in (
                            "device_id",
                            "power_w",
                            "current_a",
                            "voltage_v",
                            "power_state",
                            "status",
                            "today_wh",
                            "timestamp",
                        )
                    },
                }
            )
            if self._on_telemetry:
                self._on_telemetry(item["device_id"], item["zone_id"], item["power_w"], item["power_state"])

    def _handle_status(self, device_id: str, payload: dict) -> None:
        conn_status, action = payload.get("status"), payload.get("action")
        command = payload.get("command", "")
        power_state = payload.get("power_state")
        reason = payload.get("reason", "")

        if conn_status in ("ONLINE", "OFFLINE") and action in (None, "", "CONNECT", "DISCONNECT"):
            db.update_device_status(device_id, conn_status, power_state)
            ev = db.add_event_log(
                device_id,
                "CONNECT" if conn_status == "ONLINE" else "DISCONNECT",
                f"기기 {'온라인 연결됨' if conn_status == 'ONLINE' else '오프라인 단절됨 (LWT)'}",
            )
            self._broadcast(
                {"type": "device_status", "data": {"device_id": device_id, "status": conn_status, "power_state": power_state}}
            )
            self._broadcast({"type": "event_log", "data": ev})
            return

        if action in ("ACK", "NACK", "MANUAL", "CONFIG_UPDATED"):
            should_update_power = power_state in ("ON", "OFF") and action in ("MANUAL", "ACK") and command != "CONFIG_UPDATED"
            db.update_device_status(device_id, "ONLINE", power_state if should_update_power else None)
            msg_map = {
                "MANUAL": ("MANUAL", f"현장 물리 버튼 조작 -> 전원 {power_state}"),
                "NACK": ("NACK", f"제어 명령 거부됨 ({reason or 'RemoteOnly/조건 불일치'})"),
                "CONFIG_UPDATED": ("CONNECT", "기기 설정(구역/모드) 동기화 완료"),
                "ACK": ("CONNECT", "기기 설정(구역/모드) 동기화 완료")
                if command == "CONFIG_UPDATED"
                else ("ACK", f"원격 제어 완료 -> 전원 {power_state}"),
            }
            ev_type, ev_msg = msg_map[action]
            ev = db.add_event_log(device_id, ev_type, ev_msg)
            self._broadcast(
                {
                    "type": "command_ack",
                    "data": {
                        "device_id": device_id,
                        "action": action,
                        "command": command,
                        "power_state": power_state,
                        "reason": reason,
                        "status": "ONLINE",
                    },
                }
            )
            self._broadcast({"type": "event_log", "data": ev})

            if action in ("ACK", "NACK") and command:
                with self._ack_lock:
                    pending = self._pending_acks.get((device_id, command))
                    if pending:
                        pending["responses"][device_id] = {
                            "action": action,
                            "power_state": power_state,
                            "reason": reason,
                        }
                        if len(pending["responses"]) >= pending["expected_count"]:
                            pending["event"].set()

    def _handle_config_request(self, device_id: str) -> None:
        cfg = db.get_or_create_device_config(device_id)
        db.update_device_status(device_id, "ONLINE")
        ev = db.add_event_log(
            device_id,
            "CONNECT",
            f"초기 설정 동기화 응답 전송 (구역: {cfg['zone_alias']}, 모드: {cfg['mode']})",
        )
        self.publish_config_update(device_id, cfg["zone"], cfg["mode"])
        if cfg.get("power_state") in ("ON", "OFF"):
            self.publish_command(f"devices/{device_id}/command", f"POWER_{cfg['power_state']}", wait_ack=False)

        full_dev = db.get_device(device_id)
        if full_dev:
            self._broadcast({"type": "device_config", "data": full_dev})
        else:
            self._broadcast({"type": "device_status", "data": {"device_id": device_id, "status": "ONLINE"}})
        self._broadcast({"type": "event_log", "data": ev})

    def publish_command(
        self,
        topic: str,
        action: str,
        expected_devices: list[str] | None = None,
        wait_ack: bool = True,
        timeout: float = 3.0,
    ) -> dict:
        req_id = uuid.uuid4().hex[:8]
        payload = json.dumps({"command": action})
        if not wait_ack or not expected_devices:
            self.client.publish(topic, payload, qos=1)
            return {"req_id": req_id, "status": "PUBLISHED", "responses": {}}

        event = threading.Event()
        entry = {"event": event, "expected_count": len(expected_devices), "responses": {}}
        with self._ack_lock:
            for d in expected_devices:
                self._pending_acks[(d, action)] = entry
        self.client.publish(topic, payload, qos=1)
        event.wait(timeout=timeout)
        with self._ack_lock:
            for d in expected_devices:
                self._pending_acks.pop((d, action), None)
        return {
            "req_id": req_id,
            "expected_count": len(expected_devices),
            "received_count": len(entry["responses"]),
            "responses": entry["responses"],
        }

    def publish_config_update(self, device_id: str, zone_id: str, mode: str) -> None:
        self.client.publish(
            f"devices/{device_id}/command",
            json.dumps({"command": "CONFIG_UPDATE", "target": "ALL", "zone": zone_id, "mode": mode}),
            qos=1,
        )


mqtt_worker = MqttWorker()