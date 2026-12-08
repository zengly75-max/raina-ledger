import {
  getAllRecords,
  putRecord,
  bulkInsertWithDedup,
  deleteRecord,
  clearAllRecords,
  getSetting,
  setSetting
} from './db.js';
import { getCategoryIcon } from './classifier.js';
import {
  decodeCsvBuffer,
  parseBillCsv,
  parseNotificationBatch,
  createLedgerRecord
} from './parser.js';
import { analyzeRefunds } from './refund.js';

const state = {
  records: [],
  analysis: null,
  privacyMode: false,
  searchQuery: '',
  filterType: 'all',
  learnedRules: {}
};

function applyLearnedRule(rec) {
  if (!rec || !state.learnedRules) return rec;
  const key = String(rec.merchant || '').trim().toLowerCase();
  const rule = state.learnedRules[key];
  if (!rule) return rec;
  return {
    ...rec,
    merchant: rule.merchant || rec.merchant,
    category: rule.category || rec.category
  };
}

function fmtMoney(val) {
  return `¥${Number(val || 0).toFixed(2)}`;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(msg, duration = 3600) {
  const banner = document.getElementById('toastBanner');
  banner.textContent = msg;
  banner.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => {
    banner.classList.add('hidden');
  }, duration);
}

async function updateBackupStatus() {
  const lastBackupAt = await getSetting('lastBackupAt', 0);
  const labelEl = document.getElementById('lastBackupLabel');
  const bannerEl = document.getElementById('backupReminderBanner');
  if (labelEl) {
    if (lastBackupAt > 0) {
      const d = new Date(lastBackupAt);
      const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      labelEl.textContent = `上次备份：${dateStr}`;
    } else {
      labelEl.textContent = '上次备份：尚未备份';
    }
  }
  if (bannerEl) {
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
    const needReminder =
      state.records.length > 0 &&
      ((lastBackupAt > 0 && Date.now() - lastBackupAt >= thirtyDaysMs) ||
        (lastBackupAt === 0 && state.records.length >= 10));
    bannerEl.classList.toggle('hidden', !needReminder);
  }
}

async function exportBackupJson() {
  const records = await getAllRecords();
  const payload = {
    app: 'Raina记账本',
    exportedAt: new Date().toISOString(),
    records
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `Raina记账本_本地备份_${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
  await setSetting('lastBackupAt', Date.now());
  await updateBackupStatus();
  showToast('💾 本地 JSON 备份已生成，可存入手机「文件」');
}

async function refreshData() {
  state.records = await getAllRecords();
  state.analysis = analyzeRefunds(state.records);
  renderAll();
  await updateBackupStatus();
}

function renderAll() {
  renderSummary();
  renderExpenses();
  renderRefundCenter();
  renderMonthComparison();
  renderSevenDayChart();
  renderCategoryBreakdown();
  renderChannelBreakdown();
}

function renderSummary() {
  const { today, todayStats, monthStats } = state.analysis;
  document.getElementById('todayDateLabel').textContent = today;
  document.getElementById('todayNetAmount').textContent = fmtMoney(todayStats.netExpense);
  document.getElementById('todayGrossAmount').textContent = fmtMoney(todayStats.grossExpense);
  document.getElementById('todayRefundAmount').textContent = fmtMoney(todayStats.refunded);
  document.getElementById('monthNetAmount').textContent = fmtMoney(monthStats.netExpense);
  document.getElementById('refundSummaryBadge').textContent = `本月已退 ${fmtMoney(monthStats.refunded)}`;
}

function renderExpenses() {
  const container = document.getElementById('expenseList');
  const query = state.searchQuery.trim().toLowerCase();

  let items = state.analysis.enrichedExpenses;
  if (state.filterType === 'refunded') {
    items = items.filter((e) => e.refundStatus !== 'none');
  } else if (state.filterType === 'netOnly') {
    items = items.filter((e) => e.netAmount > 0);
  }

  if (query) {
    items = items.filter(
      (e) =>
        e.merchant.toLowerCase().includes(query) ||
        e.category.toLowerCase().includes(query) ||
        e.channel.toLowerCase().includes(query) ||
        e.note.toLowerCase().includes(query)
    );
  }

  if (items.length === 0) {
    container.innerHTML = `<div class="empty-state">暂无匹配的支出记录。<br/>可点击底部「导入/记账」导入微信/支付宝账单或快速记一笔。</div>`;
    return;
  }

  // 按日期分组
  const groups = new Map();
  for (const item of items) {
    if (!groups.has(item.date)) groups.set(item.date, []);
    groups.get(item.date).push(item);
  }

  const htmlParts = [];
  for (const [date, list] of groups.entries()) {
    const dayNet = list.reduce((sum, x) => sum + x.netAmount, 0);
    htmlParts.push(`
      <div class="date-group-header">
        <span>${date}</span>
        <span class="sensitive">净支出 ${fmtMoney(dayNet)}</span>
      </div>
    `);
    for (const exp of list) {
      const icon = getCategoryIcon(exp.category);
      let refundBadge = '';
      if (exp.refundStatus === 'full') {
        refundBadge = `<span class="tag tag-full">已全额退款</span>`;
      } else if (exp.refundStatus === 'partial') {
        refundBadge = `<span class="tag tag-partial">已退 ${fmtMoney(exp.refundedAmount)}</span>`;
      }

      const amountHtml =
        exp.refundStatus !== 'none'
          ? `<div class="record-amount sensitive">${fmtMoney(exp.netAmount)}</div>
             <div class="record-sub-amount sensitive">原 ${fmtMoney(exp.amount)}</div>`
          : `<div class="record-amount sensitive">-${fmtMoney(exp.amount)}</div>`;

      htmlParts.push(`
        <div class="record-card">
          <div class="record-left">
            <div class="record-icon">${icon}</div>
            <div class="record-info">
              <div class="record-title sensitive">${escapeHtml(exp.merchant)}</div>
              <div class="record-meta">
                <span>${exp.time}</span>
                <span>${escapeHtml(exp.channel)}</span>
                <span>${escapeHtml(exp.category)}</span>
                ${refundBadge}
              </div>
            </div>
          </div>
          <div class="record-right">
            ${amountHtml}
            <div>
              <button class="edit-mini" data-edit-id="${exp.id}">编辑</button>
              <button class="delete-mini" data-delete-id="${exp.id}">删除</button>
            </div>
          </div>
        </div>
      `);
    }
  }

  container.innerHTML = htmlParts.join('');
}

function renderRefundCenter() {
  const { unmatchedRefunds, enrichedExpenses, refunds } = state.analysis;
  const unmatchedSec = document.getElementById('unmatchedRefundSection');
  const unmatchedList = document.getElementById('unmatchedRefundList');
  const refundList = document.getElementById('refundList');

  if (unmatchedRefunds.length > 0) {
    unmatchedSec.classList.remove('hidden');
    unmatchedList.innerHTML = unmatchedRefunds
      .map(
        (r) => `
      <div class="record-card">
        <div class="record-left">
          <div class="record-icon">⚠️</div>
          <div class="record-info">
            <div class="record-title sensitive">${escapeHtml(r.merchant)}</div>
            <div class="record-meta">
              <span>${r.dateTimeText}</span>
              <span>${escapeHtml(r.channel)}</span>
              <span class="tag tag-unmatched">未找到原支出单</span>
            </div>
          </div>
        </div>
        <div class="record-right">
          <div class="record-amount sensitive" style="color:var(--green)">+${fmtMoney(r.amount)}</div>
          <div>
            <button class="edit-mini" data-edit-id="${r.id}">编辑</button>
            <button class="delete-mini" data-delete-id="${r.id}">删除</button>
          </div>
        </div>
      </div>`
      )
      .join('');
  } else {
    unmatchedSec.classList.add('hidden');
    unmatchedList.innerHTML = '';
  }

  if (refunds.length === 0) {
    refundList.innerHTML = `<div class="empty-state">暂无退款记录。<br/>当导入账单或通过快捷指令录入退款时，会自动在此核查关联原消费订单。</div>`;
    return;
  }

  // 构建退款 -> 原支出映射
  const refundToExpense = new Map();
  for (const exp of enrichedExpenses) {
    for (const linked of exp.linkedRefunds) {
      refundToExpense.set(linked.id, exp);
    }
  }

  refundList.innerHTML = [...refunds]
    .sort((a, b) => b.timestamp - a.timestamp)
    .map((r) => {
      const matchedExp = refundToExpense.get(r.id);
      const statusHtml = matchedExp
        ? `<span class="tag tag-full">已核销：${escapeHtml(matchedExp.merchant)}（原 ${fmtMoney(matchedExp.amount)}）</span>`
        : `<span class="tag tag-unmatched">待核对</span>`;

      return `
      <div class="record-card">
        <div class="record-left">
          <div class="record-icon">🔄</div>
          <div class="record-info">
            <div class="record-title sensitive">${escapeHtml(r.merchant)}</div>
            <div class="record-meta">
              <span>${r.dateTimeText}</span>
              <span>${escapeHtml(r.channel)}</span>
              ${statusHtml}
            </div>
          </div>
        </div>
        <div class="record-right">
          <div class="record-amount sensitive" style="color:var(--green)">+${fmtMoney(r.amount)}</div>
          <div>
            <button class="edit-mini" data-edit-id="${r.id}">编辑</button>
            <button class="delete-mini" data-delete-id="${r.id}">删除</button>
          </div>
        </div>
      </div>`;
    })
    .join('');
}

const DONUT_COLORS = ['#4f46e5', '#059669', '#d97706', '#ec4899', '#0ea5e9', '#8b5cf6', '#6b7280'];

function renderMonthComparison() {
  const { currentMonth, enrichedExpenses } = state.analysis;
  const [yStr, mStr] = currentMonth.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const prevDate = new Date(y, m - 2, 1);
  const prevMonth = `${prevDate.getFullYear()}-${String(prevDate.getMonth() + 1).padStart(2, '0')}`;

  let thisMonthNet = 0;
  let prevMonthNet = 0;
  for (const exp of enrichedExpenses) {
    if (exp.date.startsWith(currentMonth)) thisMonthNet += exp.netAmount;
    else if (exp.date.startsWith(prevMonth)) prevMonthNet += exp.netAmount;
  }

  const dayOfMonth = Math.max(1, new Date().getDate());
  const dailyAvg = thisMonthNet / dayOfMonth;

  document.getElementById('statMonthNet').textContent = fmtMoney(thisMonthNet);
  document.getElementById('statPrevMonthNet').textContent = fmtMoney(prevMonthNet);
  document.getElementById('statDailyAvg').textContent = fmtMoney(dailyAvg);

  const deltaEl = document.getElementById('statMonthDelta');
  if (prevMonthNet <= 0) {
    deltaEl.textContent = thisMonthNet > 0 ? '本月新增' : '--';
    deltaEl.className = 'compare-val';
  } else {
    const pct = ((thisMonthNet - prevMonthNet) / prevMonthNet) * 100;
    const arrow = pct >= 0 ? '↑' : '↓';
    deltaEl.textContent = `${arrow} ${Math.abs(pct).toFixed(1)}%`;
    deltaEl.className = `compare-val ${pct >= 0 ? 'delta-up' : 'delta-down'}`;
  }
}

function renderSevenDayChart() {
  const container = document.getElementById('sevenDayChart');
  const { enrichedExpenses } = state.analysis;
  const days = [];
  const now = new Date();
  for (let i = 6; i >= 0; i -= 1) {
    const d = new Date(now.getTime() - i * 86400000);
    const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const label = `${d.getMonth() + 1}/${d.getDate()}`;
    const sum = enrichedExpenses
      .filter((e) => e.date === dateStr)
      .reduce((acc, e) => acc + e.netAmount, 0);
    days.push({ label, sum });
  }

  const maxVal = Math.max(1, ...days.map((d) => d.sum));
  container.innerHTML = days
    .map((d) => {
      const hPct = Math.round((d.sum / maxVal) * 100);
      const shortVal = d.sum > 0 ? (d.sum >= 1000 ? `${(d.sum / 1000).toFixed(1)}k` : Math.round(d.sum)) : '0';
      return `
      <div class="bar-col">
        <span class="bar-val sensitive">${shortVal}</span>
        <div class="bar-track">
          <div class="bar-fill" style="height:${hPct}%"></div>
        </div>
        <span class="bar-label">${d.label}</span>
      </div>`;
    })
    .join('');
}

function renderCategoryBreakdown() {
  const container = document.getElementById('categoryBreakdown');
  const donutWrap = document.getElementById('categoryDonutWrap');
  const { currentMonth, enrichedExpenses } = state.analysis;
  const map = new Map();
  let total = 0;

  for (const exp of enrichedExpenses) {
    if (!exp.date.startsWith(currentMonth) || exp.netAmount <= 0) continue;
    map.set(exp.category, (map.get(exp.category) || 0) + exp.netAmount);
    total += exp.netAmount;
  }

  if (total <= 0) {
    donutWrap.innerHTML = '';
    container.innerHTML = `<div class="empty-state">本月暂无净支出数据。</div>`;
    return;
  }

  const sorted = [...map.entries()].sort((a, b) => b[1] - a[1]);

  // 纯本地 SVG 环形图
  const radius = 46;
  const circumference = 2 * Math.PI * radius;
  let offset = 0;
  const circles = sorted
    .map(([, amt], idx) => {
      const segLen = (amt / total) * circumference;
      const color = DONUT_COLORS[idx % DONUT_COLORS.length];
      const svgSeg = `<circle cx="60" cy="60" r="${radius}" fill="none" stroke="${color}" stroke-width="18" stroke-dasharray="${segLen} ${circumference}" stroke-dashoffset="-${offset}" transform="rotate(-90 60 60)" />`;
      offset += segLen;
      return svgSeg;
    })
    .join('');

  donutWrap.innerHTML = `
    <svg width="132" height="132" viewBox="0 0 120 120" aria-label="支出比例环形图">
      ${circles}
      <text x="60" y="57" text-anchor="middle" font-size="10" fill="#6b7280">本月净支出</text>
      <text x="60" y="71" text-anchor="middle" font-size="12" font-weight="700" fill="#111827" class="sensitive">${fmtMoney(total)}</text>
    </svg>
  `;

  container.innerHTML = sorted
    .map(([cat, amt], idx) => {
      const pct = ((amt / total) * 100).toFixed(1);
      const color = DONUT_COLORS[idx % DONUT_COLORS.length];
      return `
      <div class="cat-row">
        <div class="cat-head">
          <span>${getCategoryIcon(cat)} ${escapeHtml(cat)}</span>
          <span class="sensitive">${fmtMoney(amt)} (${pct}%)</span>
        </div>
        <div class="cat-bar-bg">
          <div class="cat-bar-fill" style="width:${pct}%;background:${color}"></div>
        </div>
      </div>`;
    })
    .join('');
}

function renderChannelBreakdown() {
  const container = document.getElementById('channelBreakdown');
  const { currentMonth, enrichedExpenses } = state.analysis;
  const map = new Map();
  let total = 0;

  for (const exp of enrichedExpenses) {
    if (!exp.date.startsWith(currentMonth) || exp.netAmount <= 0) continue;
    map.set(exp.channel, (map.get(exp.channel) || 0) + exp.netAmount);
    total += exp.netAmount;
  }

  if (total <= 0) {
    container.innerHTML = `<div class="empty-state">本月暂无渠道分布数据。</div>`;
    return;
  }

  const sorted = [...map.entries()].sort((a, b) => b[1] - a[1]);
  container.innerHTML = sorted
    .map(([ch, amt]) => {
      const pct = ((amt / total) * 100).toFixed(1);
      return `
      <div class="cat-row">
        <div class="cat-head">
          <span>💳 ${escapeHtml(ch)}</span>
          <span class="sensitive">${fmtMoney(amt)} (${pct}%)</span>
        </div>
        <div class="cat-bar-bg">
          <div class="cat-bar-fill" style="width:${pct}%;background:#0ea5e9"></div>
        </div>
      </div>`;
    })
    .join('');
}

/**
 * 处理 iPhone 快捷指令通过 URL 参数传来的自动记账请求
 */
async function handleShortcutUrlParams() {
  const params = new URLSearchParams(window.location.search);
  const action = params.get('action');
  if (!action) return;

  let addedRecord = null;

  if (action === 'add') {
    const amount = params.get('amount');
    const merchant = params.get('merchant') || '快捷支付';
    const type = params.get('type') === 'refund' ? 'refund' : 'expense';
    const channel = params.get('channel') || '快捷指令';
    const note = params.get('note') || '';
    const rec = createLedgerRecord({ type, amount, merchant, channel, note });
    if (rec.amount > 0) {
      await bulkInsertWithDedup([rec]);
      addedRecord = rec;
    }
  } else if (action === 'parse') {
    const text = params.get('text') || '';
    const recs = parseNotificationBatch(text).map(applyLearnedRule);
    if (recs.length > 0) {
      const { inserted, skipped } = await bulkInsertWithDedup(recs);
      window.history.replaceState({}, document.title, window.location.pathname);
      if (recs.every((r) => r.type === 'refund')) {
        switchTab('refunds');
      }
      if (recs.length === 1 && inserted === 1) {
        const r = recs[0];
        showToast(`✅ 已自动记录${r.type === 'refund' ? '退款' : '支出'}：${r.merchant} ${fmtMoney(r.amount)}`);
      } else {
        showToast(`✅ 批量识别完成：新增 ${inserted} 笔，去重跳过 ${skipped} 笔`, 4500);
      }
      return;
    } else {
      window.history.replaceState({}, document.title, window.location.pathname);
      switchTab('import');
      const smartInput = document.getElementById('smartTextInput');
      if (smartInput) smartInput.value = text;
      // 识别不到金额时，尽力将能抓取的商户/渠道预填到下方手动记一笔表单中
      const merchantEl = document.getElementById('manualMerchant');
      const channelEl = document.getElementById('manualChannel');
      const guessedMerchant = text.match(/(?:收款方全称|收款方|商户|商家)[:：\s]+([^\n\r]{2,20})/);
      if (merchantEl && guessedMerchant && guessedMerchant[1]) {
        merchantEl.value = guessedMerchant[1].trim();
      }
      if (channelEl) {
        if (/花呗/.test(text)) channelEl.value = '花呗';
        else if (/银行|储蓄卡|信用卡/.test(text)) channelEl.value = '银行卡';
        else if (/微信/.test(text)) channelEl.value = '微信支付';
        else if (/支付宝/.test(text)) channelEl.value = '支付宝';
      }
      const preview = text.trim() ? text.trim().slice(0, 80) : '（空内容）';
      showToast(`⚠️ 未识别到消费金额，已将原文及部分信息预填到下方，补填金额即可保存：${preview}`, 7000);
      return;
    }
  }

  // 清除 URL 参数，避免刷新页面时重复入账
  window.history.replaceState({}, document.title, window.location.pathname);

  if (addedRecord) {
    if (addedRecord.type === 'refund') {
      switchTab('refunds');
    }
    showToast(
      `✅ 已自动记录${addedRecord.type === 'refund' ? '退款' : '支出'}：${addedRecord.merchant} ${fmtMoney(addedRecord.amount)}`
    );
  }
}

function switchTab(target) {
  document.querySelectorAll('.nav-item').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === target);
  });
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `tab-${target}`);
  });
}

function openEditModal(rec) {
  document.getElementById('editId').value = rec.id;
  document.querySelectorAll('input[name="editType"]').forEach((radio) => {
    radio.checked = radio.value === rec.type;
  });
  document.getElementById('editAmount').value = rec.amount;
  document.getElementById('editMerchant').value = rec.merchant;
  document.getElementById('editCategory').value = rec.category;
  document.getElementById('editChannel').value = rec.channel;
  document.getElementById('editDate').value = rec.date;
  document.getElementById('editNote').value = rec.note || '';
  document.getElementById('editModal').classList.remove('hidden');
}

function bindEvents() {
  // 底部导航切换
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      switchTab(btn.dataset.tab);
    });
  });

  // 隐私遮罩切换
  document.getElementById('privacyToggleBtn').addEventListener('click', async () => {
    state.privacyMode = !state.privacyMode;
    document.body.classList.toggle('privacy-mode', state.privacyMode);
    document.getElementById('privacyIcon').textContent = state.privacyMode ? '🙈' : '👁️';
    await setSetting('privacyMode', state.privacyMode);
  });

  // 搜索与筛选
  document.getElementById('searchInput').addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    renderExpenses();
  });
  document.getElementById('filterTypeSelect').addEventListener('change', (e) => {
    state.filterType = e.target.value;
    renderExpenses();
  });

  // 删除与编辑记录（事件委托）
  document.addEventListener('click', async (e) => {
    const editBtn = e.target.closest('[data-edit-id]');
    if (editBtn) {
      const rec = state.records.find((r) => r.id === editBtn.dataset.editId);
      if (rec) openEditModal(rec);
      return;
    }

    const delBtn = e.target.closest('[data-delete-id]');
    if (!delBtn) return;
    const id = delBtn.dataset.deleteId;
    if (confirm('确定删除这条本地记录吗？')) {
      await deleteRecord(id);
      await refreshData();
      showToast('已删除记录');
    }
  });

  // 编辑弹窗关闭与保存
  document.getElementById('closeEditModalBtn').addEventListener('click', () => {
    document.getElementById('editModal').classList.add('hidden');
  });
  document.getElementById('editModal').addEventListener('click', (e) => {
    if (e.target.id === 'editModal') {
      e.target.classList.add('hidden');
    }
  });
  document.getElementById('editRecordForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('editId').value;
    const oldRec = state.records.find((r) => r.id === id);
    if (!oldRec) return;

    const type = document.querySelector('input[name="editType"]:checked').value;
    const amount = Math.round(Math.abs(parseFloat(document.getElementById('editAmount').value) || 0) * 100) / 100;
    const merchant = document.getElementById('editMerchant').value.trim() || '日常消费';
    const category = document.getElementById('editCategory').value;
    const channel = document.getElementById('editChannel').value;
    const dateVal = document.getElementById('editDate').value || oldRec.date;
    const note = document.getElementById('editNote').value.trim();

    if (amount <= 0) {
      alert('请输入有效金额');
      return;
    }

    const updatedTimeStr = `${dateVal} ${oldRec.time || '12:00'}:00`;
    const parsedTs = new Date(updatedTimeStr.replace(' ', 'T')).getTime();
    const updated = {
      ...oldRec,
      type,
      amount,
      merchant,
      category,
      channel,
      date: dateVal,
      dateTimeText: `${dateVal} ${oldRec.time || '12:00'}`,
      timestamp: Number.isNaN(parsedTs) ? oldRec.timestamp : parsedTs,
      note
    };
    await putRecord(updated);
    // 在本地记住用户的商户改名与分类习惯
    const oldKey = String(oldRec.merchant || '').trim().toLowerCase();
    if (oldKey && (oldRec.merchant !== merchant || oldRec.category !== category)) {
      state.learnedRules[oldKey] = { merchant, category };
      await setSetting('learnedRules', state.learnedRules);
    }
    document.getElementById('editModal').classList.add('hidden');
    await refreshData();
    showToast('✅ 修改已保存，已记住该商户分类习惯');
  });

  // CSV 账单导入
  document.getElementById('csvFileInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const buffer = await file.arrayBuffer();
      const csvText = decodeCsvBuffer(buffer);
      const { channel, records, ignoredIncomeCount } = parseBillCsv(csvText);
      const { inserted, skipped } = await bulkInsertWithDedup(records);
      await refreshData();
      showToast(
        `📂 ${channel}导入完成：新增 ${inserted} 笔，去重 ${skipped} 笔，已自动忽略 ${ignoredIncomeCount} 笔收入`,
        5000
      );
    } catch (err) {
      alert(err.message || '账单解析失败，请确认文件格式。');
    } finally {
      e.target.value = '';
    }
  });

  // 粘贴文本智能记账（支持多条批量识别与自动去重）
  document.getElementById('smartParseBtn').addEventListener('click', async () => {
    const textarea = document.getElementById('smartTextInput');
    const recs = parseNotificationBatch(textarea.value).map(applyLearnedRule);
    if (recs.length === 0) {
      alert('未识别到有效消费或退款金额，请检查文本格式（如：在瑞幸消费38.5元）。');
      return;
    }
    const { inserted, skipped } = await bulkInsertWithDedup(recs);
    textarea.value = '';
    await refreshData();
    if (recs.length === 1 && inserted === 1) {
      showToast(`⚡ 已识别并记账：${recs[0].merchant} ${fmtMoney(recs[0].amount)}`);
    } else {
      showToast(`⚡ 批量识别完成：新增 ${inserted} 笔，去重跳过 ${skipped} 笔`, 4500);
    }
  });

  // 手动记账
  document.getElementById('manualForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const type = document.querySelector('input[name="manualType"]:checked').value;
    const amount = document.getElementById('manualAmount').value;
    const merchant = document.getElementById('manualMerchant').value;
    const channel = document.getElementById('manualChannel').value;
    const note = document.getElementById('manualNote').value;

    const rec = createLedgerRecord({ type, amount, merchant, channel, note });
    if (rec.amount <= 0) {
      alert('请输入有效金额');
      return;
    }
    await putRecord(rec);
    e.target.reset();
    await refreshData();
    showToast(`✅ 已保存${type === 'refund' ? '退款' : '支出'}：${rec.merchant} ${fmtMoney(rec.amount)}`);
  });

  // 复制快捷指令模板
  document.getElementById('copyShortcutBtn').addEventListener('click', async () => {
    const base = `${window.location.origin}${window.location.pathname}`;
    const tpl = `${base}?action=parse&text=`;
    try {
      await navigator.clipboard.writeText(tpl);
      showToast('🔗 已复制快捷指令 URL 前缀（接识别文本即可自动记账）');
    } catch {
      prompt('请手动复制下方链接前缀：', tpl);
    }
  });

  // 导出 JSON 备份
  document.getElementById('exportJsonBtn').addEventListener('click', exportBackupJson);
  document.getElementById('quickBackupBtn').addEventListener('click', exportBackupJson);

  // 恢复 JSON 备份
  document.getElementById('importJsonInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      const list = Array.isArray(data) ? data : data.records;
      if (!Array.isArray(list)) throw new Error('无效的备份文件');
      const { inserted, skipped } = await bulkInsertWithDedup(list);
      await refreshData();
      showToast(`✅ 恢复完成：新增 ${inserted} 笔，去重 ${skipped} 笔`);
    } catch (err) {
      alert(err.message || '备份文件恢复失败');
    } finally {
      e.target.value = '';
    }
  });

  // 清空数据
  document.getElementById('clearAllBtn').addEventListener('click', async () => {
    if (confirm('确定要清空手机本地所有记账数据吗？建议先导出备份！')) {
      await clearAllRecords();
      await refreshData();
      showToast('🗑️ 本地数据已全部清空');
    }
  });
}

async function init() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  state.privacyMode = Boolean(await getSetting('privacyMode', false));
  state.learnedRules = (await getSetting('learnedRules', {})) || {};
  document.body.classList.toggle('privacy-mode', state.privacyMode);
  document.getElementById('privacyIcon').textContent = state.privacyMode ? '🙈' : '👁️';

  const base = `${window.location.origin}${window.location.pathname}`;
  document.getElementById('shortcutUrlExample').textContent =
    `${base}?action=parse&text=微信支付消费38.5元`;

  bindEvents();
  await handleShortcutUrlParams();
  await refreshData();
}

init();
