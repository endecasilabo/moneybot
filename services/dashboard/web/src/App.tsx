import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CandlestickSeries,
  ColorType,
  HistogramSeries,
  LineSeries,
  createChart,
  type ISeriesPrimitive,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

const DEFAULT_SQL = `SELECT job, status, detail, started_at, finished_at
FROM ext_run
ORDER BY started_at DESC
LIMIT 50`;

const LAST_RUNS_SQL = `SELECT job, MAX(finished_at) AS finished_at
FROM ext_run
WHERE job IN ('hourly_bar', 'daily_bar') AND status = 'ok'
GROUP BY job`;

const ET_FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  weekday: 'short',
  hour12: false,
});

function etParts(d: Date) {
  const m: Record<string, string> = {};
  for (const p of ET_FMT.formatToParts(d)) m[p.type] = p.value;
  return {
    y: Number(m.year),
    mo: Number(m.month),
    day: Number(m.day),
    hour: Number(m.hour) % 24,
    min: Number(m.minute),
    wd: m.weekday,
  };
}

function etToUtc(y: number, mo: number, day: number, hour: number, min: number): Date {
  const guess = Date.UTC(y, mo - 1, day, hour + 5, min);
  const p = etParts(new Date(guess));
  return new Date(guess + ((hour - p.hour) * 60 + (min - p.min)) * 60000);
}

// Schedule lag in hours against Cloud Scheduler crons (America/New_York):
// hourly: 35 10-16 * * 1-5, daily: 35 0 * * *.
function scheduleLagHours(kind: 'hourly' | 'daily', lastFinished: Date, now = new Date()): number {
  const p = etParts(now);
  let expected: Date;
  if (kind === 'daily') {
    const day = p.hour > 0 || p.min >= 35 ? p.day : p.day - 1;
    expected = etToUtc(p.y, p.mo, day, 0, 35);
  } else {
    const isWeekday = p.wd !== 'Sat' && p.wd !== 'Sun';
    if (isWeekday && (p.hour > 10 || (p.hour === 10 && p.min >= 35))) {
      const slotHour = Math.min(16, p.min >= 35 ? p.hour : p.hour - 1);
      expected = etToUtc(p.y, p.mo, p.day, slotHour, 35);
    } else {
      const back = p.wd === 'Mon' ? 3 : p.wd === 'Sun' ? 2 : 1;
      expected = etToUtc(p.y, p.mo, p.day - back, 16, 35);
    }
  }
  if (lastFinished.getTime() >= expected.getTime()) return 0;
  return Math.max(0, (now.getTime() - expected.getTime()) / 3600000);
}

const HOURLY_COST_7D_SQL = `WITH hours AS (
  SELECT hr
  FROM UNNEST(GENERATE_TIMESTAMP_ARRAY(
    TIMESTAMP(DATE_SUB(CURRENT_DATE(), INTERVAL 7 DAY)),
    TIMESTAMP_TRUNC(CURRENT_TIMESTAMP(), HOUR),
    INTERVAL 1 HOUR
  )) AS hr
),
costs AS (
  SELECT
    TIMESTAMP_TRUNC(creation_time, HOUR) AS hr,
    ROUND(COALESCE(SUM(total_bytes_billed), 0) / POW(1024, 4) * 6.25, 6) AS usd
  FROM \`region-us\`.INFORMATION_SCHEMA.JOBS
  WHERE creation_time >= TIMESTAMP(DATE_SUB(CURRENT_DATE(), INTERVAL 7 DAY))
  GROUP BY 1
)
SELECT
  FORMAT_TIMESTAMP('%m-%d %H:00', hours.hr) AS label,
  COALESCE(costs.usd, 0) AS bars,
  0 AS errors
FROM hours
LEFT JOIN costs USING (hr)
ORDER BY hours.hr`;

const DAILY_COST_7D_SQL = `WITH days AS (
  SELECT d
  FROM UNNEST(GENERATE_DATE_ARRAY(DATE_SUB(CURRENT_DATE(), INTERVAL 7 DAY), CURRENT_DATE())) AS d
),
costs AS (
  SELECT
    DATE(creation_time) AS d,
    ROUND(COALESCE(SUM(total_bytes_billed), 0) / POW(1024, 4) * 6.25, 6) AS usd
  FROM \`region-us\`.INFORMATION_SCHEMA.JOBS
  WHERE creation_time >= TIMESTAMP(DATE_SUB(CURRENT_DATE(), INTERVAL 7 DAY))
  GROUP BY 1
)
SELECT
  FORMAT_DATE('%m-%d', days.d) AS label,
  COALESCE(costs.usd, 0) AS bars,
  0 AS errors
FROM days
LEFT JOIN costs USING (d)
ORDER BY days.d`;

const HOURLY_7D_SQL = `WITH hours AS (
  SELECT hr
  FROM UNNEST(GENERATE_TIMESTAMP_ARRAY(
    TIMESTAMP_TRUNC(TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 7 DAY), HOUR),
    TIMESTAMP_TRUNC(CURRENT_TIMESTAMP(), HOUR),
    INTERVAL 1 HOUR
  )) AS hr
),
counts AS (
  SELECT TIMESTAMP_TRUNC(ts, HOUR) AS hr, COUNT(*) AS bars
  FROM ext_bar
  WHERE timeframe = '1Hour'
    AND ts >= TIMESTAMP_TRUNC(TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 7 DAY), HOUR)
  GROUP BY 1
),
errs AS (
  SELECT TIMESTAMP_TRUNC(started_at, HOUR) AS hr, COUNT(*) AS errors
  FROM ext_run
  WHERE job IN ('asset', 'hourly_bar', 'hourly_backfill', 'dbt_build')
    AND status = 'error'
    AND started_at >= TIMESTAMP_TRUNC(TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 7 DAY), HOUR)
  GROUP BY 1
)
SELECT
  FORMAT_TIMESTAMP('%m-%d %H:00', hours.hr) AS label,
  COALESCE(counts.bars, 0) AS bars,
  COALESCE(errs.errors, 0) AS errors
FROM hours
LEFT JOIN counts USING (hr)
LEFT JOIN errs USING (hr)
ORDER BY hours.hr ASC`;

const DAILY_7D_SQL = `WITH days AS (
  SELECT d
  FROM UNNEST(GENERATE_DATE_ARRAY(DATE_SUB(CURRENT_DATE(), INTERVAL 7 DAY), CURRENT_DATE())) AS d
),
counts AS (
  SELECT DATE(ts) AS d, COUNT(*) AS bars
  FROM ext_bar
  WHERE timeframe = '1Day'
    AND ts >= TIMESTAMP(DATE_SUB(CURRENT_DATE(), INTERVAL 7 DAY))
  GROUP BY 1
),
errs AS (
  SELECT DATE(started_at) AS d, COUNT(*) AS errors
  FROM ext_run
  WHERE job IN ('daily_bar', 'daily_backfill', 'dbt_build')
    AND status = 'error'
    AND started_at >= TIMESTAMP(DATE_SUB(CURRENT_DATE(), INTERVAL 7 DAY))
  GROUP BY 1
)
SELECT
  FORMAT_DATE('%m-%d', days.d) AS label,
  COALESCE(counts.bars, 0) AS bars,
  COALESCE(errs.errors, 0) AS errors
FROM days
LEFT JOIN counts USING (d)
LEFT JOIN errs USING (d)
ORDER BY days.d ASC`;

const LAYER_ORDER = ['external', 'staging', 'intermediate', 'mart'];

type QueryResult = { columns: string[]; rows: Record<string, unknown>[] };
type SeriesPoint = { label: string; bars: number; errors: number };
type BarPoint = {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};
type Signal = { time: number; action: 'buy' | 'sell'; price: number };
type SchemaMap = Record<string, string[]>;
type BarsInterval = '1H' | '1D' | '1W' | '1M';
type Strategy = 'none' | 'scherman';
type Tab = 'health' | 'bars' | 'sql' | 'glossary-indicators' | 'glossary-strategies';

const STRATEGIES: { key: Strategy; label: string }[] = [
  { key: 'none', label: 'No strategy' },
  { key: 'scherman', label: 'Scherman' },
];
type Indicator =
  | 'sma'
  | 'sma50'
  | 'sma200'
  | 'ema'
  | 'vwap'
  | 'bb'
  | 'macd'
  | 'rsi'
  | 'stoch'
  | 'cci'
  | 'atr'
  | 'obv'
  | 'adx';
type IndicatorState = Record<Indicator, boolean>;

const INDICATORS: { key: Indicator; label: string; tip: string }[] = [
  {
    key: 'sma',
    label: 'SMA20',
    tip: 'Simple Moving Average (20 bars): short-term average closing price.',
  },
  {
    key: 'sma50',
    label: 'SMA50',
    tip: 'Simple Moving Average (50 bars): medium-term trend benchmark.',
  },
  {
    key: 'sma200',
    label: 'SMA200',
    tip: 'Simple Moving Average (200 bars): long-term trend benchmark (golden/death cross with SMA50).',
  },
  {
    key: 'ema',
    label: 'EMA20',
    tip: 'Exponential Moving Average (20 bars): moving average giving more weight to recent prices.',
  },
  {
    key: 'vwap',
    label: 'VWAP',
    tip: 'Volume-Weighted Average Price: cumulative typical price weighted by volume.',
  },
  {
    key: 'bb',
    label: 'BB (20, 2)',
    tip: 'Bollinger Bands (20, 2σ): volatility envelope 2 standard deviations above and below SMA20.',
  },
  {
    key: 'rsi',
    label: 'RSI (14)',
    tip: 'Relative Strength Index (14): momentum oscillator (0–100). Above 70 = overbought, below 30 = oversold.',
  },
  {
    key: 'stoch',
    label: 'Stoch (14, 3)',
    tip: 'Stochastic Oscillator (14, 3): %K and %D (0–100). Above 80 = overbought, below 20 = oversold.',
  },
  {
    key: 'cci',
    label: 'CCI (20)',
    tip: 'Commodity Channel Index (20): deviation from mean typical price. Above +100 = overbought, below -100 = oversold.',
  },
  {
    key: 'atr',
    label: 'ATR (14)',
    tip: 'Average True Range (14): average price volatility per bar, in price units.',
  },
  {
    key: 'obv',
    label: 'OBV',
    tip: 'On-Balance Volume: cumulative volume added on up closes and subtracted on down closes.',
  },
  {
    key: 'adx',
    label: 'ADX (14)',
    tip: 'Average Directional Index (14): trend strength (0–100). Above 25 = strong trend.',
  },
];

// intermediate.int_candlesticks: one table for 1H/1D/1W/1M, partitioned by bar_date, clustered by timeframe, symbol.
const barsSql = (symbol: string, interval: BarsInterval) => {
  const lookback =
    interval === '1H'
      ? 'AND bar_date >= DATE_SUB(CURRENT_DATE(), INTERVAL 90 DAY)'
      : '';
  return `SELECT UNIX_SECONDS(ts) AS time, \`open\`, high, low, close, volume
FROM intermediate.int_candlesticks
WHERE timeframe = '${interval}'
  AND symbol = '${symbol}'
  ${lookback}
ORDER BY ts ASC`;
};

// The API maximum. Fits every ticker and the longest candle history.
const UI_MAX_ROWS = 20000;

const queryUi = async (duckSql: string, bqSql: string): Promise<QueryResult> => {
  const res = await fetch('/api/ui/sql', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sql: duckSql, max_rows: UI_MAX_ROWS }),
  });
  if (res.ok) return res.json() as Promise<QueryResult>;
  if (res.status !== 503) throw new Error(await res.text());
  const fb = await fetch('/api/sql', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sql: bqSql, max_rows: UI_MAX_ROWS }),
  });
  if (!fb.ok) throw new Error(await fb.text());
  return fb.json() as Promise<QueryResult>;
};

const NO_SIGNALS: Signal[] = [];

// Fallback when mart.mart_signals (DuckDB) is unavailable (e.g. local BigQuery mode).
// Mirrors services/data/src/strategy.py, using an expanding SMA window before 200 bars
// (matching the chart's own SMA lines) so signals render across the full loaded series.
function replayScherman(bars: BarPoint[]): Signal[] {
  const trendW = 200;
  const exitW = 5;
  const downDays = 3;
  const signals: Signal[] = [];
  let inPos = false;
  const dayKey = (d: Date) => {
    const p = etParts(d);
    return p.y * 10000 + p.mo * 100 + p.day;
  };
  const today = dayKey(new Date());
  const mean = (start: number, end: number) => {
    let s = 0;
    for (let j = start; j < end; j++) s += bars[j].close;
    return s / (end - start);
  };
  for (let i = downDays; i < bars.length; i++) {
    // Today's bar is not confirmed yet, same as replay() in Python.
    if (dayKey(new Date(bars[i].time * 1000)) >= today) break;
    const close = bars[i].close;
    const w = Math.min(i, trendW);
    const smaTrend = mean(i - w + 1, i + 1);
    const smaTrendPrev = mean(i - w, i);
    const smaExit = mean(Math.max(0, i - exitW + 1), i + 1);
    if (inPos) {
      if (close > smaExit) {
        inPos = false;
        signals.push({ time: bars[i].time, action: 'sell', price: close });
      }
    } else if (smaTrend > smaTrendPrev) {
      let pullback = true;
      for (let k = 0; k < downDays; k++) {
        if (bars[i - k].close >= bars[i - k - 1].close) {
          pullback = false;
          break;
        }
      }
      if (pullback) {
        inPos = true;
        signals.push({ time: bars[i].time, action: 'buy', price: close });
      }
    }
  }
  return signals;
}

const SCHERMAN_CODE = `def decide(
    closes: list[float],
    last: float,
    in_position: bool,
    trend_window: int = 200,
    exit_window: int = 5,
    down_days: int = 3,
) -> str:
    """Evaluate one bar using the Scherman market-on-close rules.

    Args:
        closes: Completed session closes, oldest first.
        last: Current bar close (or last trade before the close).
        in_position: Whether a long position is currently open.
        trend_window: Lookback length for the long-term trend SMA.
        exit_window: Lookback length for the short-term exit SMA.
        down_days: Consecutive lower closes required to enter.

    Returns:
        Action to take at the close: "buy", "sell", or "hold".
    """
    # Compute today's and yesterday's long-term trend SMAs.
    sma_trend = mean(closes[-(trend_window - 1) :] + [last])
    sma_trend_prev = mean(closes[-trend_window:])

    # Compute the short-term exit SMA including today's close.
    sma_exit = mean(closes[-(exit_window - 1) :] + [last])

    # Check trend direction (strictly rising) and 3-day pullback.
    trend_ok = sma_trend > sma_trend_prev
    pullback_ok = last < closes[-1] < closes[-2] < closes[-3]

    # Exit: close the long position on a bounce above the 5-bar SMA.
    if in_position:
        return "sell" if last > sma_exit else "hold"

    # Entry: buy the pullback only when the long-term trend is rising.
    if trend_ok and pullback_ok:
        return "buy"

    return "hold"


def replay(
    bars: list[dict],
    today: date,
) -> list[dict]:
    """Simulate buy and sell signals over historical daily bars.

    Args:
        bars: Daily OHLCV bars ordered oldest first.
        today: Current date in America/New_York; newer bars are skipped.

    Returns:
        List of simulated buy/sell signal records filled at each bar's close.
    """
    # Start flat with empty history before walking confirmed sessions.
    signals: list[dict] = []
    closes: list[float] = []
    in_position = False

    for bar in bars:
        # Skip today's unfinished session so signals only use confirmed closes.
        if bar["bar_date"] >= today:
            break

        # Evaluate the rules with all prior closes plus this bar's close.
        action = decide(closes, bar["close"], in_position)
        closes.append(bar["close"])

        # Record simulated fill at the official close and flip position state.
        if action != "hold":
            in_position = action == "buy"
            signals.append(...)

    return signals`;

function highlightPython(code: string) {
  const re =
    /("""[\s\S]*?""")|(#.*$)|("(?:[^"\\]|\\.)*")|\b(def|if|else|return|for|in|and|or|not|break|True|False|None)\b|\b(\d+)\b/gm;
  const nodes: React.ReactNode[] = [];
  let last = 0;
  let k = 0;
  for (const m of code.matchAll(re)) {
    const idx = m.index ?? 0;
    if (idx > last) nodes.push(code.slice(last, idx));
    const cls = m[1]
      ? 'text-neutral-500 italic'
      : m[2]
        ? 'text-neutral-400 italic'
        : m[3]
          ? 'text-emerald-700'
          : m[4]
            ? 'font-medium text-purple-700'
            : 'text-blue-700';
    nodes.push(
      <span key={k++} className={cls}>
        {m[0]}
      </span>,
    );
    last = idx + m[0].length;
  }
  if (last < code.length) nodes.push(code.slice(last));
  return nodes;
}

const fmtMillions = (v: number) => `${(v / 1e6).toFixed(2)}M`;

function CandlestickChart({
  rows,
  error,
  intraday,
  days,
  signals,
  indicators,
  onToggleMacd,
}: {
  rows: BarPoint[] | null;
  error: string;
  intraday: boolean;
  days: number;
  signals: Signal[];
  indicators: IndicatorState;
  onToggleMacd: () => void;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const visibleRangeRef = useRef<{ from: number; to: number } | null>(null);
  const viewKeyRef = useRef<{ rows: BarPoint[] | null; intraday: boolean; days: number } | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !rows || rows.length === 0) return;

    const prevKey = viewKeyRef.current;
    const sameView =
      prevKey !== null &&
      prevKey.rows === rows &&
      prevKey.intraday === intraday &&
      prevKey.days === days;
    viewKeyRef.current = { rows, intraday, days };
    if (!sameView) visibleRangeRef.current = null;

    const chart = createChart(el, {
      width: el.clientWidth,
      height: el.clientHeight || 520,
      layout: {
        background: { type: ColorType.Solid, color: '#ffffff' },
        textColor: '#525252',
        attributionLogo: false,
      },
      grid: {
        vertLines: { color: '#f5f5f5' },
        horzLines: { color: '#f5f5f5' },
      },
      timeScale: {
        timeVisible: intraday,
        secondsVisible: false,
        borderColor: '#e5e5e5',
        fixRightEdge: true,
      },
      leftPriceScale: {
        visible: true,
        borderColor: '#e5e5e5',
        minimumWidth: 96,
      },
      rightPriceScale: {
        borderColor: '#e5e5e5',
        minimumWidth: 82,
      },
    });

    const candles = chart.addSeries(CandlestickSeries, {
      upColor: '#16a34a',
      downColor: '#dc2626',
      borderVisible: false,
      wickUpColor: '#16a34a',
      wickDownColor: '#dc2626',
    });

    const volume = chart.addSeries(HistogramSeries, {
      priceFormat: { type: 'custom', formatter: fmtMillions, minMove: 1 },
      priceScaleId: '',
    });
    volume.priceScale().applyOptions({
      scaleMargins: { top: 0.72, bottom: 0 },
    });

    // Deduplicate timestamps in ascending order as required by lightweight-charts
    const byTime = new Map<number, BarPoint>();
    for (const r of rows) byTime.set(r.time, r);
    const ordered = [...byTime.values()].sort((a, b) => a.time - b.time);

    candles.setData(
      ordered.map((r) => ({
        time: r.time as UTCTimestamp,
        open: r.open,
        high: r.high,
        low: r.low,
        close: r.close,
      })),
    );
    const trades: { buy: Signal; sell: Signal }[] = [];
    for (let i = 0; i + 1 < signals.length; i++) {
      if (signals[i].action === 'buy' && signals[i + 1].action === 'sell') {
        trades.push({ buy: signals[i], sell: signals[i + 1] });
        i++;
      }
    }
    if (signals.length > 0) {
      const tradeOverlay: ISeriesPrimitive<Time> = {
        paneViews: () => [
          {
            zOrder: () => 'bottom',
            renderer: () => ({
              draw: (target) => {
                target.useBitmapCoordinateSpace(
                  ({ context, horizontalPixelRatio, verticalPixelRatio }) => {
                    const ts = chart.timeScale();
                    for (const { buy, sell } of trades) {
                      const x1 = ts.timeToCoordinate(buy.time as UTCTimestamp);
                      const x2 = ts.timeToCoordinate(sell.time as UTCTimestamp);
                      const y1 = candles.priceToCoordinate(buy.price);
                      const y2 = candles.priceToCoordinate(sell.price);
                      if (x1 === null || x2 === null || y1 === null || y2 === null)
                        continue;
                      const bx1 = x1 * horizontalPixelRatio;
                      const bx2 = x2 * horizontalPixelRatio;
                      const by1 = y1 * verticalPixelRatio;
                      const by2 = y2 * verticalPixelRatio;
                      const win = sell.price >= buy.price;
                      context.save();
                      context.fillStyle = win
                        ? 'rgba(22, 163, 74, 0.14)'
                        : 'rgba(220, 38, 38, 0.14)';
                      context.fillRect(
                        Math.min(bx1, bx2),
                        Math.min(by1, by2),
                        Math.max(2, Math.abs(bx2 - bx1)),
                        Math.max(2, Math.abs(by2 - by1)),
                      );
                      context.strokeStyle = win ? '#16a34a' : '#dc2626';
                      context.lineWidth = 1;
                      context.setLineDash([4, 3]);
                      context.beginPath();
                      context.moveTo(bx1, by1);
                      context.lineTo(bx2, by2);
                      context.stroke();
                      context.restore();
                    }
                  },
                );
              },
            }),
          },
          {
            zOrder: () => 'top',
            renderer: () => ({
              draw: (target) => {
                target.useBitmapCoordinateSpace(
                  ({ context, horizontalPixelRatio, verticalPixelRatio }) => {
                    const ts = chart.timeScale();
                    const halfW = 4.5 * horizontalPixelRatio;
                    const h = 7 * verticalPixelRatio;
                    const topY = 10 * verticalPixelRatio;
                    const dotR = 2.5 * horizontalPixelRatio;
                    for (const s of signals) {
                      const x = ts.timeToCoordinate(s.time as UTCTimestamp);
                      if (x === null) continue;
                      const bx = x * horizontalPixelRatio;
                      context.save();
                      context.fillStyle =
                        s.action === 'buy' ? '#16a34a' : '#dc2626';
                      context.beginPath();
                      if (s.action === 'buy') {
                        context.moveTo(bx, topY);
                        context.lineTo(bx - halfW, topY + h);
                        context.lineTo(bx + halfW, topY + h);
                      } else {
                        context.moveTo(bx, topY + h);
                        context.lineTo(bx - halfW, topY);
                        context.lineTo(bx + halfW, topY);
                      }
                      context.closePath();
                      context.fill();
                      const y = candles.priceToCoordinate(s.price);
                      if (y !== null) {
                        context.fillStyle = '#0a0a0a';
                        context.beginPath();
                        context.arc(
                          bx,
                          y * verticalPixelRatio,
                          dotR,
                          0,
                          Math.PI * 2,
                        );
                        context.fill();
                      }
                      context.restore();
                    }
                  },
                );
              },
            }),
          },
        ],
      };
      candles.attachPrimitive(tradeOverlay);
    }
    volume.setData(
      ordered.map((r) => ({
        time: r.time as UTCTimestamp,
        value: r.volume,
        color:
          r.close >= r.open
            ? 'rgba(22, 163, 74, 0.55)'
            : 'rgba(220, 38, 38, 0.55)',
      })),
    );

    // MACD(12, 26, 9) in pane 1
    const calcEma = (vals: number[], p: number) => {
      const k = 2 / (p + 1);
      const out: number[] = [];
      for (let i = 0; i < vals.length; i++) {
        out.push(i === 0 ? vals[i] : vals[i] * k + out[i - 1] * (1 - k));
      }
      return out;
    };
    const closes = ordered.map((r) => r.close);

    // Overlays on left Y axis over main pane
    const period20 = 20;
    if (indicators.sma || indicators.bb) {
      let smaSum = 0;
      const smaData: { time: UTCTimestamp; value: number }[] = [];
      const bbUp: { time: UTCTimestamp; value: number }[] = [];
      const bbLo: { time: UTCTimestamp; value: number }[] = [];
      for (let i = 0; i < ordered.length; i++) {
        smaSum += closes[i];
        if (i >= period20) smaSum -= closes[i - period20];
        const winLen = Math.min(i + 1, period20);
        const mean = smaSum / winLen;
        const t = ordered[i].time as UTCTimestamp;
        smaData.push({ time: t, value: mean });
        if (indicators.bb) {
          let sq = 0;
          for (let j = i - winLen + 1; j <= i; j++) {
            const d = closes[j] - mean;
            sq += d * d;
          }
          const std = Math.sqrt(sq / winLen);
          bbUp.push({ time: t, value: mean + 2 * std });
          bbLo.push({ time: t, value: mean - 2 * std });
        }
      }
      if (indicators.sma) {
        const smaLine = chart.addSeries(LineSeries, {
          color: '#0a0a0a',
          lineWidth: 1,
          priceLineVisible: false,
        });
        smaLine.setData(smaData);
      }
      if (indicators.bb) {
        const upLine = chart.addSeries(LineSeries, {
          color: '#737373',
          lineWidth: 1,
          lineStyle: 2,
          priceLineVisible: false,
          lastValueVisible: false,
          autoscaleInfoProvider: () => null,
        });
        const loLine = chart.addSeries(LineSeries, {
          color: '#737373',
          lineWidth: 1,
          lineStyle: 2,
          priceLineVisible: false,
          lastValueVisible: false,
          autoscaleInfoProvider: () => null,
        });
        upLine.setData(bbUp);
        loLine.setData(bbLo);
        const bbShade: ISeriesPrimitive<Time> = {
          paneViews: () => [
            {
              zOrder: () => 'bottom',
              renderer: () => ({
                draw: (target) => {
                  target.useBitmapCoordinateSpace(
                    ({ context, horizontalPixelRatio, verticalPixelRatio }) => {
                      const ts = chart.timeScale();
                      const pts: { x: number; y1: number; y2: number }[] = [];
                      for (let i = 0; i < bbUp.length; i++) {
                        const x = ts.timeToCoordinate(bbUp[i].time);
                        const y1 = upLine.priceToCoordinate(bbUp[i].value);
                        const y2 = upLine.priceToCoordinate(bbLo[i].value);
                        if (x !== null && y1 !== null && y2 !== null) {
                          pts.push({
                            x: x * horizontalPixelRatio,
                            y1: y1 * verticalPixelRatio,
                            y2: y2 * verticalPixelRatio,
                          });
                        }
                      }
                      if (pts.length < 2) return;
                      context.save();
                      context.beginPath();
                      context.moveTo(pts[0].x, pts[0].y1);
                      for (let i = 1; i < pts.length; i++)
                        context.lineTo(pts[i].x, pts[i].y1);
                      for (let i = pts.length - 1; i >= 0; i--)
                        context.lineTo(pts[i].x, pts[i].y2);
                      context.closePath();
                      context.fillStyle = 'rgba(115, 115, 115, 0.12)';
                      context.fill();
                      context.restore();
                    },
                  );
                },
              }),
            },
          ],
        };
        upLine.attachPrimitive(bbShade);
      }
    }

    if (indicators.ema) {
      const ema20 = calcEma(closes, period20);
      const emaLine = chart.addSeries(LineSeries, {
        color: '#2563eb',
        lineWidth: 1,
        priceLineVisible: false,
      });
      emaLine.setData(
        ordered.map((r, i) => ({
          time: r.time as UTCTimestamp,
          value: ema20[i],
        })),
      );
    }

    if (indicators.macd) {
      const ema12 = calcEma(closes, 12);
      const ema26 = calcEma(closes, 26);
      const macdVals = closes.map((_, i) => ema12[i] - ema26[i]);
      const signalVals = calcEma(macdVals, 9);

      const macdHist = chart.addSeries(
        HistogramSeries,
        { priceLineVisible: false },
        1,
      );
      const macdLine = chart.addSeries(
        LineSeries,
        { color: '#0a0a0a', lineWidth: 1, priceLineVisible: false },
        1,
      );
      const macdSignal = chart.addSeries(
        LineSeries,
        { color: '#2563eb', lineWidth: 1, priceLineVisible: false },
        1,
      );

      macdHist.setData(
        ordered.map((r, i) => {
          const v = macdVals[i] - signalVals[i];
          return {
            time: r.time as UTCTimestamp,
            value: v,
            color:
              v >= 0 ? 'rgba(22, 163, 74, 0.45)' : 'rgba(220, 38, 38, 0.45)',
          };
        }),
      );
      macdLine.setData(
        ordered.map((r, i) => ({
          time: r.time as UTCTimestamp,
          value: macdVals[i],
        })),
      );
      macdSignal.setData(
        ordered.map((r, i) => ({
          time: r.time as UTCTimestamp,
          value: signalVals[i],
        })),
      );
      chart.panes()[1]?.setHeight(110);
    }

    if (indicators.rsi) {
      const rsiP = 14;
      let avgGain = 0;
      let avgLoss = 0;
      const rsiData = ordered.map((r, i) => {
        if (i === 0) return { time: r.time as UTCTimestamp, value: 50 };
        const diff = closes[i] - closes[i - 1];
        const gain = Math.max(diff, 0);
        const loss = Math.max(-diff, 0);
        if (i <= rsiP) {
          avgGain = (avgGain * (i - 1) + gain) / i;
          avgLoss = (avgLoss * (i - 1) + loss) / i;
        } else {
          avgGain = (avgGain * (rsiP - 1) + gain) / rsiP;
          avgLoss = (avgLoss * (rsiP - 1) + loss) / rsiP;
        }
        const val = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
        return { time: r.time as UTCTimestamp, value: val };
      });
      const rsiLine = chart.addSeries(LineSeries, {
        color: '#9333ea',
        lineWidth: 1,
        priceScaleId: 'left',
        priceLineVisible: false,
      });
      rsiLine.setData(rsiData);
      rsiLine.createPriceLine({
        price: 70,
        color: '#d4d4d4',
        lineWidth: 1,
        lineStyle: 2,
        axisLabelVisible: true,
      });
      rsiLine.createPriceLine({
        price: 30,
        color: '#d4d4d4',
        lineWidth: 1,
        lineStyle: 2,
        axisLabelVisible: true,
      });
    }

    if (indicators.atr) {
      const atrP = 14;
      const atrVals: number[] = [];
      const atrData = ordered.map((r, i) => {
        const tr =
          i === 0
            ? r.high - r.low
            : Math.max(
                r.high - r.low,
                Math.abs(r.high - ordered[i - 1].close),
                Math.abs(r.low - ordered[i - 1].close),
              );
        const val =
          i === 0
            ? tr
            : i < atrP
              ? (atrVals[i - 1] * i + tr) / (i + 1)
              : (atrVals[i - 1] * (atrP - 1) + tr) / atrP;
        atrVals.push(val);
        return { time: r.time as UTCTimestamp, value: val };
      });
      const atrLine = chart.addSeries(LineSeries, {
        color: '#d97706',
        lineWidth: 1,
        priceScaleId: 'left',
        priceLineVisible: false,
      });
      atrLine.setData(atrData);
    }

    if (indicators.obv) {
      let acc = 0;
      const obvData = ordered.map((r, i) => {
        if (i > 0) {
          if (r.close > ordered[i - 1].close) acc += r.volume;
          else if (r.close < ordered[i - 1].close) acc -= r.volume;
        }
        return { time: r.time as UTCTimestamp, value: acc };
      });
      const obvLine = chart.addSeries(LineSeries, {
        color: '#7c3aed',
        lineWidth: 1,
        priceScaleId: 'left',
        priceLineVisible: false,
        priceFormat: { type: 'custom', formatter: fmtMillions, minMove: 1 },
      });
      obvLine.setData(obvData);
    }

    if (indicators.adx) {
      const adxP = 14;
      let sTr = 0;
      let sPlus = 0;
      let sMinus = 0;
      const adxVals: number[] = [];
      const adxData = ordered.map((r, i) => {
        if (i === 0) {
          adxVals.push(0);
          return { time: r.time as UTCTimestamp, value: 0 };
        }
        const upMove = r.high - ordered[i - 1].high;
        const downMove = ordered[i - 1].low - r.low;
        const plusDm = upMove > downMove && upMove > 0 ? upMove : 0;
        const minusDm = downMove > upMove && downMove > 0 ? downMove : 0;
        const tr = Math.max(
          r.high - r.low,
          Math.abs(r.high - ordered[i - 1].close),
          Math.abs(r.low - ordered[i - 1].close),
        );
        if (i <= adxP) {
          sTr += tr;
          sPlus += plusDm;
          sMinus += minusDm;
        } else {
          sTr = sTr - sTr / adxP + tr;
          sPlus = sPlus - sPlus / adxP + plusDm;
          sMinus = sMinus - sMinus / adxP + minusDm;
        }
        const pDi = sTr > 0 ? (100 * sPlus) / sTr : 0;
        const mDi = sTr > 0 ? (100 * sMinus) / sTr : 0;
        const dx =
          pDi + mDi > 0 ? (100 * Math.abs(pDi - mDi)) / (pDi + mDi) : 0;
        const val = i <= adxP ? dx : (adxVals[i - 1] * (adxP - 1) + dx) / adxP;
        adxVals.push(val);
        return { time: r.time as UTCTimestamp, value: val };
      });
      const adxLine = chart.addSeries(LineSeries, {
        color: '#0d9488',
        lineWidth: 1,
        priceScaleId: 'left',
        priceLineVisible: false,
      });
      adxLine.setData(adxData);
      adxLine.createPriceLine({
        price: 25,
        color: '#d4d4d4',
        lineWidth: 1,
        lineStyle: 2,
        axisLabelVisible: true,
      });
    }

    const addSma = (period: number, color: string) => {
      let sum = 0;
      const data: { time: UTCTimestamp; value: number }[] = [];
      for (let i = 0; i < ordered.length; i++) {
        sum += closes[i];
        if (i >= period) sum -= closes[i - period];
        data.push({
          time: ordered[i].time as UTCTimestamp,
          value: sum / Math.min(i + 1, period),
        });
      }
      const line = chart.addSeries(LineSeries, {
        color,
        lineWidth: 1,
        priceLineVisible: false,
      });
      line.setData(data);
    };
    if (indicators.sma50) addSma(50, '#d97706');
    if (indicators.sma200) addSma(200, '#dc2626');

    if (indicators.vwap) {
      let cumPV = 0;
      let cumV = 0;
      const vwapData: { time: UTCTimestamp; value: number }[] = [];
      for (let i = 0; i < ordered.length; i++) {
        const tp = (ordered[i].high + ordered[i].low + ordered[i].close) / 3;
        cumPV += tp * ordered[i].volume;
        cumV += ordered[i].volume;
        vwapData.push({
          time: ordered[i].time as UTCTimestamp,
          value: cumV > 0 ? cumPV / cumV : tp,
        });
      }
      const vwapLine = chart.addSeries(LineSeries, {
        color: '#7c3aed',
        lineWidth: 1,
        lineStyle: 2,
        priceLineVisible: false,
      });
      vwapLine.setData(vwapData);
    }

    if (indicators.stoch) {
      const kVals: number[] = [];
      const kData: { time: UTCTimestamp; value: number }[] = [];
      const dData: { time: UTCTimestamp; value: number }[] = [];
      for (let i = 0; i < ordered.length; i++) {
        const start = Math.max(0, i - 13);
        let hi = -Infinity;
        let lo = Infinity;
        for (let j = start; j <= i; j++) {
          if (ordered[j].high > hi) hi = ordered[j].high;
          if (ordered[j].low < lo) lo = ordered[j].low;
        }
        const k = hi === lo ? 50 : ((closes[i] - lo) / (hi - lo)) * 100;
        kVals.push(k);
        const t = ordered[i].time as UTCTimestamp;
        kData.push({ time: t, value: k });
        const dStart = Math.max(0, i - 2);
        let dSum = 0;
        for (let j = dStart; j <= i; j++) dSum += kVals[j];
        dData.push({ time: t, value: dSum / (i - dStart + 1) });
      }
      const kLine = chart.addSeries(LineSeries, {
        color: '#2563eb',
        lineWidth: 1,
        priceScaleId: 'left',
        priceLineVisible: false,
      });
      const dLine = chart.addSeries(LineSeries, {
        color: '#ea580c',
        lineWidth: 1,
        priceScaleId: 'left',
        priceLineVisible: false,
      });
      kLine.setData(kData);
      dLine.setData(dData);
      kLine.createPriceLine({
        price: 80,
        color: '#d4d4d4',
        lineWidth: 1,
        lineStyle: 2,
        axisLabelVisible: true,
      });
      kLine.createPriceLine({
        price: 20,
        color: '#d4d4d4',
        lineWidth: 1,
        lineStyle: 2,
        axisLabelVisible: true,
      });
    }

    if (indicators.cci) {
      const tps = ordered.map((r) => (r.high + r.low + r.close) / 3);
      const cciData: { time: UTCTimestamp; value: number }[] = [];
      for (let i = 0; i < ordered.length; i++) {
        const start = Math.max(0, i - 19);
        const len = i - start + 1;
        let mean = 0;
        for (let j = start; j <= i; j++) mean += tps[j];
        mean /= len;
        let mad = 0;
        for (let j = start; j <= i; j++) mad += Math.abs(tps[j] - mean);
        mad /= len;
        cciData.push({
          time: ordered[i].time as UTCTimestamp,
          value: mad === 0 ? 0 : (tps[i] - mean) / (0.015 * mad),
        });
      }
      const cciLine = chart.addSeries(LineSeries, {
        color: '#0891b2',
        lineWidth: 1,
        priceScaleId: 'left',
        priceLineVisible: false,
      });
      cciLine.setData(cciData);
      cciLine.createPriceLine({
        price: 100,
        color: '#d4d4d4',
        lineWidth: 1,
        lineStyle: 2,
        axisLabelVisible: true,
      });
      cciLine.createPriceLine({
        price: -100,
        color: '#d4d4d4',
        lineWidth: 1,
        lineStyle: 2,
        axisLabelVisible: true,
      });
    }

    // All bars are loaded so indicators warm up. Restore pan/zoom on indicator/strategy toggles.
    if (visibleRangeRef.current) {
      chart.timeScale().setVisibleLogicalRange(visibleRangeRef.current);
    } else {
      const last = ordered[ordered.length - 1].time;
      chart.timeScale().setVisibleRange({
        from: Math.max(ordered[0].time, last - days * 86400) as UTCTimestamp,
        to: last as UTCTimestamp,
      });
    }
    chart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
      if (range) visibleRangeRef.current = range;
    });

    const ro = new ResizeObserver(() => {
      if (containerRef.current) {
        chart.applyOptions({
          width: containerRef.current.clientWidth,
          height: containerRef.current.clientHeight,
        });
      }
    });
    ro.observe(el);

    return () => {
      ro.disconnect();
      chart.remove();
    };
  }, [rows, indicators, intraday, days, signals]);

  const tradeWindows = useMemo(() => {
    const closed: { sellTime: number; buy: number; sell: number }[] = [];
    for (let i = 0; i + 1 < signals.length; i++) {
      if (signals[i].action === 'buy' && signals[i + 1].action === 'sell') {
        closed.push({
          sellTime: signals[i + 1].time,
          buy: signals[i].price,
          sell: signals[i + 1].price,
        });
        i++;
      }
    }
    const lastTime =
      rows && rows.length > 0 ? rows[rows.length - 1].time : 0;
    const summarize = (days: number | null) => {
      const cutoff = days === null ? -Infinity : lastTime - days * 86400;
      let count = 0;
      let pnl = 0;
      let equity = 1;
      for (const t of closed) {
        if (t.sellTime < cutoff) continue;
        count++;
        pnl += t.sell - t.buy;
        if (t.buy > 0) equity *= t.sell / t.buy;
      }
      return { count, pnl, pct: (equity - 1) * 100 };
    };
    return [
      { label: '1W', ...summarize(7) },
      { label: '1M', ...summarize(30) },
      { label: '3M', ...summarize(90) },
      { label: 'All', ...summarize(null) },
    ];
  }, [signals, rows]);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col rounded-lg border p-3">
      {error && <p className="text-sm text-destructive">{error}</p>}
      {!rows && !error && (
        <p className="text-sm text-muted-foreground">Loading...</p>
      )}
      {rows && rows.length === 0 && (
        <p className="text-sm text-muted-foreground">No bars in this window.</p>
      )}
      {rows && rows.length > 0 && (
        <>
          <div className="flex min-h-6 flex-wrap items-center gap-x-4 gap-y-1 pb-2 font-mono text-[11px] text-muted-foreground">
            {signals.length > 0 &&
              tradeWindows.map((w) => (
                <span key={w.label}>
                  {w.label}:{' '}
                  {w.count === 0 ? (
                    <span>—</span>
                  ) : (
                    <span
                      className={
                        w.pnl >= 0
                          ? 'font-semibold text-green-600'
                          : 'font-semibold text-red-600'
                      }
                    >
                      {w.pct >= 0 ? '+' : ''}
                      {w.pct.toFixed(1)}%
                    </span>
                  )}
                </span>
              ))}
          </div>
          <div ref={containerRef} className="min-h-0 w-full flex-1" />
          <button
            type="button"
            onClick={onToggleMacd}
            className={`group absolute bottom-10 left-20 z-20 inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10px] backdrop-blur-sm transition-colors ${
              indicators.macd
                ? 'border-border bg-background/85 text-foreground hover:bg-muted'
                : 'border-dashed border-border bg-background/70 text-muted-foreground hover:text-foreground'
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                indicators.macd ? 'bg-foreground' : 'bg-muted-foreground/40'
              }`}
            />
            MACD
            <span className="pointer-events-none invisible absolute bottom-full left-0 z-50 mb-1.5 w-60 rounded-md border bg-background p-2 text-left font-sans text-[11px] font-normal leading-snug text-foreground shadow-md group-hover:visible">
              Moving Average Convergence Divergence (12, 26, 9): EMA12 minus
              EMA26, with a 9-period signal line and histogram.
            </span>
          </button>
        </>
      )}
    </div>
  );
}

function StepAreaChart({
  title,
  rows,
  error,
  unit = 'bars',
  fill = '#e5e5e5',
  stroke = '#a3a3a3',
  compact = false,
  yMax,
}: {
  title: string;
  rows: SeriesPoint[] | null;
  error: string;
  unit?: string;
  fill?: string;
  stroke?: string;
  compact?: boolean;
  yMax?: number;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const W = 800;
  const H = compact ? 100 : 200;
  const hClass = compact ? 'h-24' : 'h-48';
  const total = rows ? rows.reduce((acc, r) => acc + r.bars, 0) : 0;
  const totalErrors = rows ? rows.reduce((acc, r) => acc + r.errors, 0) : 0;
  const maxVal = yMax ?? (rows ? Math.max(...rows.map((r) => r.bars), 1) : 1);
  const hovered = rows && hoverIdx !== null ? rows[hoverIdx] : null;

  return (
    <div className="space-y-2">
      <div className="flex items-baseline justify-between">
        <h2 className="text-sm font-semibold tracking-tight">{title}</h2>
        <span className="font-mono text-xs text-muted-foreground">
          {hovered
            ? `${hovered.label} · ${hovered.bars.toLocaleString()} ${unit}${hovered.errors > 0 ? ` · ${hovered.errors} err` : ''}`
            : rows
              ? `${total.toLocaleString()} ${unit} · ${rows.length} pts${totalErrors > 0 ? ` · ${totalErrors} err` : ''}`
              : ''}
        </span>
      </div>

      <div className="rounded-lg border p-4">
        {error && <p className="text-sm text-destructive">{error}</p>}
        {!rows && !error && (
          <p className="text-sm text-muted-foreground">Loading...</p>
        )}
        {rows &&
          rows.length > 0 &&
          (() => {
            const n = rows.length;
            const stepW = W / n;
            const yOf = (v: number) => H - (v / maxVal) * (H - 8);
            const stepLine = rows
              .map((r, i) => {
                const x0 = i * stepW;
                const x1 = (i + 1) * stepW;
                const y = yOf(r.bars);
                return i === 0 ? `M ${x0} ${y} H ${x1}` : `V ${y} H ${x1}`;
              })
              .join(' ');
            const stepArea = `${stepLine} V ${H} H 0 Z`;
            const xTicks = [0, 0.25, 0.5, 0.75, 1].map(
              (t) => rows[Math.min(n - 1, Math.round(t * (n - 1)))].label,
            );

            return (
              <div className="flex gap-2">
                <div
                  className={`flex ${hClass} flex-col justify-between text-right font-mono text-[10px] text-muted-foreground`}
                >
                  <span>
                    {maxVal.toLocaleString(undefined, {
                      maximumFractionDigits: maxVal < 1 ? 4 : 2,
                    })}
                  </span>
                  {!compact && (
                    <span>{Math.round(maxVal / 2).toLocaleString()}</span>
                  )}
                  <span>0</span>
                </div>
                <div className="min-w-0 flex-1 space-y-1">
                  <svg
                    viewBox={`0 0 ${W} ${H}`}
                    preserveAspectRatio="none"
                    className={`${hClass} w-full border-b`}
                    onMouseLeave={() => setHoverIdx(null)}
                  >
                    <line
                      x1={0}
                      y1={yOf(maxVal)}
                      x2={W}
                      y2={yOf(maxVal)}
                      stroke="#f0f0f0"
                      strokeWidth="1"
                    />
                    <line
                      x1={0}
                      y1={yOf(maxVal / 2)}
                      x2={W}
                      y2={yOf(maxVal / 2)}
                      stroke="#f0f0f0"
                      strokeWidth="1"
                    />
                    <path d={stepArea} fill={fill} />
                    <path
                      d={stepLine}
                      fill="none"
                      stroke={stroke}
                      strokeWidth="1"
                    />
                    {rows.map((r, i) =>
                      r.errors > 0 ? (
                        <line
                          key={`err-${i}`}
                          x1={(i + 0.5) * stepW}
                          y1={0}
                          x2={(i + 0.5) * stepW}
                          y2={H}
                          stroke="#dc2626"
                          strokeWidth="2"
                        />
                      ) : null,
                    )}
                    {hoverIdx !== null && (
                      <line
                        x1={(hoverIdx + 0.5) * stepW}
                        y1={0}
                        x2={(hoverIdx + 0.5) * stepW}
                        y2={H}
                        stroke="#0a0a0a"
                        strokeWidth="1"
                        strokeDasharray="3 3"
                      />
                    )}
                    {rows.map((_, i) => (
                      <rect
                        key={i}
                        x={i * stepW}
                        y={0}
                        width={stepW}
                        height={H}
                        fill="transparent"
                        onMouseEnter={() => setHoverIdx(i)}
                      />
                    ))}
                  </svg>
                  <div className="flex justify-between font-mono text-[10px] text-muted-foreground">
                    {xTicks.map((lbl, i) => (
                      <span key={i}>{lbl}</span>
                    ))}
                  </div>
                </div>
              </div>
            );
          })()}
      </div>
    </div>
  );
}

export default function App() {
  const [email, setEmail] = useState<string | null>(null);
  const [localSignedIn, setLocalSignedIn] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [dataOpen, setDataOpen] = useState(true);
  const [screenersOpen, setScreenersOpen] = useState(true);
  const [glossaryOpen, setGlossaryOpen] = useState(true);
  const [tab, setTab] = useState<Tab>('bars');
  const [schemaOpen, setSchemaOpen] = useState(true);
  const [schema, setSchema] = useState<SchemaMap>({});
  const [openDatasets, setOpenDatasets] = useState<Record<string, boolean>>({
    external: true,
  });
  const [sql, setSql] = useState(DEFAULT_SQL);
  const [result, setResult] = useState<QueryResult | null>(null);
  const [error, setError] = useState('');
  const [hourlyRows, setHourlyRows] = useState<SeriesPoint[] | null>(null);
  const [dailyRows, setDailyRows] = useState<SeriesPoint[] | null>(null);
  const [lastRuns, setLastRuns] = useState<{ hourly: string | null; daily: string | null }>({
    hourly: null,
    daily: null,
  });
  const [hourlyCostRows, setHourlyCostRows] = useState<SeriesPoint[] | null>(null);
  const [dailyCostRows, setDailyCostRows] = useState<SeriesPoint[] | null>(null);
  const [costError, setCostError] = useState('');
  const [dashError, setDashError] = useState('');
  const [tickerMeta, setTickerMeta] = useState<
    { symbol: string; assetType: string }[]
  >([]);
  const [assetType, setAssetType] = useState('ETF');
  const [ticker, setTicker] = useState('');
  const [tickerOpen, setTickerOpen] = useState(false);
  const [tickerQuery, setTickerQuery] = useState('');
  const tickerBoxRef = useRef<HTMLDivElement | null>(null);
  const [barsDays, setBarsDays] = useState(90);
  const [barsInterval, setBarsInterval] = useState<BarsInterval>('1D');
  const [strategy, setStrategy] = useState<Strategy>('none');
  const [showStrategyCode, setShowStrategyCode] = useState(false);
  const [indicators, setIndicators] = useState<IndicatorState>({
    sma: false,
    sma50: false,
    sma200: false,
    ema: false,
    vwap: false,
    bb: false,
    macd: false,
    rsi: false,
    stoch: false,
    cci: false,
    atr: false,
    obv: false,
    adx: false,
  });
  const [barRows, setBarRows] = useState<BarPoint[] | null>(null);
  const [assetsMap, setAssetsMap] = useState<
    Record<string, { name: string; exchange: string }>
  >({});
  const [signals, setSignals] = useState<Signal[]>(NO_SIGNALS);
  const [barsError, setBarsError] = useState('');
  const barsCacheRef = useRef<Map<string, { bars: BarPoint[]; ts: number }>>(
    new Map(),
  );
  const indicatorsRef = useRef<HTMLDetailsElement | null>(null);
  const indicatorsTimer = useRef<number | null>(null);

  useEffect(() => {
    fetch('/api/me')
      .then((r) => (r.ok ? r.json() : { email: '' }))
      .then((d) => setEmail(d.email || ''))
      .catch(() => setEmail(''));
  }, []);

  const signedIn = Boolean(email) || localSignedIn;

  const executeSql = useCallback(async (query: string) => {
    setError('');
    try {
      const r = await fetch('/api/sql', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql: query }),
      });
      if (!r.ok) throw new Error(await r.text());
      setResult(await r.json());
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    }
  }, []);

  useEffect(() => {
    if (!signedIn) return;
    executeSql(DEFAULT_SQL);
    fetch('/api/schema')
      .then((r) => (r.ok ? r.json() : {}))
      .then((d: SchemaMap) => setSchema(d))
      .catch(() => {});
  }, [signedIn, executeSql]);

  useEffect(() => {
    if (!signedIn || tab !== 'health') return;
    setDashError('');
    const runSeries = (duckSql: string, bqSql: string) =>
      queryUi(duckSql, bqSql).then((d) =>
        d.rows.map((r) => ({
          label: String(r.label ?? ''),
          bars: Number(r.bars ?? 0),
          errors: Number(r.errors ?? 0),
        })),
      );

    queryUi('SELECT job, finished_at FROM mart.mart_last_runs', LAST_RUNS_SQL)
      .then((d) => {
        const hourly = d?.rows.find((r) => r.job === 'hourly_bar')?.finished_at;
        const daily = d?.rows.find((r) => r.job === 'daily_bar')?.finished_at;
        setLastRuns({
          hourly: hourly ? String(hourly) : null,
          daily: daily ? String(daily) : null,
        });
      })
      .catch(() => setLastRuns({ hourly: null, daily: null }));

    Promise.all([
      runSeries('SELECT label, bars, errors FROM mart.mart_costs_hourly', HOURLY_COST_7D_SQL),
      runSeries('SELECT label, bars, errors FROM mart.mart_costs_daily', DAILY_COST_7D_SQL),
    ])
      .then(([hc, dc]) => {
        setHourlyCostRows(hc);
        setDailyCostRows(dc);
        setCostError('');
      })
      .catch((e: Error) => {
        setHourlyCostRows([]);
        setDailyCostRows([]);
        setCostError(e.message);
      });

    Promise.all([
      runSeries('SELECT label, bars, errors FROM mart.mart_runs_hourly', HOURLY_7D_SQL),
      runSeries('SELECT label, bars, errors FROM mart.mart_runs_daily', DAILY_7D_SQL),
    ])
      .then(([h, d]) => {
        setHourlyRows(h);
        setDailyRows(d);
      })
      .catch((e) => setDashError(String(e instanceof Error ? e.message : e)));
  }, [signedIn, tab]);

  const assetTypes = useMemo(() => {
    const found = [...new Set(tickerMeta.map((t) => t.assetType))].sort();
    return ['All', ...(found.includes('ETF') ? ['ETF'] : []), ...found.filter((t) => t !== 'ETF')];
  }, [tickerMeta]);

  const tickers = useMemo(
    () =>
      tickerMeta
        .filter((t) => assetType === 'All' || t.assetType === assetType)
        .map((t) => t.symbol),
    [tickerMeta, assetType],
  );

  const filteredTickers = useMemo(() => {
    const terms = tickerQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (terms.length === 0) return tickers.slice(0, 60);
    const q = terms.join(' ');
    const matched = tickers.filter((sym) => {
      const meta = assetsMap[sym];
      const hay = `${sym} ${meta?.name ?? ''} ${meta?.exchange ?? ''}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
    matched.sort((a, b) => {
      const al = a.toLowerCase();
      const bl = b.toLowerCase();
      const aExact = al === q ? 0 : al.startsWith(q) ? 1 : 2;
      const bExact = bl === q ? 0 : bl.startsWith(q) ? 1 : 2;
      return aExact - bExact || a.localeCompare(b);
    });
    return matched.slice(0, 60);
  }, [tickers, tickerQuery, assetsMap]);

  useEffect(() => {
    if (!tickerOpen) return;
    const onDown = (e: MouseEvent) => {
      if (
        tickerBoxRef.current &&
        !tickerBoxRef.current.contains(e.target as Node)
      ) {
        setTickerOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [tickerOpen]);

  useEffect(() => {
    if (tickers.length === 0) return;
    setTicker((prev) =>
      tickers.includes(prev) ? prev : tickers.includes('SPY') ? 'SPY' : tickers[0],
    );
  }, [tickers]);

  useEffect(() => {
    if (!signedIn || tab !== 'bars' || tickerMeta.length > 0) return;
    const duckTickers =
      'SELECT symbol, name, exchange, asset_type FROM mart.mart_tickers ORDER BY symbol';
    const bqTickers = `SELECT symbol, name, exchange,
  IF(
    REGEXP_CONTAINS(UPPER(name), r'ETF|\\bETC\\b|\\bETN\\b|TRUST|FUND'),
    'ETF',
    INITCAP(REPLACE(asset_class, '_', ' '))
  ) AS asset_type
FROM ext_asset
QUALIFY ROW_NUMBER() OVER (PARTITION BY symbol ORDER BY checked_at DESC) = 1
ORDER BY symbol`;
    queryUi(duckTickers, bqTickers)
      .then((data) => {
        setTickerMeta(
          data.rows
            .map((r) => ({
              symbol: String(r.symbol ?? ''),
              assetType: String(r.asset_type ?? '') || 'ETF',
            }))
            .filter((t) => t.symbol),
        );
        const map: Record<string, { name: string; exchange: string }> = {};
        for (const r of data.rows) {
          const sym = String(r.symbol ?? '');
          if (sym)
            map[sym] = {
              name: String(r.name ?? ''),
              exchange: String(r.exchange ?? ''),
            };
        }
        setAssetsMap(map);
      })
      .catch((e) => setBarsError(String(e instanceof Error ? e.message : e)));
  }, [signedIn, tab, tickerMeta.length]);

  useEffect(() => {
    if (
      !signedIn ||
      tab !== 'bars' ||
      !ticker ||
      !/^[A-Z0-9._-]+$/.test(ticker)
    )
      return;
    setBarsError('');
    const key = `${ticker}|${barsInterval}`;
    const cached = barsCacheRef.current.get(key);
    if (cached && Date.now() - cached.ts < 5 * 60 * 1000) {
      setBarRows(cached.bars);
      return;
    }
    let cancelled = false;
    setBarRows(null);
    const duckBars = `SELECT time, open, high, low, close, volume
FROM mart.mart_candlesticks
WHERE timeframe = '${barsInterval}' AND symbol = '${ticker}'
ORDER BY time ASC`;
    queryUi(duckBars, barsSql(ticker, barsInterval))
      .then((barsData) => {
        if (cancelled) return;
        const bars = barsData.rows.map((r) => ({
          time: Number(r.time ?? 0),
          open: Number(r.open ?? 0),
          high: Number(r.high ?? 0),
          low: Number(r.low ?? 0),
          close: Number(r.close ?? 0),
          volume: Number(r.volume ?? 0),
        }));
        barsCacheRef.current.set(key, { bars, ts: Date.now() });
        setBarRows(bars);
      })
      .catch((e) => {
        if (!cancelled)
          setBarsError(String(e instanceof Error ? e.message : e));
      });
    return () => {
      cancelled = true;
    };
  }, [signedIn, tab, ticker, barsInterval]);

  const showSignals =
    strategy !== 'none' && Boolean(ticker) && /^[A-Z0-9._-]+$/.test(ticker);

  useEffect(() => {
    if (!signedIn || tab !== 'bars' || !showSignals) return;
    if (barsInterval !== '1D') {
      setSignals(
        strategy === 'scherman' && barRows
          ? replayScherman(barRows)
          : NO_SIGNALS,
      );
      return;
    }
    let cancelled = false;
    fetch('/api/ui/sql', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sql: `SELECT time, action, price FROM mart.mart_signals WHERE symbol = '${ticker}' ORDER BY time`,
      }),
    })
      .then((r) => {
        if (!r.ok) throw new Error('no signals');
        return r.json() as Promise<QueryResult>;
      })
      .then((d) => {
        if (cancelled) return;
        setSignals(
          d.rows.map((r) => ({
            time: Number(r.time),
            action: r.action === 'buy' ? 'buy' : 'sell',
            price: Number(r.price),
          })),
        );
      })
      .catch(() => {
        if (cancelled) return;
        setSignals(
          strategy === 'scherman' && barRows
            ? replayScherman(barRows)
            : NO_SIGNALS,
        );
      });
    return () => {
      cancelled = true;
    };
  }, [signedIn, tab, showSignals, ticker, strategy, barRows, barsInterval]);

  if (email === null) {
    return null;
  }

  if (!signedIn) {
    return (
      <div className="flex min-h-screen flex-col bg-background text-foreground">
        <header className="border-b">
          <div className="mx-auto flex h-14 max-w-5xl items-center justify-between px-4">
            <span className="text-sm font-semibold tracking-tight">
              moneybot
            </span>
          </div>
        </header>

        <main className="flex flex-1 items-center justify-center px-4">
          <div className="w-full max-w-sm rounded-lg border p-8 text-center">
            <h1 className="text-2xl font-semibold tracking-tight">moneybot</h1>
            <button
              type="button"
              onClick={() => setLocalSignedIn(true)}
              className="mt-6 inline-flex h-10 w-full items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-90"
            >
              Sign in with Google
            </button>
          </div>
        </main>
      </div>
    );
  }

  const datasets = Object.keys(schema).sort((a, b) => {
    const ia = LAYER_ORDER.indexOf(a);
    const ib = LAYER_ORDER.indexOf(b);
    if (ia !== -1 || ib !== -1)
      return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
    return a.localeCompare(b);
  });

  return (
    <div className="flex min-h-screen bg-background text-foreground">
      {sidebarOpen && (
        <aside className="flex w-48 shrink-0 flex-col border-r">
          <div className="flex h-14 items-center border-b px-4">
            <span className="text-sm font-semibold tracking-tight">
              moneybot
            </span>
          </div>
          <nav className="flex-1 p-2 text-sm">
            <button
              type="button"
              onClick={() => setDataOpen((v) => !v)}
              className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left font-medium hover:bg-muted"
            >
              <span>Data</span>
              <span className="text-xs text-muted-foreground">
                {dataOpen ? '▾' : '▸'}
              </span>
            </button>
            {dataOpen && (
              <div className="mt-1 space-y-0.5 pl-3">
                <button
                  type="button"
                  onClick={() => setTab('health')}
                  className={`flex w-full items-center rounded-md px-2 py-1.5 text-left text-xs font-medium ${
                    tab === 'health'
                      ? 'bg-muted'
                      : 'text-muted-foreground hover:bg-muted'
                  }`}
                >
                  Health
                </button>
                <button
                  type="button"
                  onClick={() => setTab('sql')}
                  className={`flex w-full items-center rounded-md px-2 py-1.5 text-left text-xs font-medium ${
                    tab === 'sql'
                      ? 'bg-muted'
                      : 'text-muted-foreground hover:bg-muted'
                  }`}
                >
                  SQL
                </button>
              </div>
            )}
            <button
              type="button"
              onClick={() => setScreenersOpen((v) => !v)}
              className="mt-1 flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left font-medium hover:bg-muted"
            >
              <span>Screeners</span>
              <span className="text-xs text-muted-foreground">
                {screenersOpen ? '▾' : '▸'}
              </span>
            </button>
            {screenersOpen && (
              <div className="mt-1 space-y-0.5 pl-3">
                <button
                  type="button"
                  onClick={() => setTab('bars')}
                  className={`flex w-full items-center rounded-md px-2 py-1.5 text-left text-xs font-medium ${
                    tab === 'bars'
                      ? 'bg-muted'
                      : 'text-muted-foreground hover:bg-muted'
                  }`}
                >
                  Candlesticks
                </button>
              </div>
            )}
            <button
              type="button"
              onClick={() => setGlossaryOpen((v) => !v)}
              className="mt-1 flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left font-medium hover:bg-muted"
            >
              <span>Glossary</span>
              <span className="text-xs text-muted-foreground">
                {glossaryOpen ? '▾' : '▸'}
              </span>
            </button>
            {glossaryOpen && (
              <div className="mt-1 space-y-0.5 pl-3">
                <button
                  type="button"
                  onClick={() => setTab('glossary-indicators')}
                  className={`flex w-full items-center rounded-md px-2 py-1.5 text-left text-xs font-medium ${
                    tab === 'glossary-indicators'
                      ? 'bg-muted'
                      : 'text-muted-foreground hover:bg-muted'
                  }`}
                >
                  Indicators
                </button>
                <button
                  type="button"
                  onClick={() => setTab('glossary-strategies')}
                  className={`flex w-full items-center rounded-md px-2 py-1.5 text-left text-xs font-medium ${
                    tab === 'glossary-strategies'
                      ? 'bg-muted'
                      : 'text-muted-foreground hover:bg-muted'
                  }`}
                >
                  Strategies
                </button>
              </div>
            )}
          </nav>
          <div className="border-t p-3 space-y-2">
            <div className="truncate text-xs text-muted-foreground" title={email || 'local'}>
              {email || 'local'}
            </div>
            {email ? (
              <a
                href="/?gcp-iap-mode=CLEAR_LOGIN_COOKIE"
                className="inline-flex h-8 w-full items-center justify-center rounded-md border px-3 text-xs font-medium transition-colors hover:bg-muted"
              >
                Log out
              </a>
            ) : (
              <button
                type="button"
                onClick={() => setLocalSignedIn(false)}
                className="inline-flex h-8 w-full items-center justify-center rounded-md border px-3 text-xs font-medium transition-colors hover:bg-muted"
              >
                Log out
              </button>
            )}
          </div>
        </aside>
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 items-center justify-between border-b px-4">
          <button
            type="button"
            onClick={() => setSidebarOpen((v) => !v)}
            className="inline-flex h-8 w-8 items-center justify-center rounded-md border text-xs hover:bg-muted"
            title="Toggle sidebar"
          >
            {sidebarOpen ? '«' : '»'}
          </button>
        </header>

        {tab === 'sql' ? (
          <main className="flex min-h-0 flex-1">
            <div
              className={
                schemaOpen
                  ? 'flex w-52 shrink-0 flex-col border-r'
                  : 'flex shrink-0 flex-col border-r'
              }
            >
              <button
                type="button"
                onClick={() => setSchemaOpen((v) => !v)}
                className="flex h-9 items-center justify-between border-b px-3 text-xs font-medium text-muted-foreground hover:bg-muted"
              >
                {schemaOpen && <span>Schemas</span>}
                <span>{schemaOpen ? '«' : '»'}</span>
              </button>
              {schemaOpen && (
                <div className="flex-1 overflow-y-auto p-2 text-xs">
                  {datasets.length === 0 && (
                    <p className="px-2 py-1 text-muted-foreground">
                      No schemas
                    </p>
                  )}
                  {datasets.map((ds) => {
                    const open = Boolean(openDatasets[ds]);
                    return (
                      <div key={ds} className="mb-1">
                        <button
                          type="button"
                          onClick={() =>
                            setOpenDatasets((prev) => ({
                              ...prev,
                              [ds]: !open,
                            }))
                          }
                          className="flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left font-medium hover:bg-muted"
                        >
                          <span className="text-muted-foreground">
                            {open ? '▾' : '▸'}
                          </span>
                          <span className="truncate font-mono">{ds}</span>
                        </button>
                        {open && (
                          <div className="mt-0.5 space-y-0.5 pl-4">
                            {schema[ds].map((tbl) => (
                              <button
                                key={tbl}
                                type="button"
                                onClick={() => {
                                  const q = `SELECT *\nFROM \`${ds}.${tbl}\`\nLIMIT 50`;
                                  setSql(q);
                                  executeSql(q);
                                }}
                                className="block w-full truncate rounded px-1.5 py-0.5 text-left font-mono text-muted-foreground hover:bg-muted hover:text-foreground"
                              >
                                {tbl}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="min-w-0 flex-1 space-y-4 p-6">
              <div className="rounded-lg border">
                <textarea
                  value={sql}
                  onChange={(e) => setSql(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                      e.preventDefault();
                      executeSql(sql);
                    }
                  }}
                  rows={5}
                  spellCheck={false}
                  className="block w-full resize-y rounded-lg bg-background p-3 font-mono text-xs focus:outline-none"
                />
              </div>

              <div className="rounded-lg border">
                {error && (
                  <p className="p-4 text-sm text-destructive">{error}</p>
                )}
                {!result && !error && (
                  <p className="p-4 text-sm text-muted-foreground">
                    Loading...
                  </p>
                )}
                {result && result.rows.length === 0 && (
                  <p className="p-4 text-sm text-muted-foreground">No rows.</p>
                )}
                {result && result.rows.length > 0 && (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        {result.columns.map((col) => (
                          <TableHead key={col}>{col}</TableHead>
                        ))}
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {result.rows.map((row, idx) => (
                        <TableRow key={idx}>
                          {result.columns.map((col) => (
                            <TableCell
                              key={col}
                              className="max-w-md whitespace-pre-wrap font-mono text-xs"
                            >
                              {row[col] == null ? '' : String(row[col])}
                            </TableCell>
                          ))}
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </div>
            </div>
          </main>
        ) : tab === 'bars' ? (
          <main className="flex h-[calc(100vh-3.5rem)] flex-col p-4">
            <div className="flex min-h-0 flex-1 flex-col space-y-2">
              <div className="flex flex-wrap items-center gap-3">
                <div className="relative inline-flex items-center">
                  <select
                    aria-label="Asset type"
                    value={assetType}
                    onChange={(e) => setAssetType(e.target.value)}
                    className="h-8 appearance-none rounded-md border bg-background pl-2.5 pr-7 text-xs cursor-pointer hover:bg-muted/60 focus:outline-none"
                  >
                    {assetTypes.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                  <svg
                    viewBox="0 0 16 16"
                    className="pointer-events-none absolute right-2 h-3.5 w-3.5 text-muted-foreground"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.75"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M4.5 6.5 8 10l3.5-3.5" />
                  </svg>
                </div>
                <div ref={tickerBoxRef} className="relative inline-flex items-center">
                  <button
                    type="button"
                    aria-label="Ticker"
                    onClick={() => {
                      setTickerOpen((v) => !v);
                      setTickerQuery('');
                    }}
                    className="inline-flex h-8 min-w-20 items-center justify-between gap-2 rounded-md border bg-background px-2.5 font-mono text-xs cursor-pointer hover:bg-muted/60 focus:outline-none"
                  >
                    <span>{ticker || 'Ticker'}</span>
                    <svg
                      viewBox="0 0 16 16"
                      className="h-3.5 w-3.5 text-muted-foreground"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.75"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M4.5 6.5 8 10l3.5-3.5" />
                    </svg>
                  </button>
                  {tickerOpen && (
                    <div className="absolute left-0 top-full z-50 mt-1 w-80 rounded-md border bg-background p-1.5 shadow-md">
                      <input
                        type="text"
                        autoFocus
                        value={tickerQuery}
                        onChange={(e) => setTickerQuery(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') setTickerOpen(false);
                          else if (e.key === 'Enter' && filteredTickers.length > 0) {
                            setTicker(filteredTickers[0]);
                            setTickerOpen(false);
                          }
                        }}
                        placeholder="Search symbol or name (e.g. vanguard bond)"
                        className="mb-1.5 h-8 w-full rounded border bg-background px-2 text-xs focus:outline-none"
                      />
                      <div className="max-h-64 overflow-y-auto">
                        {filteredTickers.length === 0 ? (
                          <div className="px-2 py-2 text-xs text-muted-foreground">
                            No matches
                          </div>
                        ) : (
                          filteredTickers.map((t) => (
                            <button
                              key={t}
                              type="button"
                              onClick={() => {
                                setTicker(t);
                                setTickerOpen(false);
                              }}
                              className={`flex w-full items-baseline justify-between gap-2 rounded px-2 py-1 text-left text-xs hover:bg-muted ${
                                t === ticker ? 'bg-muted font-medium' : ''
                              }`}
                            >
                              <span className="shrink-0 font-mono">{t}</span>
                              <span className="truncate text-[11px] text-muted-foreground">
                                {assetsMap[t]?.name ?? ''}
                              </span>
                            </button>
                          ))
                        )}
                      </div>
                    </div>
                  )}
                </div>
                <details
                  ref={indicatorsRef}
                  className="relative"
                  onMouseEnter={() => {
                    if (indicatorsTimer.current)
                      window.clearTimeout(indicatorsTimer.current);
                  }}
                  onMouseLeave={() => {
                    if (indicatorsTimer.current)
                      window.clearTimeout(indicatorsTimer.current);
                    indicatorsTimer.current = window.setTimeout(() => {
                      if (indicatorsRef.current)
                        indicatorsRef.current.open = false;
                    }, 1000);
                  }}
                >
                  <summary
                    title="Indicators"
                    aria-label="Indicators"
                    className="flex h-8 w-8 cursor-pointer list-none items-center justify-center rounded-md border bg-background select-none hover:bg-muted"
                  >
                    <svg
                      viewBox="0 0 16 16"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      className="h-3.5 w-3.5"
                    >
                      <path d="M2 12l3.5-4 3 2.5L14 4" />
                      <path d="M11 4h3v3" />
                    </svg>
                  </summary>
                  <div className="absolute left-0 z-50 mt-1 w-52 space-y-1 rounded-md border bg-background p-2 shadow-md">
                    <div className="px-1 pt-0.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                      Indicators
                    </div>
                    {INDICATORS.map((ind) => (
                      <label
                        key={ind.key}
                        className="group relative flex cursor-pointer items-center gap-2 rounded px-1 py-1 font-mono text-xs hover:bg-muted"
                      >
                        <input
                          type="checkbox"
                          checked={indicators[ind.key]}
                          onChange={() =>
                            setIndicators((prev) => {
                              const single: Indicator[] = [
                                'rsi',
                                'stoch',
                                'cci',
                                'atr',
                                'obv',
                                'adx',
                              ];
                              if (single.includes(ind.key)) {
                                const next = !prev[ind.key];
                                return {
                                  ...prev,
                                  rsi: false,
                                  stoch: false,
                                  cci: false,
                                  atr: false,
                                  obv: false,
                                  adx: false,
                                  [ind.key]: next,
                                };
                              }
                              return { ...prev, [ind.key]: !prev[ind.key] };
                            })
                          }
                        />
                        <span>{ind.label}</span>
                        <span className="pointer-events-none invisible absolute left-full top-0 z-50 ml-2 w-64 rounded-md border bg-background p-2 font-sans text-[11px] font-normal leading-snug text-foreground shadow-md group-hover:visible">
                          {ind.tip}
                        </span>
                      </label>
                    ))}
                    <div className="mt-2 border-t pt-1.5">
                      <div className="px-1 pb-0.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                        Strategy
                      </div>
                      {STRATEGIES.filter((s) => s.key !== 'none').map((s) => (
                        <label
                          key={s.key}
                          className="flex cursor-pointer items-center gap-2 rounded px-1 py-1 font-mono text-xs hover:bg-muted"
                        >
                          <input
                            type="checkbox"
                            checked={strategy === s.key}
                            onChange={() =>
                              setStrategy((prev) =>
                                prev === s.key ? 'none' : s.key,
                              )
                            }
                          />
                          <span>{s.label}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                </details>
                {assetsMap[ticker] && (
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <span className="font-medium text-foreground">
                      {assetsMap[ticker].name}
                    </span>
                    <span>·</span>
                    <span className="font-mono">
                      {assetsMap[ticker].exchange}
                    </span>
                  </div>
                )}
                <div className="ml-auto flex items-center gap-2">
                  <button
                    type="button"
                    title="Hourly candles"
                    onClick={() =>
                      setBarsInterval((prev) => (prev === '1H' ? '1D' : '1H'))
                    }
                    className={`h-7 rounded-md px-2 font-mono text-xs font-medium transition-colors ${
                      barsInterval === '1H'
                        ? 'border bg-muted text-foreground'
                        : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'
                    }`}
                  >
                    H
                  </button>
                  <span className="h-4 w-px bg-border" aria-hidden="true" />
                  <div className="flex items-center gap-1">
                    {(
                      [
                        ['1D', 1],
                        ['1W', 7],
                        ['1M', 30],
                        ['3M', 90],
                      ] as const
                    ).map(([label, days]) => (
                      <button
                        key={label}
                        type="button"
                        onClick={() => setBarsDays(days)}
                        className={`h-7 rounded-md px-2 font-mono text-xs font-medium transition-colors ${
                          barsDays === days
                            ? 'border bg-muted text-foreground'
                            : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
              <CandlestickChart
                rows={barRows}
                intraday={barsInterval === '1H'}
                days={barsDays}
                signals={showSignals ? signals : NO_SIGNALS}
                error={barsError}
                indicators={indicators}
                onToggleMacd={() =>
                  setIndicators((prev) => ({ ...prev, macd: !prev.macd }))
                }
              />
            </div>
          </main>
        ) : tab === 'glossary-indicators' ? (
          <main className="flex-1 overflow-y-auto p-6">
            <div className="mx-auto max-w-4xl space-y-4">
              <div>
                <h1 className="text-lg font-semibold tracking-tight">
                  Indicators
                </h1>
                <p className="text-xs text-muted-foreground">
                  All technical indicators available on the Candlesticks chart.
                  Computed on full loaded history so warm-up windows stay
                  accurate on short ranges.
                </p>
              </div>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {[
                  ...INDICATORS,
                  {
                    key: 'macd',
                    label: 'MACD (12, 26, 9)',
                    tip: 'Moving Average Convergence Divergence: EMA12 minus EMA26, with a 9-period EMA signal line and histogram in a lower pane.',
                  },
                ].map((ind) => (
                  <div
                    key={ind.key}
                    className="rounded-lg border bg-card p-3.5 space-y-1"
                  >
                    <div className="font-mono text-xs font-semibold">
                      {ind.label}
                    </div>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      {ind.tip}
                    </p>
                  </div>
                ))}
              </div>
            </div>
          </main>
        ) : tab === 'glossary-strategies' ? (
          <main className="flex-1 overflow-y-auto p-6">
            <div className="mx-auto max-w-4xl space-y-4">
              <div>
                <h1 className="text-lg font-semibold tracking-tight">
                  Strategies
                </h1>
                <p className="text-xs text-muted-foreground">
                  Trading rules replayed as simulated signals on the chart.
                  Currently read-only; no live orders are sent.
                </p>
              </div>
              <div className="rounded-lg border bg-card p-5 space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="font-mono text-sm font-semibold">
                    Scherman (Market-on-Close Mean Reversion)
                  </h2>
                  <button
                    type="button"
                    onClick={() => setShowStrategyCode((v) => !v)}
                    title="View source code"
                    className="rounded border bg-background px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    &lt;/&gt; src
                  </button>
                </div>
                {showStrategyCode && (
                  <pre className="overflow-x-auto rounded-md border bg-neutral-50 p-3.5 font-mono text-[11px] leading-relaxed text-neutral-800">
                    <code>{highlightPython(SCHERMAN_CODE)}</code>
                  </pre>
                )}

                <div className="space-y-1">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Origin
                  </h3>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    Based on the public market-on-close pattern described by
                    Iván Scherman in his 2024 Business Insider interview (a
                    simplified SPY ETF replica; his 2023 World Cup futures
                    models are not published). Designed to buy short-term
                    pullbacks inside a rising long-term trend and exit on a
                    quick bounce.
                  </p>
                </div>

                <div className="space-y-1">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Rules
                  </h3>
                  <ul className="list-disc space-y-1 pl-4 text-xs text-muted-foreground">
                    <li>
                      <span className="font-medium text-foreground">
                        Trend filter:
                      </span>{' '}
                      today&apos;s 200-bar SMA must be strictly above
                      yesterday&apos;s 200-bar SMA.
                    </li>
                    <li>
                      <span className="font-medium text-foreground">
                        Buy (entry):
                      </span>{' '}
                      flat, trend is on, and 3 consecutive down closes (each
                      close lower than the previous).
                    </li>
                    <li>
                      <span className="font-medium text-foreground">
                        Sell (exit):
                      </span>{' '}
                      in position and close rises above the 5-bar SMA.
                    </li>
                    <li>
                      <span className="font-medium text-foreground">
                        Positioning:
                      </span>{' '}
                      long-only, one position at a time, no stop-loss, no
                      margin.
                    </li>
                  </ul>
                </div>

                <div className="space-y-1">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Code &amp; Simulation
                  </h3>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    <code className="font-mono text-foreground">decide()</code>{' '}
                    evaluates one bar from prior closes + current close +
                    position state and returns{' '}
                    <code className="font-mono text-foreground">
                      buy | sell | hold
                    </code>{' '}
                    with a reason.{' '}
                    <code className="font-mono text-foreground">replay()</code>{' '}
                    walks confirmed bars in order (skipping today&apos;s
                    unfinished bar) and records simulated fills at each
                    bar&apos;s close. On the chart, green/red triangles sit at
                    the top, black dots mark exact entry/exit prices, shaded
                    boxes show trade PnL, and the top bar summarizes compounded
                    net % for 1W, 1M, 3M, and All.
                  </p>
                </div>
              </div>
            </div>
          </main>
        ) : (
          <main className="flex-1 p-6">
            <div className="mx-auto max-w-6xl space-y-6">
              <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
                <StepAreaChart
                  title="Hourly runs - 7 days"
                  rows={hourlyRows}
                  error={dashError}
                />
                <StepAreaChart
                  title="Daily runs - 7 days"
                  rows={dailyRows}
                  error={dashError}
                />
                {(() => {
                  const hMax = hourlyCostRows
                    ? Math.max(...hourlyCostRows.map((r) => r.bars), 0)
                    : 0;
                  const dMax = dailyCostRows
                    ? Math.max(...dailyCostRows.map((r) => r.bars), 0)
                    : 0;
                  const hTotal = hourlyCostRows
                    ? hourlyCostRows.reduce((s, r) => s + r.bars, 0)
                    : null;
                  const dTotal = dailyCostRows
                    ? dailyCostRows.reduce((s, r) => s + r.bars, 0)
                    : null;
                  return (
                    <>
                      <StepAreaChart
                        title={`Hourly cost - 7 days${hTotal !== null ? ` ($${hTotal.toFixed(4)})` : ''}`}
                        rows={hourlyCostRows}
                        error={costError}
                        unit="USD"
                        yMax={hMax > 0 ? hMax * 1.25 : 0.0001}
                        compact
                      />
                      <StepAreaChart
                        title={`Daily cost - 7 days${dTotal !== null ? ` ($${dTotal.toFixed(4)})` : ''}`}
                        rows={dailyCostRows}
                        error={costError}
                        unit="USD"
                        yMax={dMax > 0 ? dMax * 1.25 : 0.0001}
                        compact
                      />
                    </>
                  );
                })()}
              </div>
              {(lastRuns.hourly || lastRuns.daily) && (
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                  {(
                    [
                      ['Hourly lag', 'hourly', lastRuns.hourly],
                      ['Daily lag', 'daily', lastRuns.daily],
                    ] as const
                  ).map(([label, kind, ts]) => {
                    if (!ts) return null;
                    const d = new Date(ts);
                    if (Number.isNaN(d.getTime())) return null;
                    const lagH = scheduleLagHours(kind, d);
                    return (
                      <div
                        key={label}
                        className="flex items-center justify-between rounded-lg border bg-card px-4 py-2.5 text-xs text-muted-foreground"
                      >
                        <span>{label}</span>
                        <span className="font-mono font-medium text-foreground">
                          {lagH.toFixed(1)} h
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </main>
        )}
      </div>
    </div>
  );
}
