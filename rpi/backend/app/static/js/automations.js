/**
 * ============================================================================
 * automations.js - 메뉴 3(시간 예약 스케줄 및 조건부 자동 차단 규칙 관리)
 * ============================================================================
 * [책임 영역]
 *  1. 계층형 트리 1:N 대상 선택기 (`renderTargetPicker`): 상위 폴더 일괄 체크(indeterminate 연동)
 *     및 개별 기기 실시간 검색 필터링
 *  2. 시간 예약 스케줄(`SCHEDULE`) 및 대기전력·과전력 차단 규칙(`RULE`) 생성·수정 모달 제어
 *  3. 등록된 자동화 정책 목록 조회, 요약 문구 포맷팅, 활성 토글 및 삭제
 */

import {
  state,
  getZoneName,
  showToast,
  apiFetch,
  buildZoneTree,
  escapeHtml,
  withSubmitLock,
} from './state.js';

/* =====================================================================
 * 1. 계층형 트리 1:N 대상 선택기 (상위 폴더 일괄 선택 & 개별 기기 검색)
 * ===================================================================== */
function renderTargetPicker(prefix, preselectedIds = []) {
  const type = document.getElementById(`${prefix}TargetType`)?.value || 'ALL';
  const box = document.getElementById(`${prefix}TargetPickerBox`);
  if (!box) return;

  if (type === 'ALL') {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }

  box.classList.remove('hidden');
  const selectedSet = new Set(preselectedIds);

  if (type === 'ZONE') {
    const { folders, standaloneZones, unassignedZones } = buildZoneTree(state.cachedZones);
    let html = '';

    for (const folder of folders) {
      const childZones = [
        ...(folder.parentZone ? [folder.parentZone] : []),
        ...folder.children,
      ];
      const safeFolder = escapeHtml(folder.folderName);
      html += `
        <div class="rounded-lg bg-white border border-slate-200/80 p-2 space-y-1.5">
          <label class="flex items-center gap-2 font-bold text-slate-800 cursor-pointer select-none">
            <input type="checkbox"
              data-picker-folder="${prefix}:${safeFolder}"
              onchange="onTargetTreeFolderToggle('${prefix}', '${safeFolder}', this.checked)"
              class="rounded text-blue-600" />
            <span>📁 ${safeFolder}</span>
            <span class="text-[11px] font-normal text-slate-400">(${childZones.length}개 구역)</span>
          </label>
          <div class="pl-5 space-y-1 border-l-2 border-slate-100 ml-1.5">
            ${childZones
              .map(
                z => `
              <label class="flex items-center justify-between gap-2 text-slate-700 hover:bg-slate-50 px-1.5 py-0.5 rounded cursor-pointer">
                <span class="inline-flex items-center gap-2">
                  <input type="checkbox"
                    name="${prefix}TargetVal"
                    value="${escapeHtml(z.zone_id)}"
                    data-parent-folder="${prefix}:${safeFolder}"
                    ${selectedSet.has(z.zone_id) ? 'checked' : ''}
                    onchange="syncTargetFolderCheckbox('${prefix}', '${safeFolder}')"
                    class="rounded text-blue-600" />
                  <span>${escapeHtml(z.leafName || getZoneName(z))}</span>
                </span>
                <span class="font-mono text-[10px] text-slate-400">${escapeHtml(z.zone_id)}</span>
              </label>
            `
              )
              .join('')}
          </div>
        </div>
      `;
    }

    const otherZones = [...standaloneZones, ...unassignedZones];
    if (otherZones.length > 0) {
      html += `
        <div class="rounded-lg bg-white border border-slate-200/80 p-2 space-y-1">
          ${otherZones
            .map(
              z => `
            <label class="flex items-center justify-between gap-2 text-slate-700 hover:bg-slate-50 px-1.5 py-0.5 rounded cursor-pointer">
              <span class="inline-flex items-center gap-2">
                <input type="checkbox"
                  name="${prefix}TargetVal"
                  value="${escapeHtml(z.zone_id)}"
                  ${selectedSet.has(z.zone_id) ? 'checked' : ''}
                  class="rounded text-blue-600" />
                <span>📍 ${escapeHtml(getZoneName(z))}</span>
              </span>
              <span class="font-mono text-[10px] text-slate-400">${escapeHtml(z.zone_id)}</span>
            </label>
          `
            )
            .join('')}
        </div>
      `;
    }

    box.innerHTML =
      html || '<p class="text-slate-400 text-center py-3">등록된 구역이 없습니다.</p>';

    for (const folder of folders) {
      syncTargetFolderCheckbox(prefix, folder.folderName);
    }
  } else {
    // DEVICE 다중 선택 + 즉시 검색 필터
    const zoneMap = new Map(state.cachedZones.map(z => [z.zone_id, getZoneName(z)]));
    box.innerHTML = `
      <input type="text"
        placeholder="기기 이름, ID 또는 소속 구역 검색..."
        oninput="filterTargetDeviceList('${prefix}', this.value)"
        class="w-full border border-slate-200 rounded-lg px-2.5 py-1.5 mb-1.5 bg-white text-xs focus:outline-none focus:border-blue-500" />
      <div id="${prefix}DeviceCheckList" class="space-y-1">
        ${state.cachedDevices
          .map(d => {
            const zLabel = zoneMap.get(d.zone_id) || d.zone_id || 'default';
            const searchKey = `${d.alias || ''} ${d.device_id} ${zLabel}`.toLowerCase();
            return `
            <label data-dev-search="${escapeHtml(searchKey)}"
              class="flex items-center justify-between gap-2 bg-white border border-slate-100 hover:border-blue-200 px-2.5 py-1.5 rounded-lg cursor-pointer">
              <span class="inline-flex items-center gap-2 min-w-0">
                <input type="checkbox"
                  name="${prefix}TargetVal"
                  value="${escapeHtml(d.device_id)}"
                  ${selectedSet.has(d.device_id) ? 'checked' : ''}
                  class="rounded text-blue-600 shrink-0" />
                <span class="font-semibold text-slate-800 truncate">${escapeHtml(d.alias || d.device_id)}</span>
              </span>
              <span class="text-[10px] text-slate-400 shrink-0">${escapeHtml(zLabel)}</span>
            </label>
          `;
          })
          .join('')}
      </div>
    `;
  }
}

export function toggleTargetSelect(prefix) {
  renderTargetPicker(prefix, []);
}

export function onTargetTreeFolderToggle(prefix, folderName, checked) {
  const selector = `input[name="${prefix}TargetVal"][data-parent-folder="${CSS.escape(`${prefix}:${folderName}`)}"]`;
  document.querySelectorAll(selector).forEach(chk => {
    chk.checked = checked;
  });
}

export function syncTargetFolderCheckbox(prefix, folderName) {
  const folderChk = document.querySelector(
    `input[data-picker-folder="${CSS.escape(`${prefix}:${folderName}`)}"]`
  );
  if (!folderChk) return;
  const children = [
    ...document.querySelectorAll(
      `input[name="${prefix}TargetVal"][data-parent-folder="${CSS.escape(`${prefix}:${folderName}`)}"]`
    ),
  ];
  if (!children.length) return;
  const checkedCnt = children.filter(c => c.checked).length;
  folderChk.checked = checkedCnt === children.length;
  folderChk.indeterminate = checkedCnt > 0 && checkedCnt < children.length;
}

export function filterTargetDeviceList(prefix, keyword) {
  const q = (keyword || '').trim().toLowerCase();
  const list = document.getElementById(`${prefix}DeviceCheckList`);
  if (!list) return;
  list.querySelectorAll('[data-dev-search]').forEach(row => {
    const text = row.getAttribute('data-dev-search') || '';
    row.classList.toggle('hidden', q !== '' && !text.includes(q));
  });
}

function getCheckedTargetValues(prefix) {
  return [...document.querySelectorAll(`input[name="${prefix}TargetVal"]:checked`)].map(
    el => el.value
  );
}

/* =====================================================================
 * 2. 정책 생성 모달 열기/닫기 및 등록
 * ===================================================================== */
export function openCreateScheduleModal() {
  document.getElementById('schedName').value = '';
  document.getElementById('schedTime').value = '22:00';
  document.getElementById('schedAction').value = 'POWER_OFF';
  document.querySelectorAll('#schedDaysWrap input[type="checkbox"]').forEach(chk => {
    chk.checked = ['mon', 'tue', 'wed', 'thu', 'fri'].includes(chk.value);
  });
  document.getElementById('schedTargetType').value = 'ALL';
  renderTargetPicker('sched', []);
  document.getElementById('createScheduleModal')?.classList.remove('hidden');
}

export function closeCreateScheduleModal() {
  document.getElementById('createScheduleModal')?.classList.add('hidden');
}

export function openCreateRuleModal() {
  document.getElementById('ruleName').value = '';
  document.getElementById('ruleCondType').value = 'UNDER_WATT';
  document.getElementById('ruleThreshold').value = '5.0';
  document.getElementById('ruleDuration').value = '300';
  document.getElementById('ruleTargetType').value = 'ALL';
  renderTargetPicker('rule', []);
  document.getElementById('createRuleModal')?.classList.remove('hidden');
}

export function closeCreateRuleModal() {
  document.getElementById('createRuleModal')?.classList.add('hidden');
}

export async function submitSchedule(btnEl) {
  const name = document.getElementById('schedName').value.trim();
  const timeVal = document.getElementById('schedTime').value;
  const action = document.getElementById('schedAction').value;
  const days = [...document.querySelectorAll('#schedDaysWrap input:checked')].map(c => c.value);
  if (!name || !timeVal || !days.length) {
    return showToast('이름, 시각, 반복 요일을 확인하세요.', true);
  }

  const targetType = document.getElementById('schedTargetType').value;
  const selectedVals = getCheckedTargetValues('sched');
  if (targetType !== 'ALL' && !selectedVals.length) {
    return showToast('적용할 구역 또는 기기를 하나 이상 체크하세요.', true);
  }

  const [hh, mm] = timeVal.split(':');
  const cron_expr = `${parseInt(mm, 10)} ${parseInt(hh, 10)} * * ${days.join(',')}`;

  await withSubmitLock(btnEl, async () => {
    try {
      await apiFetch('/api/schedules', {
        method: 'POST',
        body: JSON.stringify({
          name,
          action,
          cron_expr,
          is_all: targetType === 'ALL',
          zone_ids: targetType === 'ZONE' ? selectedVals : [],
          device_ids: targetType === 'DEVICE' ? selectedVals : [],
          enabled: true,
        }),
      });
      closeCreateScheduleModal();
      showToast('시간 예약 스케줄이 등록되었습니다.');
      await loadAutomationsView();
    } catch (err) {
      showToast(err.message, true);
    }
  });
}

export async function submitAutomationRule(btnEl) {
  const name = document.getElementById('ruleName').value.trim();
  const condition_type = document.getElementById('ruleCondType').value;
  const threshold_w = parseFloat(document.getElementById('ruleThreshold').value);
  const duration_sec = parseInt(document.getElementById('ruleDuration').value, 10);
  if (!name || isNaN(threshold_w) || isNaN(duration_sec)) {
    return showToast('규칙 입력값을 확인하세요.', true);
  }

  const targetType = document.getElementById('ruleTargetType').value;
  const selectedVals = getCheckedTargetValues('rule');
  if (targetType !== 'ALL' && !selectedVals.length) {
    return showToast('적용할 구역 또는 기기를 하나 이상 체크하세요.', true);
  }

  await withSubmitLock(btnEl, async () => {
    try {
      await apiFetch('/api/automation-rules', {
        method: 'POST',
        body: JSON.stringify({
          name,
          condition_type,
          threshold_w,
          duration_sec,
          action: 'POWER_OFF',
          is_all: targetType === 'ALL',
          zone_ids: targetType === 'ZONE' ? selectedVals : [],
          device_ids: targetType === 'DEVICE' ? selectedVals : [],
          enabled: true,
        }),
      });
      closeCreateRuleModal();
      showToast('자동 차단 규칙이 등록되었습니다.');
      await loadAutomationsView();
    } catch (err) {
      showToast(err.message, true);
    }
  });
}

/* =====================================================================
 * 3. 정책 목록 조회 및 수정·활성화·삭제
 * ===================================================================== */
function parseCronToForm(cronExpr) {
  const parts = (cronExpr || '').trim().split(/\s+/);
  const mm = parts[0] && /^\d+$/.test(parts[0]) ? parts[0].padStart(2, '0') : '00';
  const hh = parts[1] && /^\d+$/.test(parts[1]) ? parts[1].padStart(2, '0') : '22';
  const dowRaw = (parts[4] || '*').toLowerCase();

  const numMap = {
    0: 'sun',
    1: 'mon',
    2: 'tue',
    3: 'wed',
    4: 'thu',
    5: 'fri',
    6: 'sat',
    7: 'sun',
  };
  let days = [];
  if (dowRaw === '*') {
    days = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
  } else if (dowRaw === '1-5' || dowRaw === 'mon-fri') {
    days = ['mon', 'tue', 'wed', 'thu', 'fri'];
  } else {
    days = dowRaw.split(',').map(d => numMap[d] || d);
  }
  return { time: `${hh}:${mm}`, days };
}

function formatPolicySummary(item) {
  const actionLabel = item.action === 'POWER_ON' ? '전원 켜기' : '전원 끄기';

  if (item.category === 'SCHEDULE') {
    const { time, days } = parseCronToForm(item.cron_expr);
    const dayNames = {
      mon: '월',
      tue: '화',
      wed: '수',
      thu: '목',
      fri: '금',
      sat: '토',
      sun: '일',
    };
    const orderedKeys = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
    const uniqueDays = orderedKeys.filter(d => days.includes(d));

    let dayLabel = uniqueDays.map(d => dayNames[d] || d).join(', ');
    if (uniqueDays.length === 7) {
      dayLabel = '매일';
    } else if (
      uniqueDays.length === 5 &&
      ['mon', 'tue', 'wed', 'thu', 'fri'].every(d => uniqueDays.includes(d))
    ) {
      dayLabel = '평일(월~금)';
    } else if (
      uniqueDays.length === 2 &&
      uniqueDays.includes('sat') &&
      uniqueDays.includes('sun')
    ) {
      dayLabel = '주말(토·일)';
    }

    return `실행: ${dayLabel} ${time} · 동작: ${actionLabel}`;
  }

  const condLabel =
    item.condition_type === 'OVER_WATT'
      ? `과전력 (${item.threshold_w}W 초과, ${item.duration_sec}초 지속)`
      : `대기전력 (${item.threshold_w}W 미만, ${item.duration_sec}초 지속)`;
  return `조건: ${condLabel} · 동작: ${actionLabel}`;
}

export async function loadAutomationsView() {
  const items = await apiFetch('/api/automations');
  state.cachedAutomations = items;

  const wrap = document.getElementById('automationList');
  if (!wrap) return;

  wrap.innerHTML = items.length
    ? items
        .map(item => {
          const isSched = item.category === 'SCHEDULE';
          const endpointPrefix = isSched ? '/api/schedules' : '/api/automation-rules';
          const summaryText = formatPolicySummary(item);
          const targetLabel = item.is_all
            ? '전체 기기'
            : (item.targets || [])
                .map(t =>
                  t.zone_id
                    ? `구역:${t.zone_alias || t.zone_id}`
                    : `기기:${t.device_alias || t.device_id}`
                )
                .join(', ');

          return `
          <div class="py-3.5 flex flex-wrap items-center justify-between gap-3">
            <div class="space-y-1 min-w-0 flex-1">
              <div class="flex items-center gap-2">
                <span class="px-2 py-0.5 rounded text-[11px] font-bold shrink-0 ${isSched ? 'bg-blue-50 text-blue-700' : 'bg-indigo-50 text-indigo-700'}">
                  ${isSched ? '시간 예약' : '조건 차단'}
                </span>
                <span class="font-bold text-sm text-slate-800 truncate">${escapeHtml(item.name)}</span>
              </div>
              <p class="text-xs text-slate-500">
                ${escapeHtml(summaryText)} · 대상: <span class="font-medium text-slate-700">${escapeHtml(targetLabel || '미지정')}</span>
              </p>
            </div>
            <div class="flex items-center gap-2 shrink-0">
              <button type="button" onclick="openPolicyModal('${item.category}', ${item.id})"
                class="px-2.5 py-1 rounded-lg text-xs border border-slate-200 text-slate-700 hover:bg-slate-100 font-semibold cursor-pointer">
                수정
              </button>
              <button type="button" onclick="togglePolicy('${endpointPrefix}/${item.id}/toggle', ${!item.enabled})"
                class="px-3 py-1 rounded-lg text-xs font-semibold cursor-pointer ${item.enabled ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-500'}">
                ${item.enabled ? '활성 (ON)' : '중지 (OFF)'}
              </button>
              <button type="button" onclick="deletePolicy('${endpointPrefix}/${item.id}')"
                class="px-2.5 py-1 rounded-lg text-xs text-rose-600 hover:bg-rose-50 cursor-pointer">
                삭제
              </button>
            </div>
          </div>
        `;
        })
        .join('')
    : '<p class="text-xs text-slate-400 text-center py-8">등록된 자동화 정책이 없습니다. 상단 버튼으로 새 정책을 추가해 보세요.</p>';
}

export function openPolicyModal(category, id) {
  const item = state.cachedAutomations.find(a => a.category === category && a.id === id);
  if (!item) return;

  state.editingPolicy = item;
  const isSched = category === 'SCHEDULE';

  document.getElementById('editPolicyModalTitle').textContent = isSched
    ? '⏰ 시간 예약 스케줄 수정'
    : '🛡️ 자동 차단 규칙 수정';
  document.getElementById('editPolicyName').value = item.name;
  document.getElementById('editScheduleFields').classList.toggle('hidden', !isSched);
  document.getElementById('editRuleFields').classList.toggle('hidden', isSched);

  if (isSched) {
    const parsed = parseCronToForm(item.cron_expr);
    document.getElementById('editSchedTime').value = parsed.time;
    document.getElementById('editSchedAction').value = item.action;
    document.querySelectorAll('#editSchedDaysWrap input[type="checkbox"]').forEach(chk => {
      chk.checked = parsed.days.includes(chk.value);
    });
  } else {
    document.getElementById('editRuleCondType').value = item.condition_type;
    document.getElementById('editRuleThreshold').value = item.threshold_w;
    document.getElementById('editRuleDuration').value = item.duration_sec;
  }

  const targets = item.targets || [];
  let targetType = 'ALL';
  if (!item.is_all) {
    targetType = targets.some(t => t.zone_id) ? 'ZONE' : 'DEVICE';
  }

  const typeSel = document.getElementById('editPolicyTargetType');
  typeSel.value = targetType;

  const preselected =
    targetType === 'ALL'
      ? []
      : targets.map(t => (targetType === 'ZONE' ? t.zone_id : t.device_id)).filter(Boolean);

  renderTargetPicker('editPolicy', preselected);
  document.getElementById('policyEditModal').classList.remove('hidden');
}

export function closePolicyModal() {
  state.editingPolicy = null;
  document.getElementById('policyEditModal').classList.add('hidden');
}

export async function savePolicyEdit(btnEl) {
  const item = state.editingPolicy;
  if (!item) return;

  const name = document.getElementById('editPolicyName').value.trim();
  const targetType = document.getElementById('editPolicyTargetType').value;
  const selectedVals = getCheckedTargetValues('editPolicy');

  if (!name) return showToast('정책 이름을 입력하세요.', true);
  if (targetType !== 'ALL' && !selectedVals.length) {
    return showToast('적용할 구역 또는 기기를 하나 이상 체크하세요.', true);
  }

  await withSubmitLock(btnEl, async () => {
    try {
      if (item.category === 'SCHEDULE') {
        const timeVal = document.getElementById('editSchedTime').value;
        const action = document.getElementById('editSchedAction').value;
        const days = [...document.querySelectorAll('#editSchedDaysWrap input:checked')].map(
          c => c.value
        );
        if (!timeVal || !days.length) return showToast('시각과 반복 요일을 확인하세요.', true);

        const [hh, mm] = timeVal.split(':');
        const cron_expr = `${parseInt(mm, 10)} ${parseInt(hh, 10)} * * ${days.join(',')}`;

        await apiFetch(`/api/schedules/${item.id}`, {
          method: 'PUT',
          body: JSON.stringify({
            name,
            action,
            cron_expr,
            is_all: targetType === 'ALL',
            zone_ids: targetType === 'ZONE' ? selectedVals : [],
            device_ids: targetType === 'DEVICE' ? selectedVals : [],
            enabled: item.enabled,
          }),
        });
      } else {
        const condition_type = document.getElementById('editRuleCondType').value;
        const threshold_w = parseFloat(document.getElementById('editRuleThreshold').value);
        const duration_sec = parseInt(document.getElementById('editRuleDuration').value, 10);
        if (isNaN(threshold_w) || isNaN(duration_sec)) {
          return showToast('기준 전력과 지속 시간을 확인하세요.', true);
        }

        await apiFetch(`/api/automation-rules/${item.id}`, {
          method: 'PUT',
          body: JSON.stringify({
            name,
            condition_type,
            threshold_w,
            duration_sec,
            action: item.action || 'POWER_OFF',
            is_all: targetType === 'ALL',
            zone_ids: targetType === 'ZONE' ? selectedVals : [],
            device_ids: targetType === 'DEVICE' ? selectedVals : [],
            enabled: item.enabled,
          }),
        });
      }

      showToast('정책이 수정되었습니다.');
      closePolicyModal();
      await loadAutomationsView();
    } catch (err) {
      showToast(err.message, true);
    }
  });
}

export async function togglePolicy(url, enabled) {
  try {
    await apiFetch(url, { method: 'PATCH', body: JSON.stringify({ enabled }) });
    await loadAutomationsView();
  } catch (err) {
    showToast(err.message, true);
  }
}

export async function deletePolicy(url) {
  if (!confirm('해당 정책을 삭제하시겠습니까?')) return;
  try {
    await apiFetch(url, { method: 'DELETE' });
    showToast('정책이 삭제되었습니다.');
    await loadAutomationsView();
  } catch (err) {
    showToast(err.message, true);
  }
}