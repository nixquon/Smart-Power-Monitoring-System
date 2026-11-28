#include "PowerMonitor.h"
#include <math.h>

PowerMonitor::PowerMonitor(uint8_t adcPin, float sensitivity, float dividerRatio, float acVoltage, float noiseThresholdA)
    : _adcPin(adcPin),
      _sensitivity(sensitivity),
      _dividerRatio(dividerRatio),
      _acVoltage(acVoltage),
      _noiseThresholdA(noiseThresholdA),
      _currentAmps(0.0f),
      _powerWatts(0.0f),
      _zeroOffsetMv(2500.0f),
      _lastSampleTime(0) {
}

void PowerMonitor::begin() {
    pinMode(_adcPin, INPUT);
    analogSetPinAttenuation(_adcPin, ADC_11db); // 최대 ~3.1V~3.3V 범위 측정 설정

    // 부팅 직후 초기 영점 보정
    calibrateZero();
    Serial.printf("[PowerMonitor] 초기화 완료 (Pin: %d, 감도: %.1fmV/A, 초기 영점: %.1fmV)\n",
                  _adcPin, _sensitivity, _zeroOffsetMv);
}

void PowerMonitor::calibrateZero() {
    uint32_t sumMv = 0;
    const int samples = 200;

    for (int i = 0; i < samples; i++) {
        sumMv += analogReadMilliVolts(_adcPin);
        delayMicroseconds(500);
    }

    float avgAdcMv = static_cast<float>(sumMv) / samples;
    _zeroOffsetMv = avgAdcMv * _dividerRatio;
}

void PowerMonitor::update() {
    unsigned long now = millis();
    if (now - _lastSampleTime < SAMPLE_INTERVAL_MS) {
        return;
    }
    _lastSampleTime = now;

    // 1. 100ms(60Hz 기준 6파장) 동안 원시 mV 샘플 수집
    // 교류 파형의 대칭성을 이용해 해당 구간의 평균값을 동적 영점(DC Offset)으로 사용
    constexpr int MAX_SAMPLES = 400;
    float samplesMv[MAX_SAMPLES];
    int count = 0;
    double sumMv = 0.0;

    unsigned long startWindow = millis();
    while ((millis() - startWindow < SAMPLE_WINDOW_MS) && (count < MAX_SAMPLES)) {
        float actualMv = analogReadMilliVolts(_adcPin) * _dividerRatio;
        samplesMv[count++] = actualMv;
        sumMv += actualMv;
        delayMicroseconds(200);
    }

    if (count == 0) return;

    float dynamicZeroMv = static_cast<float>(sumMv / count);
    _zeroOffsetMv = dynamicZeroMv;

    // 2. RMS(실효) 전압 편차 계산
    double sumSq = 0.0;
    for (int i = 0; i < count; i++) {
        float diffMv = samplesMv[i] - dynamicZeroMv;
        sumSq += static_cast<double>(diffMv) * diffMv;
    }

    float rmsMv = sqrt(sumSq / count);
    float amps  = rmsMv / _sensitivity;

    // 3. 무부하 미세 노이즈 차단 (Deadband)
    if (amps < _noiseThresholdA) {
        amps = 0.0f;
    }

    _currentAmps = amps;
    _powerWatts  = _currentAmps * _acVoltage;
}

float PowerMonitor::getCurrentAmps() const {
    return _currentAmps;
}

float PowerMonitor::getPowerWatts() const {
    return _powerWatts;
}

float PowerMonitor::getVoltage() const {
    return _acVoltage;
}