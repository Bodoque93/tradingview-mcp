/**
 * Unit tests for core/data.js — pure unit (mocked CDP eval), no
 * TradingView Desktop required.
 *
 * Run: node --test tests/data.test.js
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  getOhlcv, getIndicator, getStrategyResults, getTrades, getEquity,
  getQuote, getDepth, getStudyValues, getPineLines, getPineLabels,
  getPineTables, getPineBoxes,
} from '../src/core/data.js';

// Generic mock: routes evaluate() calls to a canned response based on the
// first matching substring/predicate, and records every call for inspection.
function makeEvaluate(handlers) {
  const calls = [];
  const evaluate = async (expr) => {
    calls.push(expr);
    for (const [match, value] of handlers) {
      const hit = typeof match === 'function' ? match(expr) : expr.includes(match);
      if (hit) return typeof value === 'function' ? value(expr) : value;
    }
    return undefined;
  };
  evaluate.calls = calls;
  return evaluate;
}

describe('getOhlcv()', () => {
  it('summary:true computes stats from the returned bars', async () => {
    const bars = [
      { time: 1, open: 10, high: 12, low: 9, close: 11, volume: 100 },
      { time: 2, open: 11, high: 15, low: 10, close: 14, volume: 200 },
    ];
    const evaluate = makeEvaluate([['bars.lastIndex', { bars, total_bars: 2, source: 'direct_bars' }]]);
    const res = await getOhlcv({ summary: true, _deps: { evaluate } });
    assert.equal(res.success, true);
    assert.equal(res.bar_count, 2);
    assert.equal(res.open, 10);
    assert.equal(res.close, 14);
    assert.equal(res.high, 15);
    assert.equal(res.low, 9);
    assert.equal(res.range, 6);
    assert.equal(res.change, 4);
    assert.equal(res.avg_volume, 150);
    assert.deepEqual(res.last_5_bars, bars);
  });

  it('summary:false returns all bars with source/total passthrough', async () => {
    const bars = [{ time: 1, open: 1, high: 1, low: 1, close: 1, volume: 1 }];
    const evaluate = makeEvaluate([['bars.lastIndex', { bars, total_bars: 500, source: 'direct_bars' }]]);
    const res = await getOhlcv({ _deps: { evaluate } });
    assert.equal(res.bar_count, 1);
    assert.equal(res.total_available, 500);
    assert.deepEqual(res.bars, bars);
  });

  it('throws when the chart returns no bars', async () => {
    const evaluate = makeEvaluate([['bars.lastIndex', null]]);
    await assert.rejects(() => getOhlcv({ _deps: { evaluate } }), /Could not extract OHLCV/);
  });

  it('clamps count to the 500-bar cap before embedding it in the eval expression', async () => {
    const evaluate = makeEvaluate([['bars.lastIndex', { bars: [{ time: 1, open: 1, high: 1, low: 1, close: 1, volume: 0 }], total_bars: 1, source: 'direct_bars' }]]);
    await getOhlcv({ count: 99999, _deps: { evaluate } });
    assert.ok(evaluate.calls[0].includes('end - 500 + 1'));
  });
});

describe('getIndicator()', () => {
  it('throws the study-not-found error surfaced by the page', async () => {
    const evaluate = makeEvaluate([['getStudyById', { error: 'Study not found: xyz' }]]);
    await assert.rejects(() => getIndicator({ entity_id: 'xyz', _deps: { evaluate } }), /Study not found: xyz/);
  });

  it('filters oversized text inputs out of the response', async () => {
    const inputs = [
      { id: 'length', value: 14 },
      { id: 'text', value: 'x'.repeat(201) },
      { id: 'other', value: 'y'.repeat(501) },
      { id: 'short', value: 'fine' },
    ];
    const evaluate = makeEvaluate([['getStudyById', { visible: true, inputs }]]);
    const res = await getIndicator({ entity_id: 'abc', _deps: { evaluate } });
    assert.equal(res.success, true);
    assert.deepEqual(res.inputs.map(i => i.id), ['length', 'short']);
  });
});

describe('getStrategyResults() / getTrades() / getEquity() — strategy tester', () => {
  // unhideStrategies() (setup) and the readiness poll share FIND_STRATEGY_JS
  // text, so match on the actual invocation, not the function definitions.
  function strategyDeps({ unhidden = [], pollResult = 'ready', payload }) {
    const evaluate = makeEvaluate([
      ['return unhideStrategies();', unhidden],
      [(e) => e.includes("f.report && f.report.performance ? 'ready' : 'pending'"), pollResult],
      [(e) => e.includes('perf.maxStrategyDrawDown'), payload],   // getStrategyResults body
      [(e) => e.includes('ordersData()'), payload],               // getTrades body
      [(e) => e.includes('rd.equity || rd.equityChart'), payload], // getEquity body
    ]);
    return evaluate;
  }

  it('getStrategyResults() reports no-strategy cleanly', async () => {
    const evaluate = strategyDeps({ pollResult: 'no-strategy', payload: { metrics: {}, source: 'internal_api', error: 'No strategy found on chart. Add a strategy first (e.g. indicator_add with a "... Strategy" script).' } });
    const res = await getStrategyResults({ _deps: { evaluate } });
    assert.equal(res.success, false);
    assert.equal(res.metric_count, 0);
    assert.match(res.error, /No strategy found/);
  });

  it('getStrategyResults() surfaces metrics and notes when a strategy was unhidden', async () => {
    const payload = { metrics: { net_profit: 100, profit_factor: 1.5 }, currency: 'USD', strategy: 'My Strat', source: 'internal_api' };
    const evaluate = strategyDeps({ unhidden: ['My Strat'], payload });
    const res = await getStrategyResults({ _deps: { evaluate } });
    assert.equal(res.success, true);
    assert.equal(res.metric_count, 2);
    assert.deepEqual(res.metrics, payload.metrics);
    assert.deepEqual(res.unhidden_strategies, ['My Strat']);
  });

  it('getTrades() caps max_trades at the 20-trade limit before embedding it', async () => {
    const payload = { trades: [{ id: 1 }], total_orders: 1, source: 'internal_api' };
    const evaluate = strategyDeps({ payload });
    await getTrades({ max_trades: 9999, _deps: { evaluate } });
    const body = evaluate.calls.find(c => c.includes('ordersData()'));
    assert.ok(body.includes('total - 20'));
  });

  it('getTrades() returns success:false when no trades are available', async () => {
    const evaluate = strategyDeps({ payload: { trades: [], total_orders: 0, source: 'internal_api' } });
    const res = await getTrades({ _deps: { evaluate } });
    assert.equal(res.success, false);
    assert.equal(res.trade_count, 0);
  });

  it('getEquity() passes through the equity curve when present', async () => {
    const evaluate = strategyDeps({ payload: { data: [1, 2, 3], source: 'internal_api' } });
    const res = await getEquity({ _deps: { evaluate } });
    assert.equal(res.success, true);
    assert.equal(res.data_points, 3);
  });
});

describe('getQuote()', () => {
  function quoteDeps({ originalSymbol = 'NASDAQ:AAPL', quoteData, waitOk = true } = {}) {
    const evalCalls = [];
    const asyncCalls = [];
    const waitCalls = [];
    const evaluate = async (expr) => {
      evalCalls.push(expr);
      // bare `${CHART_API}.symbol()` has no function wrapper — everything
      // else (including the quote-building block) does.
      if (!expr.includes('function')) return originalSymbol;
      return quoteData;
    };
    const evaluateAsync = async (expr) => { asyncCalls.push(expr); return undefined; };
    const waitForChartReady = async (sym) => { waitCalls.push(sym); return waitOk; };
    return { _deps: { evaluate, evaluateAsync, waitForChartReady }, evalCalls, asyncCalls, waitCalls };
  }

  it('skips the symbol switch entirely when no symbol is requested', async () => {
    const { _deps, asyncCalls, waitCalls } = quoteDeps({ quoteData: { symbol: 'NASDAQ:AAPL', last: 190, close: 190 } });
    const res = await getQuote({ _deps });
    assert.equal(res.success, true);
    assert.equal(res.last, 190);
    assert.equal(asyncCalls.length, 0);
    assert.equal(waitCalls.length, 0);
  });

  it('skips the switch when the requested symbol matches the current one (exchange-agnostic)', async () => {
    const { _deps, asyncCalls } = quoteDeps({ originalSymbol: 'NASDAQ:AAPL', quoteData: { symbol: 'NASDAQ:AAPL', last: 190, close: 190 } });
    await getQuote({ symbol: 'AAPL', _deps });
    assert.equal(asyncCalls.length, 0);
  });

  it('switches to the requested symbol and restores the original afterward', async () => {
    const { _deps, asyncCalls, waitCalls } = quoteDeps({ originalSymbol: 'NASDAQ:AAPL', quoteData: { symbol: 'NYSE:GME', last: 20, close: 20 } });
    const res = await getQuote({ symbol: 'NYSE:GME', _deps });
    assert.equal(res.symbol, 'NYSE:GME');
    assert.equal(asyncCalls.length, 2);
    assert.deepEqual(waitCalls, ['NYSE:GME', 'NASDAQ:AAPL']);
  });

  it('throws when the quote has neither last nor close', async () => {
    const { _deps } = quoteDeps({ quoteData: { symbol: 'NASDAQ:AAPL' } });
    await assert.rejects(() => getQuote({ _deps }), /Could not retrieve quote/);
  });
});

describe('getDepth()', () => {
  it('throws with the page-reported error when the DOM panel is missing', async () => {
    const evaluate = makeEvaluate([['depth', { found: false, error: 'DOM / Depth of Market panel not found.' }]]);
    await assert.rejects(() => getDepth({ _deps: { evaluate } }), /Depth of Market panel not found/);
  });

  it('returns bid/ask levels and spread when found', async () => {
    const evaluate = makeEvaluate([['depth', { found: true, bids: [{ price: 100, size: 1 }], asks: [{ price: 101, size: 2 }], spread: 1 }]]);
    const res = await getDepth({ _deps: { evaluate } });
    assert.equal(res.success, true);
    assert.equal(res.bid_levels, 1);
    assert.equal(res.ask_levels, 1);
    assert.equal(res.spread, 1);
  });
});

describe('getStudyValues()', () => {
  it('wraps the study list with a count', async () => {
    const studies = [{ id: 'a', name: 'RSI', inputs: null, values: { RSI: 55 } }];
    const evaluate = makeEvaluate([['dataWindowView', studies]]);
    const res = await getStudyValues({ _deps: { evaluate } });
    assert.equal(res.study_count, 1);
    assert.deepEqual(res.studies, studies);
  });
});

describe('getPineLines() / getPineLabels() / getPineTables() / getPineBoxes()', () => {
  it('getPineLines dedupes horizontal levels and sorts high to low', async () => {
    const raw = [{
      name: 'Levels', count: 3,
      items: [
        { id: 1, raw: { y1: 100, y2: 100 } },
        { id: 2, raw: { y1: 100, y2: 100 } }, // duplicate level, should collapse
        { id: 3, raw: { y1: 90, y2: 90 } },
      ],
    }];
    const evaluate = async () => raw;
    const res = await getPineLines({ _deps: { evaluate } });
    assert.equal(res.studies[0].horizontal_levels.length, 2);
    assert.deepEqual(res.studies[0].horizontal_levels, [100, 90]);
    assert.equal(res.studies[0].all_lines, undefined);
  });

  it('getPineLines verbose:true includes raw line data', async () => {
    const raw = [{ name: 'Levels', count: 1, items: [{ id: 1, raw: { y1: 100, y2: 100, x1: 0, x2: 1, st: 0, w: 1, ci: '#fff' } }] }];
    const evaluate = async () => raw;
    const res = await getPineLines({ verbose: true, _deps: { evaluate } });
    assert.equal(res.studies[0].all_lines.length, 1);
    assert.equal(res.studies[0].all_lines[0].horizontal, true);
  });

  it('getPineLines returns empty result when nothing is drawn', async () => {
    const evaluate = async () => [];
    const res = await getPineLines({ _deps: { evaluate } });
    assert.deepEqual(res, { success: true, study_count: 0, studies: [] });
  });

  it('getPineLabels truncates to the most recent max_labels', async () => {
    const items = Array.from({ length: 5 }, (_, i) => ({ id: i, raw: { t: `L${i}`, y: i } }));
    const raw = [{ name: 'Labels', count: 5, items }];
    const evaluate = async () => raw;
    const res = await getPineLabels({ max_labels: 2, _deps: { evaluate } });
    assert.equal(res.studies[0].showing, 2);
    assert.deepEqual(res.studies[0].labels.map(l => l.text), ['L3', 'L4']);
  });

  it('getPineTables arranges cells into row/col-ordered strings', async () => {
    const raw = [{
      name: 'Stats', count: 4,
      items: [
        { id: 1, raw: { tid: 0, row: 0, col: 0, t: 'Session' } },
        { id: 2, raw: { tid: 0, row: 0, col: 1, t: 'NY' } },
        { id: 3, raw: { tid: 0, row: 1, col: 0, t: 'High' } },
        { id: 4, raw: { tid: 0, row: 1, col: 1, t: '100' } },
      ],
    }];
    const evaluate = async () => raw;
    const res = await getPineTables({ _deps: { evaluate } });
    assert.deepEqual(res.studies[0].tables[0].rows, ['Session | NY', 'High | 100']);
  });

  it('getPineBoxes dedupes zones by high/low and sorts descending', async () => {
    const raw = [{
      name: 'Zones', count: 3,
      items: [
        { id: 1, raw: { y1: 100, y2: 90 } },
        { id: 2, raw: { y1: 90, y2: 100 } }, // same zone, reversed y1/y2 — should collapse
        { id: 3, raw: { y1: 80, y2: 70 } },
      ],
    }];
    const evaluate = async () => raw;
    const res = await getPineBoxes({ _deps: { evaluate } });
    assert.equal(res.studies[0].zones.length, 2);
    assert.deepEqual(res.studies[0].zones, [{ high: 100, low: 90 }, { high: 80, low: 70 }]);
  });

  it('study_filter is threaded into the generated eval expression', async () => {
    const evaluate = makeEvaluate([[(e) => e.includes('Profiler'), []]]);
    await getPineLines({ study_filter: 'Profiler', _deps: { evaluate } });
    assert.ok(evaluate.calls[0].includes('Profiler'));
  });
});
