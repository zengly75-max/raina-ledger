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
  parseNotificationText,
  createLedgerRecord
} from './parser.js';
import { analyzeRefunds } from './refund.js';

const state = {
  records: [],
  analysis: null,
  privacyMode: false,
  searchQuery: '',
  filterType: 'all'
};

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

async function refreshData() {
  state.records = await getAllRecords();
  state.analysis = analyzeRefunds(state.records);
  renderAll();
}

function renderAll() {
  renderSummary();
  renderExpenses();
  renderRefundCenter();
  renderCategoryBreakdown();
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
            <button class="delete-mini" data-delete-id="${exp.id}">删除</button>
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
          <button class="delete-mini" data-delete-id="${r.id}">删除</button>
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
          <button class="delete-mini" data-delete-id="${r.id}">删除</button>
        </div>
      </div>`;
    })
    .join('');
}

function renderCategoryBreakdown() {
  const container = document.getElementById('categoryBreakdown');
  const { currentMonth, enrichedExpenses } = state.analysis;
  const map = new Map();
  let total = 0;

  for (const exp of enrichedExpenses) {
    if (!exp.date.startsWith(currentMonth) || exp.netAmount <= 0) continue;
    map.set(exp.category, (map.get(exp.category) || 0) + exp.netAmount);
    total += exp.netAmount;
  }

  if (total <= 0) {
    container.innerHTML = `<div class="empty-state">本月暂无净支出数据。</div>`;
    return;
  }

  const sorted = [...map.entries()].sort((a, b) => b[1] - a[1]);
  container.innerHTML = sorted
    .map(([cat, amt]) => {
      const pct = Math.round((amt / total) * 100);
      return `
      <div class="cat-row">
        <div class="cat-head">
          <span>${getCategoryIcon(cat)} ${escapeHtml(cat)}</span>
          <span class="sensitive">${fmtMoney(amt)} (${pct}%)</span>
        </div>
        <div class="cat-bar-bg">
          <div class="cat-bar-fill" style="width:${pct}%"></div>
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
    const rec = parseNotificationText(text);
    if (rec) {
      await bulkInsertWithDedup([rec]);
      addedRecord = rec;
    } else {
      window.history.replaceState({}, document.title, window.location.pathname);
      const preview = text.trim() ? text.trim().slice(0, 80) : '（空内容）';
      showToast(`⚠️ 未识别到消费金额，收到文本：${preview}`, 6000);
      return;
    }
  }

  // 清除 URL 参数，避免刷新页面时重复入账
  window.history.replaceState({}, document.title, window.location.pathname);

  if (addedRecord) {
    showToast(
      `✅ 已自动记录${addedRecord.type === 'refund' ? '退款' : '支出'}：${addedRecord.merchant} ${fmtMoney(addedRecord.amount)}`
    );
  }
}

function bindEvents() {
  // 底部导航切换
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.tab;
      document.querySelectorAll('.nav-item').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById(`tab-${target}`).classList.add('active');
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

  // 删除记录（事件委托）
  document.addEventListener('click', async (e) => {
    const delBtn = e.target.closest('[data-delete-id]');
    if (!delBtn) return;
    const id = delBtn.dataset.deleteId;
    if (confirm('确定删除这条本地记录吗？')) {
      await deleteRecord(id);
      await refreshData();
      showToast('已删除记录');
    }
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

  // 粘贴文本智能记账
  document.getElementById('smartParseBtn').addEventListener('click', async () => {
    const textarea = document.getElementById('smartTextInput');
    const rec = parseNotificationText(textarea.value);
    if (!rec) {
      alert('未识别到有效消费或退款金额，请检查文本格式（如：在瑞幸消费38.5元）。');
      return;
    }
    await putRecord(rec);
    textarea.value = '';
    await refreshData();
    showToast(`⚡ 已识别并记账：${rec.merchant} ${fmtMoney(rec.amount)}`);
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
  document.getElementById('exportJsonBtn').addEventListener('click', async () => {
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
    showToast('💾 本地 JSON 备份已生成');
  });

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
