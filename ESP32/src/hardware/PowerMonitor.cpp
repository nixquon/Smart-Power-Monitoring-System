#include "PowerMonitor.h"
#include <math.h>

PowerMonitor::PowerMonitor(float sensitivity,
                           float dividerRatio,
                           float acVoltage,
                           float noiseThresholdA)
    : _sensitivity(sensitivity),
      _dividerRatio(dividerRatio),
      _acVoltage(acVoltage),
      _noiseThresholdA(noiseThresholdA),
      _isReady(false),
      _currentAmps(0.0f),
      _powerWatts(0.0f),
      _zeroOffsetMv(2500.0f),
      _lastSampleTime(0) {
}

bool PowerMonitor::begin(uint8_t i2cAddr, int sdaPin, int sclPin) {
    Wire.begin(sdaPin, sclPin);
    if (!_ads.begin(i2cAddr, &Wire)) {
        _isReady = false;
        Serial.printf("[PowerMonitor:ADS1115] 경고: 장치(0x%02X) 미인식 - 배선을 확인하세요.\n", i2cAddr);
        return false;
    }

    _ads.setGain(GAIN_ONE);                // 차동 입력(A0-A1) ±4.096V 범위 설정 (1bit = 0.125mV)
    _ads.setDataRate(RATE_ADS1115_860SPS); // 60Hz 교류 파형 추적용 최고 샘플링 속도
    _isReady = true;

    // 부팅 직후 초기 영점 보정
    calibrateZero();
    Serial.printf("[PowerMonitor:ADS1115] 초기화 완료 (보정: %.2fx, 초기 영점: %.1fmV)\n",
                  _dividerRatio, _zeroOffsetMv);
    return true;
}

void PowerMonitor::calibrateZero() {
    if (!_isReady) return;

    double sumMv = 0.0;
    constexpr int SAMPLES = 100; // 860 SPS 기준 약 115ms 동안 무부하 영점 평균 산출

    for (int i = 0; i < SAMPLES; i++) {
        int16_t raw = _ads.readADC_Differential_0_1();
        sumMv += _ads.computeVolts(raw) * 1000.0f * _dividerRatio;
    }

    _zeroOffsetMv = static_cast<float>(sumMv / SAMPLES);
}

float PowerMonitor::readSampleActualMv() {
    // A0 - A1 차동 전압(mV) 1샘플 읽기
    int16_t raw = _ads.readADC_Differential_0_1();
    return _ads.computeVolts(raw) * 1000.0f * _dividerRatio;
}

float PowerMonitor::measureWindowAmps() {
    // 1. 50ms(60Hz 기준 3파장) 동안 원시 차동 mV 샘플 수집
    // 교류 파형의 대칭성을 이용해 해당 구간의 평균값을 동적 영점(DC Offset)으로 사용
    constexpr int MAX_SAMPLES = 320;
    float samplesMv[MAX_SAMPLES];
    int count = 0;
    double sumMv = 0.0;

    unsigned long startWindow = millis();
    while ((millis() - startWindow < SUB_WINDOW_MS) && (count < MAX_SAMPLES)) {
        float actualMv = readSampleActualMv();
        samplesMv[count++] = actualMv;
        sumMv += actualMv;
    }

    if (count == 0) return 0.0f;

    float dynamicZeroMv = static_cast<float>(sumMv / count);
    _zeroOffsetMv = dynamicZeroMv;

    // 2. RMS(실효) 전압 편차 및 전류(A) 계산
    double sumSq = 0.0;
    for (int i = 0; i < count; i++) {
        float diffMv = samplesMv[i] - dynamicZeroMv;
        sumSq += static_cast<double>(diffMv) * diffMv;
    }

    float rmsMv = sqrt(sumSq / count);
    return rmsMv / _sensitivity;
}

void PowerMonitor::update() {
    if (!_isReady) return;

    unsigned long now = millis();
    if (now - _lastSampleTime < SAMPLE_INTERVAL_MS) {
        return;
    }
    _lastSampleTime = now;

    // 1. 50ms(60Hz 3주기) 3회 연속 측정 후 중앙값(Median) 선택으로 순간 스파이크 제거
    float a = measureWindowAmps();
    float b = measureWindowAmps();
    float c = measureWindowAmps();
    float medianAmps = max(min(a, b), min(max(a, b), c));

    // 2. 노이즈 관측 모드(_noiseThresholdA <= 0.0f)에서는 순수 중앙값 바로 반영
    if (_noiseThresholdA <= 0.0f) {
        _currentAmps = medianAmps;
        _powerWatts  = _currentAmps * _acVoltage;
        return;
    }

    // 3. 무부하 미세 노이즈 차단 (Deadband)
    if (medianAmps < _noiseThresholdA) {
        _currentAmps = 0.0f;
        _powerWatts  = 0.0f;
        return;
    }

    // 4. 부하 급변 시 즉각 반영(Step Bypass), 정상 부하 시 지수이동평균(EMA) 스무딩
    if (_currentAmps == 0.0f || fabsf(medianAmps - _currentAmps) >= STEP_BYPASS_AMPS) {
        _currentAmps = medianAmps;
    } else {
        _currentAmps = (EMA_ALPHA * medianAmps) + ((1.0f - EMA_ALPHA) * _currentAmps);
    }

    _powerWatts = _currentAmps * _acVoltage;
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

bool PowerMonitor::isReady() const {
    return _isReady;
}