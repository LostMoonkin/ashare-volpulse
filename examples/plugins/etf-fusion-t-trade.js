import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * ETF / 个股做 T 精确对齐插件（fusion-12.28 互斥版 + 低开修复 #15470 + same_freq 预设）
 *
 * - ETF（50/51/52/56/58xxxx.SH，15/16/18xxxx.SZ）：正 T #4249 + 反 T #258665 互斥底仓 + 低开修复 #15470（含 D 动态确认）
 * - 个股（沪深 A 股）：正 T #4249（含前 3 根贴近 VWAP <= 100.2% 约束），不开反 T
 * - 消费 SDK 扩展字段 ctx.marketTotal.predictionProfile10d（不足自动回退昨日占比）与 ctx.marketTotal.baseline5d
 * - 实盘将跨日持仓状态原子持久化至 ctx.dataDir/positions.json；复盘模式仅用内存态，绝不污染实盘文件
 */

const EPS = 1e-10;
const PRIOR_STRENGTH_DEFAULT = 0.12;
const LAST_MINUTE_INDEX = 239;
const TWENTY_PCT_PREFIX_RE = /^(300|301|302|688|689|588|589|159915|159949|159952|159977)/;
const POSITIONS_FILENAME = 'positions.json';

function isExchangeFundSymbol(symbol) {
  if (!symbol) return false;
  const upper = String(symbol).trim().toUpperCase();
  return /^(50|51|52|56|58)\d{4}\.SH$/.test(upper) || /^(15|16|18)\d{4}\.SZ$/.test(upper);
}

function isAShareStockSymbol(symbol) {
  if (!symbol) return false;
  const upper = String(symbol).trim().toUpperCase();
  return (
    /^(600|601|603|605|688|689)\d{3}\.SH$/.test(upper) ||
    /^(000|001|002|003|300|301|302)\d{3}\.SZ$/.test(upper)
  );
}

function resolveStrategyId(symbol) {
  if (isExchangeFundSymbol(symbol)) return 'fusion-12.28-mutex';
  if (isAShareStockSymbol(symbol)) return 'stock_4249';
  return null;
}

function getPresetParams(preset) {
  if (preset === 'same_freq') {
    return {
      preset: 'same_freq',
      vwapBuf: 0.001,
      vwapConfirm: 5,
      d1Grace: 15,
      d2Grace: 10,
      stopLoss: 0.02,
      fwdProbeWaits: [45],
      revProbeWaits: [45],
    };
  }
  return {
    preset: 'high_avg_ref',
    vwapBuf: 0.002,
    vwapConfirm: 5,
    d1Grace: 15,
    d2Grace: 10,
    stopLoss: 0.02,
    fwdProbeWaits: [60, 45],
    revProbeWaits: [60],
  };
}

/** 纯 JS 十进制 ROUND_HALF_UP（与 A 股涨跌停口径一致） */
function roundHalfUp(value, decimals) {
  if (!Number.isFinite(value)) return Number.NaN;
  const negative = value < 0;
  const absStr = Math.abs(value).toFixed(Math.max(decimals + 8, 12));
  const [intPart, fracPart = ''] = absStr.split('.');
  const scale = Math.max(0, Math.floor(decimals));
  const paddedFrac = fracPart.padEnd(scale + 1, '0');
  const keepDigits = intPart + paddedFrac.slice(0, scale);
  const nextDigit = Number(paddedFrac[scale] ?? '0');
  let scaled = BigInt(keepDigits);
  if (nextDigit >= 5) scaled += 1n;
  const result = Number(scaled) / 10 ** scale;
  return negative ? -result : result;
}

function computeLimitPrices(symbol, prevClose) {
  const normalized = String(symbol).trim().toUpperCase();
  const isEtf = isExchangeFundSymbol(normalized);
  const decimals = isEtf ? 3 : 2;
  const ticker = normalized.slice(0, 6);
  const pct = TWENTY_PCT_PREFIX_RE.test(ticker) ? 0.2 : 0.1;
  if (typeof prevClose !== 'number' || !Number.isFinite(prevClose) || prevClose <= 0) {
    return { limitUp: null, limitDown: null, decimals, pct };
  }
  const pc = roundHalfUp(prevClose, decimals);
  return {
    limitUp: roundHalfUp(pc * (1 + pct), decimals),
    limitDown: roundHalfUp(pc * (1 - pct), decimals),
    decimals,
    pct,
  };
}

function formatPrice(price, symbol) {
  if (typeof price !== 'number' || !Number.isFinite(price)) return '—';
  const digits = isExchangeFundSymbol(symbol) ? 3 : 2;
  return price.toFixed(digits);
}

function computeBarVwap(price, cumTurnover, cumVolume) {
  if (
    typeof price !== 'number' ||
    !Number.isFinite(price) ||
    price <= 0 ||
    typeof cumTurnover !== 'number' ||
    !Number.isFinite(cumTurnover) ||
    cumTurnover <= 0 ||
    typeof cumVolume !== 'number' ||
    !Number.isFinite(cumVolume) ||
    cumVolume <= 0
  ) {
    return Number.NaN;
  }
  const vwap = cumTurnover / cumVolume;
  if (!Number.isFinite(vwap) || vwap < price * 0.7 || vwap > price * 1.3) {
    return Number.NaN;
  }
  return vwap;
}

function minuteVolume(barsMap, t) {
  const bar = barsMap.get(t);
  if (!bar) return Number.NaN;
  if (t === 0) return Number.isFinite(bar.cumVolumeShares) ? bar.cumVolumeShares : Number.NaN;
  const prev = barsMap.get(t - 1);
  if (!prev || !Number.isFinite(prev.cumVolumeShares) || !Number.isFinite(bar.cumVolumeShares)) {
    return Number.NaN;
  }
  return bar.cumVolumeShares - prev.cumVolumeShares;
}

function computeRoll5Series(bars, w = 5) {
  const result = new Map();
  const win = Math.max(2, Math.floor(w));
  const baseWin = 3 * win;
  const totalNeed = 4 * win;
  const byMinute = new Map();

  for (const b of bars) {
    if (
      b.minuteIndex >= 0 &&
      b.minuteIndex < 240 &&
      typeof b.barTurnoverCny === 'number' &&
      Number.isFinite(b.barTurnoverCny) &&
      b.barTurnoverCny >= 0
    ) {
      byMinute.set(b.minuteIndex, b.barTurnoverCny);
    }
  }

  for (let t = totalNeed - 1; t < 240; t++) {
    let recentSum = 0;
    let valid = true;
    for (let k = t - win + 1; k <= t; k++) {
      const v = byMinute.get(k);
      if (v === undefined) {
        valid = false;
        break;
      }
      recentSum += v;
    }
    if (!valid) continue;

    let baseSum = 0;
    for (let k = t - totalNeed + 1; k <= t - win; k++) {
      const v = byMinute.get(k);
      if (v === undefined) {
        valid = false;
        break;
      }
      baseSum += v;
    }
    if (!valid) continue;

    const eMean = recentSum / win;
    const eBase = baseSum / baseWin;
    if (eBase > 1e-9) {
      result.set(t, eMean / eBase);
    }
  }
  return result;
}

function buildTurnoverMap(series) {
  const map = new Map();
  if (!Array.isArray(series)) return map;
  for (const pt of series) {
    if (
      pt &&
      pt.minuteIndex >= 0 &&
      pt.minuteIndex < 240 &&
      typeof pt.cumTurnoverCny === 'number' &&
      Number.isFinite(pt.cumTurnoverCny) &&
      pt.cumTurnoverCny >= 0
    ) {
      map.set(pt.minuteIndex, pt.cumTurnoverCny);
    }
  }
  return map;
}

function resolveIndexChangePctAt(idx, minuteIndex) {
  if (!idx) return null;
  const prevClose =
    idx.quote && Number.isFinite(idx.quote.prevClose) && idx.quote.prevClose > 0
      ? idx.quote.prevClose
      : (idx.prevSeries?.find((b) => b.minuteIndex === LAST_MINUTE_INDEX)?.price ?? null);
  if (minuteIndex !== null && minuteIndex >= 0 && Array.isArray(idx.todaySeries) && prevClose && prevClose > 0) {
    const closedBar = idx.todaySeries.find((b) => b.minuteIndex === minuteIndex);
    if (closedBar && Number.isFinite(closedBar.price) && closedBar.price > 0) {
      return ((closedBar.price - prevClose) / prevClose) * 100;
    }
  }
  return idx.quote && Number.isFinite(idx.quote.changePct) ? idx.quote.changePct : null;
}

function computeMarketContextAt(marketTotal, indices, minuteIndex, maxClosedMinuteIndex) {
  const idxBySym = new Map();
  for (const idx of indices) {
    idxBySym.set(idx.symbol.toUpperCase(), idx);
  }
  const csi1000Pct = resolveIndexChangePctAt(idxBySym.get('000852.SH'), minuteIndex);
  const sse50Pct = resolveIndexChangePctAt(idxBySym.get('000016.SH'), minuteIndex);
  const spreadPct =
    csi1000Pct !== null && sse50Pct !== null ? csi1000Pct - sse50Pct : null;

  const missingStyleIndices = csi1000Pct === null || sse50Pct === null;

  if (minuteIndex === null || minuteIndex < 0 || minuteIndex >= 240) {
    return {
      source: 'unavailable',
      spreadPct,
      missingStyleIndices,
      rl2Blocked: false,
      revRl2BullBlocked: false,
      mktCumPctPrev: null,
      mktProjJumpYi5: null,
      mktCumSlope5d: null,
    };
  }

  const todayMap = buildTurnoverMap(
    marketTotal.todaySeries.filter((p) => p.minuteIndex <= maxClosedMinuteIndex)
  );
  const prevMap = buildTurnoverMap(marketTotal.prevSeries);
  const base5dMap =
    marketTotal.baseline5d && Array.isArray(marketTotal.baseline5d.series)
      ? buildTurnoverMap(marketTotal.baseline5d.series)
      : null;

  const resolvedPrevFull =
    typeof marketTotal.prevFullDayTurnoverCny === 'number' &&
    Number.isFinite(marketTotal.prevFullDayTurnoverCny) &&
    marketTotal.prevFullDayTurnoverCny > 0
      ? marketTotal.prevFullDayTurnoverCny
      : (prevMap.get(239) ?? null);

  const curCum = todayMap.get(minuteIndex);
  const prevCum = prevMap.get(minuteIndex);
  const mktCumPctPrev =
    curCum !== undefined && prevCum !== undefined && prevCum > 1e-9
      ? (curCum - prevCum) / prevCum
      : null;

  const profile = marketTotal.predictionProfile10d ?? null;
  const lam =
    profile && typeof profile.priorStrength === 'number' && Number.isFinite(profile.priorStrength)
      ? profile.priorStrength
      : PRIOR_STRENGTH_DEFAULT;

  const hasValid10dShareAt = (t) => {
    if (
      !profile ||
      profile.sampleDays < 2 ||
      !Number.isFinite(profile.avgFullDayTurnoverCny) ||
      profile.avgFullDayTurnoverCny <= 0 ||
      !Array.isArray(profile.minuteShares)
    ) {
      return false;
    }
    const share = profile.minuteShares[t];
    return typeof share === 'number' && Number.isFinite(share) && share > 0 && share <= 1;
  };

  const computeProjFullYiWithSource = (t, use10d) => {
    const todayT = todayMap.get(t);
    if (todayT === undefined) return null;

    let wBar = null;
    let aFullBar = null;
    if (use10d) {
      if (!hasValid10dShareAt(t)) return null;
      wBar = profile.minuteShares[t];
      aFullBar = profile.avgFullDayTurnoverCny;
    } else {
      const prevT = prevMap.get(t);
      if (
        prevT !== undefined &&
        prevT > 0 &&
        resolvedPrevFull !== null &&
        resolvedPrevFull > 0
      ) {
        wBar = Math.min(1, prevT / resolvedPrevFull);
        aFullBar = resolvedPrevFull;
      }
    }
    if (wBar === null || aFullBar === null || wBar <= 0) return null;

    const rT = todayT / (aFullBar * wBar);
    const alpha = wBar / (wBar + lam);
    const projFull = todayT + (alpha * rT + (1 - alpha)) * aFullBar * (1 - wBar);
    return projFull / 1e8;
  };

  // t 与 t-5 严格锁定同一预测源（同时具备 10 日分时模板才用 10d_profile，否则统一切换 prev_day_fallback），杜绝跨源相减制造伪跃变
  let source = 'unavailable';
  let mktProjJumpYi5 = null;
  if (minuteIndex >= 5) {
    const canUse10dPair = hasValid10dShareAt(minuteIndex) && hasValid10dShareAt(minuteIndex - 5);
    if (canUse10dPair) {
      const dCur = computeProjFullYiWithSource(minuteIndex, true);
      const dPrev = computeProjFullYiWithSource(minuteIndex - 5, true);
      if (dCur !== null && dPrev !== null) {
        source = '10d_profile';
        mktProjJumpYi5 = dCur - dPrev;
      }
    }
    if (mktProjJumpYi5 === null) {
      const dCur = computeProjFullYiWithSource(minuteIndex, false);
      const dPrev = computeProjFullYiWithSource(minuteIndex - 5, false);
      if (dCur !== null && dPrev !== null) {
        source = 'prev_day_fallback';
        mktProjJumpYi5 = dCur - dPrev;
      }
    }
  } else if (hasValid10dShareAt(minuteIndex) && todayMap.has(minuteIndex)) {
    source = '10d_profile';
  } else if (
    todayMap.has(minuteIndex) &&
    prevMap.get(minuteIndex) > 0 &&
    resolvedPrevFull !== null &&
    resolvedPrevFull > 0
  ) {
    source = 'prev_day_fallback';
  }

  let mktCumSlope5d = null;
  if (base5dMap && minuteIndex >= 5) {
    const cur5 = base5dMap.get(minuteIndex);
    const prev5 = base5dMap.get(minuteIndex - 5);
    const todayPrev = todayMap.get(minuteIndex - 5);
    if (
      curCum !== undefined &&
      todayPrev !== undefined &&
      cur5 !== undefined &&
      prev5 !== undefined &&
      cur5 > 1e-9 &&
      prev5 > 1e-9
    ) {
      mktCumSlope5d = curCum / cur5 - todayPrev / prev5;
    }
  }

  const rl2Blocked = Boolean(
    spreadPct !== null &&
      Math.abs(spreadPct) <= 0.25 &&
      mktCumPctPrev !== null &&
      mktCumPctPrev <= -0.1
  );
  const revRl2BullBlocked = Boolean(
    spreadPct !== null &&
      Math.abs(spreadPct) <= 0.25 &&
      mktCumPctPrev !== null &&
      mktCumPctPrev >= 0.1
  );

  return {
    source,
    spreadPct,
    missingStyleIndices,
    rl2Blocked,
    revRl2BullBlocked,
    mktCumPctPrev,
    mktProjJumpYi5,
    mktCumSlope5d,
  };
}

function makeProbes(rev, reference, other, presetParams) {
  const waits = rev ? presetParams.revProbeWaits : presetParams.fwdProbeWaits;
  return waits.map((wait) => ({
    wait,
    reference,
    other,
    armed: false,
    start: null,
    extreme: 0,
    total: 0,
    count: 0,
  }));
}

function updateRetest(probe, sign, t, price, vwap, ratio) {
  if (probe.start === null) {
    if (sign * (price - probe.reference) >= 0) {
      probe.reference = price;
      probe.other = price;
      probe.armed = false;
      return false;
    }
    if (probe.other === null || sign * (price - probe.other) < 0) {
      probe.other = price;
    }
    const point = sign > 0 ? probe.other : price;
    if (sign * (probe.reference - point) / probe.reference >= 0.005) {
      probe.armed = true;
    }
    const near = sign * (price - probe.reference * (1 - sign * 0.002)) >= 0;
    const turn =
      probe.other !== null &&
      probe.other > 0 &&
      (sign * (price - probe.other)) / probe.other >= 0.003 &&
      sign * (price - vwap) >= 0;
    if (probe.armed && (near || turn)) {
      probe.start = t;
      probe.extreme = price;
      probe.total = ratio !== null && Number.isFinite(ratio) ? ratio : 1;
      probe.count = 1;
    }
    return false;
  }

  if (sign * (price - probe.extreme) > 0) {
    probe.extreme = price;
  }
  if (ratio !== null && Number.isFinite(ratio)) {
    probe.total += ratio;
    probe.count += 1;
  }
  if (t - probe.start < probe.wait) return false;
  const held = sign * (probe.extreme - probe.reference * (1 + sign * 0.001)) <= 0;
  if (held && probe.total <= probe.count) {
    return true;
  }
  if (sign * (probe.extreme - probe.reference) > 0) {
    probe.reference = probe.extreme;
  }
  probe.start = null;
  probe.armed = false;
  probe.other = price;
  return false;
}

function shrankAtHigh(barsMap, t) {
  if (t < 29) return false;
  let prior = 0;
  let recent = 0;
  for (let k = t - 29; k <= t; k++) {
    const vol = minuteVolume(barsMap, k);
    if (!Number.isFinite(vol) || vol < 0) return false;
    if (k < t - 14) prior += vol;
    else recent += vol;
  }
  return prior > 0 && recent <= prior * 0.75 + EPS;
}

function dayExtreme(barsMap, end, rev) {
  let extreme = rev ? Infinity : -Infinity;
  for (const [k, b] of barsMap) {
    if (k <= end && b.price > 0 && Number.isFinite(b.price)) {
      extreme = rev ? Math.min(extreme, b.price) : Math.max(extreme, b.price);
    }
  }
  return Number.isFinite(extreme) ? extreme : Number.NaN;
}

function getExitReasonLabel(reason, delay15) {
  if (delay15 && reason === 'ACT15_T2_VWAP_BREAK') {
    return '均价线下方0.2%连续15分钟（D）';
  }
  switch (reason) {
    case 'RETEST_45':
      return '45分钟二冲缩量未破前高';
    case 'TRAILING_DRAWDOWN':
      return '高点满15分钟后回落1.5%';
    case 'SHRINK_BREAKOUT':
      return '缩量新高后连续3分钟回落';
    case 'REV_DEEP_REBOUND':
      return '反T·下跌3.5%后反弹0.4%';
    case 'STOP_LOSS':
      return '硬止损(-2%)';
    case 'ACT15_T2_VWAP_BREAK':
      return 'T2·破均价线';
    case 'ACT15_T1_NO_NEW_HIGH':
      return 'T1·二次冲高缩量未新高';
    case 'ACT15_T3_VOL_STALL':
      return 'T3·午后量能失速';
    case 'NEXT_DAY_FORCE_T1':
      return '次日14:55强平(T+1)';
    case 'REV_STOP_LOSS':
      return '反T防卖飞止损(+2%)';
    case 'REV_RECLAIM_VWAP':
      return '反T·站回均价线';
    case 'REV_T1_NO_NEW_LOW':
      return '反T·二次回踩缩量未新低';
    case 'REV_T3_VOL_RECOVER':
      return '反T·午后量能回暖接回';
    case 'REV_NEXT_DAY_FORCE_T1':
      return '反T次日14:55强买(T+1)';
    default:
      return '做T平仓';
  }
}

function evaluateExitSignal(row, date, bar, barsMap, vwap, ratio, slope, presetParams) {
  const state = (row.tracking ??= {});
  const entry = row.entryPrice;
  const rev = row.side === 'REV';
  const sign = rev ? -1 : 1;
  const t = bar.minuteIndex;
  const price = bar.price;
  const first = date === row.entryDate;
  const clock = row.holdTradingDays * 240 + t;
  const force = t >= 234 && !first;
  const forcedReason = rev ? 'REV_NEXT_DAY_FORCE_T1' : 'NEXT_DAY_FORCE_T1';

  if (!Number.isFinite(price) || price <= 0) {
    row.aboveVwapCount = 0;
    row.belowVwapCount = 0;
    state.retraces = 0;
    return force ? forcedReason : null;
  }

  row.entryDayMaxPrice = Math.max(row.entryDayMaxPrice ?? entry, price);
  row.entryDayMinPrice = Math.min(row.entryDayMinPrice ?? entry, price);

  const seenKey = rev ? 'seenBelowVwap' : 'seenAboveVwap';
  const confirmKey = rev ? 'aboveVwapCount' : 'belowVwapCount';
  if (Number.isFinite(vwap) && vwap > 0) {
    row[seenKey] = Boolean(row[seenKey]) || sign * (price - vwap) >= 0;
    row[confirmKey] =
      sign * (price - vwap * (1 - sign * presetParams.vwapBuf)) < 0 ? row[confirmKey] + 1 : 0;
  } else {
    row[confirmKey] = 0;
  }

  if (sign * (price / entry - 1) <= -presetParams.stopLoss) {
    return rev ? 'REV_STOP_LOSS' : 'STOP_LOSS';
  }

  const grace = first
    ? Boolean(row[seenKey]) && t - (row.entryMinuteIndex ?? 0) >= presetParams.d1Grace
    : t >= presetParams.d2Grace;

  if (row[confirmKey] >= presetParams.vwapConfirm && grace) {
    let required = presetParams.vwapConfirm;
    const gap = state.gapRecovery;
    if (gap && !rev) {
      if (gap.confirmationsRequired == null) {
        gap.confirmationsRequired =
          first &&
          gap.entryVwap !== null &&
          gap.entryVwap > 0 &&
          Number.isFinite(vwap) &&
          (vwap - gap.entryVwap) / gap.entryVwap > EPS
            ? 15
            : presetParams.vwapConfirm;
      }
      required = gap.confirmationsRequired;
    }
    if (row[confirmKey] >= required) {
      return rev ? 'REV_RECLAIM_VWAP' : 'ACT15_T2_VWAP_BREAK';
    }
  }

  if (!Array.isArray(state.probes)) {
    state.probes = makeProbes(rev, (rev ? row.refLow : row.refHigh) ?? entry, entry, presetParams);
  }
  for (const probe of state.probes) {
    if (updateRetest(probe, sign, t, price, Number.isFinite(vwap) ? vwap : price, ratio)) {
      if (rev) return 'REV_T1_NO_NEW_LOW';
      return probe.wait === 45 ? 'RETEST_45' : 'ACT15_T1_NO_NEW_HIGH';
    }
  }

  const isGapRepair = Boolean(state.gapRecovery);
  if (!isGapRepair && t >= 120 && slope !== null && sign * slope <= -0.01) {
    const extreme = dayExtreme(barsMap, 119, rev);
    if (Number.isFinite(extreme) && sign * (price - extreme * (1 - sign * 0.001)) >= 0) {
      return rev ? 'REV_T3_VOL_RECOVER' : 'ACT15_T3_VOL_STALL';
    }
  }

  if (force) return forcedReason;

  const peak = state.peak ?? entry;
  if (rev) {
    state.peak = Math.min(peak, price);
    return state.peak <= entry * 0.965 + EPS && price >= state.peak * 1.004 - EPS
      ? 'REV_DEEP_REBOUND'
      : null;
  }

  if (price > peak + EPS) {
    state.retraces = 0;
    state.shrinkAt =
      first && price >= entry * 1.005 - EPS && shrankAtHigh(barsMap, t) ? t : undefined;
  }
  if (price >= peak) {
    state.peak = price;
    state.peakAt = clock;
  }
  const high = state.peak ?? entry;
  if (
    high >= entry * 1.005 - EPS &&
    clock - (state.peakAt ?? 0) >= 15 &&
    price <= high * 0.985 + EPS
  ) {
    return 'TRAILING_DRAWDOWN';
  }

  if (first && state.shrinkAt !== undefined && t - state.shrinkAt <= 30 && t < 235) {
    state.retraces = price <= high * 0.999 + EPS ? (state.retraces ?? 0) + 1 : 0;
    if (state.retraces >= 3) {
      state.shrinkExit ??= { date, minute: t };
    }
  }
  return null;
}

function gapRecoverySummary(symbol, openPrice, prevClose, bar, barsMap, strategyId, enableGap) {
  const t = bar.minuteIndex;
  if (
    !enableGap ||
    strategyId !== 'fusion-12.28-mutex' ||
    t < 2 ||
    t >= LAST_MINUTE_INDEX ||
    !Number.isFinite(openPrice) ||
    !Number.isFinite(prevClose) ||
    openPrice <= 0 ||
    prevClose <= 0
  ) {
    return null;
  }
  const gap = 1 - openPrice / prevClose;
  if (gap < 0.01 - 1e-12 || gap >= 0.025 - 1e-12) return null;

  let low = openPrice;
  let age = 0;
  for (let k = 0; k <= t; k++) {
    const b = barsMap.get(k);
    if (!b || !Number.isFinite(b.price) || b.price <= 0) return null;
    if (b.price < low) {
      low = b.price;
      age = 0;
    } else {
      age += 1;
    }
    if (age < 2 || b.price >= openPrice) continue;
    const vol = minuteVolume(barsMap, k);
    if (!Number.isFinite(vol) || vol < 0) return null;
    if (vol === 0) continue;
    if (k !== t) return null;
    return (
      '#15470 低开' +
      (gap * 100).toFixed(2) +
      '% · 低于开盘价 ' +
      formatPrice(openPrice, symbol) +
      ' · 连续' +
      age +
      '分钟未创新低'
    );
  }
  return null;
}

function normalEntrySummary(bar, barsMap, ratios, vwap, market, strategyId, rev) {
  const t = bar.minuteIndex;
  const price = bar.price;
  const sign = rev ? -1 : 1;
  const jump = market.mktProjJumpYi5;
  if (t < 14 || t > 209 || jump === null || !Number.isFinite(jump) || sign * jump < 0) {
    return null;
  }
  if (rev ? market.revRl2BullBlocked : market.rl2Blocked) return null;

  const ratio = ratios.get(t);
  const old = ratios.get(t - 5);
  const prevBar = barsMap.get(t - 5);
  if (
    ratio === undefined ||
    old === undefined ||
    !prevBar ||
    !(prevBar.price > 0) ||
    ratio < 1.35 ||
    ratio > 3.5 ||
    ratio - old < 0.25
  ) {
    return null;
  }
  if (
    !(
      vwap > 0 &&
      price > 0 &&
      sign * (price - vwap) > 0 &&
      sign * (price - prevBar.price) > 0 &&
      sign * (price - vwap * (1 + sign * 0.015)) <= 0
    )
  ) {
    return null;
  }

  let minPrior = Infinity;
  for (let k = t - 10; k < t; k++) {
    minPrior = Math.min(minPrior, ratios.get(k) ?? Infinity);
  }
  if (minPrior > 0.95) return null;

  if (strategyId === 'stock_4249') {
    const p1 = barsMap.get(t - 1)?.price ?? Number.NaN;
    const p2 = barsMap.get(t - 2)?.price ?? Number.NaN;
    const p3 = barsMap.get(t - 3)?.price ?? Number.NaN;
    if (!(p1 > 0 && p2 > 0 && p3 > 0) || Math.min(p1, p2, p3) > vwap * 1.002) {
      return null;
    }
  }

  return (
    (rev ? '放量跌破均价线' : '缩转放站上均价线') +
    ' · 量比 ' +
    minPrior.toFixed(2) +
    '→' +
    ratio.toFixed(2) +
    ' · 大盘预测变化 ' +
    jump.toFixed(2) +
    '亿'
  );
}

function isTradable(symbol, prevClose, bar, barsMap, buy) {
  const vol = minuteVolume(barsMap, bar.minuteIndex);
  if (!Number.isFinite(vol) || vol <= 0 || !Number.isFinite(bar.price) || bar.price <= 0) {
    return false;
  }
  const { limitUp, limitDown } = computeLimitPrices(symbol, prevClose);
  if (limitUp === null || limitDown === null) return false;
  return buy ? bar.price < limitUp - 1e-6 : bar.price > limitDown + 1e-6;
}

function createEmptyRow(symbol, name, side, settlementDate = null) {
  return {
    symbol,
    name,
    side,
    status: 'CLOSED',
    availShares: 1,
    frozenShares: 0,
    settlementDate,
    entryDate: null,
    entryMinuteIndex: null,
    entryPrice: null,
    entryDayMaxPrice: null,
    entryDayMinPrice: null,
    holdTradingDays: 0,
    lastEvalDate: null,
    lastEvalMinuteIndex: null,
    refHigh: null,
    refLow: null,
    seenAboveVwap: false,
    belowVwapCount: 0,
    seenBelowVwap: false,
    aboveVwapCount: 0,
    pendingExitReason: null,
    entriesTodayDate: null,
    entriesTodayCount: 0,
    revEntriesTodayCount: 0,
    tracking: {},
  };
}

function openRow(symbol, name, date, minute, price, side, barsMap, presetParams, gapRecovery, vwap) {
  const rev = side === 'REV';
  const prior = barsMap ? barsMap.get(minute - 1) : null;
  const reference = barsMap ? dayExtreme(barsMap, minute, rev) : price;
  const safeRef = Number.isFinite(reference) ? reference : price;
  const priorVwap = prior
    ? computeBarVwap(prior.price, prior.cumTurnoverCny, prior.cumVolumeShares)
    : Number.NaN;
  const seen = !prior || !Number.isFinite(priorVwap) || (rev ? -1 : 1) * (prior.price - priorVwap) >= 0;

  const row = createEmptyRow(symbol, name, side, date);
  row.status = 'OPEN';
  row.availShares = rev ? 0 : 1;
  row.frozenShares = rev ? 0 : 1;
  row.entryDate = date;
  row.entryMinuteIndex = minute;
  row.entryPrice = price;
  row.entryDayMaxPrice = Math.max(price, prior?.price ?? price);
  row.entryDayMinPrice = Math.min(price, prior?.price ?? price);
  row.lastEvalDate = date;
  row.lastEvalMinuteIndex = minute;
  row.refHigh = rev ? null : safeRef;
  row.refLow = rev ? safeRef : null;
  row.seenAboveVwap = !rev && seen;
  row.seenBelowVwap = rev && seen;
  row.entriesTodayDate = date;
  row.entriesTodayCount = rev ? 0 : 1;
  row.revEntriesTodayCount = rev ? 1 : 0;
  row.tracking = {
    peak: price,
    peakAt: minute,
    probes: makeProbes(rev, safeRef, price, presetParams),
  };
  if (gapRecovery && !rev) {
    row.tracking.gapRecovery = {
      entryVwap: Number.isFinite(vwap) && vwap > 0 ? vwap : null,
    };
  }
  return row;
}

function settleRowForNewDay(row, date, presetParams) {
  if (row.settlementDate === date) return false;
  row.availShares += row.frozenShares;
  row.frozenShares = 0;
  row.settlementDate = date;
  if (date !== row.entriesTodayDate) {
    row.entriesTodayDate = date;
    row.entriesTodayCount = 0;
    row.revEntriesTodayCount = 0;
  }
  const state = (row.tracking ??= {});
  delete state.order;
  delete state.shrinkAt;
  delete state.shrinkExit;
  if (row.status !== 'OPEN' || row.entryDate === date) return true;
  row.holdTradingDays += 1;
  row.seenAboveVwap = false;
  row.seenBelowVwap = false;
  row.aboveVwapCount = 0;
  row.belowVwapCount = 0;
  const rev = row.side === 'REV';
  const ref = (rev ? row.entryDayMinPrice : row.entryDayMaxPrice) ?? row.entryPrice;
  state.probes = makeProbes(rev, ref, null, presetParams);
  return true;
}

function entryRestriction(book, side, date) {
  for (const r of book) {
    const dir = r.side === 'FWD' ? '正T' : '反T';
    if (r.status === 'OPEN') return `${dir}持仓中，正反T互斥`;
    if (r.tracking?.order?.date === date) return `${dir}等待模拟开仓`;
  }
  for (const r of book) {
    if (r.availShares < 1 && (!date || !r.settlementDate || r.settlementDate >= date)) {
      return '共享底仓T+1冻结';
    }
    if (
      r.entriesTodayDate === date &&
      (side === 'FWD' ? r.entriesTodayCount : r.revEntriesTodayCount) > 0
    ) {
      return '本方向今日已开仓';
    }
  }
  return null;
}

function stopLossPrice(row, presetParams) {
  if (row.entryPrice === null || !Number.isFinite(row.entryPrice)) return null;
  const mult = row.side === 'REV' ? 1 + presetParams.stopLoss : 1 - presetParams.stopLoss;
  return roundHalfUp(row.entryPrice * mult, isExchangeFundSymbol(row.symbol) ? 3 : 2);
}

function positionKey(symbol, side) {
  return `${symbol.trim().toUpperCase()}:${side}`;
}

function getBucket(ctx) {
  const host = ctx.isReplay ? ctx.state : ctx.store;
  if (!host.fusionPositions || typeof host.fusionPositions !== 'object') {
    host.fusionPositions = {};
  }
  if (!host.fusionDayMarkers || typeof host.fusionDayMarkers !== 'object') {
    host.fusionDayMarkers = { date: null, bySymbol: {} };
  }
  if (!host.fusionManualApplied || typeof host.fusionManualApplied !== 'object') {
    host.fusionManualApplied = {};
  }
  return host;
}

function enqueuePersist(ctx, forceWrite = false) {
  if (ctx.isReplay || !ctx.dataDir) return Promise.resolve();
  const store = ctx.store;
  if (forceWrite) {
    store.fusionDirty = true;
  }
  const prevChain = store.fusionPersistChain ?? Promise.resolve();
  const nextChain = prevChain
    .catch(() => {})
    .then(async () => {
      if (!store.fusionDirty) return;
      store.fusionDirty = false;
      const positions = store.fusionPositions ?? {};
      const filePath = path.join(ctx.dataDir, POSITIONS_FILENAME);
      const seq = (Number(store.fusionTmpSeq) || 0) + 1;
      store.fusionTmpSeq = seq;
      const tmpPath = `${filePath}.${process.pid}.${seq}.tmp`;
      const payload = JSON.stringify(
        {
          version: 1,
          updatedAt: Date.now(),
          positions,
          manualApplied: store.fusionManualApplied ?? {},
        },
        null,
        2
      );
      try {
        await fs.mkdir(ctx.dataDir, { recursive: true });
        await fs.writeFile(tmpPath, payload, 'utf8');
        await fs.rename(tmpPath, filePath);
      } catch (err) {
        store.fusionDirty = true;
        try {
          await fs.unlink(tmpPath);
        } catch {
          // 清理临时文件失败忽略
        }
        ctx.log.warn(`保存跨日持仓失败：${err instanceof Error ? err.message : String(err)}`);
      }
    });
  store.fusionPersistChain = nextChain;
  return nextChain;
}

function scheduleLivePersist(ctx) {
  if (ctx.isReplay) return;
  void enqueuePersist(ctx, true);
}

async function flushLivePersist(ctx) {
  if (ctx.isReplay) return;
  await enqueuePersist(ctx, false);
}

function sanitizeLoadedPositionRow(key, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const sepIdx = key.lastIndexOf(':');
  if (sepIdx <= 0) return null;
  const keySymbol = key.slice(0, sepIdx).trim().toUpperCase();
  const keySide = key.slice(sepIdx + 1);
  if (!keySymbol || (keySide !== 'FWD' && keySide !== 'REV')) return null;

  const side = raw.side === 'FWD' || raw.side === 'REV' ? raw.side : keySide;
  if (side !== keySide) return null;
  const status = raw.status === 'OPEN' || raw.status === 'CLOSED' ? raw.status : null;
  if (!status) return null;
  const symbol =
    typeof raw.symbol === 'string' && raw.symbol.trim()
      ? raw.symbol.trim().toUpperCase()
      : keySymbol;
  if (symbol !== keySymbol) return null;

  const toFiniteNonNeg = (val, fallback) =>
    typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : fallback;
  const toNullablePos = (val) =>
    typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : null;
  const toNullableStr = (val) =>
    typeof val === 'string' && val.trim() ? val.trim() : null;
  const toNullableMinute = (val) =>
    typeof val === 'number' && Number.isInteger(val) && val >= 0 && val < 240 ? val : null;

  const entryPrice = toNullablePos(raw.entryPrice);
  const entryDate = toNullableStr(raw.entryDate);
  const entryMinuteIndex = toNullableMinute(raw.entryMinuteIndex);
  if (status === 'OPEN' && (entryPrice === null || entryDate === null || entryMinuteIndex === null)) {
    return null;
  }

  const base = createEmptyRow(
    symbol,
    typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : symbol,
    side,
    toNullableStr(raw.settlementDate)
  );
  return {
    ...base,
    status,
    availShares: toFiniteNonNeg(raw.availShares, base.availShares),
    frozenShares: toFiniteNonNeg(raw.frozenShares, base.frozenShares),
    entryDate: status === 'OPEN' ? entryDate : null,
    entryMinuteIndex: status === 'OPEN' ? entryMinuteIndex : null,
    entryPrice: status === 'OPEN' ? entryPrice : null,
    entryDayMaxPrice: status === 'OPEN' ? (toNullablePos(raw.entryDayMaxPrice) ?? entryPrice) : null,
    entryDayMinPrice: status === 'OPEN' ? (toNullablePos(raw.entryDayMinPrice) ?? entryPrice) : null,
    holdTradingDays: Math.floor(toFiniteNonNeg(raw.holdTradingDays, 0)),
    lastEvalDate: toNullableStr(raw.lastEvalDate),
    lastEvalMinuteIndex: toNullableMinute(raw.lastEvalMinuteIndex),
    refHigh: toNullablePos(raw.refHigh),
    refLow: toNullablePos(raw.refLow),
    seenAboveVwap: raw.seenAboveVwap === true,
    belowVwapCount: Math.floor(toFiniteNonNeg(raw.belowVwapCount, 0)),
    seenBelowVwap: raw.seenBelowVwap === true,
    aboveVwapCount: Math.floor(toFiniteNonNeg(raw.aboveVwapCount, 0)),
    pendingExitReason: toNullableStr(raw.pendingExitReason),
    entriesTodayDate: toNullableStr(raw.entriesTodayDate),
    entriesTodayCount: Math.floor(toFiniteNonNeg(raw.entriesTodayCount, 0)),
    revEntriesTodayCount: Math.floor(toFiniteNonNeg(raw.revEntriesTodayCount, 0)),
    tracking:
      raw.tracking && typeof raw.tracking === 'object' && !Array.isArray(raw.tracking)
        ? raw.tracking
        : {},
  };
}

async function loadPositionsFile(ctx) {
  if (ctx.isReplay || !ctx.dataDir) return;
  const filePath = path.join(ctx.dataDir, POSITIONS_FILENAME);
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (parsed.positions && typeof parsed.positions === 'object' && !Array.isArray(parsed.positions)) {
        const sanitized = {};
        let droppedCount = 0;
        for (const [k, v] of Object.entries(parsed.positions)) {
          const clean = sanitizeLoadedPositionRow(k, v);
          if (clean) {
            sanitized[positionKey(clean.symbol, clean.side)] = clean;
          } else {
            droppedCount += 1;
          }
        }
        ctx.store.fusionPositions = sanitized;
        if (droppedCount > 0) {
          ctx.log.warn(`已忽略 ${droppedCount} 条结构损坏的本地持仓记录`);
        }
        ctx.log.info(`已加载本地跨日做T持仓记录（${Object.keys(sanitized).length} 项）`);
      }
      if (
        parsed.manualApplied &&
        typeof parsed.manualApplied === 'object' &&
        !Array.isArray(parsed.manualApplied)
      ) {
        const applied = {};
        for (const [sym, sig] of Object.entries(parsed.manualApplied)) {
          if (typeof sym === 'string' && sym.trim() && typeof sig === 'string') {
            applied[sym.trim().toUpperCase()] = sig;
          }
        }
        ctx.store.fusionManualApplied = applied;
      }
    }
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'ENOENT') return;
    ctx.log.warn(`读取跨日持仓失败，将从空仓启动：${err instanceof Error ? err.message : String(err)}`);
  }
}

function applyManualOverride(
  bucket,
  symbol,
  name,
  symCfg,
  date,
  prevDate,
  latestClosedMinute,
  presetParams
) {
  if (!date) return false;
  const action = typeof symCfg?.manualAction === 'string' ? symCfg.manualAction : 'auto';
  const manualPrice =
    typeof symCfg?.manualEntryPrice === 'number' &&
    Number.isFinite(symCfg.manualEntryPrice) &&
    symCfg.manualEntryPrice > 0
      ? symCfg.manualEntryPrice
      : null;
  const isOvernight = symCfg?.manualIsOvernight === true;
  // 使用不含日期的指纹并持久化至 positions.json：重启或次日开盘绝不重复注入旧手工指令制造幽灵持仓；
  // 用户修改参数、切回 auto 或移除该标的 perSymbol 项时重置持久化指纹
  const sig = `${action}|${manualPrice ?? ''}|${isOvernight}`;
  const prevSig = bucket.fusionManualApplied[symbol];
  if (prevSig === sig) return false;
  bucket.fusionManualApplied[symbol] = sig;
  if (action === 'auto') {
    return prevSig !== undefined;
  }

  const positions = bucket.fusionPositions;
  if (action === 'force_clear') {
    for (const side of ['FWD', 'REV']) {
      const key = positionKey(symbol, side);
      const old = positions[key];
      if (!old) continue;
      const cleared = createEmptyRow(symbol, name, side, date);
      cleared.entriesTodayDate = old.entriesTodayDate;
      cleared.entriesTodayCount = old.entriesTodayCount;
      cleared.revEntriesTodayCount = old.revEntriesTodayCount;
      cleared.lastEvalDate = old.lastEvalDate;
      cleared.lastEvalMinuteIndex = old.lastEvalMinuteIndex;
      if (old.status === 'OPEN') {
        const frozen = side === 'REV' || old.entryDate === date;
        cleared.availShares = frozen ? 0 : 1;
        cleared.frozenShares = frozen ? 1 : 0;
      } else {
        cleared.availShares = old.availShares;
        cleared.frozenShares = old.frozenShares;
      }
      positions[key] = cleared;
    }
    return true;
  }

  if ((action === 'override_fwd' || action === 'override_rev') && manualPrice !== null) {
    const side = action === 'override_rev' ? 'REV' : 'FWD';
    if (side === 'REV' && !isExchangeFundSymbol(symbol)) return false;
    const key = positionKey(symbol, side);
    const otherSide = side === 'FWD' ? 'REV' : 'FWD';
    const otherKey = positionKey(symbol, otherSide);
    const existing = positions[key];
    if (existing && existing.status === 'OPEN') {
      existing.entryPrice = manualPrice;
      return true;
    }
    // 维护单标的互斥不变量：手动登记一侧时清理对向未完结持仓与在途挂单
    const otherRow = positions[otherKey];
    if (otherRow) {
      if (otherRow.status === 'OPEN') {
        const clearedOther = createEmptyRow(symbol, name, otherSide, date);
        clearedOther.entriesTodayDate = otherRow.entriesTodayDate;
        clearedOther.entriesTodayCount = otherRow.entriesTodayCount;
        clearedOther.revEntriesTodayCount = otherRow.revEntriesTodayCount;
        clearedOther.lastEvalDate = date;
        clearedOther.lastEvalMinuteIndex = latestClosedMinute;
        positions[otherKey] = clearedOther;
      } else if (otherRow.tracking?.order) {
        delete otherRow.tracking.order;
      }
    }

    const entryDate = isOvernight ? (prevDate ?? '1970-01-01') : date;
    const entryMin = isOvernight ? 0 : Math.max(0, latestClosedMinute);
    const seeded = openRow(
      symbol,
      name,
      entryDate,
      entryMin,
      manualPrice,
      side,
      null,
      presetParams,
      false,
      null
    );
    if (isOvernight) {
      seeded.holdTradingDays = 1;
      seeded.settlementDate = date;
      // 隔夜 FWD 已解冻：1 份底仓 + 1 份昨买 = 2 份可用（平仓后剩 1 份可继续做 T）；
      // 隔夜 REV 昨已卖底仓：0 份可用、0 份冻结（今日买回后进入 0 可用 / 1 冻结的 T+1 冻结）
      seeded.availShares = side === 'FWD' ? 2 : 0;
      seeded.frozenShares = 0;
      seeded.entriesTodayDate = date;
      seeded.entriesTodayCount = 0;
      seeded.revEntriesTodayCount = 0;
      seeded.lastEvalDate = entryDate;
      seeded.lastEvalMinuteIndex = LAST_MINUTE_INDEX;
    } else {
      // 盘中手工登记从当前已闭合分钟开始向前观察，绝不倒放登记前的历史分钟
      seeded.lastEvalDate = date;
      seeded.lastEvalMinuteIndex = latestClosedMinute;
    }
    positions[key] = seeded;
    return true;
  }
  return false;
}

function resolveMaxClosedMinuteIndex(ctx) {
  if (ctx.isReplay) {
    return ctx.minuteIndex !== null ? ctx.minuteIndex : -1;
  }
  if (ctx.phase === 'POST_MARKET') return LAST_MINUTE_INDEX;
  if (ctx.phase === 'LUNCH_BREAK') return 119;
  if (ctx.minuteIndex === null) return -1;
  return ctx.elapsedSeconds >= 60 ? ctx.minuteIndex : ctx.minuteIndex - 1;
}

/** @type {import('../../docs/plugin-sdk/volpulse-plugin').VolpulsePluginV1} */
export default {
  apiVersion: 1,
  id: 'community.etf-fusion-t-trade',
  name: 'ETF/个股做T (fusion-12.28互斥)',
  version: '1.0.0',
  author: 'ashare-volpulse',
  description:
    '精确对齐 fusion-12.28 互斥做T（ETF 正T #4249 + 反T #258665 + 低开修复 #15470 + 个股 #4249）与 same_freq 预设，消费大盘 5 日/10 日多日基线。',
  scope: ['market_total', 'indices', 'watchlist'],
  supportsReplay: true,
  subscribeAlerts: 'none',
  scheduleIntervalSec: 15,

  configSchema: {
    global: [
      {
        key: 'preset',
        label: '策略预设',
        description: 'fusion-12.28 互斥版（默认）或 same_freq 低回撤预设',
        type: 'select',
        default: 'high_avg_ref',
        options: [
          { value: 'high_avg_ref', label: 'fusion-12.28 互斥版（默认）' },
          { value: 'same_freq', label: 'same_freq 低回撤版（45m/0.1%缓冲）' },
        ],
      },
      {
        key: 'etfReverseEnabled',
        label: '启用 ETF 反 T 卖开（#258665）',
        description: '与正 T 共享一份可卖底仓；关闭后仍会继续跟踪已有反 T 买回',
        type: 'boolean',
        default: true,
      },
      {
        key: 'enableGapRecovery',
        label: '启用 ETF 低开修复正 T（#15470）',
        description: '开盘低开 [1%, 2.5%) 企稳买入，与普通正 T 共用当日名额，含 D 动态确认',
        type: 'boolean',
        default: true,
      },
      {
        key: 'enableStocks',
        label: '同时监控自选个股正 T（#4249）',
        description: '沪深个股仅做正 T（额外校验前 3 根贴近均价线），不开反 T',
        type: 'boolean',
        default: true,
      },
      {
        key: 'showVwapLine',
        label: '分时图叠加分时均价线（VWAP）',
        type: 'boolean',
        default: true,
      },
    ],
    perSymbol: [
      {
        key: 'enabled',
        label: '启用此标的做T',
        type: 'boolean',
        default: true,
      },
      {
        key: 'manualAction',
        label: '手动持仓干预',
        description: '纠价、在单日复盘注入隔夜仓或手动标记已平仓（按 T+1 冻结）',
        type: 'select',
        default: 'auto',
        options: [
          { value: 'auto', label: '自动模拟跟踪（默认）' },
          { value: 'override_fwd', label: '登记/改价：正 T 持仓' },
          { value: 'override_rev', label: '登记/改价：反 T 持仓（仅 ETF）' },
          { value: 'force_clear', label: '手动确认已平仓（T+1）' },
        ],
      },
      {
        key: 'manualEntryPrice',
        label: '手动成交价（可选）',
        type: 'number',
        default: null,
        min: 0.001,
        max: 100000,
        step: 0.001,
        nullable: true,
      },
      {
        key: 'manualIsOvernight',
        label: '手动登记为隔夜持仓',
        description: '用于单日复盘测试次日解冻与 14:55 强平规则',
        type: 'boolean',
        default: false,
      },
    ],
  },

  async onInit(ctx) {
    if (!ctx.isReplay) {
      await loadPositionsFile(ctx);
    }
  },

  async onDayStart(ctx) {
    if (!ctx.isReplay) {
      await flushLivePersist(ctx);
    }
  },

  async onSchedule(ctx) {
    if (!ctx.isReplay) {
      await flushLivePersist(ctx);
    }
  },

  async onDispose(ctx) {
    if (!ctx.isReplay) {
      await flushLivePersist(ctx);
    }
  },

  evaluate(ctx) {
    const date = ctx.tradeDate;
    if (!date) return;

    const globalCfg = ctx.config.global;
    const presetParams = getPresetParams(String(globalCfg.preset || 'high_avg_ref'));
    const etfReverseEnabled = globalCfg.etfReverseEnabled !== false;
    const enableGapRecovery = globalCfg.enableGapRecovery !== false;
    const enableStocks = globalCfg.enableStocks !== false;
    const showVwapLine = globalCfg.showVwapLine !== false;

    const bucket = getBucket(ctx);
    if (bucket.fusionDayMarkers.date !== date) {
      bucket.fusionDayMarkers = { date, bySymbol: {} };
    }
    const positions = bucket.fusionPositions;

    const maxClosedMinute = resolveMaxClosedMinuteIndex(ctx);
    const activePhase =
      ctx.phase === 'MORNING_SESSION' ||
      ctx.phase === 'LUNCH_BREAK' ||
      ctx.phase === 'AFTERNOON_SESSION' ||
      ctx.phase === 'POST_MARKET';

    const signals = [];
    const overlays = {};
    const badges = {};
    let stateMutated = false;
    let warnedStyleIndices = Boolean(bucket.warnedStyleIndicesDate === date);

    const marketCache = new Map();
    const getMarketAt = (k) => {
      if (!marketCache.has(k)) {
        marketCache.set(
          k,
          computeMarketContextAt(ctx.marketTotal, ctx.indices, k, maxClosedMinute)
        );
      }
      return marketCache.get(k);
    };

    for (const asset of ctx.watchlist) {
      const symbol = asset.symbol.trim().toUpperCase();
      const symCfg = ctx.config.perSymbol[symbol];
      if (symCfg && symCfg.enabled === false) continue;

      const strategyId = resolveStrategyId(symbol);
      if (!strategyId) continue;
      if (strategyId === 'stock_4249' && !enableStocks) continue;

      const closedBars = asset.todaySeries.filter(
        (b) => b.minuteIndex >= 0 && b.minuteIndex <= maxClosedMinute
      );
      const latest = closedBars.length > 0 ? closedBars[closedBars.length - 1] : null;
      const latestClosedMinute = latest ? latest.minuteIndex : -1;

      if (
        applyManualOverride(
          bucket,
          symbol,
          asset.name,
          symCfg,
          date,
          ctx.prevTradeDate,
          latestClosedMinute,
          presetParams
        )
      ) {
        stateMutated = true;
      }

      const barsMap = new Map(closedBars.map((b) => [b.minuteIndex, b]));
      const ratios = computeRoll5Series(closedBars, 5);

      const dual =
        strategyId === 'fusion-12.28-mutex' || Boolean(positions[positionKey(symbol, 'REV')]);
      const sides = dual ? ['FWD', 'REV'] : ['FWD'];
      const book = sides.map((side) => {
        const key = positionKey(symbol, side);
        const row = positions[key] ?? createEmptyRow(symbol, asset.name, side, date);
        row.name = asset.name;
        row.side = side;
        return row;
      });

      const prevClose =
        asset.quote && Number.isFinite(asset.quote.prevClose) && asset.quote.prevClose > 0
          ? asset.quote.prevClose
          : (asset.prevSeries.find((b) => b.minuteIndex === LAST_MINUTE_INDEX)?.price ?? null);
      const openPrice =
        asset.quote && Number.isFinite(asset.quote.open) && asset.quote.open > 0
          ? asset.quote.open
          : null;

      // 已 OPEN 持仓的止损/止盈/次日 14:55 强平绝不因无关的 asset.degraded（如昨日分时缺 1 根）被冻结；
      // 仅对新开仓施加 !asset.degraded 门禁
      const hasOpenPosition = book.some((r) => r.status === 'OPEN');
      const canOpenNewEntry = !asset.degraded;
      const canEvaluate =
        activePhase &&
        !ctx.stale &&
        (!asset.degraded || hasOpenPosition) &&
        latest !== null &&
        (ctx.phase !== 'LUNCH_BREAK' || latest.minuteIndex === 119) &&
        (ctx.phase !== 'POST_MARKET' || latest.minuteIndex === LAST_MINUTE_INDEX);

      const dayMarkers = (bucket.fusionDayMarkers.bySymbol[symbol] ??= []);

      if (
        canEvaluate &&
        latest.minuteIndex >= 0 &&
        latest.minuteIndex < 240 &&
        book.every((r) => !r.lastEvalDate || r.lastEvalDate <= date)
      ) {
        const lastMin = (r) => (r.lastEvalDate === date ? (r.lastEvalMinuteIndex ?? -1) : -1);
        for (const row of book) {
          if (settleRowForNewDay(row, date, presetParams)) {
            if (positions[positionKey(symbol, row.side)] || row.status === 'OPEN') {
              stateMutated = true;
            }
          }
        }

        const from = Math.min(
          ...book.map((r) =>
            r.status === 'OPEN' || r.tracking?.order ? lastMin(r) + 1 : latest.minuteIndex
          )
        );

        for (let k = Math.max(0, from); k <= latest.minuteIndex; k++) {
          const bar = barsMap.get(k);
          if (!bar) continue;
          const isCurrent = k === latest.minuteIndex;
          const market = getMarketAt(k);
          if (market.missingStyleIndices && !warnedStyleIndices) {
            warnedStyleIndices = true;
            bucket.warnedStyleIndicesDate = date;
            ctx.log.warn(
              '未开启「上证50 (000016.SH)」或「中证1000 (000852.SH)」扩展指数，已降级跳过大小盘差 RL2 拦截；可在设置→行情与监控中开启。'
            );
          }
          const barVwap = computeBarVwap(bar.price, bar.cumTurnoverCny, bar.cumVolumeShares);
          const due = book.filter((row) => k > lastMin(row));

          for (const row of due) {
            const side = row.side;
            const rev = side === 'REV';
            const state = (row.tracking ??= {});
            const sideEnabled = !rev || etfReverseEnabled;

            // 1. 尝试执行上一分钟挂出的模拟开仓委托
            if (state.order) {
              const order = state.order;
              delete state.order;
              if (
                canOpenNewEntry &&
                sideEnabled &&
                order.date === date &&
                k === order.minute + 1 &&
                !entryRestriction(book, side, date) &&
                isTradable(symbol, prevClose, bar, barsMap, !rev)
              ) {
                const opened = openRow(
                  symbol,
                  asset.name,
                  date,
                  k,
                  bar.price,
                  side,
                  barsMap,
                  presetParams,
                  Boolean(order.gapRecovery),
                  barVwap
                );
                Object.assign(row, opened);
                const isBuy = !rev;
                const tag = order.gapRecovery
                  ? '低开修复买'
                  : rev
                    ? '反T卖开'
                    : '正T买入';
                const markerLabel = order.gapRecovery ? 'B·修复' : isBuy ? 'B' : 'S';
                const markerColor = isBuy ? '#f85149' : '#3fb950';
                const markerShape = isBuy ? 'triangleUp' : 'triangleDown';
                const msg = `${tag} · 模拟成交 ${formatPrice(bar.price, symbol)} · ${order.summary}`;

                dayMarkers.push({
                  id: `fill:${side}:OPEN:${date}:${k}`,
                  minuteIndex: k,
                  axis: 'price',
                  value: bar.price,
                  label: markerLabel,
                  detail: msg,
                  shape: markerShape,
                  color: markerColor,
                });
                // 图表标点统一由精确闭合分钟 k 的 overlays.markers 承担，signals 省略 chartMarker 杜绝实盘 +1m 双标错位与复盘重复绘制
                signals.push({
                  symbol,
                  signalKey: `${side}:OPEN:${date}:${k}`,
                  tone: isBuy ? 'up' : 'down',
                  tag,
                  message: msg,
                  oncePerDay: true,
                });
                stateMutated = true;
                row.lastEvalDate = date;
                row.lastEvalMinuteIndex = k;
                continue;
              }
            }

            // 2. 已持仓：先尝试执行已挂出的退出委托，否则检查退出条件
            if (row.status === 'OPEN') {
              if (state.shrinkExit && (k > 235 || state.shrinkExit.date !== date)) {
                delete state.shrinkExit;
              }
              const pendingReason = state.shrinkExit ? 'SHRINK_BREAKOUT' : row.pendingExitReason;
              if (
                pendingReason &&
                (rev || row.availShares >= 1) &&
                isTradable(symbol, prevClose, bar, barsMap, rev)
              ) {
                const delay15 =
                  state.gapRecovery?.confirmationsRequired === 15 &&
                  pendingReason === 'ACT15_T2_VWAP_BREAK';
                const isGap = Boolean(state.gapRecovery);
                const reasonLabel = getExitReasonLabel(pendingReason, delay15);
                const isBuy = rev;
                const tag = isGap ? '低开修复卖' : rev ? '反T买回' : '正T卖出';
                const markerLabel = isGap ? 'S·修复' : isBuy ? 'B' : 'S';
                const markerColor = isBuy ? '#f85149' : '#3fb950';
                const markerShape = isBuy ? 'triangleUp' : 'triangleDown';
                const grossRetPct =
                  row.entryPrice && row.entryPrice > 0
                    ? ((rev ? -1 : 1) * (bar.price / row.entryPrice - 1) * 100).toFixed(2)
                    : null;
                const msg = `${tag} · 模拟成交 ${formatPrice(bar.price, symbol)}${grossRetPct !== null ? ` (${Number(grossRetPct) >= 0 ? '+' : ''}${grossRetPct}%)` : ''} · ${reasonLabel}`;

                dayMarkers.push({
                  id: `fill:${side}:CLOSE:${date}:${k}`,
                  minuteIndex: k,
                  axis: 'price',
                  value: bar.price,
                  label: markerLabel,
                  detail: msg,
                  shape: markerShape,
                  color: markerColor,
                });
                signals.push({
                  symbol,
                  signalKey: `${side}:CLOSE:${row.entryDate}:${row.entryMinuteIndex}:${k}`,
                  tone: isBuy ? 'up' : 'down',
                  tag,
                  message: msg,
                  oncePerDay: true,
                });

                row.availShares -= rev ? 0 : 1;
                row.frozenShares += rev ? 1 : 0;
                row.status = 'CLOSED';
                row.entryPrice = null;
                row.entryMinuteIndex = null;
                row.entryDate = null;
                row.pendingExitReason = null;
                row.holdTradingDays = 0;
                row.tracking = {};
                stateMutated = true;
              } else {
                if (!row.pendingExitReason) {
                  row.pendingExitReason = evaluateExitSignal(
                    row,
                    date,
                    bar,
                    barsMap,
                    barVwap,
                    ratios.get(k) ?? null,
                    market.mktCumSlope5d,
                    presetParams
                  );
                  if (row.pendingExitReason) {
                    state.exit = { date, minute: k };
                    stateMutated = true;
                  }
                }
                if (k >= 235) delete state.shrinkExit;
                row.lastEvalDate = date;
                row.lastEvalMinuteIndex = k;
                // OPEN 持仓每分钟都会推进高低点、VWAP 计数、D-15 锁与二冲探针，须标脏落盘防重启丢失
                stateMutated = true;
                continue;
              }
            }

            row.lastEvalDate = date;
            row.lastEvalMinuteIndex = k;
          }

          // 3. 仅在当前最新闭合分钟且非降级态检查新开仓信号（不排队、断线不追开）
          if (isCurrent && canOpenNewEntry) {
            for (const row of due) {
              const rev = row.side === 'REV';
              if ((rev && (!etfReverseEnabled || strategyId === 'stock_4249')) || entryRestriction(book, row.side, date)) {
                continue;
              }
              const gap = gapRecoverySummary(
                symbol,
                openPrice,
                prevClose,
                bar,
                barsMap,
                strategyId,
                enableGapRecovery
              );
              // 低开修复优先于同分钟普通正 T 与反 T
              if (rev && gap) continue;
              const summary =
                (!rev ? gap : null) ??
                normalEntrySummary(bar, barsMap, ratios, barVwap, market, strategyId, rev);
              if (!summary) continue;

              (row.tracking ??= {}).order = {
                date,
                minute: k,
                summary,
                gapRecovery: !rev && Boolean(gap) ? true : undefined,
              };
              stateMutated = true;
            }
          }
        }

        for (const row of book) {
          const key = positionKey(symbol, row.side);
          if (positions[key] || row.status === 'OPEN' || row.tracking?.order || row.availShares < 1 || row.entriesTodayCount > 0 || row.revEntriesTodayCount > 0) {
            positions[key] = row;
          }
        }
      }

      // 构建图表叠加层（VWAP + 成本/止损参考线 + 当日成交 B/S 标注）
      const lines = [];
      if (showVwapLine) {
        const vwapSeries = ctx.helpers.calcVwapSeries(asset);
        lines.push({
          id: 'vwap',
          name: '分时均价',
          axis: 'price',
          color: '#f59e0b',
          width: 1.3,
          style: 'solid',
          data: vwapSeries,
        });
      }

      const activeRow =
        book.find((r) => r.status === 'OPEN') ??
        book.find((r) => r.tracking?.order?.date === date) ??
        null;

      const priceLines = [];
      if (activeRow && activeRow.status === 'OPEN' && activeRow.entryPrice) {
        priceLines.push({
          id: 'entry',
          label: `${activeRow.side === 'REV' ? '反T卖开' : '正T成本'} ${formatPrice(activeRow.entryPrice, symbol)}`,
          value: activeRow.entryPrice,
          axis: 'price',
          color: '#58a6ff',
          style: 'dashed',
        });
        const stop = stopLossPrice(activeRow, presetParams);
        if (stop !== null) {
          priceLines.push({
            id: 'stop',
            label: `硬止损 ${formatPrice(stop, symbol)}`,
            value: stop,
            axis: 'price',
            color: activeRow.side === 'REV' ? '#f85149' : '#3fb950',
            style: 'dotted',
          });
        }
      }

      overlays[symbol] = {
        lines,
        priceLines,
        markers: dayMarkers.slice(-40),
      };

      // 构建 HUD 轻量胶囊（最多 2 个）
      const symBadges = [];
      const curPrice = asset.quote?.price ?? latest?.price ?? null;
      const frozen = book.some(
        (r) =>
          r.status === 'CLOSED' &&
          r.availShares < 1 &&
          (!r.settlementDate || r.settlementDate >= date)
      );

      if (activeRow && activeRow.status === 'OPEN' && activeRow.entryPrice) {
        const retPct =
          curPrice && curPrice > 0
            ? (activeRow.side === 'REV' ? -1 : 1) * (curPrice / activeRow.entryPrice - 1) * 100
            : null;
        const prefix = activeRow.tracking?.gapRecovery
          ? '修复持'
          : activeRow.side === 'REV'
            ? '反T中'
            : '正T中';
        symBadges.push({
          text:
            retPct !== null
              ? `${prefix}${retPct >= 0 ? '+' : ''}${retPct.toFixed(1)}%`
              : prefix,
          tone: retPct !== null ? (retPct >= 0 ? 'up' : 'down') : 'accent',
          tooltip: `${activeRow.side === 'REV' ? '反T卖开' : activeRow.tracking?.gapRecovery ? '低开修复正T' : '正T买入'}价 ${formatPrice(activeRow.entryPrice, symbol)}，止损 ${formatPrice(stopLossPrice(activeRow, presetParams), symbol)}`,
        });
      } else if (activeRow && activeRow.tracking?.order?.date === date) {
        symBadges.push({
          text: activeRow.tracking.order.gapRecovery
            ? '待修复买'
            : activeRow.side === 'REV'
              ? '待反T卖'
              : '待正T买',
          tone: 'warn',
          tooltip: `已出信号，下一分钟模拟成交：${activeRow.tracking.order.summary}`,
        });
      } else if (frozen) {
        symBadges.push({
          text: 'T+1冻结',
          tone: 'neutral',
          tooltip: '共享底仓当日已用并冻结，下一交易日自动解冻',
        });
      } else {
        const latestMarket = latest ? getMarketAt(latest.minuteIndex) : null;
        const srcTag =
          latestMarket?.source === '10d_profile'
            ? '10D'
            : latestMarket?.source === 'prev_day_fallback'
              ? '1D'
              : '--';
        symBadges.push({
          text: `做T·${srcTag}`,
          tone: latestMarket?.missingStyleIndices ? 'warn' : 'neutral',
          tooltip:
            `fusion-12.28(${presetParams.preset}) 监控中 · 预测源:${srcTag}` +
            (ctx.marketTotal.baseline5d ? ` · 5日基线:${ctx.marketTotal.baseline5d.sampleDays}日` : ' · 缺5日基线') +
            (latestMarket?.missingStyleIndices ? ' · 未开启上证50/中证1000(跳过RL2)' : ''),
        });
      }

      badges[symbol] = symBadges.slice(0, 2);
    }

    if (stateMutated && !ctx.isReplay) {
      scheduleLivePersist(ctx);
    }

    return { signals, overlays, badges };
  },
};
