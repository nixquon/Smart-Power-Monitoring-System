#ifndef POWER_MONITOR_H
#define POWER_MONITOR_H

#include <Arduino.h>

class PowerMonitor {
public:
    /**
     * @param adcPin            ACS712 분압 출력이 연결된 ADC1 핀 (예: GPIO 34)
     * @param sensitivity       ACS712 모듈 감도 (mV/A) - 5A형: 185.0, 20A형: 100.0, 30A형: 66.0
     * @param dividerRatio      전압 분배 역보정 비율 (1:2 분압 시 3.0 / 2.0 = 1.5)
     * @param acVoltage         기준 교류 전압 (한국 표준 220.0V)
     * @param noiseThresholdA   노이즈 처리 기준값 (기본 0.02A, 약 4.4.W)
     */
    PowerMonitor(uint8_t adcPin,
                 float sensitivity = 100.0f,
                 float dividerRatio = 1.5f,
                 float acVoltage = 220.0f,
                 float noiseThresholdA = 0.02f);

    void begin();

    // loop()에서 주기적으로 호출 (내부적으로 샘플링 주기 관리 또는 즉시 측정)
    void update();

    // 측정값 조회 Getter (MqttHandler 텔레메트리 발행용)
    float getCurrentAmps() const;
    float getPowerWatts() const;
    float getVoltage() const;

    // 릴레이 OFF 상태 등에서 현재 무부하 영점 기준값 재보정
    void calibrateZero();

private:
    uint8_t _adcPin;
    float   _sensitivity;    // mV per Amp
    float   _dividerRatio;   // V_actual / V_adc
    float   _acVoltage;      // 기준 전압 (220.0V)
    float   _noiseThresholdA;// 노이즈 기준 값 (A)

    float   _currentAmps;
    float   _powerWatts;
    float   _zeroOffsetMv;   // 무부하 기준 전압 (기본 약 2500mV)

    unsigned long _lastSampleTime;

    static constexpr unsigned long SAMPLE_INTERVAL_MS = 1000; // 1초마다 측정 갱신
    static constexpr unsigned long SAMPLE_WINDOW_MS   = 100;  // 100ms(60Hz 기준 6주기) 동안 RMS 샘플링
};

#endif // POWER_MONITOR_H