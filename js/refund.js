/**
 * 退款核查与关联核销引擎
 * 自动将退款流水与原支出订单关联，计算每笔支出的已退金额、实际净支出与核销状态。
 */

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

function normalizeMerchant(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[\s()（）\-_·•]/g, '')
    .replace(/(有限公司|旗舰店|专营店|小程序|商户)$/g, '');
}

function isMerchantSimilar(a, b) {
  const na = normalizeMerchant(a);
  const nb = normalizeMerchant(b);
  if (!na || !nb) return false;
  return na === nb || na.includes(nb) || nb.includes(na);
}

/**
 * 分析支出与退款记录，输出带核销状态的结果与统计汇总
 * @param {Array} allRecords
 * @param {string} todayDateStr YYYY-MM-DD
 */
export function analyzeRefunds(allRecords, todayDateStr = null) {
  const now = new Date();
  const today =
    todayDateStr ||
    `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const currentMonth = today.slice(0, 7);

  const expenses = allRecords
    .filter((r) => r.type === 'expense')
    .map((r) => ({
      ...r,
      refundedAmount: 0,
      netAmount: r.amount,
      refundStatus: 'none', // 'none' | 'partial' | 'full'
      linkedRefunds: []
    }));

  // 按时间升序排列便于按时间顺序核销
  const sortedExpenses = [...expenses].sort((a, b) => a.timestamp - b.timestamp);
  const refunds = allRecords
    .filter((r) => r.type === 'refund')
    .sort((a, b) => a.timestamp - b.timestamp);

  const unmatchedRefunds = [];
  const matchedRefundIds = new Set();

  for (const refund of refunds) {
    let targetExpense = null;

    // 1. 优先按商户订单号或交易单号匹配
    if (refund.merchantOrderNo || refund.tradeNo) {
      targetExpense = sortedExpenses.find((exp) => {
        const remaining = Math.round((exp.amount - exp.refundedAmount) * 100) / 100;
        if (remaining <= 0) return false;
        const sameMerchantNo =
          refund.merchantOrderNo &&
          exp.merchantOrderNo &&
          (refund.merchantOrderNo === exp.merchantOrderNo ||
            refund.merchantOrderNo.includes(exp.merchantOrderNo) ||
            exp.merchantOrderNo.includes(refund.merchantOrderNo));
        const sameTradeNo =
          refund.tradeNo && exp.tradeNo && refund.tradeNo === exp.tradeNo;
        return sameMerchantNo || sameTradeNo;
      });
    }

    // 2. 其次按：同商户 + 30天内 + 金额精确相等（倒序找最近一笔）
    if (!targetExpense) {
      for (let i = sortedExpenses.length - 1; i >= 0; i -= 1) {
        const exp = sortedExpenses[i];
        const remaining = Math.round((exp.amount - exp.refundedAmount) * 100) / 100;
        if (remaining <= 0) continue;
        if (exp.timestamp > refund.timestamp + 60000) continue;
        if (refund.timestamp - exp.timestamp > THIRTY_DAYS_MS) continue;
        if (isMerchantSimilar(exp.merchant, refund.merchant) && Math.abs(remaining - refund.amount) < 0.01) {
          targetExpense = exp;
          break;
        }
      }
    }

    // 3. 再次按：同商户 + 30天内 + 剩余可退金额 >= 退款金额（部分退款）
    if (!targetExpense) {
      for (let i = sortedExpenses.length - 1; i >= 0; i -= 1) {
        const exp = sortedExpenses[i];
        const remaining = Math.round((exp.amount - exp.refundedAmount) * 100) / 100;
        if (exp.timestamp > refund.timestamp + 60000) continue;
        if (refund.timestamp - exp.timestamp > THIRTY_DAYS_MS) continue;
        if (isMerchantSimilar(exp.merchant, refund.merchant) && remaining + 0.01 >= refund.amount) {
          targetExpense = exp;
          break;
        }
      }
    }

    if (targetExpense) {
      const nextRefunded = Math.min(
        targetExpense.amount,
        Math.round((targetExpense.refundedAmount + refund.amount) * 100) / 100
      );
      targetExpense.refundedAmount = nextRefunded;
      targetExpense.netAmount = Math.max(0, Math.round((targetExpense.amount - nextRefunded) * 100) / 100);
      targetExpense.refundStatus = targetExpense.netAmount < 0.01 ? 'full' : 'partial';
      targetExpense.linkedRefunds.push(refund);
      matchedRefundIds.add(refund.id);
    } else {
      unmatchedRefunds.push(refund);
    }
  }

  // 重新按时间倒序排列展示
  const enrichedExpenses = sortedExpenses.sort((a, b) => b.timestamp - a.timestamp);

  // 统计今日与本月
  const sumStats = (predicate) => {
    let grossExpense = 0;
    let netExpense = 0;
    let refunded = 0;
    for (const exp of enrichedExpenses) {
      if (predicate(exp)) {
        grossExpense += exp.amount;
        netExpense += exp.netAmount;
        refunded += exp.refundedAmount;
      }
    }
    return {
      grossExpense: Math.round(grossExpense * 100) / 100,
      netExpense: Math.round(netExpense * 100) / 100,
      refunded: Math.round(refunded * 100) / 100
    };
  };

  const todayStats = sumStats((e) => e.date === today);
  const monthStats = sumStats((e) => e.date.startsWith(currentMonth));

  return {
    today,
    currentMonth,
    enrichedExpenses,
    refunds,
    unmatchedRefunds,
    matchedRefundCount: matchedRefundIds.size,
    todayStats,
    monthStats
  };
}
