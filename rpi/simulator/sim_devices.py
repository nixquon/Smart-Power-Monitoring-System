import json
import os
import random
import threading
import time

import paho.mqtt.client as mqtt
import paho.mqtt.enums as mqtt_enums

MQTT_HOST = os.getenv("MQTT_HOST", "mosquitto")
MQTT_PORT = int(os.getenv("MQTT_PORT", "1883"))


class VirtualSmartPlug:
    def __init__(self, device_id: str, zone: str, base_watts: float, jitter_watts: float) -> None:
        self.device_id = device_id
        self.zone = zone
        self.mode = "All"  # "All" 또는 "RemoteOnly"
        self.power_on = True
        self.base_watts = base_watts
        self.jitter_watts = jitter_watts
        self.voltage_v = 220.0

        self.last_published_w = -999.0
        self.last_telemetry_time = 0.0

        # 토픽 구성 (ESP32 MqttHandler.cpp 규격과 100% 일치)
        self.topic_telemetry = f"sensors/{self.device_id}/telemetry"
        self.topic_status = f"devices/{self.device_id}/status"
        self.topic_config_req = f"devices/{self.device_id}/config_request"
        self.topic_device_cmd = f"devices/{self.device_id}/command"
        self.topic_zone_cmd = f"zones/{self.zone}/command"

        self.client = mqtt.Client(
            callback_api_version=mqtt_enums.CallbackAPIVersion.VERSION2,
            client_id=self.device_id,
        )
        self.client.on_connect = self._on_connect
        self.client.on_message = self._on_message
        self.client.reconnect_delay_set(min_delay=1, max_delay=30)

        # LWT(유언장) 설정 (Retain=True)
        lwt_payload = json.dumps(
            {
                "device_id": self.device_id,
                "status": "OFFLINE",
                "action": "DISCONNECT",
            }
        )
        self.client.will_set(self.topic_status, payload=lwt_payload, qos=1, retain=True)

    def _on_connect(self, client, userdata, flags, reason_code, properties) -> None:
        if reason_code == 0:
            print(f"[{self.device_id}] 브로커 연결 성공 (Zone: {self.zone})")
            client.subscribe(self.topic_device_cmd, qos=1)
            client.subscribe(self.topic_zone_cmd, qos=1)

            # ONLINE 상태 발행 (Retain=True)
            client.publish(
                self.topic_status,
                json.dumps({"device_id": self.device_id, "status": "ONLINE", "action": "CONNECT"}),
                qos=1,
                retain=True,
            )
            # 초기 설정 동기화 요청
            client.publish(
                self.topic_config_req,
                json.dumps({"device_id": self.device_id}),
                qos=1,
                retain=False,
            )
        else:
            print(f"[{self.device_id}] 연결 실패: {reason_code}")

    def _publish_ack(self, action: str, command: str = "", include_power: bool = False, reason: str = "") -> None:
        payload: dict[str, str] = {
            "device_id": self.device_id,
            "status": "ONLINE",
            "action": action,
            "zone": self.zone,
            "mode": self.mode,
        }
        if command:
            payload["command"] = command
        if include_power:
            payload["power_state"] = "ON" if self.power_on else "OFF"
        if reason:
            payload["reason"] = reason
        self.client.publish(self.topic_status, json.dumps(payload), qos=1, retain=False)

    def simulate_physical_button(self) -> None:
        """현장 물리 버튼 조작 시뮬레이션 (RemoteOnly 모드 시 NACK 반환)."""
        if self.mode == "RemoteOnly":
            print(f"[{self.device_id}] 물리 버튼 차단됨 (RemoteOnly)")
            self._publish_ack("NACK", reason="RemoteOnly 모드에서는 현장 버튼이 잠겨 있습니다.")
            return
        self.power_on = not self.power_on
        self.last_telemetry_time = 0.0
        print(f"[{self.device_id}] 현장 물리 버튼 -> {'ON' if self.power_on else 'OFF'}")
        self._publish_ack("MANUAL", include_power=True)

    def _update_zone(self, new_zone: str) -> bool:
        if not new_zone:
            return False
        if new_zone == self.zone:
            return True

        self.client.unsubscribe(self.topic_zone_cmd)
        self.zone = new_zone
        self.topic_zone_cmd = f"zones/{self.zone}/command"
        self.client.subscribe(self.topic_zone_cmd, qos=1)
        print(f"[{self.device_id}] 구역 변경 완료 -> {self.zone}")
        return True

    def _on_message(self, client, userdata, msg) -> None:
        try:
            doc = json.loads(msg.payload.decode("utf-8"))
        except Exception as e:
            print(f"[{self.device_id}] JSON 파싱 실패: {e}")
            return

        command = doc.get("command", "")

        if command == "POWER_ON":
            self.power_on = True
            self.last_telemetry_time = 0.0
            print(f"[{self.device_id}] 원격 명령 -> POWER_ON")
            self._publish_ack("ACK", "POWER_ON", include_power=True)

        elif command == "POWER_OFF":
            self.power_on = False
            self.last_telemetry_time = 0.0
            print(f"[{self.device_id}] 원격 명령 -> POWER_OFF")
            self._publish_ack("ACK", "POWER_OFF", include_power=True)

        elif command == "CONFIG_UPDATE":
            target = doc.get("target", "")
            is_valid = False
            is_success = True

            if target in ("ALL", "ZONE"):
                is_valid = True
                if not self._update_zone(doc.get("zone", "")):
                    is_success = False

            if target in ("ALL", "MODE"):
                is_valid = True
                mode = str(doc.get("mode", "")).strip()
                if mode.lower() == "all":
                    self.mode = "All"
                elif mode.lower() == "remoteonly":
                    self.mode = "RemoteOnly"
                else:
                    is_success = False

            if is_valid and is_success:
                print(f"[{self.device_id}] 설정 업데이트 완료 (Zone={self.zone}, Mode={self.mode})")
                self._publish_ack("ACK", "CONFIG_UPDATED")
            else:
                self._publish_ack("NACK", "CONFIG_UPDATED", reason="잘못된 CONFIG_UPDATE 인자")

    def start(self) -> None:
        while True:
            try:
                self.client.connect(MQTT_HOST, MQTT_PORT, keepalive=60)
                break
            except Exception as e:
                print(f"[{self.device_id}] 브로커 대기 중... ({e})")
                time.sleep(2)

        self.client.loop_start()

        # 하이브리드 텔레메트리 발행 루프 (급변 5W 이상 시 1초 간격 / 평시 10초 하트비트)
        while True:
            now = time.time()
            if self.power_on:
                power_w = max(0.0, self.base_watts + random.uniform(-self.jitter_watts, self.jitter_watts))
            else:
                power_w = 0.0

            current_a = power_w / self.voltage_v

            is_significant = (abs(power_w - self.last_published_w) >= 5.0) and (now - self.last_telemetry_time >= 1.0)
            is_heartbeat = (now - self.last_telemetry_time >= 10.0)

            if is_significant or is_heartbeat:
                self.last_telemetry_time = now
                self.last_published_w = power_w

                payload = {
                    "device_id": self.device_id,
                    "current_a": round(current_a, 2),
                    "power_w": round(power_w, 1),
                    "voltage_v": self.voltage_v,
                    "power_state": "ON" if self.power_on else "OFF",
                }
                self.client.publish(self.topic_telemetry, json.dumps(payload), qos=0, retain=False)
                print(
                    f"[{self.device_id} | {self.zone}] Telemetry: {payload['power_state']} | {payload['current_a']}A | {payload['power_w']}W"
                )

            time.sleep(1.0)


if __name__ == "__main__":
    # 가상 스마트 플러그 14대 구성 (전산실 5대 + 301호 실험실 4대 + 1층 행정실 3대 + 미배치 2대)
    virtual_devices = [
        # 1. 제1전산실 (5대)
        VirtualSmartPlug("ESP32_101001", zone="lab_pc_1", base_watts=190.0, jitter_watts=40.0),
        VirtualSmartPlug("ESP32_101002", zone="lab_pc_1", base_watts=210.0, jitter_watts=45.0),
        VirtualSmartPlug("ESP32_101003", zone="lab_pc_1", base_watts=175.0, jitter_watts=35.0),
        VirtualSmartPlug("ESP32_101004", zone="lab_pc_1", base_watts=220.0, jitter_watts=50.0),
        VirtualSmartPlug("ESP32_101005", zone="lab_pc_1", base_watts=450.0, jitter_watts=30.0),

        # 2. 301호 실험실 (4대 - 전열기 1대는 과전력 차단 테스트용)
        VirtualSmartPlug("ESP32_301001", zone="lab_301", base_watts=85.0, jitter_watts=10.0),
        VirtualSmartPlug("ESP32_301002", zone="lab_301", base_watts=110.0, jitter_watts=15.0),
        VirtualSmartPlug("ESP32_301003", zone="lab_301", base_watts=95.0, jitter_watts=12.0),
        VirtualSmartPlug("ESP32_301004", zone="lab_301", base_watts=2600.0, jitter_watts=50.0),

        # 3. 1층 행정실 (3대 - 2대는 대기전력 차단 테스트용)
        VirtualSmartPlug("ESP32_201001", zone="office_101", base_watts=140.0, jitter_watts=20.0),
        VirtualSmartPlug("ESP32_201002", zone="office_101", base_watts=3.2, jitter_watts=0.4),
        VirtualSmartPlug("ESP32_201003", zone="office_101", base_watts=4.1, jitter_watts=0.5),

        # 4. 미배치 신규 기기 (2대)
        VirtualSmartPlug("ESP32_999001", zone="default", base_watts=50.0, jitter_watts=5.0),
        VirtualSmartPlug("ESP32_999002", zone="default", base_watts=60.0, jitter_watts=5.0),
    ]

    for dev in virtual_devices:
        t = threading.Thread(target=dev.start, daemon=True)
        t.start()

    # 메인 스레드 유지
    while True:
        time.sleep(60)