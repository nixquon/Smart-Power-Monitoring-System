#include <Arduino.h>
#include <Ticker.h>
#include "config/ConfigManager.h"
#include "network/ConnectManager.h"
#include "network/MqttHandler.h"
#include "hardware/LedControl.h"
#include "hardware/ButtonHandler.h"
#include "hardware/PowerControl.h"
#include "hardware/PowerMonitor.h"

// 1. 하드웨어 핀 및 파라미터 설정
constexpr uint8_t PIN_ADS1115_SDA = 21; // 외장 ADS1115 I2C SDA 핀
constexpr uint8_t PIN_ADS1115_SCL = 22; // 외장 ADS1115 I2C SCL 핀
constexpr uint8_t PIN_RELAY    = 26; // 릴레이 제어 핀
constexpr uint8_t PIN_BUTTON   = 18; // 택트 버튼 핀
constexpr uint8_t PIN_LED      = 19; // 상태 표시 LED 핀

constexpr bool RELAY_ACTIVE_LOW  = true;  // LOW 트리거 릴레이 모듈
constexpr bool BUTTON_ACTIVE_LOW = true;  // 트리거 LOW 버튼
constexpr bool LED_ACTIVE_LOW    = false; // HIGH 트리거 LED

// 전력 센서 파라미터 (20A ACS712, 1:2 분압배선)
constexpr float ACS_SENSITIVITY_MV_A = 100.0f; // 20A 모델: 100.0f
constexpr float VOLTAGE_DIVIDER      = 1.0f;
constexpr float AC_VOLTAGE           = 220.0f; // 한국 표준 교류 전압
constexpr float NOISE_THRESHOLD_A    = 0.01f;   // 노이즈(~2W) 차단

// 2. 모듈 인스턴스 생성
ConfigManager  configMgr;
ConnectManager connectMgr(configMgr);
MqttHandler    mqttHandler(configMgr, connectMgr);

LedControl     statusLed(PIN_LED, LED_ACTIVE_LOW);
ButtonHandler  powerBtn(PIN_BUTTON, BUTTON_ACTIVE_LOW);
PowerControl   powerCtrl(configMgr, statusLed, PIN_RELAY, RELAY_ACTIVE_LOW);
PowerMonitor   powerMonitor(ACS_SENSITIVITY_MV_A,
                               VOLTAGE_DIVIDER,
                               AC_VOLTAGE,
                               NOISE_THRESHOLD_A);
Ticker resetTimer;

// 3. 전력 모니터링 변수
float lastPublishedPowerW = -999.0f;  // 마지막 발행 전력 값
unsigned long lastTelemetryTime = 0;  // 마지막 전력 송신 시간
unsigned long lastCompareLogTime = 0; // 시리얼 비교 출력 타이머

constexpr unsigned long HEARTBEAT_INTERVAL_MS   = 10000; // 변화 없을 시 10초마다 발행
constexpr unsigned long MIN_PUBLISH_INTERVAL_MS = 1000;  // 발행 간격 최소값(1초)
constexpr unsigned long COMPARE_LOG_INTERVAL_MS = 1000;  // 시리얼 비교 출력 주기(1초)
constexpr float POWER_CHANGE_THRESHOLD_W        = 5.0f;  // 5W 이상 변화 시 즉시 발행

void setup() {
    Serial.begin(115200);
    delay(300);
    Serial.println("\n=== SmartPlug 시스템 초기화 시작 ===");

    // 1. NVS config 로드
    configMgr.begin();

    // 2. 하드웨어 모듈 초기화
    statusLed.begin(false); // LED 기본값 OFF
    powerCtrl.begin(false); // 릴레이 기본값 OFF
    powerBtn.begin();

    powerMonitor.begin(0x48, PIN_ADS1115_SDA, PIN_ADS1115_SCL); // 외장 ADS1115 초기화 및 영점 설정

    // 3. 버튼 콜백 등록
    // - 단일 클릭: 수동 전원 토글 (RemoteOnly 모드면 차단됨)
    powerBtn.onClick([]() {
        if (powerCtrl.tryManualToggle()) {
            bool currentState = powerCtrl.isPowerOn();
            mqttHandler.publishManualPowerEvent(currentState); // 전원 변경 보고
        }
    });

    // - 5초 길게 누르기: 공장 초기화 및 재부팅 (Captive Portal 재진입용)
    powerBtn.onLongPress([]() {
        Serial.println("[Main] 버튼 홀드 입력 감지 -> 공장 초기화 및 재부팅");
        statusLed.blink(5, 100);

        resetTimer.once_ms(5 * 2 * 100 + 50, []() { // 지정 시간 이후 초기화 및 재부팅
            configMgr.resetToFactory();
            ESP.restart();
        });
    });

    // 4. MQTT 원격 전원 제어 콜백 등록
    mqttHandler.onPowerCommand([](bool powerOn) {
        powerCtrl.setPower(powerOn);
    });

    // 5. 네트워크 및 MQTT 클라이언트 시작
    connectMgr.begin();
    mqttHandler.begin();

    Serial.println("=== SmartPlug 초기화 완료 ===");
}

void loop() {
    // 1. 하드웨어 입력/출력 및 센서 갱신
    powerBtn.loop();
    statusLed.loop();
    powerMonitor.update();

    // 2. Wi-Fi 및 Captive Portal 상태 관리
    connectMgr.loop();

    // 3. MQTT 브로커 연결 유지 및 수신 메시지 처리
    mqttHandler.loop();

    // 4. 1~10초 주기로 실시간 전력 텔레메트리 발행 및 시리얼 출력
    unsigned long now = millis();
    bool  isOn     = powerCtrl.isPowerOn();
    float currentA = isOn ? powerMonitor.getCurrentAmps() : 0.0f;
    float powerW   = isOn ? powerMonitor.getPowerWatts()  : 0.0f;
    float voltageV = powerMonitor.getVoltage();

    bool isSignificantChange = (fabs(powerW - lastPublishedPowerW) >= POWER_CHANGE_THRESHOLD_W)
                            && (now - lastTelemetryTime >= MIN_PUBLISH_INTERVAL_MS);
    bool isHeartbeatDue      = (now - lastTelemetryTime >= HEARTBEAT_INTERVAL_MS);

    if (isSignificantChange || isHeartbeatDue) { // 급변하거나 10초가 지나면 발행
        lastTelemetryTime = now;
        lastPublishedPowerW = powerW;

        mqttHandler.publishTelemetry(currentA, powerW, voltageV, isOn);
        Serial.printf("[Telemetry] Power: %s | %.3f A | %.1f W\n",
                    isOn ? "ON " : "OFF", currentA, powerW);        
    }
}