# Smart Power Monitoring System (ESP32 Smart Plug)
스마트 플러그의 ESP32 펌웨어<br>
라즈베리파이(MQTT 브로커/중앙 서버)와 연동하여 실시간 전력(전류·소비전력)을 모니터링하고, 원격 및 현장 제어를 지원

---

## 1. 주요 기능

* 실시간 전력 계측 및 하이브리드 전송: ACS712 전류 센서을 기반으로 전류(A) 및 소비전력(W)을 산출합니다. 전력 급변(`±5W` 이상) 시 최소 1초 간격으로 즉시 발행하고, 평시에는 10초 주기로 하트비트를 전송합니다.
* 원격 / 현장 제어 및 제어 모드 잠금 (`All` / `RemoteOnly`): MQTT 명령을 통한 원격 전원 제어(`POWER_ON`, `POWER_OFF`)와 현장 택트 버튼 토글을 지원합니다. `RemoteOnly` 모드 활성화 시 현장 물리 버튼 조작을 차단하고 LED 3회 점멸로 경고합니다.
* 구역(Zone) 기반 일괄 제어: 개별 장치 토픽(`devices/{device_id}/command`)과 구역 토픽(`zones/{zone}/command`)을 동시에 구독하여 다수 플러그의 동시 제어를 지원합니다.
* 무선 설정 포털 (Captive Portal) & 공장 초기화: Wi-Fi 또는 MQTT 브로커 연결이 30초(3회) 이상 실패하면 자동으로 AP 모드(`SmartPlug_Setup_XXXXXX`)와 웹 설정 페이지를 열어 장애 원인을 안내하고 재설정을 지원합니다. 물리 버튼을 5초 이상 길게 누르면 NVS 설정을 초기화하고 재부팅합니다.

---

## 2. 디렉터리 구조

```text
Smart-Power-Monitoring-System/
├── ESP32/
│   ├── platformio.ini              # PlatformIO 빌드 및 라이브러리 설정
│   └── src/
│       ├── main.cpp                # 모듈 조립, 버튼/MQTT 콜백 바인딩 및 메인 루프
│       ├── config/
│       │   ├── ConfigManager.h/cpp # NVS(Preferences) 비휘발성 설정 관리
│       │   └── CredentialsSample.h # 기본 Wi-Fi / 브로커 설정 템플릿
│       ├── hardware/
│       │   ├── ButtonHandler.h/cpp # 디바운싱, 싱글/더블 클릭 및 5초 롱프레스 감지
│       │   ├── LedControl.h/cpp    # 논블로킹 상시 상태 및 알림 점멸 제어
│       │   ├── PowerControl.h/cpp  # 릴레이 제어 및 RemoteOnly 모드 차단 로직
│       │   └── PowerMonitor.h/cpp  # ACS712 ADC 샘플링 및 RMS 전력 계산
│       └── network/
│           ├── ConnectManager.h/cpp# Wi-Fi 상태 머신 및 Captive Portal 웹 서버
│           └── MqttHandler.h/cpp   # PubSubClient 기반 MQTT 발행/구독/명령 처리
└── rpi/                            # 라즈베리파이 중앙 서버 및 브로커 연동 (예정)

```

---

## 3. 하드웨어 핀 맵 및 파라미터

| 구분 | GPIO 핀 | 비고 |
| --- | --- | --- |
| **ACS712 전류 센서** | `GPIO 34` (ADC1) | 20A 모델(`100mV/A`), 1kΩ + 2kΩ 분압 배선 (`역보정 비율 1.5`) |
| **릴레이 제어** | `GPIO 26` | Active LOW (`LOW` 출력 시 전원 ON) |
| **택트 버튼** | `GPIO 18` | 내부 풀업(`INPUT_PULLUP`), Active LOW |
| **상태 표시 LED** | `GPIO 19` | Active HIGH (전원 상태 표시 및 경고/초기화 점멸) |

---

## 4. MQTT 통신 프로토콜

`{device_id}`는 ESP32의 eFuse MAC 주소 하위 3바이트를 조합한 고유 ID(`ESP32_XXXXXX`)를 사용합니다.

### 발행 (Publish: ESP32 → Server)

| 토픽 | Retain | 설명 |
| :--- | :---: | :--- |
| `sensors/{device_id}/telemetry` | `false` | 실시간 전력 계측 데이터 (`current_a`, `power_w`, `voltage_v`, `power_state`) |
| `devices/{device_id}/status` | `true` | 브로커 접속(`CONNECT`) 및 비정상 종료 유언장(`DISCONNECT`) |
| `devices/{device_id}/status` | `false` | 원격 명령 처리 결과(`ACK`/`NACK`) 및 현장 수동 조작(`MANUAL`) 보고 |
| `devices/{device_id}/config_request` | `false` | 부팅/재접속 직후 서버에 최신 설정 동기화 요청 |
```json
// 1. sensors/{device_id}/telemetry
{"device_id": "ESP32_89BACD", "current_a": 0.45, "power_w": 99.0, "voltage_v": 220.0, "power_state": "ON"}

// 2. devices/{device_id}/status (Retain: true)
{"device_id": "ESP32_89BACD", "status": "ONLINE", "action": "CONNECT"}

// 3. devices/{device_id}/status (Retain: false)
{"device_id": "ESP32_89BACD", "status": "ONLINE", "action": "ACK", "command": "CONFIG_UPDATED", "zone": "living_room", "mode": "RemoteOnly"}

// 4. devices/{device_id}/config_request
{"device_id": "ESP32_89BACD"}
```

### 구독 (Subscribe: Server → ESP32)

| 토픽 | QoS | 설명 |
| :--- | :---: | :--- |
| `devices/{device_id}/command` | `0` | 개별 장치 전원 제어(`POWER_ON`/`POWER_OFF`) 및 설정 변경(`CONFIG_UPDATE`) |
| `zones/{zone}/command` | `0` | 동일 구역(`zone`) 내 다수 장치 일괄 제어(`POWER_ON`/`POWER_OFF`) |

**페이로드 예시:**
```json
// 1. 전원 제어
{"command": "POWER_ON"}

// 2. 설정 업데이트 (target: "ALL" | "ZONE" | "MODE")
{
  "command": "CONFIG_UPDATE",
  "target": "ALL",
  "zone": "living_room",
  "mode": "RemoteOnly"
}
```

---

## 5. 빌드 및 실행 방법

1. 기본 자격증명 파일 생성 (선택):
    `ESP32/src/config/CredentialsSample.h`를 복사하여 같은 경로에 `Credentials.h`를 생성하고 초기 Wi-Fi 및 브로커 정보를 입력합니다. 

1. 펌웨어 빌드 및 업로드 (PlatformIO):
    ```bash
    cd ESP32
    pio run --target upload
    pio device monitor -b 115200
    ```
    
1. **초기 네트워크 설정:**
    초기 부팅 시 Wi-Fi에 연결할 수 없으면 스마트폰이나 PC에서 `SmartPlug_Setup_XXXXXX` Wi-Fi에 접속한 뒤 브라우저에서 공유기 정보와 MQTT 브로커 IP/포트를 저장합니다.
