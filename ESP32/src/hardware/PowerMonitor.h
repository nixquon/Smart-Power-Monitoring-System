#ifndef POWER_MONITOR_H
#define POWER_MONITOR_H

#include <Arduino.h>
#include <Wire.h>
#include <Adafruit_ADS1X15.h>

class PowerMonitor {
public:
    /**
     * @param sensitivity       ACS712 모듈 감도 (mV/A) - 5A형: 185.0, 20A형: 100.0, 30A형: 66.0
     * @param dividerRatio      전압 분배 역보정 비율 (1:2 분압 시 3.0 / 2.0 = 1.5)
     * @param acVoltage         기준 교류 전압 (한국 표준 220.0V)
     * @param noiseThresholdA   노이즈 처리 기준값 (기본 0.02A, 약 4.4.W)
     */
    PowerMonitor(float sensitivity = 100.0f,
                 float dividerRatio = 1.5f,
                 float acVoltage = 220.0f,
                 float noiseThresholdA = 0.0f);


    bool begin(uint8_t i2cAddr = 0x48, int sdaPin = 21, int sclPin = 22);

    // loop()에서 주기적으로 호출 (내부적으로 샘플링 주기 관리 또는 즉시 측정)
    void update();

    // 측정값 조회 Getter
    float getCurrentAmps() const;
    float getPowerWatts() const;
    float getVoltage() const;

    // 무부하 영점 보정
    void calibrateZero();
    // 초기화 완료 여부 반환
    bool isReady() const;

private:
    float readSampleActualMv(); // 1회 전압 읽기
    float measureWindowAmps();  // 50ms(60Hz 3주기) RMS 계산

    float   _sensitivity;    // mV per Amp
    float   _dividerRatio;   // V_actual / V_adc
    float   _acVoltage;      // 기준 전압 (220.0V)
    float   _noiseThresholdA;// 노이즈 기준 값 (A)

    Adafruit_ADS1115 _ads;
    bool _isReady;

    float _currentAmps;
    float _powerWatts;
    float _zeroOffsetMv;    // 무부하 기준 전압 (기본 약 2500mV)
    
    unsigned long _lastSampleTime;

    static constexpr unsigned long SAMPLE_INTERVAL_MS = 1000; // 1초 주기 갱신
    static constexpr unsigned long SUB_WINDOW_MS      = 50;   // 60Hz 정확히 3주기(50ms)
    static constexpr float EMA_ALPHA                  = 0.4f; // 정상 부하 스무딩 계수
    static constexpr float STEP_BYPASS_AMPS           = 0.05f;// 급변 시 즉각 반응 기준
};

#endif // POWER_MONITOR_H