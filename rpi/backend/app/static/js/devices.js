/**
 * ============================================================================
 * devices.js - 메뉴 2(구역·기기 계층 탐색, 실시간 차트, 인라인 편집 및 일괄 제어)
 * ============================================================================
 * [책임 영역]
 *  1. 좌측 계층형 구역 트리 사이드바 렌더링 및 구역 생성·이름 변경·삭제(CRUD)
 *  2. HTML5 Drag & Drop을 이용한 단일/다중 선택 기기의 구역 이동
 *  3. 선택 노드(전체 / 상위폴더 / 구역 / 개별기기) 연동 Sticky 헤더 및 시계열 차트
 *  4. 기기 목록 테이블 렌더링, WebSocket 초경량 행 패칭(`patchDeviceRowDOM`), 인라인 편집
 *  5. 일괄 작업 툴바(일괄 ON/OFF, 구역 이동, 제어 모드 변경, 영구 삭제) 및 개별 차트/설정 모달
 */

import {
  state,
  getZoneName,
  showToast,
  apiFetch,
  buildZoneTree,
  getGroupZoneIds,
  syncZoneSelectOptions,
  setDevicePending,
  clearDevicePending,
  dispatchPowerCommand,
  escapeHtml,
  computeDevicesStats,
  buildPowerToggleHtml,
  patchPowerToggleContainer,
  withSubmitLock,
} from './state.js';
import { controlZoneDirect } from './dashboard.js';

let draggedDeviceIds = [];
let inlineEditingDeviceId = null;
let inlineEditingZoneId = null;
let headerEditingZone = false;
let isUnassignedExpanded = true;

let lastZonePowerRenderAt = 0;
let zonePowerTrailingTimer = null;
let cachedZonePowerText = '0.0';

let zoneChartAbortCtrl = null;
let deviceChartAbortCtrl = null;

function isDeviceNode(nodeId) {
  return typeof nodeId === 'string' && nodeId.startsWith('device:');
}

function extractDeviceId(nodeId) {
  return isDeviceNode(nodeId) ? nodeId.slice('device:'.length) : null;
}

function normalizeZoneAliasPath(raw) {
  const parts = String(raw || '')
    .split('/')
    .map(p => p.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts.join('/') : String(raw || '').trim();
}

function getZoneDisplayLabel(zoneId) {
  if (!zoneId || zoneId === 'ALL') return '전체 구역';
  if (isDeviceNode(zoneId)) {
    const devId = extractDeviceId(zoneId);
    const dev = state.cachedDevices.find(d => d.device_id === devId);
    return dev ? dev.alias || dev.device_id : devId;
  }
  if (zoneId.startsWith('group:')) return zoneId.slice('group:'.length);
  const z = state.cachedZones.find(item => item.zone_id === zoneId);
  return z ? getZoneName(z) : zoneId;
}

function getSelectedNodeDisplayLabel(nodeId) {
  return getZoneDisplayLabel(nodeId || 'ALL');
}

function resolveActualZoneId(nodeId) {
  if (!nodeId || nodeId === 'ALL' || isDeviceNode(nodeId)) return null;
  if (!nodeId.startsWith('group:')) return nodeId;
  const folderName = nodeId.slice('group:'.length);
  const found = state.cachedZones.find(z => getZoneName(z) === folderName);
  return found ? found.zone_id : null;
}

/* =====================================================================
 * 1. 메뉴 2 메인 진입점 및 좌측 폴더 트리 렌더링
 * ===================================================================== */
export async function loadDevicesView() {
  const nodeId = state.selectedTreeNode || 'ALL';
  state.chartTarget = {
    type: isDeviceNode(nodeId) ? 'DEVICE' : 'ZONE',
    id: nodeId,
    label: getSelectedNodeDisplayLabel(nodeId),
  };

  renderZoneTreeSidebar();
  updateSelectedZoneHeader();
  renderDevicesTable();
  loadZoneTelemetryChart();
}

function renderTreeDeviceNode(dev, isSelected) {
  const nodeId = `device:${dev.device_id}`;
  const isOnline = dev.status === 'ONLINE';
  const isOn = dev.power_state === 'ON';
  const statusBadge = !isOnline
    ? `<span class="text-[10px] opacity-60">OFFLINE</span>`
    : isOn
      ? `<span class="text-[10px] font-bold ${isSelected ? 'text-white' : 'text-blue-600'}">ON</span>`
      : `<span class="text-[10px] opacity-60">OFF</span>`;

  return `
    <div onclick="selectTreeNode('${escapeHtml(nodeId)}')"
         draggable="true"
         ondragstart="onDeviceDragStart(event, '${escapeHtml(dev.device_id)}')"
         title="${escapeHtml(dev.alias || dev.device_id)} (${escapeHtml(dev.device_id)}) · 드래그하여 구역 이동"
         class="flex items-center justify-between px-2.5 py-1.5 rounded-xl cursor-pointer transition border border-transparent ${
           isSelected ? 'bg-blue-600 text-white font-bold' : 'hover:bg-slate-100 text-slate-700'
         }">
      <div class="flex items-center gap-1.5 min-w-0">
        <span class="w-1.5 h-1.5 rounded-full shrink-0 ${
          isSelected ? 'bg-white' : isOnline ? 'bg-emerald-500' : 'bg-slate-300'
        }"></span>
        <span class="truncate text-xs">🔌 ${escapeHtml(dev.alias || dev.device_id)}</span>
      </div>
      <div class="ml-1 shrink-0">${statusBadge}</div>
    </div>
  `;
}

export function renderZoneTreeSidebar() {
  const container = document.getElementById('zoneTreeContainer');
  if (!container) return;

  const { folders, standaloneZones, unassignedZones } = buildZoneTree(state.cachedZones);
  const selected = state.selectedTreeNode || 'ALL';

  const countDevices = zoneIds =>
    zoneIds === null
      ? state.cachedDevices.length
      : state.cachedDevices.filter(d => zoneIds.includes(d.zone_id)).length;

  let html = `
    <div onclick="selectTreeNode('ALL')"
         class="flex items-center justify-between px-2.5 py-2 rounded-xl cursor-pointer transition ${
           selected === 'ALL'
             ? 'bg-blue-600 text-white font-bold'
             : 'hover:bg-slate-100 text-slate-700 font-semibold'
         }">
      <span>🏢 전체 구역</span>
      <span class="text-[11px] opacity-80">${countDevices(null)}</span>
    </div>
  `;

  // 상위 폴더 트리 (예: 3층 -> group:3층)
  for (const folder of folders) {
    const isExpanded = state.expandedFolders.has(folder.groupId);
    const isGrpSelected = selected === folder.groupId;
    const isEditingFolder = inlineEditingZoneId === folder.groupId;
    const parentZoneId = folder.parentZone?.zone_id || '';
    const directDevices = parentZoneId
      ? state.cachedDevices.filter(d => d.zone_id === parentZoneId)
      : [];
    const dropAttrs = parentZoneId
      ? `ondragover="onTreeDragOver(event)" ondragleave="onTreeDragLeave(event)" ondrop="onTreeDrop(event, '${escapeHtml(parentZoneId)}')"`
      : '';

    html += `<div class="pt-1">`;

    if (isEditingFolder) {
      html += `
        <div class="px-2 py-1.5 rounded-xl bg-blue-50 border border-blue-300 space-y-1.5" onclick="event.stopPropagation()">
          <input id="treeFolderEditInput-${escapeHtml(folder.groupId)}" type="text" value="${escapeHtml(folder.folderName)}"
                 onkeydown="if(event.key==='Enter') saveTreeFolderEdit('${escapeHtml(folder.folderName)}', '${escapeHtml(folder.groupId)}'); else if(event.key==='Escape') cancelTreeZoneEdit();"
                 class="w-full border border-blue-400 rounded px-2 py-1 text-xs font-semibold text-slate-900 bg-white" />
          <div class="flex justify-end gap-1">
            <button type="button" onclick="saveTreeFolderEdit('${escapeHtml(folder.folderName)}', '${escapeHtml(folder.groupId)}')"
                    class="px-2 py-0.5 bg-blue-600 text-white rounded text-[10px] font-bold cursor-pointer">저장</button>
            <button type="button" onclick="cancelTreeZoneEdit()"
                    class="px-2 py-0.5 bg-slate-200 text-slate-700 rounded text-[10px] cursor-pointer">취소</button>
          </div>
        </div>
      `;
    } else {
      html += `
        <div ${dropAttrs}
             class="group/folder flex items-center justify-between px-2 py-1.5 rounded-xl border border-transparent transition ${
               isGrpSelected
                 ? 'bg-blue-600 text-white font-bold'
                 : 'hover:bg-slate-100 text-slate-800 font-semibold'
             }">
          <div class="flex items-center gap-1.5 flex-1 min-w-0 cursor-pointer" onclick="selectTreeNode('${escapeHtml(folder.groupId)}')">
            <button type="button" onclick="event.stopPropagation(); toggleTreeFolder('${escapeHtml(folder.groupId)}')"
                    class="w-4 h-4 flex items-center justify-center rounded hover:bg-black/10 text-[10px] cursor-pointer">
              ${isExpanded ? '▼' : '▶'}
            </button>
            <span class="truncate">📁 ${escapeHtml(folder.folderName)}</span>
          </div>
          <div class="flex items-center gap-1 ml-1 shrink-0">
            <button type="button" onclick="event.stopPropagation(); startTreeFolderEdit('${escapeHtml(folder.groupId)}')"
                    title="상위 구역 이름 수정"
                    class="opacity-0 group-hover/folder:opacity-100 px-1 rounded hover:bg-black/10 text-[11px] cursor-pointer">✎</button>
            <button type="button" onclick="event.stopPropagation(); deleteFolderGroup('${escapeHtml(folder.folderName)}', '${escapeHtml(parentZoneId)}')"
                    title="상위 구역 삭제"
                    class="opacity-0 group-hover/folder:opacity-100 px-1 rounded hover:bg-rose-500/20 text-[11px] cursor-pointer">🗑</button>
            <span class="text-[11px] opacity-80">${countDevices(folder.zoneIds)}</span>
          </div>
        </div>
      `;
    }

    if (isExpanded && (folder.children.length > 0 || directDevices.length > 0)) {
      html += `<div class="pl-5 mt-0.5 space-y-0.5 border-l border-slate-200 ml-3">`;
      for (const child of folder.children) {
        const isChildSel = selected === child.zone_id;
        html += renderLeafTreeNode(
          child.zone_id,
          child.leafName,
          countDevices([child.zone_id]),
          isChildSel,
          true
        );
      }
      for (const dev of directDevices) {
        html += renderTreeDeviceNode(dev, selected === `device:${dev.device_id}`);
      }
      html += `</div>`;
    }
    html += `</div>`;
  }

  // 단독 개별 구역
  if (standaloneZones.length > 0) {
    html += `<div class="pt-2 pb-0.5 px-2 text-[10px] font-bold text-slate-400 uppercase">개별 구역</div>`;
    for (const z of standaloneZones) {
      html += renderLeafTreeNode(
        z.zone_id,
        z.leafName,
        countDevices([z.zone_id]),
        selected === z.zone_id,
        true
      );
    }
  }

  // 미지정 구역 ('default')
  for (const z of unassignedZones) {
    const unassignedDevices = state.cachedDevices.filter(d => d.zone_id === z.zone_id);
    const isUnassignedSel = selected === z.zone_id;
    const isEditing = inlineEditingZoneId === z.zone_id;

    html += `<div class="pt-2 border-t border-slate-100 mt-2">`;

    if (isEditing) {
      html += `
        <div class="px-2 py-1.5 rounded-xl bg-blue-50 border border-blue-300 space-y-1.5" onclick="event.stopPropagation()">
          <input id="treeZoneEditInput-${escapeHtml(z.zone_id)}" type="text" value="${escapeHtml(getZoneName(z))}"
                 onkeydown="handleTreeZoneKey(event, '${escapeHtml(z.zone_id)}')"
                 class="w-full border border-blue-400 rounded px-2 py-1 text-xs font-semibold text-slate-900 bg-white" />
          <div class="flex justify-end gap-1">
            <button type="button" onclick="saveTreeZoneEdit('${escapeHtml(z.zone_id)}')"
                    class="px-2 py-0.5 bg-blue-600 text-white rounded text-[10px] font-bold cursor-pointer">저장</button>
            <button type="button" onclick="cancelTreeZoneEdit()"
                    class="px-2 py-0.5 bg-slate-200 text-slate-700 rounded text-[10px] cursor-pointer">취소</button>
          </div>
        </div>
      `;
    } else {
      html += `
        <div ondragover="onTreeDragOver(event)"
             ondragleave="onTreeDragLeave(event)"
             ondrop="onTreeDrop(event, '${escapeHtml(z.zone_id)}')"
             data-drop-zone="${escapeHtml(z.zone_id)}"
             class="group/node tree-drop-node flex items-center justify-between px-2 py-1.5 rounded-xl border border-transparent transition ${
               isUnassignedSel
                 ? 'bg-blue-600 text-white font-bold'
                 : 'hover:bg-slate-100 text-slate-700 font-semibold'
             }">
          <div class="flex items-center gap-1.5 flex-1 min-w-0 cursor-pointer" onclick="selectTreeNode('${escapeHtml(z.zone_id)}')">
            <button type="button" onclick="event.stopPropagation(); toggleUnassignedFolder()"
                    class="w-4 h-4 flex items-center justify-center rounded hover:bg-black/10 text-[10px] cursor-pointer">
              ${isUnassignedExpanded ? '▼' : '▶'}
            </button>
            <span class="truncate">📥 ${escapeHtml(getZoneName(z))}</span>
          </div>
          <div class="flex items-center gap-1 ml-1 shrink-0">
            <button type="button" onclick="event.stopPropagation(); startTreeZoneEdit('${escapeHtml(z.zone_id)}')"
                    title="구역 이름 수정"
                    class="opacity-0 group-hover/node:opacity-100 px-1 rounded hover:bg-black/10 text-[11px] cursor-pointer">✎</button>
            <span class="text-[11px] opacity-80">${unassignedDevices.length}</span>
          </div>
        </div>
      `;
    }

    if (isUnassignedExpanded && unassignedDevices.length > 0) {
      html += `<div class="pl-5 mt-0.5 space-y-0.5 border-l border-slate-200 ml-3">`;
      for (const dev of unassignedDevices) {
        html += renderTreeDeviceNode(dev, selected === `device:${dev.device_id}`);
      }
      html += `</div>`;
    }

    html += `</div>`;
  }

  container.innerHTML = html;
}

export function toggleUnassignedFolder() {
  isUnassignedExpanded = !isUnassignedExpanded;
  renderZoneTreeSidebar();
}

function renderLeafTreeNode(zoneId, label, count, isSelected, deletable) {
  const zoneObj = state.cachedZones.find(z => z.zone_id === zoneId);
  const fullAlias = zoneObj ? getZoneName(zoneObj) : label;
  const isEditing = inlineEditingZoneId === zoneId;

  if (isEditing) {
    return `
      <div class="px-2 py-1.5 rounded-xl bg-blue-50 border border-blue-300 space-y-1.5" onclick="event.stopPropagation()">
        <input id="treeZoneEditInput-${escapeHtml(zoneId)}" type="text" value="${escapeHtml(fullAlias)}"
               onkeydown="handleTreeZoneKey(event, '${escapeHtml(zoneId)}')"
               class="w-full border border-blue-400 rounded px-2 py-1 text-xs font-semibold text-slate-900 bg-white" />
        <div class="flex justify-end gap-1">
          <button type="button" onclick="saveTreeZoneEdit('${escapeHtml(zoneId)}')"
                  class="px-2 py-0.5 bg-blue-600 text-white rounded text-[10px] font-bold cursor-pointer">저장</button>
          <button type="button" onclick="cancelTreeZoneEdit()"
                  class="px-2 py-0.5 bg-slate-200 text-slate-700 rounded text-[10px] cursor-pointer">취소</button>
        </div>
      </div>
    `;
  }

  return `
    <div onclick="selectTreeNode('${escapeHtml(zoneId)}')"
         ondragover="onTreeDragOver(event)"
         ondragleave="onTreeDragLeave(event)"
         ondrop="onTreeDrop(event, '${escapeHtml(zoneId)}')"
         data-drop-zone="${escapeHtml(zoneId)}"
         class="group/node tree-drop-node flex items-center justify-between px-2.5 py-1.5 rounded-xl cursor-pointer transition border border-transparent ${
           isSelected ? 'bg-blue-600 text-white font-bold' : 'hover:bg-slate-100 text-slate-700'
         }">
      <span class="truncate">${zoneId === 'default' ? '📥' : '📄'} ${escapeHtml(label)}</span>
      <div class="flex items-center gap-1 ml-1 shrink-0">
        <button type="button" onclick="event.stopPropagation(); startTreeZoneEdit('${escapeHtml(zoneId)}')"
                title="구역 이름 수정"
                class="opacity-0 group-hover/node:opacity-100 px-1 rounded hover:bg-black/10 text-[11px] cursor-pointer">✎</button>
        ${
          deletable
            ? `<button type="button" onclick="event.stopPropagation(); deleteZoneItem('${escapeHtml(zoneId)}')"
                       title="구역 삭제"
                       class="opacity-0 group-hover/node:opacity-100 px-1 rounded hover:bg-rose-500/20 text-[11px] cursor-pointer">🗑</button>`
            : ''
        }
        <span class="text-[11px] opacity-80">${count}</span>
      </div>
    </div>
  `;
}

export function startTreeFolderEdit(groupId) {
  inlineEditingZoneId = groupId;
  renderZoneTreeSidebar();
  const input = document.getElementById(`treeFolderEditInput-${groupId}`);
  if (input) {
    input.focus();
    input.select();
  }
}

export async function saveTreeFolderEdit(oldPrefix, groupId) {
  const input = document.getElementById(`treeFolderEditInput-${groupId}`);
  const newPrefix = input?.value.trim();
  inlineEditingZoneId = null;
  if (!newPrefix || newPrefix === oldPrefix) {
    renderZoneTreeSidebar();
    return;
  }
  await renameFolderPrefix(oldPrefix, newPrefix);
}

export function startTreeZoneEdit(zoneId) {
  inlineEditingZoneId = zoneId;
  renderZoneTreeSidebar();
  const input = document.getElementById(`treeZoneEditInput-${zoneId}`);
  if (input) {
    input.focus();
    input.select();
  }
}

export function cancelTreeZoneEdit() {
  inlineEditingZoneId = null;
  renderZoneTreeSidebar();
}

export function handleTreeZoneKey(event, zoneId) {
  if (event.key === 'Enter') saveTreeZoneEdit(zoneId);
  else if (event.key === 'Escape') cancelTreeZoneEdit();
}

export async function saveTreeZoneEdit(zoneId) {
  const input = document.getElementById(`treeZoneEditInput-${zoneId}`);
  const alias = input?.value.trim();
  inlineEditingZoneId = null;
  if (!alias) {
    renderZoneTreeSidebar();
    return;
  }
  await renameZoneItem(zoneId, alias);
}

export function toggleTreeFolder(groupId) {
  if (state.expandedFolders.has(groupId)) {
    state.expandedFolders.delete(groupId);
  } else {
    state.expandedFolders.add(groupId);
  }
  renderZoneTreeSidebar();
}

export async function selectTreeNode(nodeId) {
  state.selectedTreeNode = nodeId;
  headerEditingZone = false;
  if (nodeId.startsWith('group:')) {
    state.expandedFolders.add(nodeId);
  }
  state.chartTarget = {
    type: isDeviceNode(nodeId) ? 'DEVICE' : 'ZONE',
    id: nodeId,
    label: getSelectedNodeDisplayLabel(nodeId),
  };
  clearDeviceSelection();
  renderZoneTreeSidebar();
  updateSelectedZoneHeader();
  renderDevicesTable();
  loadZoneTelemetryChart();
}

export function onSelectedZoneToggleClick(nextPower) {
  controlSelectedZone(nextPower);
}

export function startHeaderZoneEdit() {
  const nodeId = state.selectedTreeNode || 'ALL';
  if (nodeId === 'ALL' || isDeviceNode(nodeId)) return;

  const currentName = nodeId.startsWith('group:')
    ? nodeId.slice('group:'.length)
    : getZoneName(state.cachedZones.find(z => z.zone_id === nodeId) || { zone_id: nodeId });

  headerEditingZone = true;
  updateSelectedZoneHeader();
  const input = document.getElementById('headerZoneAliasInput');
  if (input) {
    input.value = currentName;
    input.focus();
    input.select();
  }
}

export function cancelHeaderZoneEdit() {
  headerEditingZone = false;
  updateSelectedZoneHeader();
}

export function handleHeaderZoneKey(event) {
  if (event.key === 'Enter') saveHeaderZoneEdit();
  else if (event.key === 'Escape') cancelHeaderZoneEdit();
}

export async function saveHeaderZoneEdit() {
  const input = document.getElementById('headerZoneAliasInput');
  const newName = input?.value.trim();
  const nodeId = state.selectedTreeNode || 'ALL';
  headerEditingZone = false;

  if (!newName || nodeId === 'ALL' || isDeviceNode(nodeId)) {
    updateSelectedZoneHeader();
    return;
  }

  if (nodeId.startsWith('group:')) {
    await renameFolderPrefix(nodeId.slice('group:'.length), newName);
  } else {
    await renameZoneItem(nodeId, newName);
  }
}

export async function renameFolderPrefix(oldPrefix, newPrefix) {
  const cleanNew = newPrefix.replace(/\//g, '').trim();
  if (!cleanNew || cleanNew === oldPrefix) {
    renderZoneTreeSidebar();
    updateSelectedZoneHeader();
    return;
  }

  const targets = state.cachedZones.filter(z => {
    const name = getZoneName(z);
    return name === oldPrefix || name.startsWith(`${oldPrefix}/`);
  });
  const movingIds = new Set(targets.map(z => z.zone_id));

  const projectedNames = new Set(
    targets.map(z => {
      const oldName = getZoneName(z);
      return oldName === oldPrefix ? cleanNew : `${cleanNew}${oldName.slice(oldPrefix.length)}`;
    })
  );
  const conflict = state.cachedZones.find(
    z => !movingIds.has(z.zone_id) && projectedNames.has(normalizeZoneAliasPath(getZoneName(z)))
  );
  if (conflict) {
    renderZoneTreeSidebar();
    updateSelectedZoneHeader();
    showToast(`이미 동일한 구역명('${getZoneName(conflict)}')이 존재합니다.`, true);
    return;
  }

  try {
    await Promise.all(
      targets.map(z => {
        const oldName = getZoneName(z);
        const updatedAlias =
          oldName === oldPrefix ? cleanNew : `${cleanNew}${oldName.slice(oldPrefix.length)}`;
        return apiFetch(`/api/zones/${encodeURIComponent(z.zone_id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ alias: updatedAlias }),
        });
      })
    );
    state.cachedZones = await apiFetch('/api/zones');
    if (state.selectedTreeNode === `group:${oldPrefix}`) {
      state.selectedTreeNode = `group:${cleanNew}`;
    }
    state.expandedFolders.delete(`group:${oldPrefix}`);
    state.expandedFolders.add(`group:${cleanNew}`);
    syncZoneSelectOptions();
    renderZoneTreeSidebar();
    updateSelectedZoneHeader();
    renderDevicesTable();
    showToast(`상위 구역 '${oldPrefix}' → '${cleanNew}'(으)로 변경되었습니다.`);
  } catch (err) {
    showToast(err.message, true);
  }
}

export async function deleteSelectedZoneFromHeader() {
  const nodeId = state.selectedTreeNode || 'ALL';
  if (nodeId === 'ALL' || nodeId === 'default' || isDeviceNode(nodeId)) return;
  if (nodeId.startsWith('group:')) {
    await deleteFolderGroup(nodeId.slice('group:'.length));
    return;
  }
  await deleteZoneItem(nodeId);
}

/**
 * 선택된 구역 또는 개별 기기 노드의 Sticky 상단 헤더 카드 및 통합 전원 토글을 제자리 갱신합니다.
 */
export function updateSelectedZoneHeader(forcePowerUpdate = true) {
  let nodeId = state.selectedTreeNode || 'ALL';

  if (isDeviceNode(nodeId)) {
    const devId = extractDeviceId(nodeId);
    const dev = state.cachedDevices.find(d => d.device_id === devId);
    if (!dev) {
      state.selectedTreeNode = 'ALL';
      nodeId = 'ALL';
    } else {
      const isOnline = dev.status === 'ONLINE';
      const pending = state.pendingCommands.get(devId);
      const isOn = pending ? pending.targetPower === 'ON' : dev.power_state === 'ON';
      const powerW = isOnline ? Number(dev.last_power_w || 0) : 0;

      const badge = document.getElementById('selectedZoneBadge');
      const viewBox = document.getElementById('selectedZoneViewBox');
      const editBox = document.getElementById('selectedZoneEditBox');
      const titleEl = document.getElementById('selectedZoneTitle');
      const btnEdit = document.getElementById('btnHeaderEditZone');
      const btnDel = document.getElementById('btnHeaderDeleteZone');
      const statsEl = document.getElementById('selectedZoneStats');

      if (badge) badge.textContent = '기기';
      if (viewBox) viewBox.classList.remove('hidden');
      if (editBox) editBox.classList.add('hidden');
      if (titleEl) titleEl.textContent = dev.alias || dev.device_id;
      if (btnEdit) btnEdit.classList.add('hidden');
      if (btnDel) btnDel.classList.add('hidden');

      const now = Date.now();
      const minIntervalMs = 1500;
      if (forcePowerUpdate || now - lastZonePowerRenderAt >= minIntervalMs) {
        lastZonePowerRenderAt = now;
        cachedZonePowerText = powerW.toFixed(1);
        if (zonePowerTrailingTimer) {
          clearTimeout(zonePowerTrailingTimer);
          zonePowerTrailingTimer = null;
        }
      } else if (!zonePowerTrailingTimer) {
        zonePowerTrailingTimer = setTimeout(() => {
          zonePowerTrailingTimer = null;
          updateSelectedZoneHeader(true);
        }, minIntervalMs - (now - lastZonePowerRenderAt));
      }

      if (statsEl) {
        const stateText = !isOnline ? '오프라인' : isOn ? '가동 중 (ON)' : '대기 중 (OFF)';
        statsEl.textContent = `소비전력 ${cachedZonePowerText} W · ${stateText} · 소속: ${getZoneDisplayLabel(dev.zone_id)}`;
      }

      const toggleSlot = document.getElementById('selectedZoneToggleSlot');
      if (toggleSlot) {
        const nextPower = isOn ? 'OFF' : 'ON';
        patchPowerToggleContainer(toggleSlot, {
          targetId: nodeId,
          nextPower,
          isOnline,
          isPending: Boolean(pending),
          isOn,
          onClickExpr: 'onSelectedZoneToggleClick(this.dataset.nextPower)',
          title: isOnline ? `클릭하여 기기 전원 ${nextPower}` : '오프라인 기기',
          labelPrefix: '기기',
        });
      }
      return;
    }
  }

  const zoneIds = getGroupZoneIds(nodeId);
  const stats = computeDevicesStats(zoneIds);
  const { total, online, active, isPending, powerW } = stats;

  const badge = document.getElementById('selectedZoneBadge');
  const viewBox = document.getElementById('selectedZoneViewBox');
  const editBox = document.getElementById('selectedZoneEditBox');
  const titleEl = document.getElementById('selectedZoneTitle');
  const btnEdit = document.getElementById('btnHeaderEditZone');
  const btnDel = document.getElementById('btnHeaderDeleteZone');
  const statsEl = document.getElementById('selectedZoneStats');

  if (badge) {
    badge.textContent =
      nodeId === 'ALL'
        ? '전체'
        : nodeId === 'default'
          ? '기본'
          : nodeId.startsWith('group:')
            ? '상위 구역'
            : '구역';
  }

  if (viewBox && editBox) {
    if (headerEditingZone && nodeId !== 'ALL') {
      viewBox.classList.add('hidden');
      editBox.classList.remove('hidden');
    } else {
      viewBox.classList.remove('hidden');
      editBox.classList.add('hidden');
      if (titleEl) titleEl.textContent = getSelectedNodeDisplayLabel(nodeId);
      if (btnEdit) btnEdit.classList.toggle('hidden', nodeId === 'ALL');
      if (btnDel) btnDel.classList.toggle('hidden', nodeId === 'ALL' || nodeId === 'default');
    }
  }

  const now = Date.now();
  const minIntervalMs = 1500;

  if (forcePowerUpdate || now - lastZonePowerRenderAt >= minIntervalMs) {
    lastZonePowerRenderAt = now;
    cachedZonePowerText = powerW.toFixed(1);
    if (zonePowerTrailingTimer) {
      clearTimeout(zonePowerTrailingTimer);
      zonePowerTrailingTimer = null;
    }
  } else if (!zonePowerTrailingTimer) {
    zonePowerTrailingTimer = setTimeout(() => {
      zonePowerTrailingTimer = null;
      updateSelectedZoneHeader(true);
    }, minIntervalMs - (now - lastZonePowerRenderAt));
  }

  if (statsEl) {
    statsEl.textContent = `합산 소비전력 ${cachedZonePowerText} W · 가동 ${active} / 온라인 ${online} / 전체 ${total}대`;
  }

  const toggleSlot = document.getElementById('selectedZoneToggleSlot');
  if (toggleSlot) {
    const isAnyOn = active > 0;
    const nextPower = isAnyOn ? 'OFF' : 'ON';
    patchPowerToggleContainer(toggleSlot, {
      targetId: nodeId,
      nextPower,
      isOnline: online > 0,
      isPending,
      isOn: isAnyOn,
      onClickExpr: 'onSelectedZoneToggleClick(this.dataset.nextPower)',
      title: `클릭하여 선택 구역 전체 ${nextPower}`,
      labelPrefix: '구역',
    });
  }
}

function getFilteredDevicesForNode(nodeId) {
  if (!nodeId || nodeId === 'ALL') return state.cachedDevices;
  if (isDeviceNode(nodeId)) {
    const devId = extractDeviceId(nodeId);
    return state.cachedDevices.filter(d => d.device_id === devId);
  }
  const zoneIds = getGroupZoneIds(nodeId) || [nodeId];
  return state.cachedDevices.filter(d => zoneIds.includes(d.zone_id));
}

/* =====================================================================
 * 2. 드래그 앤 드롭 다중/단일 구역 이동
 * ===================================================================== */
export function onDeviceDragStart(event, deviceId) {
  const selectedIds = getSelectedDeviceIds();
  draggedDeviceIds =
    selectedIds.includes(deviceId) && selectedIds.length > 1 ? selectedIds : [deviceId];

  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('application/json', JSON.stringify(draggedDeviceIds));
  event.dataTransfer.setData('text/plain', draggedDeviceIds.join(','));

  if (draggedDeviceIds.length > 1) {
    const ghost = document.createElement('div');
    ghost.className =
      'px-3 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-bold shadow-lg fixed -top-24 left-0 pointer-events-none';
    ghost.textContent = `📦 선택한 ${draggedDeviceIds.length}대 기기 이동`;
    document.body.appendChild(ghost);
    event.dataTransfer.setDragImage(ghost, 12, 12);
    setTimeout(() => ghost.remove(), 0);
  }
}

export function onTreeDragOver(event) {
  event.preventDefault();
  event.dataTransfer.dropEffect = 'move';
  event.currentTarget.classList.add('border-blue-500', 'bg-blue-50', 'text-blue-800');
}

export function onTreeDragLeave(event) {
  event.currentTarget.classList.remove('border-blue-500', 'bg-blue-50', 'text-blue-800');
}

export async function onTreeDrop(event, targetZoneId) {
  event.preventDefault();
  event.currentTarget.classList.remove('border-blue-500', 'bg-blue-50', 'text-blue-800');

  let ids = [...draggedDeviceIds];
  if (ids.length === 0) {
    try {
      const parsed = JSON.parse(event.dataTransfer.getData('application/json') || '[]');
      if (Array.isArray(parsed) && parsed.length > 0) ids = parsed;
    } catch {
      const raw = event.dataTransfer.getData('text/plain');
      if (raw) ids = raw.split(',').filter(Boolean);
    }
  }
  draggedDeviceIds = [];
  if (ids.length === 0 || !targetZoneId) return;

  const toMove = ids.filter(id => {
    const dev = state.cachedDevices.find(d => d.device_id === id);
    return dev && dev.zone_id !== targetZoneId;
  });
  if (toMove.length === 0) return;

  const targetLabel = getZoneDisplayLabel(targetZoneId);

  try {
    if (toMove.length === 1) {
      const updated = await apiFetch(`/api/devices/${encodeURIComponent(toMove[0])}/config`, {
        method: 'PATCH',
        body: JSON.stringify({ zone_id: targetZoneId }),
      });
      const dev = state.cachedDevices.find(d => d.device_id === toMove[0]);
      if (dev) Object.assign(dev, updated);
      showToast(`${dev?.alias || toMove[0]} → '${targetLabel}' 구역으로 이동 완료`);
    } else {
      await apiFetch('/api/devices/bulk', {
        method: 'PATCH',
        body: JSON.stringify({ device_ids: toMove, zone_id: targetZoneId }),
      });
      for (const devId of toMove) {
        const dev = state.cachedDevices.find(d => d.device_id === devId);
        if (dev) dev.zone_id = targetZoneId;
      }
      clearDeviceSelection();
      showToast(`기기 ${toMove.length}대를 '${targetLabel}' 구역으로 일괄 이동했습니다.`);
    }

    renderZoneTreeSidebar();
    updateSelectedZoneHeader();
    renderDevicesTable();
  } catch (err) {
    showToast(err.message, true);
  }
}

/* =====================================================================
 * 3. 기기 목록 테이블 렌더링 & WebSocket 즉시 DOM 부분 갱신
 * ===================================================================== */
function getDeviceToggleParams(d) {
  const isOnline = d.status === 'ONLINE';
  const pending = state.pendingCommands.get(d.device_id);
  const isOn = pending ? pending.targetPower === 'ON' : d.power_state === 'ON';
  const nextPower = isOn ? 'OFF' : 'ON';

  return {
    targetId: d.device_id,
    nextPower,
    isOnline,
    isPending: Boolean(pending),
    isOn,
    onClickExpr: 'toggleDevicePower(this.dataset.targetId)',
    title: isOnline ? `클릭하여 전원 ${nextPower}` : '오프라인 기기',
  };
}

export function renderDevicesTable() {
  const tbody = document.getElementById('deviceTableBody');
  if (!tbody) return;

  const checkedIds = new Set(
    [...document.querySelectorAll('.dev-chk:checked')].map(el => el.value)
  );
  const devices = getFilteredDevicesForNode(state.selectedTreeNode);

  if (devices.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="8" class="p-8 text-center text-slate-400">
          이 구역에 배치된 기기가 없습니다. 좌측 트리에서 다른 구역을 선택하거나 기기를 드래그해 배치하세요.
        </td>
      </tr>
    `;
    updateBulkSelectionBar();
    return;
  }

  tbody.innerHTML = devices
    .map(d => {
      const isOnline = d.status === 'ONLINE';
      const isPending = state.pendingCommands.has(d.device_id);
      const isChecked = checkedIds.has(d.device_id);
      const isEditingAlias = inlineEditingDeviceId === d.device_id;

      const zoneOptions = state.cachedZones
        .map(
          z =>
            `<option value="${escapeHtml(z.zone_id)}" ${z.zone_id === d.zone_id ? 'selected' : ''}>${escapeHtml(
              getZoneName(z)
            )}</option>`
        )
        .join('');

      return `
        <tr data-device-id="${escapeHtml(d.device_id)}"
            draggable="true"
            ondragstart="onDeviceDragStart(event, '${escapeHtml(d.device_id)}')"
            class="hover:bg-slate-50/80 transition ${isPending ? 'bg-amber-50/40' : ''}">
          <td class="p-3 text-center">
            <input type="checkbox" value="${escapeHtml(d.device_id)}" ${isChecked ? 'checked' : ''}
                   onchange="updateBulkSelectionBar()" class="dev-chk rounded cursor-pointer" />
          </td>

          <!-- 기기명 (인라인 편집) / ID -->
          <td class="p-3">
            <div class="flex items-center gap-2">
              <span class="cell-status-dot w-2.5 h-2.5 rounded-full shrink-0 ${
                isOnline ? 'bg-emerald-500' : 'bg-slate-300'
              }" title="${isOnline ? 'ONLINE' : 'OFFLINE'}"></span>
              <div class="min-w-0 flex-1">
                ${
                  isEditingAlias
                    ? `<div class="flex items-center gap-1">
                         <input id="inlineAliasInput-${escapeHtml(d.device_id)}" type="text"
                                value="${escapeHtml(d.alias || d.device_id)}"
                                onkeydown="handleInlineAliasKey(event, '${escapeHtml(d.device_id)}')"
                                class="border border-blue-400 rounded px-2 py-0.5 text-xs font-semibold text-slate-900 w-36 bg-white" />
                         <button type="button" onclick="saveInlineAlias('${escapeHtml(d.device_id)}')" class="px-1.5 py-0.5 bg-blue-600 text-white rounded text-[10px] font-bold cursor-pointer">저장</button>
                         <button type="button" onclick="cancelInlineAlias()" class="px-1.5 py-0.5 bg-slate-200 text-slate-700 rounded text-[10px] cursor-pointer">취소</button>
                       </div>`
                    : `<div onclick="startInlineAliasEdit('${escapeHtml(d.device_id)}')"
                            class="group/alias inline-flex items-center gap-1 font-bold text-slate-900 hover:text-blue-600 cursor-pointer" title="클릭하여 이름 수정">
                         <span>${escapeHtml(d.alias || d.device_id)}</span>
                         <span class="opacity-0 group-hover/alias:opacity-100 text-[11px] text-blue-500">✎</span>
                       </div>`
                }
                <div class="text-[11px] font-mono text-slate-400">${escapeHtml(d.device_id)}</div>
              </div>
            </div>
          </td>

          <!-- 소속 구역 (인라인 드롭다운) -->
          <td class="p-3">
            <select onchange="onInlineZoneChange('${escapeHtml(d.device_id)}', this.value)"
                    class="border border-slate-200 hover:border-slate-300 rounded-lg px-2 py-1 text-xs bg-white text-slate-700 cursor-pointer max-w-[140px]">
              ${zoneOptions}
            </select>
          </td>

          <!-- 제어 모드 (원클릭 토글 배지) -->
          <td class="p-3">
            <button type="button" onclick="toggleDeviceMode('${escapeHtml(d.device_id)}')"
                    title="클릭하여 제어 모드 전환"
                    class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold border transition cursor-pointer ${
                      d.mode === 'RemoteOnly'
                        ? 'bg-amber-50 text-amber-800 border-amber-300 hover:bg-amber-100'
                        : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                    }">
              ${d.mode === 'RemoteOnly' ? '🔒 원격 전용' : '🔓 전체 허용'}
            </button>
          </td>

          <!-- 실시간 전력 (W) -->
          <td class="p-3 text-right font-extrabold text-slate-900 whitespace-nowrap tabular-nums">
            <span class="cell-power-w">${isOnline ? Number(d.last_power_w || 0).toFixed(1) : '0.0'}</span>
            <span class="text-[11px] font-normal text-slate-400">W</span>
          </td>

          <!-- 전압 · 전류 -->
          <td class="p-3 text-right text-[11px] text-slate-500 whitespace-nowrap tabular-nums">
            <span class="cell-volt-amp">${
              isOnline
                ? `${Number(d.last_voltage_v || 220).toFixed(0)}V · ${Number(d.last_current_a || 0).toFixed(2)}A`
                : '오프라인'
            }</span>
          </td>

          <!-- 비관적 전원 토글 스위치 -->
          <td class="p-3 text-center">
            <div class="cell-power-toggle inline-flex items-center justify-center">
              ${buildPowerToggleHtml(getDeviceToggleParams(d))}
            </div>
          </td>

          <!-- 개별 차트 모달 & 상세 설정 -->
          <td class="p-3 text-center whitespace-nowrap">
            <div class="inline-flex items-center gap-1">
              <button type="button" onclick="openDeviceChartModal('${escapeHtml(d.device_id)}')" title="개별 실시간 전력 그래프 (모달)"
                      class="px-2 py-1 rounded-lg bg-slate-100 hover:bg-indigo-100 text-slate-700 hover:text-indigo-700 text-xs cursor-pointer">
                📈
              </button>
              <button type="button" onclick="openDeviceModal('${escapeHtml(d.device_id)}')" title="상세 설정 모달"
                      class="px-2 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs cursor-pointer">
                ⚙
              </button>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');

  updateBulkSelectionBar();
}

/**
 * WebSocket 텔레메트리·상태 수신 시 해당 기기 행(<tr>)의 수치와 토글만 제자리 갱신합니다.
 */
export function patchDeviceRowDOM(deviceId) {
  updateSelectedZoneHeader(false);

  const dev = state.cachedDevices.find(d => d.device_id === deviceId);
  if (!dev) return;

  if (state.chartModalDeviceId === deviceId) {
    updateDeviceChartModalBadge(dev);
  }

  const row = document.querySelector(`tr[data-device-id="${CSS.escape(deviceId)}"]`);
  if (!row) return;

  const isOnline = dev.status === 'ONLINE';
  const isPending = state.pendingCommands.has(deviceId);
  row.classList.toggle('bg-amber-50/40', isPending);

  const dot = row.querySelector('.cell-status-dot');
  if (dot) {
    dot.className = `cell-status-dot w-2.5 h-2.5 rounded-full shrink-0 ${
      isOnline ? 'bg-emerald-500' : 'bg-slate-300'
    }`;
  }

  const powerEl = row.querySelector('.cell-power-w');
  if (powerEl) {
    powerEl.textContent = isOnline ? Number(dev.last_power_w || 0).toFixed(1) : '0.0';
  }

  const vaEl = row.querySelector('.cell-volt-amp');
  if (vaEl) {
    vaEl.textContent = isOnline
      ? `${Number(dev.last_voltage_v || 220).toFixed(0)}V · ${Number(dev.last_current_a || 0).toFixed(2)}A`
      : '오프라인';
  }

  const toggleBox = row.querySelector('.cell-power-toggle');
  if (toggleBox) {
    patchPowerToggleContainer(toggleBox, getDeviceToggleParams(dev));
  }
}

/* =====================================================================
 * 4. 인라인 편집 (별칭 / 구역 / 모드) 및 전원 제어
 * ===================================================================== */
export function startInlineAliasEdit(deviceId) {
  inlineEditingDeviceId = deviceId;
  renderDevicesTable();
  const input = document.getElementById(`inlineAliasInput-${deviceId}`);
  if (input) {
    input.focus();
    input.select();
  }
}

export function cancelInlineAlias() {
  inlineEditingDeviceId = null;
  renderDevicesTable();
}

export function handleInlineAliasKey(event, deviceId) {
  if (event.key === 'Enter') saveInlineAlias(deviceId);
  else if (event.key === 'Escape') cancelInlineAlias();
}

export async function saveInlineAlias(deviceId) {
  const input = document.getElementById(`inlineAliasInput-${deviceId}`);
  const newAlias = input?.value.trim();
  inlineEditingDeviceId = null;
  if (!newAlias) {
    renderDevicesTable();
    return;
  }

  const dev = state.cachedDevices.find(d => d.device_id === deviceId);
  if (!dev || dev.alias === newAlias) {
    renderDevicesTable();
    return;
  }

  try {
    const updated = await apiFetch(`/api/devices/${encodeURIComponent(deviceId)}/config`, {
      method: 'PATCH',
      body: JSON.stringify({ alias: newAlias }),
    });
    Object.assign(dev, updated);
    renderZoneTreeSidebar();
    updateSelectedZoneHeader();
    renderDevicesTable();
    showToast(`기기 이름이 '${newAlias}'(으)로 저장되었습니다.`);
  } catch (err) {
    renderDevicesTable();
    showToast(err.message, true);
  }
}

export async function onInlineZoneChange(deviceId, newZoneId) {
  const dev = state.cachedDevices.find(d => d.device_id === deviceId);
  if (!dev || dev.zone_id === newZoneId) return;

  try {
    const updated = await apiFetch(`/api/devices/${encodeURIComponent(deviceId)}/config`, {
      method: 'PATCH',
      body: JSON.stringify({ zone_id: newZoneId }),
    });
    Object.assign(dev, updated);
    renderZoneTreeSidebar();
    updateSelectedZoneHeader();
    renderDevicesTable();
    showToast(`소속 구역이 '${getZoneDisplayLabel(newZoneId)}'(으)로 변경되었습니다.`);
  } catch (err) {
    renderDevicesTable();
    showToast(err.message, true);
  }
}

export async function toggleDeviceMode(deviceId) {
  const dev = state.cachedDevices.find(d => d.device_id === deviceId);
  if (!dev) return;
  const nextMode = dev.mode === 'RemoteOnly' ? 'All' : 'RemoteOnly';

  try {
    const updated = await apiFetch(`/api/devices/${encodeURIComponent(deviceId)}/config`, {
      method: 'PATCH',
      body: JSON.stringify({ mode: nextMode }),
    });
    Object.assign(dev, updated);
    renderDevicesTable();
    showToast(
      `${dev.alias || deviceId} 제어 모드 → ${nextMode === 'RemoteOnly' ? '원격 전용' : '전체 허용'}`
    );
  } catch (err) {
    showToast(err.message, true);
  }
}

export async function toggleDevicePower(deviceId) {
  const dev = state.cachedDevices.find(d => d.device_id === deviceId);
  if (!dev || dev.status !== 'ONLINE' || state.pendingCommands.has(deviceId)) return;
  const targetPower = dev.power_state === 'ON' ? 'OFF' : 'ON';
  await dispatchPowerCommand(deviceId, targetPower, id => patchDeviceRowDOM(id));
}

export async function controlSelectedZone(power) {
  const nodeId = state.selectedTreeNode || 'ALL';
  if (isDeviceNode(nodeId)) {
    const devId = extractDeviceId(nodeId);
    const dev = state.cachedDevices.find(d => d.device_id === devId);
    if (!dev || dev.status !== 'ONLINE' || state.pendingCommands.has(devId)) return;
    await dispatchPowerCommand(devId, power, id => patchDeviceRowDOM(id));
    return;
  }
  await controlZoneDirect(nodeId, power, () => updateSelectedZoneHeader(true));
}

/* =====================================================================
 * 5. 상시 일괄 작업 툴바 (일괄 전원 / 구역 이동 / 모드 변경 / 삭제)
 * ===================================================================== */
function getSelectedDeviceIds() {
  return [...document.querySelectorAll('.dev-chk:checked')].map(el => el.value);
}

export function toggleSelectAllDevices(masterCheckbox) {
  document.querySelectorAll('.dev-chk').forEach(chk => {
    chk.checked = masterCheckbox.checked;
  });
  updateBulkSelectionBar();
}

export function clearDeviceSelection() {
  const master = document.getElementById('selectAllDevices');
  if (master) master.checked = false;
  document.querySelectorAll('.dev-chk').forEach(chk => {
    chk.checked = false;
  });
  updateBulkSelectionBar();
}

export function updateBulkSelectionBar() {
  const ids = getSelectedDeviceIds();
  const countEl = document.getElementById('selectedDeviceCount');
  if (countEl) countEl.textContent = String(ids.length);

  const disabled = ids.length === 0;
  document.querySelectorAll('[data-bulk-btn]').forEach(btn => {
    btn.disabled = disabled;
  });
  const clearBtn = document.getElementById('btnClearSelection');
  if (clearBtn) clearBtn.disabled = disabled;
}

export async function executeBulkPower(power) {
  const ids = getSelectedDeviceIds();
  if (ids.length === 0) return;

  const targetIds = ids.filter(id => {
    const dev = state.cachedDevices.find(d => d.device_id === id);
    return dev && dev.status === 'ONLINE' && !state.pendingCommands.has(id);
  });
  if (targetIds.length === 0) return;

  for (const devId of targetIds) {
    setDevicePending(devId, power, id => patchDeviceRowDOM(id), 10000);
  }

  try {
    const res = await apiFetch('/api/devices/bulk-power', {
      method: 'POST',
      body: JSON.stringify({ device_ids: targetIds, power }),
    });
    const dispatched = res.dispatched_ids || targetIds;
    showToast(`선택 기기 ${dispatched.length}대 일괄 ${power} 전송 완료`);
  } catch (err) {
    for (const devId of targetIds) {
      clearDevicePending(devId, id => patchDeviceRowDOM(id));
    }
    showToast(err.message, true);
  }
}

export async function executeBulkMove() {
  const ids = getSelectedDeviceIds();
  const targetZoneId = document.getElementById('bulkTargetZone')?.value;
  if (ids.length === 0 || !targetZoneId) return;

  try {
    await apiFetch('/api/devices/bulk', {
      method: 'PATCH',
      body: JSON.stringify({ device_ids: ids, zone_id: targetZoneId }),
    });
    for (const devId of ids) {
      const dev = state.cachedDevices.find(d => d.device_id === devId);
      if (dev) dev.zone_id = targetZoneId;
    }
    clearDeviceSelection();
    renderZoneTreeSidebar();
    updateSelectedZoneHeader();
    renderDevicesTable();
    showToast(`기기 ${ids.length}대를 '${getZoneDisplayLabel(targetZoneId)}' 구역으로 일괄 이동했습니다.`);
  } catch (err) {
    showToast(err.message, true);
  }
}

export async function executeBulkMode() {
  const ids = getSelectedDeviceIds();
  const targetMode = document.getElementById('bulkTargetMode')?.value;
  if (ids.length === 0 || !targetMode) return;

  try {
    await apiFetch('/api/devices/bulk', {
      method: 'PATCH',
      body: JSON.stringify({ device_ids: ids, mode: targetMode }),
    });
    for (const devId of ids) {
      const dev = state.cachedDevices.find(d => d.device_id === devId);
      if (dev) dev.mode = targetMode;
    }
    renderDevicesTable();
    showToast(
      `기기 ${ids.length}대의 모드를 '${targetMode === 'RemoteOnly' ? '원격 전용' : '전체 허용'}'(으)로 일괄 변경했습니다.`
    );
  } catch (err) {
    showToast(err.message, true);
  }
}

export function openBulkDeleteModal() {
  const ids = getSelectedDeviceIds();
  if (ids.length === 0) return;

  document.getElementById('bulkDeleteCountText').textContent = String(ids.length);
  document.getElementById('bulkDeleteTargetList').innerHTML = ids
    .map(id => {
      const dev = state.cachedDevices.find(d => d.device_id === id);
      return `<div>• ${escapeHtml(dev?.alias || id)} (${escapeHtml(id)})</div>`;
    })
    .join('');
  document.getElementById('bulkDeleteConfirmModal').classList.remove('hidden');
}

export function closeBulkDeleteModal() {
  document.getElementById('bulkDeleteConfirmModal')?.classList.add('hidden');
}

export async function executeBulkDelete(btnEl) {
  const ids = getSelectedDeviceIds();
  if (ids.length === 0) return;

  await withSubmitLock(btnEl, async () => {
    try {
      await apiFetch('/api/devices/bulk-delete', {
        method: 'POST',
        body: JSON.stringify({ device_ids: ids }),
      });
      const idSet = new Set(ids);
      state.cachedDevices = state.cachedDevices.filter(d => !idSet.has(d.device_id));
      if (isDeviceNode(state.selectedTreeNode) && idSet.has(extractDeviceId(state.selectedTreeNode))) {
        state.selectedTreeNode = 'ALL';
      }
      closeBulkDeleteModal();
      clearDeviceSelection();
      renderZoneTreeSidebar();
      updateSelectedZoneHeader();
      renderDevicesTable();
      showToast(`선택한 기기 ${ids.length}대가 영구 삭제되었습니다.`);
    } catch (err) {
      showToast(err.message, true);
    }
  });
}

/* =====================================================================
 * 6. 구역 합산 차트 & 개별 기기 차트 모달 (AbortController 경쟁 상태 방지)
 * ===================================================================== */
function formatTelemetryBucketLabel(rawTs) {
  const tb = String(rawTs || '').replace('T', ' ');
  if (tb.length === 18) return tb.slice(11, 18) + '0';
  if (tb.length === 15) return tb.slice(11, 15) + '0';
  if (tb.length >= 16) return tb.slice(11, 16);
  return tb;
}

async function renderUnifiedTelemetryChart({
  canvas,
  loadingEl,
  url,
  borderColor,
  bgColor,
  instanceKey,
  getAbortCtrl,
  setAbortCtrl,
}) {
  if (!canvas) return;

  const prevCtrl = getAbortCtrl();
  if (prevCtrl) prevCtrl.abort();

  const nextCtrl = new AbortController();
  setAbortCtrl(nextCtrl);
  const { signal } = nextCtrl;

  loadingEl?.classList.remove('hidden');

  try {
    const rows = await apiFetch(url, { signal });
    const labels = rows.map(r => formatTelemetryBucketLabel(r.time_bucket || r.timestamp));
    const values = rows.map(r => Number(r.total_power_w ?? r.power_w ?? 0));

    if (state[instanceKey]) {
      state[instanceKey].destroy();
    }

    state[instanceKey] = new Chart(canvas, {
      type: 'line',
      data: {
        labels,
        datasets: [
          {
            label: '소비전력 (W)',
            data: values,
            borderColor,
            backgroundColor: bgColor,
            borderWidth: 2,
            pointRadius: values.length > 60 ? 0 : 2,
            fill: true,
            tension: 0.25,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        plugins: { legend: { display: false } },
        scales: {
          x: { ticks: { maxTicksLimit: 8, font: { size: 10 } } },
          y: { beginAtZero: true, ticks: { font: { size: 10 } } },
        },
      },
    });
  } catch (err) {
    if (err.name !== 'AbortError') {
      console.error('[Chart] 시계열 조회 실패:', err);
    }
  } finally {
    if (getAbortCtrl()?.signal === signal) {
      loadingEl?.classList.add('hidden');
    }
  }
}

export async function loadZoneTelemetryChart() {
  const canvas = document.getElementById('zoneTelemetryChart');
  if (!canvas) return;

  const nodeId = state.selectedTreeNode || 'ALL';
  const isDev = isDeviceNode(nodeId);
  const label = getSelectedNodeDisplayLabel(nodeId);
  state.chartTarget = { type: isDev ? 'DEVICE' : 'ZONE', id: nodeId, label };

  const minutes = Number(document.getElementById('zoneChartMinutes')?.value || 60);
  const tagEl = document.getElementById('chartModeTag');
  const titleEl = document.getElementById('chartTitleText');

  if (tagEl) {
    tagEl.textContent = isDev
      ? '개별 기기 추이'
      : nodeId === 'ALL'
        ? '전체 합산 추이'
        : nodeId.startsWith('group:')
          ? '상위 구역 추이'
          : '구역 합산 추이';
  }
  if (titleEl) {
    titleEl.textContent = `${label} 소비전력 (W)`;
  }

  const url = isDev
    ? `/api/devices/${encodeURIComponent(extractDeviceId(nodeId))}/telemetry?minutes=${minutes}`
    : `/api/zones/${encodeURIComponent(nodeId)}/telemetry?minutes=${minutes}`;

  await renderUnifiedTelemetryChart({
    canvas,
    loadingEl: document.getElementById('zoneChartLoading'),
    url,
    borderColor: isDev ? '#4f46e5' : '#2563eb',
    bgColor: isDev ? 'rgba(79, 70, 229, 0.1)' : 'rgba(37, 99, 235, 0.1)',
    instanceKey: 'zoneChartInstance',
    getAbortCtrl: () => zoneChartAbortCtrl,
    setAbortCtrl: ctrl => {
      zoneChartAbortCtrl = ctrl;
    },
  });
}

function updateDeviceChartModalBadge(dev) {
  const badgeEl = document.getElementById('modalChartLiveBadge');
  if (!badgeEl || !dev) return;

  const isOnline = dev.status === 'ONLINE';
  const isOn = dev.power_state === 'ON';
  const powerText = isOnline ? `${Number(dev.last_power_w || 0).toFixed(1)} W` : '0.0 W';

  if (!isOnline) {
    badgeEl.className = 'px-2.5 py-1 rounded-full text-[11px] font-bold bg-slate-100 text-slate-500';
    badgeEl.textContent = `OFFLINE · ${powerText}`;
  } else if (isOn) {
    badgeEl.className =
      'px-2.5 py-1 rounded-full text-[11px] font-bold bg-blue-50 text-blue-700 border border-blue-200';
    badgeEl.textContent = `ONLINE · ON · ${powerText}`;
  } else {
    badgeEl.className =
      'px-2.5 py-1 rounded-full text-[11px] font-bold bg-slate-100 text-slate-700 border border-slate-200';
    badgeEl.textContent = `ONLINE · OFF · ${powerText}`;
  }
}

export async function openDeviceChartModal(deviceId) {
  const dev = state.cachedDevices.find(d => d.device_id === deviceId);
  if (!dev) return;

  state.chartModalDeviceId = deviceId;
  const zoneObj = state.cachedZones.find(z => z.zone_id === dev.zone_id);
  const zoneLabel = zoneObj ? getZoneName(zoneObj) : dev.zone_id;

  const titleEl = document.getElementById('modalChartDeviceTitle');
  const subEl = document.getElementById('modalChartDeviceSub');
  if (titleEl) titleEl.textContent = dev.alias || deviceId;
  if (subEl) subEl.textContent = `${deviceId} · ${zoneLabel}`;
  updateDeviceChartModalBadge(dev);

  document.getElementById('deviceChartModal')?.classList.remove('hidden');
  await loadDeviceModalChart();
}

export function closeDeviceChartModal() {
  state.chartModalDeviceId = null;
  if (deviceChartAbortCtrl) {
    deviceChartAbortCtrl.abort();
    deviceChartAbortCtrl = null;
  }
  if (state.deviceChartInstance) {
    state.deviceChartInstance.destroy();
    state.deviceChartInstance = null;
  }
  document.getElementById('deviceChartModal')?.classList.add('hidden');
}

export async function loadDeviceModalChart() {
  const deviceId = state.chartModalDeviceId;
  const canvas = document.getElementById('deviceTelemetryChart');
  if (!deviceId || !canvas) return;

  const minutes = Number(document.getElementById('deviceChartMinutes')?.value || 60);

  await renderUnifiedTelemetryChart({
    canvas,
    loadingEl: document.getElementById('deviceChartLoading'),
    url: `/api/devices/${encodeURIComponent(deviceId)}/telemetry?minutes=${minutes}`,
    borderColor: '#4f46e5',
    bgColor: 'rgba(79, 70, 229, 0.1)',
    instanceKey: 'deviceChartInstance',
    getAbortCtrl: () => deviceChartAbortCtrl,
    setAbortCtrl: ctrl => {
      deviceChartAbortCtrl = ctrl;
    },
  });
}

export async function selectDeviceChart(deviceId) {
  await openDeviceChartModal(deviceId);
}

export async function resetToZoneChart() {
  closeDeviceChartModal();
  await loadZoneTelemetryChart();
}

/* =====================================================================
 * 7. 기기 상세 설정 모달 & 구역 추가/수정/삭제
 * ===================================================================== */
export function openDeviceModal(deviceId) {
  const dev = state.cachedDevices.find(d => d.device_id === deviceId);
  if (!dev) return;
  state.editingDeviceId = deviceId;

  document.getElementById('modalDevId').textContent = deviceId;
  document.getElementById('modalDevAlias').value = dev.alias || deviceId;
  document.getElementById('modalDevMode').value = dev.mode || 'All';

  const zoneSel = document.getElementById('modalDevZone');
  zoneSel.innerHTML = state.cachedZones
    .map(z => `<option value="${escapeHtml(z.zone_id)}">${escapeHtml(getZoneName(z))}</option>`)
    .join('');
  zoneSel.value = dev.zone_id;

  document.getElementById('deviceConfigModal').classList.remove('hidden');
}

export function closeDeviceModal() {
  state.editingDeviceId = null;
  document.getElementById('deviceConfigModal')?.classList.add('hidden');
}

export async function saveDeviceConfig(btnEl) {
  const deviceId = state.editingDeviceId;
  if (!deviceId) return;

  const alias = document.getElementById('modalDevAlias').value.trim();
  const zoneId = document.getElementById('modalDevZone').value;
  const mode = document.getElementById('modalDevMode').value;

  await withSubmitLock(btnEl, async () => {
    try {
      const updated = await apiFetch(`/api/devices/${encodeURIComponent(deviceId)}/config`, {
        method: 'PATCH',
        body: JSON.stringify({ alias: alias || deviceId, zone_id: zoneId, mode }),
      });
      const dev = state.cachedDevices.find(d => d.device_id === deviceId);
      if (dev) Object.assign(dev, updated);
      closeDeviceModal();
      renderZoneTreeSidebar();
      updateSelectedZoneHeader();
      renderDevicesTable();
      showToast('기기 설정이 저장 및 동기화되었습니다.');
    } catch (err) {
      showToast(err.message, true);
    }
  });
}

export async function deleteCurrentDevice() {
  const deviceId = state.editingDeviceId;
  if (!deviceId) return;
  if (!confirm(`정말 기기(${deviceId})와 모든 전력 기록을 삭제하시겠습니까?`)) return;

  try {
    await apiFetch(`/api/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' });
    state.cachedDevices = state.cachedDevices.filter(d => d.device_id !== deviceId);
    if (state.selectedTreeNode === `device:${deviceId}`) state.selectedTreeNode = 'ALL';
    if (state.chartModalDeviceId === deviceId) closeDeviceChartModal();
    closeDeviceModal();
    renderZoneTreeSidebar();
    updateSelectedZoneHeader();
    renderDevicesTable();
    showToast(`기기(${deviceId})가 삭제되었습니다.`);
  } catch (err) {
    showToast(err.message, true);
  }
}

export function openZoneModal() {
  const modal = document.getElementById('zoneManageModal');
  const input = document.getElementById('newZoneAlias');
  if (input) input.value = '';
  modal?.classList.remove('hidden');
  setTimeout(() => input?.focus(), 0);
}

export function closeZoneModal() {
  document.getElementById('zoneManageModal')?.classList.add('hidden');
}

export async function createNewZone(btnEl) {
  const input = document.getElementById('newZoneAlias');
  const cleanAlias = normalizeZoneAliasPath(input?.value);
  if (!cleanAlias) {
    showToast('구역 표시명을 입력해 주세요.', true);
    input?.focus();
    return;
  }

  if (state.cachedZones.some(z => normalizeZoneAliasPath(getZoneName(z)) === cleanAlias)) {
    showToast(`이미 동일한 이름의 구역('${cleanAlias}')이 존재합니다.`, true);
    input?.focus();
    input?.select();
    return;
  }

  await withSubmitLock(btnEl, async () => {
    try {
      const created = await apiFetch('/api/zones', {
        method: 'POST',
        body: JSON.stringify({ alias: cleanAlias }),
      });

      if (input) input.value = '';
      closeZoneModal();

      state.cachedZones = await apiFetch('/api/zones');
      const createdAlias = created.alias || cleanAlias;
      if (createdAlias.includes('/')) {
        const topFolder = createdAlias.split('/')[0].trim();
        if (topFolder) state.expandedFolders.add(`group:${topFolder}`);
      }

      syncZoneSelectOptions();
      renderZoneTreeSidebar();
      updateSelectedZoneHeader();
      renderDevicesTable();
      showToast(`새 구역 '${createdAlias}'이(가) 추가되었습니다.`);
    } catch (err) {
      showToast(err.message, true);
    }
  });
}

export async function renameZoneItem(zoneId, newAlias = null) {
  const fallbackInput = document.getElementById(`zoneAliasEdit-${zoneId}`);
  const cleanAlias = normalizeZoneAliasPath(newAlias ?? fallbackInput?.value ?? '');
  if (!cleanAlias) return;

  if (
    state.cachedZones.some(
      z => z.zone_id !== zoneId && normalizeZoneAliasPath(getZoneName(z)) === cleanAlias
    )
  ) {
    renderZoneTreeSidebar();
    updateSelectedZoneHeader();
    showToast(`이미 동일한 이름의 구역('${cleanAlias}')이 존재합니다.`, true);
    return;
  }

  try {
    await apiFetch(`/api/zones/${encodeURIComponent(zoneId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ alias: cleanAlias }),
    });
    state.cachedZones = await apiFetch('/api/zones');
    syncZoneSelectOptions();
    renderZoneTreeSidebar();
    updateSelectedZoneHeader();
    renderDevicesTable();
    showToast(`구역 표시명이 '${cleanAlias}'(으)로 수정되었습니다.`);
  } catch (err) {
    showToast(err.message, true);
  }
}

export async function deleteFolderGroup(folderName, parentZoneId = '') {
  const targetId = parentZoneId || resolveActualZoneId(`group:${folderName}`);
  const descendants = state.cachedZones.filter(z => getZoneName(z).startsWith(`${folderName}/`));

  const msg =
    descendants.length > 0
      ? `상위 구역 '${folderName}'과(와) 하위 구역 ${descendants.length}개를 모두 삭제하시겠습니까?\n소속 기기는 '미지정 구역'으로 이동합니다.`
      : `상위 구역 '${folderName}'을(를) 삭제하시겠습니까?\n소속 기기는 '미지정 구역'으로 이동합니다.`;

  if (!confirm(msg)) return;

  try {
    if (targetId) {
      await apiFetch(`/api/zones/${encodeURIComponent(targetId)}`, { method: 'DELETE' });
    } else {
      await Promise.all(
        descendants.map(z =>
          apiFetch(`/api/zones/${encodeURIComponent(z.zone_id)}`, { method: 'DELETE' })
        )
      );
    }

    const [zones, devices] = await Promise.all([apiFetch('/api/zones'), apiFetch('/api/devices')]);
    state.cachedZones = zones;
    state.cachedDevices = devices;
    if (state.selectedTreeNode === `group:${folderName}` || state.selectedTreeNode === targetId) {
      state.selectedTreeNode = 'ALL';
    }

    syncZoneSelectOptions();
    renderZoneTreeSidebar();
    updateSelectedZoneHeader();
    renderDevicesTable();
    showToast(`상위 구역 '${folderName}'이(가) 삭제되었습니다.`);
  } catch (err) {
    showToast(err.message, true);
  }
}

export async function deleteZoneItem(zoneId) {
  const zoneLabel = getZoneDisplayLabel(zoneId);

  if (
    !confirm(`구역 '${zoneLabel}'을(를) 삭제하시겠습니까? 소속 기기는 '미지정 구역'으로 이동합니다.`)
  ) {
    return;
  }

  try {
    await apiFetch(`/api/zones/${encodeURIComponent(zoneId)}`, { method: 'DELETE' });
    const [zones, devices] = await Promise.all([apiFetch('/api/zones'), apiFetch('/api/devices')]);
    state.cachedZones = zones;
    state.cachedDevices = devices;
    if (state.selectedTreeNode === zoneId) state.selectedTreeNode = 'ALL';

    syncZoneSelectOptions();
    renderZoneTreeSidebar();
    updateSelectedZoneHeader();
    renderDevicesTable();
    showToast(`구역 '${zoneLabel}'이(가) 삭제되었습니다.`);
  } catch (err) {
    showToast(err.message, true);
  }
}