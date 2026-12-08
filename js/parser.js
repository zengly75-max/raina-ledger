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
 * 生成唯一去重键，避免重复导入同一份账单或重复识别同一笔消费
 */
export function buildDedupKey({ channel, type, tradeNo, date, amount, merchant }) {
  if (tradeNo && tradeNo !== '/' && tradeNo.length >= 8) {
    return `${channel}:${type}:NO:${tradeNo}`;
  }
  const cleanM = String(merchant || '').replace(/\s+/g, '').toLowerCase();
  return `${type}:${date}:${amount.toFixed(2)}:${cleanM}`;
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
    date: dt.date,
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
/**
 * 将中文口语金额（如“二十八块”、“两百元”、“三块五”）预处理为阿拉伯数字形式
 */
function normalizeChineseNumbers(str) {
  const cnMap = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  const parseCnInt = (token) => {
    if (!token) return null;
    if (/^\d+$/.test(token)) return Number(token);
    let total = 0;
    let current = 0;
    for (const ch of token) {
      if (ch in cnMap) {
        current = cnMap[ch];
      } else if (ch === '十') {
        total += (current || 1) * 10;
        current = 0;
      } else if (ch === '百') {
        total += (current || 1) * 100;
        current = 0;
      } else if (ch === '千') {
        total += (current || 1) * 1000;
        current = 0;
      } else if (ch === '万') {
        total = (total + current) * 10000;
        current = 0;
      }
    }
    return total + current;
  };

  return String(str)
    .replace(/([零一二两三四五六七八九十百千万]+)\s*[块元]\s*([一二两三四五六七八九])\b/g, (_, a, b) => {
      const intPart = parseCnInt(a);
      return `${intPart}.${cnMap[b]}元`;
    })
    .replace(/([零一二两三四五六七八九十百千万]+)\s*(块|元)/g, (_, a, unit) => {
      const val = parseCnInt(a);
      return val > 0 ? `${val}${unit}` : `${a}${unit}`;
    });
}

function truncateDetailBottom(lines) {
  const cutIdx = lines.findIndex((l) =>
    /^(?:安心权益|食无忧|号码保护|常见问题|猜你喜欢|更多好物|忘记备注|商品快照|查看更多订单|拼单即将同步)/.test(
      l
    )
  );
  return cutIdx > 0 ? lines.slice(0, cutIdx) : lines;
}

function isActionArrowLine(line) {
  const left = String(line || '').split(/[>＞›❯》]/)[0].trim();
  if (!left || left.length < 2) return true;
  if (/(?:^\d+张|\d+张\s*$)/.test(left)) return true;
  return /(?:查看详情|查看全部|换货进度|确认收货\d*天|写评价|面料质感|评价一下|收支分析|收支统计|申请售后|申请退款|联系商家|7天价保|7天无理由|超时赔付|未发货秒退|退货包运费|发生交易争议|储蓄卡|信用卡|银行卡|尾号)/.test(
    left
  ) || /^(?:全部|更多|去评价|评价|商品详情|订单详情)$/.test(left);
}

function cleanMerchantTitle(rawTitle) {
  return String(rawTitle || '')
    .replace(/^(?:扫二维码付款-给|二维码收付款-给|转账-转给|闪购\s+)/, '')
    .replace(/(?:抖音旗舰|品牌认证|蜂鸟准时达|准时达|美团专送|骑手正赶往商家|直播|山直播|品牌|自营)+/g, '')
    .replace(/(旗舰店)\s*旗舰店\s*$/g, '$1')
    .replace(/[（(]音\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function scoreMerchantCandidate(line, idx, lines, paymentStatusIdx) {
  const clean = cleanMerchantTitle(line);
  if (!clean || clean.length < 2) return -999;
  if (/^(?:\d+\.?\d*|\d{1,2}:\d{2}(?::\d{2})?)$/.test(clean)) return -999;
  if (/^[¥￥\-+0-9.,元块钱%\s:：/年月日号>＞›❯》xX*]+$/.test(clean)) return -999;
  if (/^\d+张/.test(clean)) return -999;
  if (!/[\u4e00-\u9fa5a-zA-Z]{2,}/.test(clean)) return -999;

  if (
    /^(?:支付成功|付款成功|交易成功|退款通知|完成|交易完成|交易关闭|已完成|已收货|待收货|待发货|待评价|待付款|已付款|商家已发货|等待确认收货|等等确认收货|随单购买|价格明细|订单信息|订单号|备注|联系不上时|放门口|接受预订|餐饮美食|投资理财|文化休闲|交通出行|日用百货|服饰美容|生活服务|其他|查看详情|查看全部|换货进度|申请售后|申请退款|分享商品|联系商家|换货详情|查看物流|确认收货|再来一单|再买一单|删除订单|小问卷|评价|去评价|联系收款方|支付奖励|服务推荐|去看看|大额消费|花呗付款|分期付款|账单详情|全部账单|账单管理|账单分类|计入收支|标签|请选择|收单机构|收款方全称|商品说明|支付时间|付款方式)$/.test(
      clean
    ) ||
    /来自汽水音乐|来自抖音|领\d+积分|查看此银行卡余额|7天价保|7天无理由|超时赔付|未发货秒退|退货包运费|承诺后天送达|打包中|月统计支出|较上月降低|较上月升高|已解锁.*贴纸/.test(
      clean
    )
  ) {
    return -999;
  }

  let score = 0;
  if (idx <= 1) score += 30;
  if (paymentStatusIdx > 0 && idx < paymentStatusIdx) score += 45;
  if (/[>＞›❯》]/.test(line) && !isActionArrowLine(line)) score += 35;
  if (/[（(][^）)]{2,12}[）)]/.test(clean) || /\.\.\.$/.test(clean)) score += 55;
  if (
    /(?:店|旗舰店|专营店|生活坊|工作室|有限公司|中心|商行|超市|便利店|银行|餐厅|饭店|拌饭|螺蛳粉|柠檬茶|咖啡|拉面|冷吃|女装|美容|美宜佳|物业)/.test(
      clean
    )
  ) {
    score += 30;
  }
  if (/[\u4e00-\u9fa5]{2,}/.test(clean) && clean.length >= 2 && clean.length <= 20) score += 15;

  if (/^【/.test(clean) || /(?:\d+g|\d+斤|\d+装|礼盒|透明色|试吃装|果皮|胸围|加绒|紧致|水感|花香|质感|满意|优惠|折扣|元券|约降|后配送|可叠加)/.test(clean)) {
    score -= 60;
  }
  if (/\d/.test(clean) && !/(?:7-11|12306|店|公司|中心|商行|一期|二期)/.test(clean)) {
    score -= 40;
  }
  if (/^(?:支付方式|付款方式|店铺优惠|含运费险|确认收货后|实付款|商品总价)/.test(clean)) {
    score -= 100;
  }
  return score;
}

/**
 * 预处理截屏 OCR 中的顶部导航、月度汇总行与优惠券干扰文案
 */
function cleanOcrNoise(text) {
  const rawLines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((line) => {
      if (!line) return false;
      if (/支出\s*[¥￥]?\s*[0-9.,]+/.test(line) && /收入\s*[¥￥]?\s*[0-9.,]+/.test(line)) {
        return false;
      }
      if (
        /^(?:全部|全部订单|支出|转账|退款|订单|筛选|搜索|搜索交易记录|筛选交易|查找交易|收支统计|收支分析|待支付|待发货|待收货\/使用|待评价|评价领券|退款\/售后|售后|账单|账早|账单详情|全部账单|抖音商城|来自抖音极速版|来自汽水音乐|首页|神券|我的|小问卷|评价|去评价|再来一单|再买一单|删除订单|申请售后|更多|自动扣款|免密支付|先用后付|等待确认收货|等等确认收货|确认收货|付款成功，份额确认中|份额确认中|餐饮美食|餐饮|美食|投资理财|理财|文化休闲|休闲|交通出行|交通|日用百货|百货|服饰美容|生活服务|生活|购物|医疗|其他|闪购|轻点背面|快捷指令|Raina自动记账|正在召唤骑士|裁剪|服务消息|支付消息|联系收款方|去看看|大额消费|花呗付款|分期付款|5G|4G|LTE|Wi-Fi|COCO\s*Club|COCO|Club)[>›＞\s]*$/i.test(
          line
        ) ||
        /^(?:\d+\s*)?(?:收支分析|收支统计|自动扣款|免密支付|轻点背面|等待确认收货|等等确认收货|份额确认中|正在召唤骑士|服务推荐|支付奖励|\d{1,2}月统计支出|本月支出|大额消费|花呗付款|分期付款)/.test(
          line
        ) ||
        /来自汽水音乐|来自抖音极速版|来自抖音|领\d+积分.*整箱|立即领取\d+积分|较上月降低|较上月升高/.test(line)
      ) {
        return false;
      }
      return true;
    })
    .map((line) =>
      line
        .replace(
          /(?:已领\s*[¥￥]?\s*\d+(?:\.\d+)?\s*(?:元券?|元)?|返\s*[¥￥]?\s*\d+(?:\.\d+)?\s*(?:元券?|元)?|评价领\s*[¥￥]?\s*\d*(?:\.\d+)?\s*(?:元券?|元)?|评价得\s*[¥￥]?\s*\d+(?:\.\d+)?\s*(?:元券?|元)?|收藏领\s*[¥￥]?\s*\d*(?:\.\d+)?\s*(?:元券?|元)?|约降\s*[¥￥]?\s*\d+(?:\.\d+)?\s*(?:元)?|降价\s*[¥￥]?\s*\d+(?:\.\d+)?\s*(?:元)?|已省\s*[¥￥]?\s*\d+(?:\.\d+)?\s*(?:元)?|立省\s*[¥￥]?\s*\d+(?:\.\d+)?\s*(?:元)?|补贴\s*[¥￥]?\s*\d+(?:\.\d+)?\s*(?:元)?|近期较低折扣|评价可帮助\d*人?选购?|评价可领|写评价|穿着感受还?满意吗|使用感受|还满意吗|满意吗|可叠加使用|商品好不好[，,]?\s*评价一下|\d{1,2}:\d{2}\s*后配送|后配送|接受预订|准时达|蜂鸟准时达|免配送费|骑手正赶往商家|预计送达[：:\s\d:-]*|\d+\s*减\s*\d+(?:\.\d+)?|\d+(?:\.\d+)?\s*折起|共\s*\d+\s*件)/g,
          ' '
        )
        .trim()
    )
    .filter((line) => line.length > 0);

  return truncateDetailBottom(rawLines).join('\n');
}

export function parseNotificationText(text) {
  const rawInput = String(text || '').trim();
  if (!rawInput) return null;
  // 修复 iOS OCR 把大号数字与小数点拆开、负号空格、千分位逗号/空格或把 ¥ 误认成 Y 的问题
  const fixedDecimals = cleanOcrNoise(rawInput)
    .replace(/(\d)[,\s](\d{3})(?=\s*\.\s*\d{2}|\b)/g, '$1$2')
    .replace(/(\d+)\s*\.\s*(\d{1,2})/g, '$1.$2')
    .replace(/(^|\n|\s)-\s+([0-9])/g, '$1-$2')
    .replace(/(^|\n|\s)[Y￥¥]\s+([0-9])/g, '$1¥$2');
  const raw = normalizeChineseNumbers(fixedDecimals);

  // 1. 屏蔽账单汇总行、交易关闭订单、0元实付订单
  if (
    /(?:总支出|总收入|本月支出|本月收入|支出合计|收入合计|月度账单|账单统计|共\d+笔)/.test(raw) ||
    /交易关闭/.test(raw) ||
    /实付款\s*[¥￥]?\s*0(?:\.00)?(?:\s|$)/.test(raw)
  ) {
    return null;
  }

  // 2. 识别是否为退款：截屏/订单文本必须明确出现“退款成功/已退款/退款到账”等已发生词；仅纯口语短句允许“退了/退钱/退款”
  const rawWithoutRefundButtons = raw.replace(
    /申请退款|退货退款|退款\/售后|退款售后|退货包运费|退货补运费|破损包退|坏果包退|过敏包退|7天无理由退货|七天无理由退货|无理由退货|极速退款|闪电退款|退货运费险|退换无忧|支持退换|退换货|可申请退款|申请退货/g,
    ''
  );
  const isScreenOrOrder =
    raw.includes('\n') ||
    /[¥￥]/.test(raw) ||
    /(?:订单|商品|实付|确认收货|已付款|已收货|待收货|已完成|交易成功|店铺|商家)/.test(raw);
  const isRefund = isScreenOrOrder
    ? /退款成功|已全额退款|已退款|退款到账|退款金额|退款通知|退回(?:零钱|银行卡|余额|账户|花呗|月付|原路)/.test(
        rawWithoutRefundButtons
      )
    : /退款|退回|退货|返还|退了|退钱|已退/.test(rawWithoutRefundButtons);

  // 3. 过滤收入、收益发放、投资理财、蚂蚁财富、余额宝及明确带“+”号的正数非退款记录（排除“联系收款方”干扰）
  const bodyWithoutBrand = raw.replace(/微信支付|支付宝|花呗|美团月付|抖音月付|联系收款方|收款方/g, '');
  const isPureIncome =
    !isRefund &&
    (/收到转账|工资|入账|收款成功|向你收款|转入|收到.*红包|收益发放|投资理财|蚂蚁财富|余额宝|零钱通收益|收益|收入|利息|分红|返现|份额确认中/.test(
      bodyWithoutBrand
    ) ||
      /(?:^|\n|\s)\+[¥￥]?\s*[0-9]+(?:\.[0-9]{1,2})?/.test(raw)) &&
    !/消费|付款成功|支付成功|花了|买了|付了|实付/.test(bodyWithoutBrand);
  if (isPureIncome) return null;

  // 4. 提取金额：优先匹配“确认收货后付款 / 实付款 / 实际支付 / 实付 / 合计支付”，跳过¥0主单与银行卡尾号(1516)
  const cleanedForPrice = raw
    .replace(
      /(?:商品总价|原价|划线价|立减|优惠|折扣|运费|包装费|评价可领|评价领券|可领|可返|返现|最多可省|约降|降价|已省|立省|补贴)[^\n\r]*[¥￥]?[ \t]*[0-9]+(?:\.[0-9]{1,2})?[ \t]*(?:元|块)?/gi,
      ''
    )
    .replace(/(?:尾号|储蓄卡|信用卡)[^\n\r]*/gi, '')
    .replace(/[（(]\d{4}[）)]/g, '')
    .replace(/[¥￥]\s*0(?:\.00)?(?=\s|$)/g, '');
  const actualPayMatch = raw.match(
    /(?:确认收货后(?:自动|是)?付款|确认收货后(?:自动|是)?支付|先用后付|月付金额|实付款|实际支付|实付金额|实付|合计支付|总计支付|需付款|应付金额)[\s:：\r\n]*(?:¥|￥|RMB|人民币)?[\s\r\n]*([0-9]+(?:\.[0-9]{1,2})?)/i
  );
  const priceSource = actualPayMatch ? null : (cleanedForPrice.trim() ? cleanedForPrice : raw);
  const fallbackPayNumMatch =
    !actualPayMatch && /(?:付款成功|支付成功|交易成功)/.test(raw)
      ? priceSource.match(/(?:付款成功|支付成功|交易成功)\s*\n\s*([1-9][0-9]{0,5}(?:\.[0-9]{1,2})?)\s*(?:\n|$)/) ||
        priceSource.match(/([1-9][0-9]{0,5}\.[0-9]{2})/)
      : null;
  const amountMatch =
    actualPayMatch ||
    priceSource.match(/(?:¥|￥|RMB|人民币)[\s\r\n]*([0-9]+(?:\.[0-9]{1,2})?)/i) ||
    priceSource.match(/([0-9]+(?:\.[0-9]{1,2})?)\s*(?:块钱|元|块)/) ||
    priceSource.match(/(?:^|\n|\s)-([0-9]+(?:\.[0-9]{1,2})?)(?:\s|$)/) ||
    priceSource.match(/(?:^|\n|\s)([0-9]+\.[0-9]{2})(?:\s|$)/) ||
    fallbackPayNumMatch;
  if (!amountMatch) return null;

  const amount = parseAmount(amountMatch[1]);
  if (amount <= 0) return null;

  // 提取日期时间（优先匹配截屏中的真实交易时间，支持 今天 HH:mm、昨天、前天、MM-DD HH:mm、M月D日 HH:mm）
  let dateTimeStr = '';
  const now = new Date();
  const fullDtMatch = raw.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:\s+(\d{1,2}:\d{2}(?::\d{2})?))?/);
  const mdWithTimeMatch = raw.match(/(\d{1,2})[月/-](\d{1,2})[日号]?\s+(\d{1,2}:\d{2}(?::\d{2})?)/);
  const mdOnlyMatch = raw.match(/(\d{1,2})月(\d{1,2})[日号]?/);

  if (fullDtMatch) {
    const y = fullDtMatch[1];
    const m = String(fullDtMatch[2]).padStart(2, '0');
    const d = String(fullDtMatch[3]).padStart(2, '0');
    let t = fullDtMatch[4] || '12:00:00';
    const tParts = t.split(':');
    if (tParts.length >= 2) {
      t = `${tParts[0].padStart(2, '0')}:${tParts[1].padStart(2, '0')}:${(tParts[2] || '00').padStart(2, '0')}`;
    }
    dateTimeStr = `${y}-${m}-${d} ${t}`;
  } else if (/今天/.test(raw)) {
    const hm = raw.match(/今天\s*(\d{1,2}):(\d{2})/);
    if (hm) {
      const t = `${hm[1].padStart(2, '0')}:${hm[2]}:00`;
      dateTimeStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${t}`;
    }
  } else if (/昨天/.test(raw)) {
    const d = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const hm = raw.match(/昨天\s*(\d{1,2}):(\d{2})/);
    const t = hm ? `${hm[1].padStart(2, '0')}:${hm[2]}:00` : '12:00:00';
    dateTimeStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${t}`;
  } else if (/前天/.test(raw)) {
    const d = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000);
    const hm = raw.match(/前天\s*(\d{1,2}):(\d{2})/);
    const t = hm ? `${hm[1].padStart(2, '0')}:${hm[2]}:00` : '12:00:00';
    dateTimeStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${t}`;
  } else if (mdWithTimeMatch) {
    const m = String(mdWithTimeMatch[1]).padStart(2, '0');
    const d = String(mdWithTimeMatch[2]).padStart(2, '0');
    const tParts = mdWithTimeMatch[3].split(':');
    const t = `${tParts[0].padStart(2, '0')}:${tParts[1].padStart(2, '0')}:${(tParts[2] || '00').padStart(2, '0')}`;
    dateTimeStr = `${now.getFullYear()}-${m}-${d} ${t}`;
  } else if (mdOnlyMatch) {
    const m = String(mdOnlyMatch[1]).padStart(2, '0');
    const d = String(mdOnlyMatch[2]).padStart(2, '0');
    dateTimeStr = `${now.getFullYear()}-${m}-${d} 12:00:00`;
  } else if (/星期([一二三四五六日天])/.test(raw)) {
    const wkMap = { 日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 };
    const wkMatch = raw.match(/星期([一二三四五六日天])\s*(\d{1,2}):(\d{2})/);
    if (wkMatch) {
      const targetDay = wkMap[wkMatch[1]];
      const diffDays = (now.getDay() - targetDay + 7) % 7 || 7;
      const d = new Date(now.getTime() - diffDays * 86400000);
      const t = `${wkMatch[2].padStart(2, '0')}:${wkMatch[3]}:00`;
      dateTimeStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${t}`;
    }
  } else {
    // 若单笔付款卡片有单独的 HH:mm 行（如支付宝“19:38”），使用今天的该时间
    const standaloneHm = raw.match(/(?:^|\n)\s*(\d{1,2}):(\d{2})\s*(?:\n|$)/);
    if (standaloneHm) {
      const t = `${standaloneHm[1].padStart(2, '0')}:${standaloneHm[2]}:00`;
      dateTimeStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${t}`;
    }
  }

  // 识别支付渠道（支持花呗、美团月付、抖音月付等）
  let channel = '快捷记账';
  if (/花呗/.test(raw)) channel = '花呗';
  else if (/美团月付/.test(raw)) channel = '美团月付';
  else if (/抖音月付|抖支付/.test(raw)) channel = '抖音月付';
  else if (/储蓄卡|信用卡|银行卡/.test(raw)) channel = '银行卡';
  else if (/微信|零钱/.test(raw)) channel = '微信支付';
  else if (/支付宝|余额宝/.test(raw)) channel = '支付宝';
  else if (/Apple\s*Pay|云闪付/i.test(raw)) channel = 'Apple Pay';
  else if (/银行|信用卡|储蓄卡/.test(raw)) channel = '银行卡';

  // 提取商户名称（兼容截屏 OCR 多行、单行通知及口语语音句子）
  let merchant = '';
  const labeledMatch = raw.match(/(?:收款方|商户|商家|交易对方)[:：]\s*([^\n\r]{2,24})/);
  if (labeledMatch && labeledMatch[1]) {
    merchant = labeledMatch[1].trim();
  }
  // 账单详情页的强锚点：“收款方全称 / 商户全称”下一行就是真实商户名
  if (!merchant) {
    const anchorLines = raw.split(/\r?\n/).map((l) => l.trim());
    const ai = anchorLines.findIndex((l) => /^(?:收款方全称|收款方|商户全称|商户名称|交易对方)$/.test(l));
    if (ai >= 0 && anchorLines[ai + 1] && /[\u4e00-\u9fa5a-zA-Z]{2,}/.test(anchorLines[ai + 1])) {
      merchant = anchorLines[ai + 1];
    }
  }

  // 检查是否为多行截屏 OCR（排除时间点、日期、信号栏、状态词）
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length >= 1 && l.length <= 32);

  const ignoreLineRe =
    /^(?:支付成功|付款成功|完成|微信支付|支付宝|零钱|花呗|银行卡|支付方式|优惠|账单详情|商家订单|全部账单|交易详情|付款详情|退款成功|已全额退款|评价领券|评价可领|去评价|评价|再来一单|再买一单|申请售后|申请退款|退货退款|联系商家|联系客服|查看物流|开发票|查看电子发票|订单详情|订单信息|商品详情|更多服务|更多|分享|加入购物车|立即支付|待收货|待发货|待评价|待付款|已发货|已收货|已完成|已付款|交易成功|先用后付|实付款|实际支付|确认收货后付款|商品总价|原价|收支分析|收支统计|自动扣款|免密支付|接受预订|账单|账早|轻点背面|快捷指令|等待确认收货|等等确认收货|确认收货|份额确认中|餐饮美食|餐饮|美食|投资理财|理财|文化休闲|休闲|交通出行|交通|日用百货|百货|服饰美容|生活服务|生活|购物|医疗|其他|COCO\s*Club|COCO|Club|5G|4G|LTE|Wi-Fi|中国移动|中国联通|中国电信)$|^[¥￥\-+0-9.,元块钱%\s:：/年月日号>＞›❯》]+$|^\d{1,2}:\d{2}(?::\d{2})?$|^\d{4}[-/年]\d{1,2}[-/月]\d{1,2}|^(?:今天|昨天|前天|\d{1,2}[月/-]\d{1,2}[日号]?)(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?$|^x\d+$/i;
  const isValidMerchantLine = (l) =>
    l &&
    !ignoreLineRe.test(l) &&
    !/^(?:\d+\.?\d*|\d{1,2}:\d{2})$/.test(l) &&
    !/^(?:支付方式|店铺优惠|商品优惠|平台优惠|商家优惠|优惠|满减)/.test(l) &&
    !/评价领|评价得|评价可|收藏领|后配送|接受预订|准时达|写评价|满意吗|穿着感受|约降|降价|已省|立省|可领|可返|再来一单|再买一单|申请售后|申请退款|退货退款|联系商家|查看物流|商品总价|实付款|确认收货后付款|订单编号|下单时间|极速退款|无理由退货|已付款|买家已付款|卖家已发货|待付款|待发货|待收货|待评价|已收货|已完成|交易成功|交易关闭|支付成功|付款成功|收支分析|收支统计|自动扣款|免密支付|轻点背面|等待确认收货|等等确认收货|份额确认中/.test(
      l
    ) &&
    /[\u4e00-\u9fa5a-zA-Z]{2,}/.test(l);

  // 使用正向结构锚点 + 商户特征打分模型提取商户名
  if (!merchant && lines.length > 1) {
    const paymentStatusIdx = lines.findIndex((l) => /^(?:付款成功|支付成功|交易成功|退款通知)$/.test(l));

    // 1. 优先从有效“>”头行提取左侧商户（排除“查看详情>”“换货进度>”“1张>”等按钮）
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (/^[>＞›❯》]+$/.test(line) && i > 0) {
        for (let back = 1; back <= 2 && i - back >= 0; back += 1) {
          const cand = cleanMerchantTitle(lines[i - back]);
          if (scoreMerchantCandidate(cand, i - back, lines, paymentStatusIdx) >= 15) {
            merchant = cand;
            break;
          }
        }
        if (merchant) break;
      } else if (/[>＞›❯》]/.test(line) && !isActionArrowLine(line)) {
        const leftPart = cleanMerchantTitle(line.split(/[>＞›❯》]/)[0]);
        if (scoreMerchantCandidate(leftPart, i, lines, paymentStatusIdx) >= 15) {
          merchant = leftPart;
          break;
        }
      } else if (/\s+(?:已完成|已收货|待收货|交易完成|交易关闭)$/.test(line)) {
        const leftPart = cleanMerchantTitle(line.replace(/\s+(?:已完成|已收货|待收货|交易完成|交易关闭)$/, ''));
        if (scoreMerchantCandidate(leftPart, i, lines, paymentStatusIdx) >= 15) {
          merchant = leftPart;
          break;
        }
      }
    }

    // 2. 若无有效“>”头行，使用正向打分模型从所有行（或“付款成功”上方）选出最高分商户
    if (!merchant) {
      let bestScore = -100;
      let bestLine = '';
      lines.forEach((l, idx) => {
        const s = scoreMerchantCandidate(l, idx, lines, paymentStatusIdx);
        if (s > bestScore) {
          bestScore = s;
          bestLine = cleanMerchantTitle(l);
        }
      });
      if (bestScore > 0) {
        merchant = bestLine;
      }
    }
  }

  // 清洗箭头左边商户名关键字长度
  if (merchant) {
    merchant = cleanMerchantTitle(merchant);
    if (/[>＞›❯》]/.test(raw) && merchant.length > 14) {
      merchant = merchant.slice(0, 14);
    }
  }

  // 口语/单行文本清洗提取商户或消费用途（兼容“商户+金额”和“金额+商户/用途”两种语序）
  if (!merchant) {
    let spoken = raw
      .replace(/^(?:今天|昨天|前天|刚才|刚刚|我|用微信|用支付宝|微信支付|支付宝)[，,：\s]*/g, '')
      .replace(/(\d{4}[-/年])?\d{1,2}[月/-]\d{1,2}[日号]?(?:\s*\d{1,2}:\d{2})?/g, '')
      .replace(/(?:人民币|RMB|¥|￥)?\s*[0-9]+(?:\.[0-9]{1,2})?\s*(?:元|块|毛|角)?/gi, ' ')
      .replace(/(?:在|去|向|给|用|一共|共|消费了|消费|花了|花|付了|付|支付了|支付|退款了|退款|退了|退回|退钱|退货|退)/g, ' ')
      .replace(/[，,。；;！!：:\s]+/g, ' ')
      .trim();

    // 若包含多个空格分隔词，取最长或最像商户/用途的词
    if (spoken.includes(' ')) {
      const parts = spoken.split(/\s+/).filter((p) => /[\u4e00-\u9fa5a-zA-Z]/.test(p));
      spoken = parts.join('');
    }
    merchant = spoken;
  }

  // 兜底清洗，防止残留时间格式、小数碎片（如 .10）或纯符号
  if (!merchant || /^\d{1,2}:\d{2}/.test(merchant) || !/[\u4e00-\u9fa5a-zA-Z]/.test(merchant)) {
    merchant = isRefund ? '语音退款' : '日常消费';
  }
  merchant = merchant.slice(0, 20);

  return createLedgerRecord({
    type: isRefund ? 'refund' : 'expense',
    amount,
    merchant,
    note: rawInput.replace(/\s+/g, ' ').slice(0, 180),
    channel,
    dateTimeStr
  });
}

/**
 * 批量智能解析多条语音或粘贴/截屏的账单文本（同时兼容单笔多行 OCR 截屏与多条无标点语音）
 * @param {string} text
 * @returns {Array}
 */
export function parseNotificationBatch(text) {
  const rawInput = String(text || '').trim();
  if (!rawInput) return [];

  const cleanedInput = cleanOcrNoise(rawInput);
  const normalized = normalizeChineseNumbers(cleanedInput);

  // 1. 语音/连续文本多条切分：支持“元/块钱/块”后切分、连接词切分、及日期词前切分
  const inlineSplit = normalized
    .replace(/([0-9]+(?:\.[0-9]{1,2})?\s*(?:块钱|元|块))(?!\s*$)/g, '$1\n')
    .replace(/(?:还有|然后|以及|另外|再加|并且|顺便|外加|加上|且)/g, '\n')
    .replace(/(?<!\d)(?!^)(?=(?:今天|昨天|前天|\d{1,2}月\d{1,2}[日号]))/g, '\n')
    .split(/[，,。；;\r\n]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);

  const hasAmountRe = /(?:¥|￥|RMB|人民币|[0-9]+(?:\.[0-9]{1,2})?\s*(?:块钱|元|块)|(?:^|\s)-[0-9]+(?:\.[0-9]{1,2})?|(?:^|\s)[0-9]+\.[0-9]{2}(?:\s|$)|(?:消费|花了|花|付了|付|退了|退款)[了\s]*[0-9]+)/i;
  const amountSegs = inlineSplit.filter((seg) => hasAmountRe.test(seg));

  const lines = cleanedInput
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  // 单笔订单详情页（含唯一订单号/实付/打包中/商品快照等）严禁被页面内的“>”服务标签切碎
  const isStrongSingleOrderDetail =
    /(?:订单编号|订单号|商品快照|查看更多订单|打包中\s*承诺|正在召唤骑士|安心权益|收款方全称|商品说明|收单机构)/.test(cleanedInput);

  // 2A. 识别美团/抖音多笔订单卡片列表（严格排除“换货进度> / 1张> / 查看详情> / 写评价>”等中部按钮条）
  const orderHeaderIndices = [];
  if (!isStrongSingleOrderDetail) {
    lines.forEach((l, idx) => {
      const nextLine = lines[idx + 1] || '';
      const hasArrowHead = /[>＞›❯》]/.test(l) && !isActionArrowLine(l) && /[\u4e00-\u9fa5a-zA-Z]{2,}/.test(cleanMerchantTitle(l.split(/[>＞›❯》]/)[0]));
      const hasStatusHead =
        /\s+(?:已完成|已收货|待收货|交易完成|交易关闭)$/.test(l) &&
        scoreMerchantCandidate(l.replace(/\s+(?:已完成|已收货|待收货|交易完成|交易关闭)$/, ''), 0, lines, -1) > 0;
      const hasBranchHead = /[（(][^）)]{2,8}店[）)]/.test(l) && !/[¥￥]/.test(l);
      const nextIsOrderSub = /^(?:接受预订|交易完成|交易关闭|已完成)/.test(nextLine) && !/[¥￥\d]/.test(l);
      if (hasArrowHead || hasStatusHead || hasBranchHead || nextIsOrderSub) {
        orderHeaderIndices.push(idx);
      }
    });
  }
  if (orderHeaderIndices.length >= 2) {
    const orderBlocks = [];
    for (let i = 0; i < orderHeaderIndices.length; i += 1) {
      const start = orderHeaderIndices[i];
      const end = i + 1 < orderHeaderIndices.length ? orderHeaderIndices[i + 1] : lines.length;
      const slice = lines.slice(start, end).join('\n');
      const rec = parseNotificationText(slice);
      if (rec) orderBlocks.push(rec);
    }
    if (orderBlocks.length > 0) return orderBlocks;
  }

  // 2A-2. 兜底：若订单页没有识别出多个“>”头行，但存在多个“实付款 / 确认收货后付款”行，按实付行切块绝不漏记
  const actualPayLineIndices = [];
  lines.forEach((l, idx) => {
    if (/(?:实付款|实际支付|确认收货后(?:自动|是)?付款|确认收货后(?:自动|是)?支付)/.test(l)) {
      actualPayLineIndices.push(idx);
    }
  });
  if (actualPayLineIndices.length >= 2) {
    const payBlocks = [];
    let prevEnd = 0;
    for (const idx of actualPayLineIndices) {
      const end = idx + 1 < lines.length && /^[¥￥0-9.]+$/.test(lines[idx + 1]) ? idx + 2 : idx + 1;
      const slice = lines.slice(prevEnd, end).join('\n');
      prevEnd = end;
      const rec = parseNotificationText(slice);
      if (rec) payBlocks.push(rec);
    }
    if (payBlocks.length > 0) return payBlocks;
  }

  // 2C. 识别微信「支付消息」多卡片截图（每张卡片有“星期X HH:mm”或“付款成功/退款通知”）
  const payMsgCardStarts = [];
  lines.forEach((l, idx) => {
    if (/^星期[一二三四五六日天]\s*\d{1,2}:\d{2}$/.test(l) && idx > 0) {
      payMsgCardStarts.push(idx - 1);
    }
  });
  if (payMsgCardStarts.length >= 2) {
    const msgCards = [];
    for (let i = 0; i < payMsgCardStarts.length; i += 1) {
      const start = payMsgCardStarts[i];
      const end = i + 1 < payMsgCardStarts.length ? payMsgCardStarts[i + 1] : lines.length;
      msgCards.push(lines.slice(start, end).join('\n'));
    }
    // 如果每张卡片内部自带金额，直接逐卡解析；若大号金额被OCR全部堆在最后，则逐卡与金额列配对
    const directCards = msgCards.map((c) => parseNotificationText(c)).filter(Boolean);
    if (directCards.length >= payMsgCardStarts.length) {
      return directCards;
    }
    // 金额列堆叠兜底：按卡片顺序配对非重复的大号金额行
    const allAmts = [];
    lines.forEach((l) => {
      if (/^[¥￥]\s*[0-9]+(?:\.[0-9]{1,2})?$/.test(l) || /^[0-9]+\.[0-9]{2}$/.test(l)) {
        allAmts.push(l);
      }
    });
    if (allAmts.length >= msgCards.length) {
      const pairedCards = [];
      for (let i = 0; i < msgCards.length; i += 1) {
        const cleanCard = msgCards[i]
          .split('\n')
          .filter((cl) => !/^[¥￥]\s*[0-9.]+$/.test(cl))
          .join('\n');
        const rec = parseNotificationText(`${cleanCard}\n${allAmts[i]}`);
        if (rec) pairedCards.push(rec);
      }
      if (pairedCards.length > 0) return pairedCards;
    }
  }

  // 2B. 若是微信/支付宝账单列表截图（如：商户名 \n 时间 \n -28.00），按金额行切块并过滤无负号收益
  const lineAmountRe = /(?:^|\s)(?:¥|￥)?[+-]?[0-9]+(?:\.[0-9]{1,2})?(?:\s*(?:元|块))?$/;
  const amountLineIndices = [];
  lines.forEach((l, idx) => {
    if ((lineAmountRe.test(l) && /[0-9]+\.[0-9]{2}/.test(l)) || /(?:¥|￥)\s*[0-9]+/.test(l)) {
      amountLineIndices.push(idx);
    }
  });

  const isSingleOrderDetail =
    orderHeaderIndices.length <= 1 &&
    /(?:实付款|实际支付|确认收货后付款|先用后付|商品总价|原价|订单详情|申请售后|订单编号|下单时间|成交时间)/.test(
      cleanedInput
    );
  if (!isSingleOrderDetail && lines.length >= 4 && amountLineIndices.length >= 2) {
    // 检测是否为 iOS OCR 左右分栏错列：多个金额行连续堆在一起（间隔 <= 1 行）
    let consecutiveAmountCount = 0;
    for (let k = 1; k < amountLineIndices.length; k += 1) {
      if (amountLineIndices[k] - amountLineIndices[k - 1] <= 1) {
        consecutiveAmountCount += 1;
      }
    }

    const pureTimeLineRe = /^(?:今天|昨天|前天|\d{1,2}[月/-]\d{1,2}[日号]?)\s*\d{1,2}:\d{2}(?::\d{2})?$/;

    if (consecutiveAmountCount >= 1) {
      // 找出第一段连续金额的起始索引，支持混合模式（前面正常单笔 + 后面左右分栏连续金额）
      let firstConsecIdx = 0;
      for (let k = 1; k < amountLineIndices.length; k += 1) {
        if (amountLineIndices[k] - amountLineIndices[k - 1] <= 1) {
          firstConsecIdx = k - 1;
          break;
        }
      }

      const preResults = [];
      let prevEnd = 0;
      for (let k = 0; k < firstConsecIdx; k += 1) {
        const idx = amountLineIndices[k];
        const sliceStart = Math.max(prevEnd, idx - 6);
        let sliceEnd = idx + 1;
        if (lines[sliceEnd] && pureTimeLineRe.test(lines[sliceEnd])) sliceEnd += 1;
        prevEnd = sliceEnd;
        if (/-[0-9]+/.test(lines[idx])) {
          const rec = parseNotificationText(lines.slice(sliceStart, sliceEnd).join('\n'));
          if (rec) preResults.push(rec);
        }
      }

      const leftStart = firstConsecIdx > 0 ? prevEnd : 0;
      const leftLines = lines.slice(leftStart, amountLineIndices[firstConsecIdx]);
      const leftBlocks = [];
      let blockStart = 0;
      leftLines.forEach((l, i) => {
        if (pureTimeLineRe.test(l)) {
          leftBlocks.push(leftLines.slice(blockStart, i + 1).join('\n'));
          blockStart = i + 1;
        }
      });

      const rightAmounts = amountLineIndices.slice(firstConsecIdx).map((idx) => lines[idx]);
      if (leftBlocks.length >= 2 && leftBlocks.length === rightAmounts.length) {
        const paired = [...preResults];
        for (let i = 0; i < leftBlocks.length; i += 1) {
          if (!/-[0-9]+/.test(rightAmounts[i])) continue;
          const rec = parseNotificationText(`${leftBlocks[i]}\n${rightAmounts[i]}`);
          if (rec) paired.push(rec);
        }
        if (paired.length > 0) return paired;
      } else if (leftBlocks.length >= 2) {
        const validLeft = leftBlocks.filter((b) => !/收益发放|投资理财|蚂蚁财富|余额宝/.test(b));
        const negAmounts = rightAmounts.filter((a) => /-[0-9]+/.test(a));
        const pairLen = Math.min(validLeft.length, negAmounts.length);
        if (pairLen >= 1) {
          const paired = [...preResults];
          for (let i = 0; i < pairLen; i += 1) {
            const rec = parseNotificationText(`${validLeft[i]}\n${negAmounts[i]}`);
            if (rec) paired.push(rec);
          }
          if (paired.length > 0) return paired;
        }
      }
    }

    const blocks = [];
    let prevEnd = 0;
    for (const idx of amountLineIndices) {
      // 向上取最多 6 行，若金额行紧邻的下一行是纯时间行（OCR左右列错行），一并纳入本笔交易
      const sliceStart = Math.max(prevEnd, idx - 6);
      let sliceEnd = idx + 1;
      if (lines[sliceEnd] && pureTimeLineRe.test(lines[sliceEnd])) {
        sliceEnd += 1;
      }
      const slice = lines.slice(sliceStart, sliceEnd).join('\n');
      const amountLine = lines[idx];
      prevEnd = sliceEnd;
      // 账单列表里，严格只认带“-”号（负号）的支出；正数金额（如收益 0.21、理财 50.00）一律跳过
      const isNegativeExpense = /-[0-9]+/.test(amountLine);
      if (!isNegativeExpense) {
        continue;
      }
      const rec = parseNotificationText(slice);
      if (rec) blocks.push(rec);
    }
    if (blocks.length > 0) return blocks;
  }

  // 3. 多条语音或单行多条文本（禁止把多行截屏OCR误按单行拆碎成“日常消费”）
  const isMultiLineScreen = lines.length >= 3 && /[¥￥]/.test(cleanedInput);
  if (!isSingleOrderDetail && !isMultiLineScreen && amountSegs.length >= 2) {
    const results = [];
    for (const seg of amountSegs) {
      const rec = parseNotificationText(seg);
      if (rec) results.push(rec);
    }
    if (results.length > 0) return results;
  }

  // 3B. 若是多行订单页（无“>”也无“实付款”但有多个“¥xx”订单金额），按每个“¥”金额行向上取商户切块
  if (!isSingleOrderDetail && lines.length >= 4 && amountLineIndices.length >= 2) {
    const orderAmtBlocks = [];
    let prevEnd = 0;
    for (const idx of amountLineIndices) {
      const sliceStart = Math.max(prevEnd, idx - 6);
      const slice = lines.slice(sliceStart, idx + 1).join('\n');
      prevEnd = idx + 1;
      const rec = parseNotificationText(slice);
      if (rec) orderAmtBlocks.push(rec);
    }
    if (orderAmtBlocks.length > 0) return orderAmtBlocks;
  }

  // 4. 单笔支付成功页 OCR 或单句语音
  const single = parseNotificationText(cleanedInput);
  return single ? [single] : [];
}
