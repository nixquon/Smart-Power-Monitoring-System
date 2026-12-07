/**
 * ============================================================================
 * state.js - 전역 애플리케이션 상태(SSOT), 공용 유틸리티 및 비관적 제어 엔진
 * ============================================================================
 * [책임 영역]
 *  1. 전체 탭/캐시/차트/모달/비관적 제어 잠금 상태 관리 (`state`)
 *  2. '/' 구분자 기반 계층형 구역 트리 파싱 및 메모이제이션 (`buildZoneTree`)
 *  3. 명령 발행 후 ACK 수신 전까지 UI를 잠그고 타임아웃 시 롤백하는 비관적 제어 엔진
 *  4. 전 화면 공용 전원 토글 스위치 HTML 빌더 및 In-place DOM 패칭
 *  5. 전역 플로팅 경보 팝업(중복 방지) 및 모달 통합 닫기(ESC / 배경 클릭)
 */

export const state = {
  currentTab: 'dashboard',
  wsConnected: false,
  mqttConnected: false,

  // 백엔드 API로부터 동기화되는 마스터 캐시
  cachedZones: [],
  cachedDevices: [],
  cachedAutomations: [],
  recentEvents: [],

  // 기기 및 구역 관리(devices) 탭 트리 탐색기·차트 상태
  expandedFolders: new Set(['ROOT']),
  selectedTreeNode: 'ALL', // 'ALL' | 'group:<상위폴더명>' | '<zone_id>' | 'device:<device_id>'
  chartTarget: { type: 'ZONE', id: 'ALL', label: '전체 구역 (ALL)' },

  // 비관적 제어 잠금 맵: device_id -> { targetPower: 'ON'|'OFF', timerId: number }
  pendingCommands: new Map(),

  // 모달 및 Chart.js 인스턴스 참조
  editingDeviceId: null,
  editingPolicy: null,
  chartModalDeviceId: null,
  zoneChartInstance: null,
  deviceChartInstance: null,
  reportChartInstance: null,
};

/* =====================================================================
 * 1. 문자열 이스케이프 및 포맷팅 유틸리티
 * ===================================================================== */
const HTML_ESCAPE_MAP = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, ch => HTML_ESCAPE_MAP[ch]);
}

export function getZoneName(z) {
  return z.zone_alias || z.alias || z.zone_id;
}

/**
 * 전력량(Wh)을 1,000Wh 이상일 경우 kWh 단위로 자동 변환합니다.
 */
export function formatEnergy(wh, autoKwh = true) {
  const num = Number(wh || 0);
  if (autoKwh && num >= 1000) {
    const val = (num / 1000).toFixed(2);
    return { value: val, unit: 'kWh', text: `${val} kWh` };
  }
  const val = num.toFixed(1);
  return { value: val, unit: 'Wh', text: `${val} Wh` };
}

/**
 * ISO 타임스탬프 문자열을 UI 표기 형식('datetime' | 'short' | 'time')으로 자릅니다.
 */
export function formatTimestamp(isoStr, mode = 'datetime') {
  const normalized = String(isoStr || '').replace('T', ' ');
  if (mode === 'time') return normalized.slice(11, 19);
  if (mode === 'short') return normalized.slice(5, 19);
  return normalized.slice(0, 19);
}

/**
 * 감사/경보 이벤트 유형에 따른 Tailwind 배지 및 행 강조 스타일 메타데이터를 반환합니다.
 */
export function getEventBadgeMeta(ev) {
  const type = String(ev?.event_type || '').toUpperCase();
  const isOverWatt = type === 'AUTO_OFF' && String(ev?.message || '').includes('과전력');

  if (isOverWatt || type === 'DISCONNECT') {
    return {
      badge:
        type === 'DISCONNECT'
          ? 'bg-slate-200 text-slate-700 border-slate-300'
          : 'bg-rose-100 text-rose-700 border-rose-200',
      rowBg: 'bg-rose-50/60',
      text: 'text-rose-900 font-semibold',
    };
  }
  if (type === 'NACK' || type === 'AUTO_OFF') {
    return {
      badge: 'bg-amber-100 text-amber-800 border-amber-200',
      rowBg: 'bg-amber-50/60',
      text: 'text-amber-950 font-medium',
    };
  }
  if (type === 'SCHEDULE' || type === 'MANUAL') {
    return {
      badge:
        type === 'MANUAL'
          ? 'bg-blue-50 text-blue-700 border-blue-200'
          : 'bg-indigo-50 text-indigo-700 border-indigo-200',
      rowBg: 'hover:bg-slate-50',
      text: 'text-slate-700',
    };
  }
  if (type === 'CONNECT') {
    return {
      badge: 'bg-emerald-50 text-emerald-700 border-emerald-200',
      rowBg: 'hover:bg-slate-50',
      text: 'text-slate-700',
    };
  }
  return {
    badge: 'bg-slate-100 text-slate-700 border-slate-200',
    rowBg: 'hover:bg-slate-50',
    text: 'text-slate-700',
  };
}

/**
 * 지정된 구역 ID 목록(null이면 전체 기기)의 실시간 통계(가동/온라인/총대수/소비전력/금일전력량)를 집계합니다.
 * 비관적 제어 대기 중인 기기는 목표 전원 상태(targetPower)를 선반영하여 계산합니다.
 */
export function computeDevicesStats(zoneIds = null) {
  const targetDevs =
    zoneIds === null
      ? state.cachedDevices
      : state.cachedDevices.filter(d => zoneIds.includes(d.zone_id));

  const total = targetDevs.length;
  const onlineDevs = targetDevs.filter(d => d.status === 'ONLINE');
  const online = onlineDevs.length;

  let active = 0;
  let pendingTargetOn = 0;
  let pendingCount = 0;

  for (const d of onlineDevs) {
    const pending = state.pendingCommands.get(d.device_id);
    if (pending) {
      pendingCount += 1;
      if (pending.targetPower === 'ON') {
        active += 1;
        pendingTargetOn += 1;
      }
    } else if (d.power_state === 'ON') {
      active += 1;
    }
  }

  const isPending = pendingCount > 0;
  const powerW = onlineDevs.reduce((sum, d) => sum + Number(d.last_power_w || 0), 0);
  const todayWh = targetDevs.reduce((sum, d) => sum + Number(d.today_wh || 0), 0);

  return { total, online, active, isPending, pendingTargetOn, powerW, todayWh };
}

/* =====================================================================
 * 2. 전 화면 통일 전원 토글 빌더 & In-place DOM 패처
 *    (대시보드 구역 카드 / 기기관리 상단 헤더 / 기기 테이블 행 공통)
 * ===================================================================== */
function resolveToggleVisualState({ isOnline, isPending, isOn, labelPrefix = '' }) {
  const prefix = labelPrefix ? `${labelPrefix} ` : '';
  const disabled = !isOnline || isPending;

  const labelText = !isOnline
    ? 'OFFLINE'
    : isPending
      ? '전환중'
      : isOn
        ? `${prefix}ON`
        : `${prefix}OFF`;

  const labelClass = `power-toggle-label text-[11px] font-bold whitespace-nowrap ${
    !isOnline
      ? 'text-slate-400'
      : isPending
        ? 'text-amber-600 animate-pulse'
        : isOn
          ? 'text-blue-600'
          : 'text-slate-500'
  }`;

  const btnClass = `power-toggle-btn relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors duration-200 ${
    !isOnline
      ? 'bg-slate-200 cursor-not-allowed opacity-60'
      : isPending
        ? 'bg-amber-500 cursor-wait opacity-85'
        : isOn
          ? 'bg-blue-600 hover:bg-blue-700 cursor-pointer'
          : 'bg-slate-300 hover:bg-slate-400 cursor-pointer'
  }`;

  const thumbClass = `power-toggle-thumb inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform duration-200 ${
    isOnline && isOn ? 'translate-x-6' : 'translate-x-1'
  }`;

  return { disabled, labelText, labelClass, btnClass, thumbClass };
}

export function buildPowerToggleHtml({
  targetId,
  nextPower = 'OFF',
  isOnline,
  isPending,
  isOn,
  onClickExpr,
  title = '',
  labelPrefix = '',
}) {
  const v = resolveToggleVisualState({ isOnline, isPending, isOn, labelPrefix });
  return `
    <div class="power-toggle-wrap inline-flex items-center gap-2">
      <span class="${v.labelClass}">${escapeHtml(v.labelText)}</span>
      <button type="button"
              data-target-id="${escapeHtml(targetId)}"
              data-next-power="${escapeHtml(nextPower)}"
              onclick="${onClickExpr}"
              ${v.disabled ? 'disabled' : ''}
              title="${escapeHtml(title)}"
              class="${v.btnClass}">
        <span class="${v.thumbClass}"></span>
      </button>
    </div>
  `;
}

export function patchPowerToggleContainer(
  container,
  { targetId, nextPower = 'OFF', isOnline, isPending, isOn, onClickExpr, title = '', labelPrefix = '' }
) {
  if (!container) return;
  const btn = container.querySelector('.power-toggle-btn');
  const label = container.querySelector('.power-toggle-label');
  const thumb = container.querySelector('.power-toggle-thumb');

  if (!btn || !label || !thumb) {
    container.innerHTML = buildPowerToggleHtml({
      targetId,
      nextPower,
      isOnline,
      isPending,
      isOn,
      onClickExpr,
      title,
      labelPrefix,
    });
    return;
  }

  const v = resolveToggleVisualState({ isOnline, isPending, isOn, labelPrefix });
  label.textContent = v.labelText;
  label.className = v.labelClass;

  btn.dataset.targetId = targetId;
  btn.dataset.nextPower = nextPower;
  btn.disabled = v.disabled;
  btn.title = title;
  btn.className = v.btnClass;

  thumb.className = v.thumbClass;
}

/* =====================================================================
 * 3. 토스트 알림, REST API 래퍼 및 중복 제출 방지 헬퍼
 * ===================================================================== */
export function showToast(message, isError = false) {
  const box = document.getElementById('toastBox');
  if (!box) return;
  const el = document.createElement('div');
  el.className = `px-4 py-3 rounded-xl shadow-lg text-xs font-semibold text-white transition ${
    isError ? 'bg-rose-600' : 'bg-slate-800'
  }`;
  el.textContent = message;
  box.appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

export async function apiFetch(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.detail || `요청 실패 (${res.status})`);
  }
  return data;
}

/**
 * 버튼 연타로 인한 중복 API 호출(스케줄·규칙·구역 중복 생성)을 차단합니다.
 */
export async function withSubmitLock(btnEl, asyncFn) {
  if (btnEl?.dataset.submitting === '1') return;
  if (btnEl) {
    btnEl.dataset.submitting = '1';
    btnEl.disabled = true;
  }
  try {
    return await asyncFn();
  } finally {
    if (btnEl) {
      delete btnEl.dataset.submitting;
      btnEl.disabled = false;
    }
  }
}

/* =====================================================================
 * 4. '/' 슬래시 기반 계층형 구역 트리 빌더 & 드롭다운 동기화 (SSOT)
 * ===================================================================== */
let _cachedZonesRef = null;
let _cachedZoneTree = null;

export function buildZoneTree(zones = state.cachedZones) {
  if (Array.isArray(zones) && zones === _cachedZonesRef && _cachedZoneTree) {
    return _cachedZoneTree;
  }

  const folderMap = new Map();
  const rootUnassigned = []; // 'default' 미지정 구역
  const rawStandalone = []; // '/' 구분자가 없는 일반 구역 후보

  for (const z of zones) {
    const alias = getZoneName(z);
    if (z.zone_id === 'default') {
      rootUnassigned.push(z);
      continue;
    }
    const slashIdx = alias.indexOf('/');
    if (slashIdx > 0) {
      const folderName = alias.slice(0, slashIdx).trim();
      const leafName = alias.slice(slashIdx + 1).trim() || alias;
      if (!folderMap.has(folderName)) {
        folderMap.set(folderName, {
          groupId: `group:${folderName}`,
          folderName,
          parentZone: null,
          children: [],
          zoneIds: [],
          total_devices: 0,
          online_devices: 0,
          active_devices: 0,
          total_power_w: 0,
          today_wh: 0,
        });
      }
      const grp = folderMap.get(folderName);
      grp.children.push({ ...z, leafName });
      grp.zoneIds.push(z.zone_id);
      grp.total_devices += Number(z.total_devices ?? 0);
      grp.online_devices += Number(z.online_devices ?? 0);
      grp.active_devices += Number(z.active_devices ?? 0);
      grp.total_power_w = Math.round((grp.total_power_w + Number(z.total_power_w ?? 0)) * 10) / 10;
      grp.today_wh = Math.round((grp.today_wh + Number(z.today_wh ?? 0)) * 100) / 100;
    } else {
      rawStandalone.push({ ...z, leafName: alias });
    }
  }

  // 상위 폴더명과 정확히 일치하는 단일 구역이 존재하면 해당 폴더의 직속 부모 구역(parentZone)으로 병합
  const standaloneZones = [];
  for (const z of rawStandalone) {
    const matchedFolder = folderMap.get(z.leafName);
    if (matchedFolder) {
      matchedFolder.parentZone = z;
      matchedFolder.zoneIds.unshift(z.zone_id);
      matchedFolder.total_devices += Number(z.total_devices ?? 0);
      matchedFolder.online_devices += Number(z.online_devices ?? 0);
      matchedFolder.active_devices += Number(z.active_devices ?? 0);
      matchedFolder.total_power_w =
        Math.round((matchedFolder.total_power_w + Number(z.total_power_w ?? 0)) * 10) / 10;
      matchedFolder.today_wh =
        Math.round((matchedFolder.today_wh + Number(z.today_wh ?? 0)) * 100) / 100;
    } else {
      standaloneZones.push(z);
    }
  }

  const treeResult = {
    folders: [...folderMap.values()].sort((a, b) => a.folderName.localeCompare(b.folderName, 'ko')),
    standaloneZones,
    unassignedZones: rootUnassigned,
  };

  if (Array.isArray(zones)) {
    _cachedZonesRef = zones;
    _cachedZoneTree = treeResult;
  }
  return treeResult;
}

export function getGroupZoneIds(nodeId, zones = state.cachedZones) {
  if (!nodeId || nodeId === 'ALL') return null;
  if (!nodeId.startsWith('group:')) return [nodeId];
  const prefix = nodeId.slice('group:'.length);
  return zones
    .filter(z => {
      const alias = getZoneName(z);
      return alias === prefix || alias.startsWith(`${prefix}/`);
    })
    .map(z => z.zone_id);
}

/**
 * 기기 일괄 이동 셀렉트(#bulkTargetZone)와 리포트 구역 필터(#reportZoneFilter)를 단일 기준으로 동기화합니다.
 */
export function syncZoneSelectOptions() {
  const bulkSel = document.getElementById('bulkTargetZone');
  if (bulkSel) {
    const prevBulk = bulkSel.value;
    bulkSel.innerHTML = state.cachedZones
      .map(z => `<option value="${escapeHtml(z.zone_id)}">${escapeHtml(getZoneName(z))}</option>`)
      .join('');
    if ([...bulkSel.options].some(o => o.value === prevBulk)) bulkSel.value = prevBulk;
  }

  const repSel = document.getElementById('reportZoneFilter');
  if (repSel) {
    const prevRep = repSel.value || 'ALL';
    const { folders } = buildZoneTree(state.cachedZones);
    const groupOpts = folders
      .map(
        f =>
          `<option value="${escapeHtml(f.groupId)}">📁 ${escapeHtml(f.folderName)} (상위 구역 통합)</option>`
      )
      .join('');
    const zoneOpts = state.cachedZones
      .map(z => `<option value="${escapeHtml(z.zone_id)}">${escapeHtml(getZoneName(z))}</option>`)
      .join('');
    repSel.innerHTML = `<option value="ALL">전체 구역</option>${groupOpts}${zoneOpts}`;
    repSel.value = [...repSel.options].some(o => o.value === prevRep) ? prevRep : 'ALL';
  }
}

/* =====================================================================
 * 5. 비관적 제어(Pessimistic UI) 잠금 & ACK 확정/롤백 엔진
 * ===================================================================== */
export function setDevicePending(deviceId, targetPower, onUpdateUI = null, timeoutMs = 8000) {
  clearDevicePending(deviceId);
  const timerId = setTimeout(() => {
    state.pendingCommands.delete(deviceId);
    showToast(`${deviceId} 응답 시간 초과 (상태 복원됨)`, true);
    if (typeof onUpdateUI === 'function') onUpdateUI(deviceId);
  }, timeoutMs);

  state.pendingCommands.set(deviceId, { targetPower, timerId });
  if (typeof onUpdateUI === 'function') onUpdateUI(deviceId);
}

export function clearDevicePending(deviceId, onUpdateUI = null) {
  const entry = state.pendingCommands.get(deviceId);
  if (entry) {
    clearTimeout(entry.timerId);
    state.pendingCommands.delete(deviceId);
    if (typeof onUpdateUI === 'function') onUpdateUI(deviceId);
  }
}

export function clearAllPending() {
  for (const [, entry] of state.pendingCommands.entries()) {
    clearTimeout(entry.timerId);
  }
  state.pendingCommands.clear();
}

export async function dispatchPowerCommand(deviceId, targetPower, onUpdateUI = null) {
  if (state.pendingCommands.has(deviceId)) return;
  setDevicePending(deviceId, targetPower, onUpdateUI);
  try {
    const res = await apiFetch(`/api/devices/${encodeURIComponent(deviceId)}/power`, {
      method: 'POST',
      body: JSON.stringify({ power: targetPower }),
    });
    const dev = state.cachedDevices.find(d => d.device_id === deviceId);
    if (dev && res.power_state) {
      dev.power_state = res.power_state;
    }
    clearDevicePending(deviceId, onUpdateUI);
    showToast(`${deviceId} 전원 ${res.power_state || targetPower} 완료`);
  } catch (err) {
    clearDevicePending(deviceId, onUpdateUI);
    showToast(err.message, true);
  }
}

/* =====================================================================
 * 6. 전 메뉴 공통 플로팅 경보 팝업 (localStorage 기반 중복 노출 방지)
 * ===================================================================== */
const DISMISSED_ALERTS_KEY = 'smartplug_dismissed_alert_ids';

function getDismissedAlertSet() {
  try {
    const raw = localStorage.getItem(DISMISSED_ALERTS_KEY);
    return new Set(raw ? JSON.parse(raw) : []);
  } catch {
    return new Set();
  }
}

function markAlertDismissed(alertId) {
  if (!alertId) return;
  try {
    const set = getDismissedAlertSet();
    set.add(String(alertId));
    const trimmed = [...set].slice(-100);
    localStorage.setItem(DISMISSED_ALERTS_KEY, JSON.stringify(trimmed));
  } catch {
    // 스토리지 용량 제한 예외 무시
  }
}

export function evaluateEventForFloatingAlert(ev) {
  if (!ev || !ev.id) return;
  const dismissed = getDismissedAlertSet();
  if (dismissed.has(String(ev.id))) return;

  const isOverWatt = ev.event_type === 'AUTO_OFF' && (ev.message || '').includes('과전력');
  const isNack = ev.event_type === 'NACK';
  const isOffline = ev.event_type === 'DISCONNECT';

  if (!isOverWatt && !isNack && !isOffline) return;

  const severity = isOverWatt
    ? {
        title: '🚨 과전력 자동 차단 경보',
        border: 'border-rose-500',
        bg: 'bg-rose-50',
        text: 'text-rose-950',
        badge: 'bg-rose-600 text-white',
      }
    : isNack
      ? {
          title: '⚠️ 제어 명령 거부됨 (NACK)',
          border: 'border-amber-500',
          bg: 'bg-amber-50',
          text: 'text-amber-950',
          badge: 'bg-amber-600 text-white',
        }
      : {
          title: '🔌 기기 오프라인 단절',
          border: 'border-slate-500',
          bg: 'bg-white',
          text: 'text-slate-900',
          badge: 'bg-slate-700 text-white',
        };

  showFloatingAlert(ev, severity);
}

export function showFloatingAlert(ev, severity) {
  const stack = document.getElementById('globalAlertStack');
  if (!stack) return;
  const domId = `alert-card-${ev.id}`;
  if (document.getElementById(domId)) return;

  const card = document.createElement('div');
  card.id = domId;
  card.className = `floating-alert-card pointer-events-auto rounded-2xl border-l-4 ${severity.border} ${severity.bg} shadow-xl p-3.5 text-xs ${severity.text} transition-all duration-300`;
  card.innerHTML = `
    <div class="flex items-start justify-between gap-2">
      <div class="space-y-1 flex-1 cursor-pointer" onclick="handleAlertClick('${escapeHtml(ev.id)}', '${escapeHtml(ev.device_id || '')}')">
        <div class="flex items-center gap-1.5">
          <span class="px-1.5 py-0.5 rounded text-[10px] font-bold ${severity.badge}">${escapeHtml(ev.event_type)}</span>
          <span class="font-bold">${severity.title}</span>
        </div>
        <p class="leading-snug font-medium">${escapeHtml(ev.message)}</p>
        <p class="text-[11px] opacity-70">${ev.device_id ? `기기: ${escapeHtml(ev.device_id)} · ` : ''}${formatTimestamp(ev.created_at, 'time')} (클릭하여 이동 · 7초 후 자동 닫힘)</p>
      </div>
      <button onclick="dismissFloatingAlert('${escapeHtml(ev.id)}')" class="text-slate-400 hover:text-slate-700 font-bold px-1 cursor-pointer">✕</button>
    </div>
  `;
  stack.prepend(card);

  const startAutoClose = () =>
    setTimeout(() => {
      card.classList.add('opacity-0', 'translate-x-4');
      setTimeout(() => dismissFloatingAlert(ev.id), 300);
    }, 7000);

  let hideTimer = startAutoClose();
  card.addEventListener('mouseenter', () => clearTimeout(hideTimer));
  card.addEventListener('mouseleave', () => {
    hideTimer = startAutoClose();
  });
}

export function dismissFloatingAlert(alertId) {
  markAlertDismissed(alertId);
  const el = document.getElementById(`alert-card-${alertId}`);
  if (el) el.remove();
}

/* =====================================================================
 * 7. 전 화면 공통 모달 통합 닫기 & ESC 키 핸들러
 * ===================================================================== */
const GLOBAL_MODAL_IDS = [
  'deviceChartModal',
  'deviceConfigModal',
  'zoneManageModal',
  'bulkDeleteConfirmModal',
  'createScheduleModal',
  'createRuleModal',
  'policyEditModal',
];

export function closeAllModals() {
  if (state.chartModalDeviceId && typeof window.closeDeviceChartModal === 'function') {
    window.closeDeviceChartModal();
  }
  if (state.editingDeviceId && typeof window.closeDeviceModal === 'function') {
    window.closeDeviceModal();
  }
  if (state.editingPolicy && typeof window.closePolicyModal === 'function') {
    window.closePolicyModal();
  }

  for (const id of GLOBAL_MODAL_IDS) {
    document.getElementById(id)?.classList.add('hidden');
  }
}

document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  const hasOpenModal = GLOBAL_MODAL_IDS.some(id => {
    const el = document.getElementById(id);
    return el && !el.classList.contains('hidden');
  });
  if (hasOpenModal) {
    closeAllModals();
  }
});