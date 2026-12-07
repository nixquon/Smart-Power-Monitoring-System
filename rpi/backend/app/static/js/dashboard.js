import {
  state,
  getZoneName,
  showToast,
  apiFetch,
  buildZoneTree,
  getGroupZoneIds,
  setDevicePending,
  escapeHtml,
  formatEnergy,
  formatTimestamp,
  computeDevicesStats,
  getEventBadgeMeta,
  buildPowerToggleHtml,
  patchPowerToggleContainer,
} from './state.js';

let lastPowerRenderAt = 0;
let trailingRenderTimer = null;

export async function loadDashboard() {
  try {
    const [summary, events] = await Promise.all([
      apiFetch('/api/dashboard/summary'),
      apiFetch('/api/events?limit=8'),
    ]);
    state.recentEvents = events;
    renderDashboardZoneCards();
    updateDashboardLiveKPIs(true);
    renderDashboardBannersAndPolicies(summary);
    renderDashboardEvents(events);
  } catch (err) {
    console.error('[Dashboard] 로드 오류:', err);
  }
}

export function updateDashboardLiveKPIs(immediate = false) {
  if (state.currentTab !== 'dashboard') return;

  const now = Date.now();
  const minIntervalMs = 1500;

  if (!immediate && now - lastPowerRenderAt < minIntervalMs) {
    if (!trailingRenderTimer) {
      trailingRenderTimer = setTimeout(() => {
        trailingRenderTimer = null;
        updateDashboardLiveKPIs(true);
      }, minIntervalMs - (now - lastPowerRenderAt));
    }
    patchDashboardCountsAndTogglesOnly();
    return;
  }

  lastPowerRenderAt = now;
  if (trailingRenderTimer) {
    clearTimeout(trailingRenderTimer);
    trailingRenderTimer = null;
  }

  const stats = computeDevicesStats(null);
  const elPower = document.getElementById('kpiTotalPower');
  const elActive = document.getElementById('kpiActiveDevices');
  const elOnline = document.getElementById('kpiOnlineDevices');
  const elTotal = document.getElementById('kpiTotalDevices');
  const elEnergy = document.getElementById('kpiTodayEnergy');
  const elEnergyUnit = document.getElementById('kpiTodayEnergyUnit');

  if (elPower) elPower.textContent = stats.powerW.toFixed(1);
  if (elActive) elActive.textContent = String(stats.active);
  if (elOnline) elOnline.textContent = String(stats.online);
  if (elTotal) elTotal.textContent = String(stats.total);

  if (elEnergy && elEnergyUnit) {
    const energy = formatEnergy(stats.todayWh, true);
    elEnergy.textContent = energy.value;
    elEnergyUnit.textContent = energy.unit;
  }

  patchDashboardZoneCardsDOM(true);
}

function patchDashboardCountsAndTogglesOnly() {
  const stats = computeDevicesStats(null);
  const elActive = document.getElementById('kpiActiveDevices');
  const elOnline = document.getElementById('kpiOnlineDevices');
  if (elActive) elActive.textContent = String(stats.active);
  if (elOnline) elOnline.textContent = String(stats.online);

  patchDashboardZoneCardsDOM(false);
}

function renderDashboardBannersAndPolicies(summary) {
  const unassignedDevices = state.cachedDevices.filter(
    d => d.zone_id === 'default' || !d.alias || d.alias === d.device_id
  );
  const banner = document.getElementById('unassignedBanner');
  const countEl = document.getElementById('unassignedCount');
  if (banner && countEl) {
    if (unassignedDevices.length > 0) {
      countEl.textContent = String(unassignedDevices.length);
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
    }
  }

  const schedCount = Number(summary.policy_summary?.active_schedules ?? summary.active_schedules ?? summary.enabled_schedules ?? 0);
  const ruleCount = Number(summary.policy_summary?.active_rules ?? summary.active_rules ?? summary.enabled_rules ?? 0);
  const elPol = document.getElementById('kpiActivePolicies');
  const elBreak = document.getElementById('kpiPolicyBreakdown');
  if (elPol) elPol.textContent = String(schedCount + ruleCount);
  if (elBreak) elBreak.textContent = `시간 예약 ${schedCount}건 · 자동 차단 ${ruleCount}건`;
}

function getZoneToggleParams(nodeId, stats) {
  const isAnyOn = stats.active > 0;
  const nextPower = isAnyOn ? 'OFF' : 'ON';
  return {
    targetId: nodeId,
    nextPower,
    isOnline: stats.online > 0,
    isPending: stats.isPending,
    isOn: isAnyOn,
    onClickExpr: 'controlZoneDirect(this.dataset.targetId, this.dataset.nextPower)',
    title: `클릭하여 구역 전체 ${nextPower}`,
  };
}

function renderDashboardZoneCards() {
  const container = document.getElementById('dashboardZoneCards');
  if (!container) return;

  const { folders, standaloneZones, unassignedZones } = buildZoneTree(state.cachedZones);
  const cards = [];

  for (const folder of folders) {
    const childIds = [
      ...(folder.parentZone ? [folder.parentZone.zone_id] : []),
      ...folder.children.map(c => c.zone_id),
    ];
    const stats = computeDevicesStats(childIds);
    const subLabels = folder.children.map(c => escapeHtml(c.leafName)).join(', ');

    cards.push(`
      <div data-zone-card="${escapeHtml(folder.groupId)}"
           onclick="switchTab('devices', '${escapeHtml(folder.groupId)}')"
           class="group rounded-2xl border-2 border-blue-100 bg-blue-50/30 hover:border-blue-400 p-4 transition cursor-pointer flex flex-col justify-between gap-3">
        <div class="flex items-start justify-between gap-2">
          <div>
            <div class="flex items-center gap-1.5">
              <span class="px-1.5 py-0.5 rounded text-[10px] font-bold bg-blue-600 text-white">상위 구역</span>
              <h3 class="text-sm font-bold text-slate-900 group-hover:text-blue-700">📁 ${escapeHtml(folder.folderName)}</h3>
            </div>
            <p class="text-[11px] text-slate-500 mt-1 line-clamp-1">하위(${folder.children.length}개): ${subLabels}</p>
            <p class="text-[11px] text-slate-600 mt-0.5">
              가동 <b class="zone-active-cnt text-emerald-600">${stats.active}</b> / 온라인 <span class="zone-online-cnt">${stats.online}</span> / 총 <span class="zone-total-cnt">${stats.total}</span>대
            </p>
          </div>
          <span class="text-lg font-extrabold text-blue-600 whitespace-nowrap tabular-nums">
            <span class="zone-power-val">${stats.powerW.toFixed(1)}</span> <span class="text-xs font-semibold">W</span>
          </span>
        </div>
        <div class="flex items-center justify-between pt-2 border-t border-blue-100">
          <span class="text-[11px] text-slate-500 tabular-nums">금일 <span class="zone-wh-val">${stats.todayWh.toFixed(1)}</span> Wh</span>
          <div class="zone-toggle-slot" onclick="event.stopPropagation()">
            ${buildPowerToggleHtml(getZoneToggleParams(folder.groupId, stats))}
          </div>
        </div>
      </div>
    `);
  }

  for (const z of [...standaloneZones, ...unassignedZones]) {
    const stats = computeDevicesStats([z.zone_id]);
    const isDefault = z.zone_id === 'default';
    cards.push(`
      <div data-zone-card="${escapeHtml(z.zone_id)}"
           onclick="switchTab('devices', '${escapeHtml(z.zone_id)}')"
           class="group rounded-2xl border ${isDefault ? 'border-amber-200 bg-amber-50/20' : 'border-slate-200 bg-white'} hover:border-blue-400 p-4 transition cursor-pointer flex flex-col justify-between gap-3">
        <div class="flex items-start justify-between gap-2">
          <div>
            <h3 class="text-sm font-bold text-slate-900 group-hover:text-blue-700">${escapeHtml(getZoneName(z))}</h3>
            <p class="text-[11px] text-slate-400 font-mono">${escapeHtml(z.zone_id)}</p>
            <p class="text-[11px] text-slate-600 mt-1">
              가동 <b class="zone-active-cnt text-emerald-600">${stats.active}</b> / 온라인 <span class="zone-online-cnt">${stats.online}</span> / 총 <span class="zone-total-cnt">${stats.total}</span>대
            </p>
          </div>
          <span class="text-lg font-extrabold text-blue-600 whitespace-nowrap tabular-nums">
            <span class="zone-power-val">${stats.powerW.toFixed(1)}</span> <span class="text-xs font-semibold">W</span>
          </span>
        </div>
        <div class="flex items-center justify-between pt-2 border-t border-slate-100">
          <span class="text-[11px] text-slate-500 tabular-nums">금일 <span class="zone-wh-val">${stats.todayWh.toFixed(1)}</span> Wh</span>
          <div class="zone-toggle-slot" onclick="event.stopPropagation()">
            ${buildPowerToggleHtml(getZoneToggleParams(z.zone_id, stats))}
          </div>
        </div>
      </div>
    `);
  }

  container.innerHTML = cards.length
    ? cards.join('')
    : '<p class="text-xs text-slate-400 col-span-full py-6 text-center">등록된 구역이 없습니다.</p>';
}

function patchDashboardZoneCardsDOM(updatePower = true) {
  const { folders, standaloneZones, unassignedZones } = buildZoneTree(state.cachedZones);

  const patchCard = (nodeId, zoneIds) => {
    const card = document.querySelector(`[data-zone-card="${CSS.escape(nodeId)}"]`);
    if (!card) return;
    const stats = computeDevicesStats(zoneIds);

    const activeEl = card.querySelector('.zone-active-cnt');
    const onlineEl = card.querySelector('.zone-online-cnt');
    const totalEl = card.querySelector('.zone-total-cnt');
    if (activeEl) activeEl.textContent = String(stats.active);
    if (onlineEl) onlineEl.textContent = String(stats.online);
    if (totalEl) totalEl.textContent = String(stats.total);

    if (updatePower) {
      const powerEl = card.querySelector('.zone-power-val');
      const whEl = card.querySelector('.zone-wh-val');
      if (powerEl) powerEl.textContent = stats.powerW.toFixed(1);
      if (whEl) whEl.textContent = stats.todayWh.toFixed(1);
    }

    const toggleSlot = card.querySelector('.zone-toggle-slot');
    if (toggleSlot) {
      patchPowerToggleContainer(toggleSlot, getZoneToggleParams(nodeId, stats));
    }
  };

  for (const folder of folders) {
    const childIds = [
      ...(folder.parentZone ? [folder.parentZone.zone_id] : []),
      ...folder.children.map(c => c.zone_id),
    ];
    patchCard(folder.groupId, childIds);
  }
  for (const z of [...standaloneZones, ...unassignedZones]) {
    patchCard(z.zone_id, [z.zone_id]);
  }
}

function renderDashboardEvents(events) {
  const box = document.getElementById('dashboardRecentEvents');
  if (!box) return;
  if (!events || events.length === 0) {
    box.innerHTML = '<p class="py-6 text-center text-slate-400">최근 기록된 이벤트 로그가 없습니다.</p>';
    return;
  }

  box.innerHTML = events
    .map(ev => {
      const st = getEventBadgeMeta(ev);
      const clickAttr = ev.device_id ? `onclick="handleAlertClick('${escapeHtml(ev.id || '')}', '${escapeHtml(ev.device_id)}')"` : '';
      return `
        <div ${clickAttr} class="py-2.5 px-2.5 rounded-lg flex items-center justify-between gap-3 ${st.rowBg} ${ev.device_id ? 'cursor-pointer' : ''}">
          <div class="flex items-center gap-2.5 min-w-0">
            <span class="px-2 py-0.5 rounded border text-[10px] font-bold shrink-0 ${st.badge}">${escapeHtml(ev.event_type)}</span>
            <span class="truncate ${st.text}">${escapeHtml(ev.message)}</span>
            ${ev.device_id ? `<span class="text-[11px] font-mono text-slate-400 shrink-0">[${escapeHtml(ev.device_id)}]</span>` : ''}
          </div>
          <span class="text-[11px] text-slate-400 shrink-0">${formatTimestamp(ev.created_at, 'short')}</span>
        </div>
      `;
    })
    .join('');
}

export async function controlZoneDirect(zoneId, power, onUpdateUI = () => updateDashboardLiveKPIs(true)) {
  const zoneIds = zoneId === 'ALL' ? null : getGroupZoneIds(zoneId) || [zoneId];
  const targetDevs = state.cachedDevices.filter(
    d => d.status === 'ONLINE' && (zoneIds === null || zoneIds.includes(d.zone_id))
  );

  // 전환 중 중복 클릭 차단
  if (targetDevs.some(d => state.pendingCommands.has(d.device_id))) return;

  const onlineTargetIds = targetDevs.map(d => d.device_id);
  for (const devId of onlineTargetIds) {
    setDevicePending(devId, power, null, 8000);
  }
  if (typeof onUpdateUI === 'function') onUpdateUI();

  try {
    const res = await apiFetch(`/api/zones/${encodeURIComponent(zoneId)}/power`, {
      method: 'POST',
      body: JSON.stringify({ power }),
    });
    const dispatched = res.dispatched_ids || onlineTargetIds;
    showToast(`구역 일괄 ${power} 명령 전송 (${dispatched.length}대)`);
  } catch (err) {
    for (const devId of onlineTargetIds) {
      state.pendingCommands.delete(devId);
    }
    if (typeof onUpdateUI === 'function') onUpdateUI();
    showToast(err.message, true);
  }
}

export async function controlAllBuilding(power) {
  if (!confirm(`건물 전체 온라인 기기의 전원을 모두 ${power} 하시겠습니까?`)) return;
  await controlZoneDirect('ALL', power);
}