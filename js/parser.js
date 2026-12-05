import { classifyExpense } from './classifier.js';

/**
 * 将 ArrayBuffer 自动识别为 UTF-8 或 GBK/GB18030 字符串
 * 微信与支付宝导出的 CSV 账单常使用 GBK 或带 BOM 的 UTF-8
 * @param {ArrayBuffer} buffer
 * @returns {string}
 */
export function decodeCsvBuffer(buffer) {
  const utf8Decoder = new TextDecoder('utf-8', { fatal: false });
  const utf8Text = utf8Decoder.decode(buffer);
  // 若包含典型账单关键字且没有大量乱码符，直接返回 UTF-8
  if (
    (utf8Text.includes('交易时间') || utf8Text.includes('交易对方') || utf8Text.includes('收/支')) &&
    !utf8Text.includes('\uFFFD')
  ) {
    return utf8Text.replace(/^\uFEFF/, '');
  }

  try {
    const gbkDecoder = new TextDecoder('gb18030', { fatal: false });
    const gbkText = gbkDecoder.decode(buffer);
    if (gbkText.includes('交易时间') || gbkText.includes('交易对方') || gbkText.includes('收/支')) {
      return gbkText.replace(/^\uFEFF/, '');
    }
  } catch {
    // 某些运行环境可能不支持 gb18030，回退 utf-8
  }
  return utf8Text.replace(/^\uFEFF/, '');
}

/**
 * 解析单行 CSV（支持双引号包裹及内部逗号）
 * @param {string} line
 * @returns {string[]}
 */
export function parseCsvLine(line) {
  const cells = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

/**
 * 清洗金额字符串，返回正数金额（保留2位小数）
 * @param {string|number} raw
 * @returns {number}
 */
export function parseAmount(raw) {
  if (typeof raw === 'number') {
    return Math.round(Math.abs(raw) * 100) / 100;
  }
  if (!raw) return 0;
  const cleaned = String(raw).replace(/[¥￥,\s元]/g, '');
  const num = parseFloat(cleaned);
  if (Number.isNaN(num)) return 0;
  return Math.round(Math.abs(num) * 100) / 100;
}

/**
 * 规范化时间字符串为时间戳与 YYYY-MM-DD
 * @param {string} timeStr
 */
export function normalizeDateTime(timeStr) {
  const cleaned = String(timeStr || '').trim().replace(/\//g, '-');
  const parsed = new Date(cleaned.replace(' ', 'T'));
  const dateObj = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  const yyyy = dateObj.getFullYear();
  const mm = String(dateObj.getMonth() + 1).padStart(2, '0');
  const dd = String(dateObj.getDate()).padStart(2, '0');
  const hh = String(dateObj.getHours()).padStart(2, '0');
  const mi = String(dateObj.getMinutes()).padStart(2, '0');
  return {
    timestamp: dateObj.getTime(),
    date: `${yyyy}-${mm}-${dd}`,
    time: `${hh}:${mi}`,
    dateTimeText: `${yyyy}-${mm}-${dd} ${hh}:${mi}`
  };
}

/**
 * 生成唯一去重键，避免重复导入同一份账单
 */
export function buildDedupKey({ channel, type, tradeNo, dateTimeText, amount, merchant }) {
  if (tradeNo && tradeNo !== '/' && tradeNo.length >= 8) {
    return `${channel}:${type}:NO:${tradeNo}`;
  }
  return `${channel}:${type}:${dateTimeText}:${amount.toFixed(2)}:${merchant}`;
}

/**
 * 构造标准记录对象
 */
export function createLedgerRecord({
  type, // 'expense' | 'refund'
  amount,
  merchant,
  note = '',
  channel = '手动记录',
  category = '',
  dateTimeStr = '',
  tradeNo = '',
  merchantOrderNo = '',
  rawStatus = ''
}) {
  const dt = normalizeDateTime(dateTimeStr || new Date().toISOString());
  const cleanAmount = parseAmount(amount);
  const cleanMerchant = String(merchant || '未知商户').trim() || '未知商户';
  const cleanNote = String(note || '').trim();
  const autoCat = category || (type === 'refund' ? '退款核销' : classifyExpense(cleanMerchant, cleanNote).category);
  const cleanTradeNo = String(tradeNo || '').replace(/\t/g, '').trim();
  const cleanMerchantNo = String(merchantOrderNo || '').replace(/\t/g, '').trim();

  const dedupKey = buildDedupKey({
    channel,
    type,
    tradeNo: cleanTradeNo,
    dateTimeText: dt.dateTimeText,
    amount: cleanAmount,
    merchant: cleanMerchant
  });

  return {
    id: `${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
    type,
    amount: cleanAmount,
    merchant: cleanMerchant,
    note: cleanNote,
    channel,
    category: autoCat,
    timestamp: dt.timestamp,
    date: dt.date,
    time: dt.time,
    dateTimeText: dt.dateTimeText,
    tradeNo: cleanTradeNo,
    merchantOrderNo: cleanMerchantNo,
    rawStatus: String(rawStatus || '').trim(),
    dedupKey
  };
}

/**
 * 解析微信或支付宝 CSV 账单文本
 * 规则：仅提取「支出」与「退款」，自动忽略所有普通「收入」流水
 * @param {string} csvText
 * @returns {{ channel: string, records: Array, ignoredIncomeCount: number, totalRows: number }}
 */
export function parseBillCsv(csvText) {
  const lines = csvText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  let headerIndex = -1;
  let channel = '未知账单';

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.includes('微信支付账单明细')) {
      channel = '微信支付';
    } else if (line.includes('支付宝交易记录') || line.includes('支付宝账户')) {
      channel = '支付宝';
    }
    if (line.includes('交易时间') && line.includes('交易对方') && line.includes('收/支')) {
      headerIndex = i;
      break;
    }
  }

  if (headerIndex === -1) {
    throw new Error('未识别到微信或支付宝账单表头，请确认上传的是官方导出的 CSV 账单文件。');
  }

  const headers = parseCsvLine(lines[headerIndex]).map((h) => h.replace(/\s+/g, ''));
  if (channel === '未知账单') {
    channel = headers.some((h) => h.includes('支付宝') || h.includes('交易订单号')) ? '支付宝' : '微信支付';
  }

  const colIdx = {
    time: headers.findIndex((h) => h.includes('交易时间')),
    tradeType: headers.findIndex((h) => h.includes('交易类型') || h.includes('交易分类')),
    merchant: headers.findIndex((h) => h.includes('交易对方')),
    goods: headers.findIndex((h) => h.includes('商品')),
    direction: headers.findIndex((h) => h.includes('收/支')),
    amount: headers.findIndex((h) => h.includes('金额')),
    status: headers.findIndex((h) => h.includes('状态')),
    tradeNo: headers.findIndex((h) => h.includes('交易单号') || h.includes('交易订单号')),
    merchantOrderNo: headers.findIndex((h) => h.includes('商户单号') || h.includes('商家订单号'))
  };

  const records = [];
  let ignoredIncomeCount = 0;
  let totalRows = 0;

  for (let i = headerIndex + 1; i < lines.length; i += 1) {
    const line = lines[i];
    // 跳过尾部汇总行
    if (line.startsWith('---') || line.startsWith('共') || line.startsWith('特别提示')) {
      continue;
    }
    const cells = parseCsvLine(line);
    if (cells.length < 5) continue;

    const timeVal = cells[colIdx.time] || '';
    if (!/\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(timeVal)) continue;

    totalRows += 1;
    const direction = (cells[colIdx.direction] || '').trim();
    const tradeType = (cells[colIdx.tradeType] || '').trim();
    const merchant = (cells[colIdx.merchant] || '').trim();
    const goods = (cells[colIdx.goods] || '').trim();
    const status = (cells[colIdx.status] || '').trim();
    const amount = parseAmount(cells[colIdx.amount]);
    const tradeNo = colIdx.tradeNo >= 0 ? cells[colIdx.tradeNo] : '';
    const merchantOrderNo = colIdx.merchantOrderNo >= 0 ? cells[colIdx.merchantOrderNo] : '';

    if (amount <= 0) continue;

    // 跳过已关闭且未扣款的订单
    if (status.includes('交易关闭') || status.includes('已撤销')) {
      continue;
    }

    const isRefund =
      tradeType.includes('退款') ||
      status.includes('退款') ||
      goods.includes('退款') ||
      (direction !== '支出' && (status.includes('退') || tradeType.includes('退')));

    if (isRefund) {
      records.push(
        createLedgerRecord({
          type: 'refund',
          amount,
          merchant,
          note: goods && goods !== '/' ? goods : tradeType,
          channel,
          dateTimeStr: timeVal,
          tradeNo,
          merchantOrderNo,
          rawStatus: status
        })
      );
    } else if (direction === '支出') {
      records.push(
        createLedgerRecord({
          type: 'expense',
          amount,
          merchant,
          note: goods && goods !== '/' ? goods : tradeType,
          channel,
          dateTimeStr: timeVal,
          tradeNo,
          merchantOrderNo,
          rawStatus: status
        })
      );
    } else {
      // 普通收入、不计收支的内部转账等全部忽略
      ignoredIncomeCount += 1;
    }
  }

  return { channel, records, ignoredIncomeCount, totalRows };
}

/**
 * 智能解析支付通知 / 扣款短信 / 快捷指令传入文本
 * 支持示例：
 * - "微信支付：你在瑞幸咖啡消费38.50元"
 * - "支付宝：向美团外卖付款26.8元"
 * - "退款通知：瑞幸咖啡已退款38.50元"
 * - "【招商银行】您尾号1234卡消费人民币45.00元"
 * @param {string} text
 */
export function parseNotificationText(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;

  // 提取金额（支持：¥28.00、¥\n28.00、28.00元/块、-28.00、独立小数行 28.00）
  const amountMatch =
    raw.match(/(?:¥|￥|RMB|人民币)[\s\r\n]*([0-9]+(?:\.[0-9]{1,2})?)/i) ||
    raw.match(/([0-9]+(?:\.[0-9]{1,2})?)\s*(?:元|块)/) ||
    raw.match(/(?:^|\n|\s)-([0-9]+(?:\.[0-9]{1,2})?)(?:\s|$)/) ||
    raw.match(/(?:^|\n)\s*([0-9]+\.[0-9]{2})\s*(?:\n|$)/);
  if (!amountMatch) return null;

  const amount = parseAmount(amountMatch[1]);
  if (amount <= 0) return null;

  // 提取口语日期（支持：今天/昨天/前天/X月X日/X月X号）
  let dateTimeStr = '';
  const now = new Date();
  if (/昨天/.test(raw)) {
    const d = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    dateTimeStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} 12:00:00`;
  } else if (/前天/.test(raw)) {
    const d = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000);
    dateTimeStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} 12:00:00`;
  } else {
    const mdMatch = raw.match(/(\d{1,2})月(\d{1,2})[日号]/);
    if (mdMatch) {
      const m = String(mdMatch[1]).padStart(2, '0');
      const day = String(mdMatch[2]).padStart(2, '0');
      dateTimeStr = `${now.getFullYear()}-${m}-${day} 12:00:00`;
    }
  }

  // 识别是否为退款
  const isRefund = /退款|退回|退货|返还/.test(raw);
  // 若明显是纯收入且非退款（排除“微信支付/支付宝”渠道名称干扰），忽略
  const bodyWithoutBrand = raw.replace(/微信支付|支付宝/g, '');
  const isPureIncome =
    !isRefund &&
    /收到转账|工资|入账|收款|转入|收到.*红包/.test(bodyWithoutBrand) &&
    !/消费|付款|支付|扣款|支出|支付成功|付款成功/.test(bodyWithoutBrand);
  if (isPureIncome) return null;

  // 识别支付渠道
  let channel = '快捷记账';
  if (/微信|零钱/.test(raw)) channel = '微信支付';
  else if (/支付宝|花呗|余额宝/.test(raw)) channel = '支付宝';
  else if (/Apple\s*Pay|云闪付/i.test(raw)) channel = 'Apple Pay';
  else if (/银行|信用卡|储蓄卡/.test(raw)) channel = '银行卡';

  // 提取商户名称（兼容单行通知与截屏 OCR 多行文本）
  let merchant = '日常消费';
  const merchantMatch =
    raw.match(/(?:收款方|商户|商家)[:：\s]+([^\n\r]{2,24})/) ||
    raw.match(/(?:在|向)\s*([^\s，,。；;！!：:0-9¥￥]{2,20})/) ||
    raw.match(/([^\s，,。；;！!：:0-9¥￥]{2,20}?)(?:已退款|消费|付款)/);

  if (merchantMatch && merchantMatch[1]) {
    merchant = merchantMatch[1].replace(/^(?:微信支付|支付宝|您|你)/, '').trim() || '日常消费';
  } else {
    // 多行截屏 OCR 回退：寻找“支付成功/付款成功”附近非数字、非状态词的短行作为商户名
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length >= 2 && l.length <= 24);
    const ignoreRe = /^(?:支付成功|付款成功|完成|微信支付|支付宝|零钱|花呗|银行卡|支付方式|优惠|账单详情|商家订单|全部账单)$|^[¥￥\-0-9.,元\s]+$/;
    const candidate = lines.find((l) => !ignoreRe.test(l));
    if (candidate) {
      merchant = candidate;
    }
  }

  return createLedgerRecord({
    type: isRefund ? 'refund' : 'expense',
    amount,
    merchant,
    note: raw.replace(/\s+/g, ' ').slice(0, 60),
    channel,
    dateTimeStr
  });
}
