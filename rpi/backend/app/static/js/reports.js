import {
  state,
  getZoneName,
  showToast,
  apiFetch,
  escapeHtml,
  formatTimestamp,
  getEventBadgeMeta,
} from './state.js';

let cachedDailyReports = [];
let cachedAuditEvents = [];

function updateReportSummaryCards(reports) {
  const totalWh = reports.reduce((sum, r) => sum + Number(r.total_wh ?? 0), 0);
  const totalKwh = totalWh / 1000;
  const activeRows = reports.filter(r => Number(r.total_wh ?? 0) > 0);
  const avgWh = activeRows.length > 0 ? totalWh / activeRows.length : 0;

  let peakRow = null;
  for (const r of reports) {
    if (!peakRow || Number(r.total_wh ?? 0) > Number(peakRow.total_wh ?? 0)) {
      peakRow = r;
    }
  }

  const elKwh = document.getElementById('reportTotalKwh');
  const elWhSub = document.getElementById('reportTotalWhSub');
  const elAvg = document.getElementById('reportAvgDailyWh');
  const elDaysSub = document.getElementById('reportActiveDaysSub');
  const elPeakDay = document.getElementById('reportPeakDay');
  const elPeakWh = document.getElementById('reportPeakWhSub');

  if (elKwh) elKwh.textContent = `${totalKwh.toFixed(2)} kWh`;
  if (elWhSub) elWhSub.textContent = `${totalWh.toFixed(1)} Wh`;
  if (elAvg) elAvg.textContent = `${avgWh.toFixed(1)} Wh/일`;
  if (elDaysSub) elDaysSub.textContent = `데이터 기록일 ${activeRows.length}일 / 조회 ${reports.length}일`;
  if (elPeakDay) elPeakDay.textContent = peakRow && Number(peakRow.total_wh ?? 0) > 0 ? peakRow.date : '-';
  if (elPeakWh) elPeakWh.textContent = peakRow ? `${Number(peakRow.total_wh ?? 0).toFixed(1)} Wh` : '0.0 Wh';
}

export async function loadReportsAndEvents() {
  const zoneId = document.getElementById('reportZoneFilter')?.value || 'ALL';
  const days = document.getElementById('reportDaysFilter')?.value || '30';

  const [reports, events] = await Promise.all([
    apiFetch(`/api/reports/daily?days=${encodeURIComponent(days)}&zone_id=${encodeURIComponent(zoneId)}`),
    apiFetch('/api/events?limit=200'),
  ]);

  cachedDailyReports = reports || [];
  cachedAuditEvents = events || [];

  updateReportSummaryCards(cachedDailyReports);

  const canvas = document.getElementById('dailyReportChart');
  if (canvas) {
    const ctx = canvas.getContext('2d');
    if (state.reportChartInstance) state.reportChartInstance.destroy();
    state.reportChartInstance = new Chart(ctx, {
      type: 'bar',
      data: {
        labels: cachedDailyReports.map(r => r.date),
        datasets: [{
          label: '일별 누적 전력량 (Wh)',
          data: cachedDailyReports.map(r => Number(r.total_wh ?? 0)),
          backgroundColor: '#10b981',
          borderRadius: 6,
          maxBarThickness: 36,
        }],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          y: {
            beginAtZero: true,
            ticks: { callback: val => `${val} Wh` },
          },
        },
      },
    });
  }

  filterAuditEvents();
}

export function filterAuditEvents() {
  const typeFilter = document.getElementById('auditEventTypeFilter')?.value || 'ALL';
  const keyword = (document.getElementById('auditDeviceSearch')?.value || '').trim().toLowerCase();
  const tbody = document.getElementById('fullEventTableBody');
  const countBadge = document.getElementById('auditFilteredCount');
  if (!tbody) return;

  const devAliasMap = new Map(state.cachedDevices.map(d => [d.device_id, d.alias]));

  const filtered = cachedAuditEvents.filter(ev => {
    if (typeFilter !== 'ALL' && String(ev.event_type || '').toUpperCase() !== typeFilter) {
      return false;
    }
    if (keyword) {
      const alias = ev.device_id ? (devAliasMap.get(ev.device_id) || '') : '';
      const hay = `${ev.device_id || ''} ${alias} ${ev.message || ''}`.toLowerCase();
      if (!hay.includes(keyword)) return false;
    }
    return true;
  });

  if (countBadge) countBadge.textContent = `${filtered.length}건`;

  tbody.innerHTML = filtered.length
    ? filtered.map(ev => {
        const meta = getEventBadgeMeta(ev);
        const alias = ev.device_id ? devAliasMap.get(ev.device_id) : null;
        const devDisplay = ev.device_id
          ? (alias && alias !== ev.device_id
              ? `<span class="font-semibold text-slate-800">${escapeHtml(alias)}</span> <span class="text-[11px] font-mono text-slate-400">(${escapeHtml(ev.device_id)})</span>`
              : `<span class="font-mono text-slate-700">${escapeHtml(ev.device_id)}</span>`)
          : '<span class="text-slate-400">-</span>';

        return `
          <tr class="hover:bg-slate-50">
            <td class="p-3 text-slate-500 whitespace-nowrap">${formatTimestamp(ev.created_at, 'datetime')}</td>
            <td class="p-3 whitespace-nowrap">
              <span class="inline-block px-2 py-0.5 rounded border text-[11px] font-bold ${meta.badge}">${escapeHtml(ev.event_type || '-')}</span>
            </td>
            <td class="p-3 whitespace-nowrap">${devDisplay}</td>
            <td class="p-3 text-slate-800">${escapeHtml(ev.message)}</td>
          </tr>
        `;
      }).join('')
    : '<tr><td colspan="4" class="p-8 text-center text-slate-400">조건에 일치하는 감사 로그가 없습니다.</td></tr>';
}

export function exportDailyReportCsv() {
  if (!cachedDailyReports.length) {
    showToast('내보낼 리포트 데이터가 없습니다.', true);
    return;
  }

  const zoneSel = document.getElementById('reportZoneFilter');
  const zoneId = zoneSel?.value || 'ALL';
  let zoneLabel = '전체구역';
  if (zoneId !== 'ALL') {
    if (zoneId.startsWith('group:')) {
      zoneLabel = zoneId.slice('group:'.length);
    } else {
      const z = state.cachedZones.find(item => item.zone_id === zoneId);
      zoneLabel = z ? getZoneName(z) : zoneId;
    }
  }

  const rows = [
    ['날짜', '대상 구역', '누적 전력량 (Wh)', '누적 전력량 (kWh)'],
    ...cachedDailyReports.map(r => {
      const wh = Number(r.total_wh ?? 0);
      return [r.date, zoneLabel, wh.toFixed(1), (wh / 1000).toFixed(4)];
    }),
  ];

  const csvBody = rows
    .map(cols => cols.map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(','))
    .join('\r\n');

  const blob = new Blob(['\uFEFF' + csvBody], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const today = new Date().toISOString().slice(0, 10);
  a.href = url;
  a.download = `전력사용량_리포트_${zoneLabel}_${today}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);

  showToast('CSV 리포트 파일이 다운로드되었습니다.');
}