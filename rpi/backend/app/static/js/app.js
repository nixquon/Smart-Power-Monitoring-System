/**
 * ============================================================================
 * app.js - SPA 뷰 동적 마운트, WebSocket 실시간 브릿지 및 전역 네비게이션
 * ============================================================================
 * [책임 영역]
 *  1. 4개 메뉴 HTML 파셜(`/static/views/*.html`) 지연 로딩 및 Promise 캐싱
 *  2. WebSocket(`/ws`) 연결, 지수 백오프(Exponential Backoff) 재연결 및 상태 배지 갱신
 *  3. 실시간 이벤트(telemetry, device_status, command_ack, event_log) 수신 및
 *     활성 탭별 최소 범위 DOM 부분 갱신 라우팅
 *  4. HTML 인라인 핸들러(`onclick`, `onchange` 등)를 위한 `window` 네임스페이스 바인딩
 */

import {
  state,
  showToast,
  apiFetch,
  syncZoneSelectOptions,
  clearDevicePending,
  clearAllPending,
  evaluateEventForFloatingAlert,
  dismissFloatingAlert,
  closeAllModals,
} from './state.js';
import * as Dashboard from './dashboard.js';
import * as Devices from './devices.js';
import * as Automations from './automations.js';
import * as Reports from './reports.js';

const VIEW_TABS = ['dashboard', 'devices', 'automations', 'reports'];
const mountedViewPromises = new Map();

let wsInstance = null;
let wsReconnectDelay = 1000;
let wsReconnectTimer = null;
let dashboardKpiRafPending = false;

/* =====================================================================
 * 1. 탭 뷰 마운트 및 네비게이션 제어
 * ===================================================================== */
async function ensureViewMounted(tab) {
  if (!VIEW_TABS.includes(tab)) return;
  if (!mountedViewPromises.has(tab)) {
    const p = (async () => {
      const res = await fetch(`/static/views/${tab}.html`);
      if (!res.ok) {
        mountedViewPromises.delete(tab);
        throw new Error(`뷰 로드 실패: ${tab}.html`);
      }
      const html = await res.text();
      const container = document.getElementById(`view-${tab}`);
      if (container) container.innerHTML = html;
    })();
    mountedViewPromises.set(tab, p);
  }
  return mountedViewPromises.get(tab);
}

export async function switchTab(tab, presetZone = null) {
  await ensureViewMounted(tab);
  state.currentTab = tab;

  VIEW_TABS.forEach(t => {
    document.getElementById(`view-${t}`)?.classList.toggle('hidden', t !== tab);
    document.getElementById(`tab-${t}`)?.classList.toggle('active', t === tab);
  });

  if (tab === 'devices' && presetZone) {
    state.selectedTreeNode = presetZone;
    if (presetZone.startsWith('group:')) {
      state.expandedFolders.add(presetZone);
    }
    state.chartTarget = { type: 'ZONE', id: presetZone, label: presetZone };
  }
  await refreshCurrentTab(false);
}

export async function refreshCurrentTab(manual = false) {
  try {
    await ensureViewMounted(state.currentTab);
    await syncZonesAndDevicesCache();

    if (state.currentTab === 'dashboard') await Dashboard.loadDashboard();
    else if (state.currentTab === 'devices') await Devices.loadDevicesView();
    else if (state.currentTab === 'automations') await Automations.loadAutomationsView();
    else if (state.currentTab === 'reports') await Reports.loadReportsAndEvents();

    if (manual) showToast('최신 데이터로 갱신되었습니다.');
  } catch (err) {
    if (manual) showToast(err.message, true);
  }
}

export async function syncZonesAndDevicesCache() {
  const [zones, devices] = await Promise.all([apiFetch('/api/zones'), apiFetch('/api/devices')]);
  state.cachedZones = zones;
  state.cachedDevices = devices;
  syncZoneSelectOptions();
}

/* =====================================================================
 * 2. WebSocket 실시간 연결 및 지수 백오프 자동 재연결
 * ===================================================================== */
function updateConnectionBadge() {
  const badge = document.getElementById('mqttBadge');
  if (!badge) return;

  if (!state.wsConnected) {
    badge.className =
      'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-amber-50 text-amber-700';
    badge.innerHTML =
      '<span class="w-2 h-2 rounded-full bg-amber-500 animate-pulse"></span> 실시간 재연결 중...';
    return;
  }
  if (state.mqttConnected) {
    badge.className =
      'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-700';
    badge.innerHTML = '<span class="w-2 h-2 rounded-full bg-emerald-500"></span> 실시간 연결됨';
  } else {
    badge.className =
      'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-rose-50 text-rose-700';
    badge.innerHTML = '<span class="w-2 h-2 rounded-full bg-rose-500"></span> MQTT 끊김';
  }
}

function connectWebSocket() {
  if (
    wsInstance &&
    (wsInstance.readyState === WebSocket.OPEN || wsInstance.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }

  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${proto}//${window.location.host}/ws`;

  try {
    wsInstance = new WebSocket(wsUrl);
  } catch {
    scheduleWsReconnect();
    return;
  }

  wsInstance.onopen = async () => {
    const wasDisconnected = !state.wsConnected;
    state.wsConnected = true;
    wsReconnectDelay = 1000;
    clearAllPending();
    updateConnectionBadge();
    if (wasDisconnected) await refreshCurrentTab(false);
  };

  wsInstance.onmessage = event => {
    try {
      const msg = JSON.parse(event.data);
      handleRealtimeMessage(msg);
    } catch (e) {
      console.warn('[WS] 메시지 파싱 오류:', e);
    }
  };

  wsInstance.onclose = () => {
    state.wsConnected = false;
    updateConnectionBadge();
    scheduleWsReconnect();
  };

  wsInstance.onerror = () => {
    wsInstance?.close();
  };
}

function scheduleWsReconnect() {
  if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
  wsReconnectTimer = setTimeout(() => {
    connectWebSocket();
    wsReconnectDelay = Math.min(wsReconnectDelay * 1.8, 15000);
  }, wsReconnectDelay);
}

/* =====================================================================
 * 3. 실시간 이벤트 디스패치 및 부분 DOM 패칭
 * ===================================================================== */
function applyImmediateDeviceDOMUpdate(deviceId) {
  if (state.currentTab === 'dashboard') {
    if (!dashboardKpiRafPending) {
      dashboardKpiRafPending = true;
      requestAnimationFrame(() => {
        dashboardKpiRafPending = false;
        Dashboard.updateDashboardLiveKPIs();
      });
    }
  } else if (state.currentTab === 'devices') {
    Devices.patchDeviceRowDOM(deviceId);
  }
}

function handleRealtimeMessage(msg) {
  const { type, data } = msg;
  if (!type || !data) return;

  if (type === 'connected' || type === 'mqtt_status') {
    state.mqttConnected = Boolean(data.mqtt_connected);
    updateConnectionBadge();
    return;
  }

  if (type === 'telemetry') {
    const dev = state.cachedDevices.find(d => d.device_id === data.device_id);
    if (dev) {
      dev.last_power_w = data.power_w;
      dev.last_current_a = data.current_a;
      dev.last_voltage_v = data.voltage_v;
      dev.power_state = data.power_state;
      dev.status = 'ONLINE';
      if (data.today_wh !== undefined) dev.today_wh = data.today_wh;

      const pending = state.pendingCommands.get(data.device_id);
      if (pending && pending.targetPower === data.power_state) {
        clearDevicePending(data.device_id);
      }

      applyImmediateDeviceDOMUpdate(data.device_id);
    } else {
      // 신규 미등록 기기가 최초 텔레메트리를 송신한 경우 전체 캐시 동기화
      refreshCurrentTab(false);
    }
    return;
  }

  if (type === 'device_status') {
    const dev = state.cachedDevices.find(d => d.device_id === data.device_id);
    if (dev) {
      if (data.status) dev.status = data.status;
      if (data.power_state) dev.power_state = data.power_state;
      if (data.status === 'OFFLINE') {
        dev.last_power_w = 0.0;
        dev.last_current_a = 0.0;
        clearDevicePending(data.device_id);
      }
      applyImmediateDeviceDOMUpdate(data.device_id);
    } else {
      refreshCurrentTab(false);
    }
    return;
  }

  if (type === 'command_ack') {
    const dev = state.cachedDevices.find(d => d.device_id === data.device_id);
    if (dev) {
      dev.status = 'ONLINE';
      if (data.power_state && data.action !== 'NACK') {
        dev.power_state = data.power_state;
      }
    }
    clearDevicePending(data.device_id);
    applyImmediateDeviceDOMUpdate(data.device_id);
    return;
  }

  if (type === 'device_config' || type === 'devices_deleted') {
    refreshCurrentTab(false);
    return;
  }

  if (type === 'event_log') {
    state.recentEvents = [data, ...state.recentEvents].slice(0, 50);
    evaluateEventForFloatingAlert(data);
    if (state.currentTab === 'dashboard') {
      Dashboard.loadDashboard();
    } else if (state.currentTab === 'reports') {
      Reports.loadReportsAndEvents();
    }
  }
}

export async function handleAlertClick(alertId, deviceId) {
  dismissFloatingAlert(alertId);
  const dev = state.cachedDevices.find(d => d.device_id === deviceId);
  const targetZone = dev ? dev.zone_id : 'ALL';
  await switchTab('devices', targetZone);
  if (deviceId) {
    showToast(`경보 발생 기기(${dev?.alias || deviceId}) 위치로 이동했습니다.`);
  }
}

/* =====================================================================
 * 4. 전역 핸들러 노출 및 애플리케이션 부트스트랩
 * ===================================================================== */
Object.assign(window, Dashboard, Devices, Automations, Reports, {
  switchTab,
  refreshCurrentTab,
  dismissFloatingAlert,
  handleAlertClick,
  closeAllModals,
});

(async () => {
  await refreshCurrentTab(false);
  connectWebSocket();

  // 30초 주기로 금일 누적 전력량(today_wh) 및 외부 변경 사항 백그라운드 정합성 동기화
  setInterval(async () => {
    if (document.visibilityState !== 'visible') return;
    if (state.wsConnected) {
      try {
        await syncZonesAndDevicesCache();
        if (state.currentTab === 'dashboard') {
          Dashboard.updateDashboardLiveKPIs();
        } else if (state.currentTab === 'devices') {
          Devices.renderZoneTreeSidebar();
          Devices.updateSelectedZoneHeader();
        }
      } catch {
        // 일시적 백그라운드 동기화 실패는 다음 주기에 재시도
      }
    } else {
      await refreshCurrentTab(false);
    }
  }, 30000);
})();