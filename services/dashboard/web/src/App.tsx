import { useCallback, useEffect, useState } from 'react';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

function Tip({ text }: { text: string }) {
  return (
    <span className="invisible absolute left-0 top-full z-50 mt-1 w-64 rounded-md border bg-background p-2 font-sans text-[11px] font-normal normal-case leading-snug tracking-normal text-foreground shadow-md group-hover:visible">
      {text}
    </span>
  );
}

const DEFAULT_SQL = `SELECT job, status, detail, started_at, finished_at
FROM ext_run
ORDER BY started_at DESC
LIMIT 50`;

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
  WHERE job = 'hourly_bar'
    AND status != 'ok'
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
  WHERE job = 'daily_bar'
    AND status != 'ok'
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

const HOURLY_ERRORS_7D_SQL = `WITH hours AS (
  SELECT hr
  FROM UNNEST(GENERATE_TIMESTAMP_ARRAY(
    TIMESTAMP_TRUNC(TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 7 DAY), HOUR),
    TIMESTAMP_TRUNC(CURRENT_TIMESTAMP(), HOUR),
    INTERVAL 1 HOUR
  )) AS hr
),
errs AS (
  SELECT TIMESTAMP_TRUNC(started_at, HOUR) AS hr, COUNT(*) AS bars
  FROM ext_run
  WHERE job = 'hourly_bar'
    AND status != 'ok'
    AND started_at >= TIMESTAMP_TRUNC(TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 7 DAY), HOUR)
  GROUP BY 1
)
SELECT
  FORMAT_TIMESTAMP('%m-%d %H:00', hours.hr) AS label,
  COALESCE(errs.bars, 0) AS bars,
  0 AS errors
FROM hours
LEFT JOIN errs USING (hr)
ORDER BY hours.hr ASC`;

const DAILY_ERRORS_7D_SQL = `WITH days AS (
  SELECT d
  FROM UNNEST(GENERATE_DATE_ARRAY(DATE_SUB(CURRENT_DATE(), INTERVAL 7 DAY), CURRENT_DATE())) AS d
),
errs AS (
  SELECT DATE(started_at) AS d, COUNT(*) AS bars
  FROM ext_run
  WHERE job = 'daily_bar'
    AND status != 'ok'
    AND started_at >= TIMESTAMP(DATE_SUB(CURRENT_DATE(), INTERVAL 7 DAY))
  GROUP BY 1
)
SELECT
  FORMAT_DATE('%m-%d', days.d) AS label,
  COALESCE(errs.bars, 0) AS bars,
  0 AS errors
FROM days
LEFT JOIN errs USING (d)
ORDER BY days.d ASC`;

const LAYER_ORDER = ['external', 'staging', 'intermediate', 'mart'];

type QueryResult = { columns: string[]; rows: Record<string, unknown>[] };
type SeriesPoint = { label: string; bars: number; errors: number };
type BarPoint = {
  label: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};
type SchemaMap = Record<string, string[]>;
type Tab = 'health' | 'bars' | 'sql';

const TICKERS_SQL = `SELECT DISTINCT symbol
FROM ext_bar
WHERE timeframe = '1Hour'
  AND ts >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 7 DAY)
ORDER BY symbol`;

function CandlestickChart({
  ticker,
  days,
  rows,
  error,
}: {
  ticker: string;
  days: number;
  rows: BarPoint[] | null;
  error: string;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const W = 960;
  const H = 320;
  const PRICE_H = 240;
  const VOL_TOP = 256;
  const VOL_H = H - VOL_TOP;

  const hovered = rows && hoverIdx !== null ? rows[hoverIdx] : null;
  const last = rows && rows.length > 0 ? rows[rows.length - 1] : null;

  const period = 20;
  const sma: number[] = [];
  const ema: number[] = [];
  const bbUpper: number[] = [];
  const bbLower: number[] = [];
  const rsi: number[] = [];
  const macdLine: number[] = [];
  const macdSignal: number[] = [];
  const macdHist: number[] = [];
  const atr: number[] = [];
  const obv: number[] = [];
  const adx: number[] = [];

  if (rows && rows.length > 0) {
    const calcEma = (vals: number[], p: number) => {
      const k = 2 / (p + 1);
      const out: number[] = [];
      for (let i = 0; i < vals.length; i++) {
        out.push(i === 0 ? vals[i] : vals[i] * k + out[i - 1] * (1 - k));
      }
      return out;
    };

    const closes = rows.map((r) => r.close);
    let sum = 0;
    for (let i = 0; i < closes.length; i++) {
      sum += closes[i];
      if (i >= period) sum -= closes[i - period];
      const winLen = Math.min(i + 1, period);
      const mean = sum / winLen;
      sma.push(mean);
      let sq = 0;
      for (let j = i - winLen + 1; j <= i; j++) {
        const d = closes[j] - mean;
        sq += d * d;
      }
      const std = Math.sqrt(sq / winLen);
      bbUpper.push(mean + 2 * std);
      bbLower.push(mean - 2 * std);
    }
    ema.push(...calcEma(closes, period));

    // RSI(14) with Wilder smoothing
    const rsiP = 14;
    let avgGain = 0;
    let avgLoss = 0;
    rsi.push(50);
    for (let i = 1; i < closes.length; i++) {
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
      rsi.push(avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss));
    }

    // MACD(12, 26, 9)
    const ema12 = calcEma(closes, 12);
    const ema26 = calcEma(closes, 26);
    for (let i = 0; i < closes.length; i++) macdLine.push(ema12[i] - ema26[i]);
    macdSignal.push(...calcEma(macdLine, 9));
    for (let i = 0; i < closes.length; i++) macdHist.push(macdLine[i] - macdSignal[i]);

    // ATR(14) with Wilder smoothing
    const atrP = 14;
    for (let i = 0; i < rows.length; i++) {
      const tr =
        i === 0
          ? rows[i].high - rows[i].low
          : Math.max(
              rows[i].high - rows[i].low,
              Math.abs(rows[i].high - rows[i - 1].close),
              Math.abs(rows[i].low - rows[i - 1].close)
            );
      if (i === 0) atr.push(tr);
      else if (i < atrP) atr.push((atr[i - 1] * i + tr) / (i + 1));
      else atr.push((atr[i - 1] * (atrP - 1) + tr) / atrP);
    }

    // OBV
    for (let i = 0; i < rows.length; i++) {
      if (i === 0) obv.push(0);
      else if (rows[i].close > rows[i - 1].close) obv.push(obv[i - 1] + rows[i].volume);
      else if (rows[i].close < rows[i - 1].close) obv.push(obv[i - 1] - rows[i].volume);
      else obv.push(obv[i - 1]);
    }

    // ADX(14) with Wilder smoothing
    const adxP = 14;
    let sTr = 0;
    let sPlus = 0;
    let sMinus = 0;
    adx.push(0);
    for (let i = 1; i < rows.length; i++) {
      const upMove = rows[i].high - rows[i - 1].high;
      const downMove = rows[i - 1].low - rows[i].low;
      const plusDm = upMove > downMove && upMove > 0 ? upMove : 0;
      const minusDm = downMove > upMove && downMove > 0 ? downMove : 0;
      const tr = Math.max(
        rows[i].high - rows[i].low,
        Math.abs(rows[i].high - rows[i - 1].close),
        Math.abs(rows[i].low - rows[i - 1].close)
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
      const dx = pDi + mDi > 0 ? (100 * Math.abs(pDi - mDi)) / (pDi + mDi) : 0;
      adx.push(i <= adxP ? dx : (adx[i - 1] * (adxP - 1) + dx) / adxP);
    }
  }

  return (
    <div className="space-y-2">
      <div className="flex items-baseline justify-between gap-4">
        <div className="flex items-center gap-3">
          <span className="flex items-center gap-2 font-mono text-[10px] text-muted-foreground">
            <span className="group relative inline-flex cursor-help items-center gap-1">
              <span className="inline-block h-0.5 w-3 bg-[#0a0a0a]" />
              SMA20
              <Tip text="Simple Moving Average (20 bars): average closing price over the last 20 periods." />
            </span>
            <span className="group relative inline-flex cursor-help items-center gap-1">
              <span className="inline-block h-0.5 w-3 bg-[#2563eb]" />
              EMA20
              <Tip text="Exponential Moving Average (20 bars): moving average giving more weight to recent prices." />
            </span>
            <span className="group relative inline-flex cursor-help items-center gap-1">
              <span className="inline-block h-0.5 w-3 border-t border-dashed border-[#a3a3a3]" />
              BB(20,2)
              <Tip text="Bollinger Bands (20, 2σ): volatility envelope 2 standard deviations above and below SMA20." />
            </span>
          </span>
        </div>
        <span className="font-mono text-xs tabular-nums whitespace-pre text-muted-foreground">
          {hovered && hoverIdx !== null
            ? `${hovered.label} · O ${hovered.open.toFixed(2).padStart(7)} H ${hovered.high.toFixed(2).padStart(7)} L ${hovered.low.toFixed(2).padStart(7)} C ${hovered.close.toFixed(2).padStart(7)} · SMA ${sma[hoverIdx].toFixed(2).padStart(7)} · EMA ${ema[hoverIdx].toFixed(2).padStart(7)} · RSI ${rsi[hoverIdx].toFixed(1).padStart(5)} · MACD ${macdLine[hoverIdx].toFixed(2).padStart(6)} · Vol ${String(Math.round(hovered.volume)).padStart(9)}`
            : last
              ? `Close ${last.close.toFixed(2)} · ${rows!.length} bars`
              : ''}
        </span>
      </div>

      <div className="rounded-lg border p-4">
        {error && <p className="text-sm text-destructive">{error}</p>}
        {!rows && !error && <p className="text-sm text-muted-foreground">Loading...</p>}
        {rows && rows.length === 0 && (
          <p className="text-sm text-muted-foreground">No bars in the last 7 days.</p>
        )}
        {rows && rows.length > 0 && (() => {
          const n = rows.length;
          const stepW = W / n;
          const bodyW = Math.max(1.5, stepW * 0.62);
          const minLow = Math.min(...rows.map((r) => r.low), ...bbLower);
          const maxHigh = Math.max(...rows.map((r) => r.high), ...bbUpper);
          const span = Math.max(maxHigh - minLow, 0.01);
          const maxVol = Math.max(...rows.map((r) => r.volume), 1);
          const yPrice = (v: number) => 8 + ((maxHigh - v) / span) * (PRICE_H - 16);
          const xTicks = [0, 0.25, 0.5, 0.75, 1].map((t) =>
            rows[Math.min(n - 1, Math.round(t * (n - 1)))].label
          );

          const maxMacd = Math.max(
            ...macdLine.map(Math.abs),
            ...macdSignal.map(Math.abs),
            ...macdHist.map(Math.abs),
            0.01
          );
          const maxAtr = Math.max(...atr, 0.01);
          const minObv = Math.min(...obv);
          const maxObv = Math.max(...obv);
          const obvSpan = Math.max(maxObv - minObv, 1);
          const SUB_H = 64;
          const yRsi = (v: number) => 4 + ((100 - v) / 100) * (SUB_H - 8);
          const yMacd = (v: number) => SUB_H / 2 - (v / maxMacd) * (SUB_H / 2 - 6);
          const yAtr = (v: number) => SUB_H - 4 - (v / maxAtr) * (SUB_H - 8);
          const yObv = (v: number) => SUB_H - 4 - ((v - minObv) / obvSpan) * (SUB_H - 8);
          const yAdx = (v: number) => 4 + ((100 - v) / 100) * (SUB_H - 8);
          const fmtCompact = (v: number) => {
            const abs = Math.abs(v);
            if (abs >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
            if (abs >= 1e3) return `${(v / 1e3).toFixed(0)}k`;
            return String(Math.round(v));
          };

          return (
            <div className="space-y-2">
              <div className="flex gap-2">
                <div className="flex h-56 flex-col justify-between pb-10 text-right font-mono text-[10px] text-muted-foreground">
                  <span>{maxHigh.toFixed(2)}</span>
                  <span>{((maxHigh + minLow) / 2).toFixed(2)}</span>
                  <span>{minLow.toFixed(2)}</span>
                </div>
                <div className="min-w-0 flex-1 space-y-1">
                  <svg
                    role="img"
                    aria-label={`${ticker} hourly bars, last ${days} days`}
                    viewBox={`0 0 ${W} ${H}`}
                    preserveAspectRatio="none"
                    className="h-56 w-full border-b"
                    onMouseLeave={() => setHoverIdx(null)}
                  >
                    <line x1={0} y1={8} x2={W} y2={8} stroke="#f0f0f0" strokeWidth="1" />
                    <line x1={0} y1={PRICE_H / 2} x2={W} y2={PRICE_H / 2} stroke="#f0f0f0" strokeWidth="1" />
                    <line x1={0} y1={PRICE_H - 8} x2={W} y2={PRICE_H - 8} stroke="#f0f0f0" strokeWidth="1" />
                    <polygon
                      fill="rgba(115, 115, 115, 0.08)"
                      points={[
                        ...bbUpper.map((v, i) => `${(i + 0.5) * stepW},${yPrice(v)}`),
                        ...bbLower
                          .map((v, i) => `${(i + 0.5) * stepW},${yPrice(v)}`)
                          .reverse(),
                      ].join(' ')}
                    />
                    <polyline
                      fill="none"
                      stroke="#a3a3a3"
                      strokeWidth="1"
                      strokeDasharray="3 3"
                      points={bbUpper.map((v, i) => `${(i + 0.5) * stepW},${yPrice(v)}`).join(' ')}
                    />
                    <polyline
                      fill="none"
                      stroke="#a3a3a3"
                      strokeWidth="1"
                      strokeDasharray="3 3"
                      points={bbLower.map((v, i) => `${(i + 0.5) * stepW},${yPrice(v)}`).join(' ')}
                    />
                    {rows.map((r, i) => {
                      const cx = (i + 0.5) * stepW;
                      const up = r.close >= r.open;
                      const color = up ? '#16a34a' : '#dc2626';
                      const yTop = yPrice(Math.max(r.open, r.close));
                      const yBot = yPrice(Math.min(r.open, r.close));
                      const vh = (r.volume / maxVol) * VOL_H;
                      return (
                        <g key={i}>
                          <rect
                            x={cx - bodyW / 2}
                            y={H - vh}
                            width={bodyW}
                            height={Math.max(vh, 0.5)}
                            fill="#e5e5e5"
                          />
                          <line
                            x1={cx}
                            y1={yPrice(r.high)}
                            x2={cx}
                            y2={yPrice(r.low)}
                            stroke={color}
                            strokeWidth="1"
                          />
                          <rect
                            x={cx - bodyW / 2}
                            y={yTop}
                            width={bodyW}
                            height={Math.max(yBot - yTop, 1)}
                            fill={color}
                          />
                        </g>
                      );
                    })}
                    <polyline
                      fill="none"
                      stroke="#0a0a0a"
                      strokeWidth="1.25"
                      points={sma.map((v, i) => `${(i + 0.5) * stepW},${yPrice(v)}`).join(' ')}
                    />
                    <polyline
                      fill="none"
                      stroke="#2563eb"
                      strokeWidth="1.25"
                      points={ema.map((v, i) => `${(i + 0.5) * stepW},${yPrice(v)}`).join(' ')}
                    />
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
                </div>
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between font-mono text-[10px] text-muted-foreground">
                  <span className="group relative cursor-help">
                    RSI (14)
                    <Tip text="Relative Strength Index (14): momentum oscillator (0–100). Above 70 = overbought, below 30 = oversold." />
                  </span>
                  <span>
                    {hoverIdx !== null
                      ? rsi[hoverIdx].toFixed(1)
                      : rsi[rsi.length - 1].toFixed(1)}
                  </span>
                </div>
                <div className="flex gap-2">
                  <div className="flex h-14 w-10 flex-col justify-between text-right font-mono text-[10px] text-muted-foreground">
                    <span>70</span>
                    <span>30</span>
                  </div>
                  <svg
                    viewBox={`0 0 ${W} ${SUB_H}`}
                    preserveAspectRatio="none"
                    className="h-14 min-w-0 flex-1 border-b"
                    onMouseLeave={() => setHoverIdx(null)}
                  >
                    <line x1={0} y1={yRsi(70)} x2={W} y2={yRsi(70)} stroke="#e5e5e5" strokeDasharray="3 3" />
                    <line x1={0} y1={yRsi(30)} x2={W} y2={yRsi(30)} stroke="#e5e5e5" strokeDasharray="3 3" />
                    <polyline
                      fill="none"
                      stroke="#0a0a0a"
                      strokeWidth="1.25"
                      points={rsi.map((v, i) => `${(i + 0.5) * stepW},${yRsi(v)}`).join(' ')}
                    />
                    {hoverIdx !== null && (
                      <line
                        x1={(hoverIdx + 0.5) * stepW}
                        y1={0}
                        x2={(hoverIdx + 0.5) * stepW}
                        y2={SUB_H}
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
                        height={SUB_H}
                        fill="transparent"
                        onMouseEnter={() => setHoverIdx(i)}
                      />
                    ))}
                  </svg>
                </div>
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between font-mono text-[10px] text-muted-foreground">
                  <span className="flex items-center gap-2">
                    <span className="group relative cursor-help">
                      MACD (12, 26, 9)
                      <Tip text="Moving Average Convergence Divergence: EMA12 minus EMA26, with a 9-period signal line and histogram." />
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <span className="inline-block h-0.5 w-3 bg-[#0a0a0a]" />
                      MACD
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <span className="inline-block h-0.5 w-3 bg-[#2563eb]" />
                      Signal
                    </span>
                  </span>
                  <span>
                    {hoverIdx !== null
                      ? `${macdLine[hoverIdx].toFixed(2)} / ${macdSignal[hoverIdx].toFixed(2)}`
                      : `${macdLine[macdLine.length - 1].toFixed(2)} / ${macdSignal[macdSignal.length - 1].toFixed(2)}`}
                  </span>
                </div>
                <div className="flex gap-2">
                  <div className="flex h-14 w-10 flex-col justify-between text-right font-mono text-[10px] text-muted-foreground">
                    <span>{maxMacd.toFixed(2)}</span>
                    <span>0</span>
                    <span>{(-maxMacd).toFixed(2)}</span>
                  </div>
                  <div className="min-w-0 flex-1 space-y-1">
                    <svg
                      viewBox={`0 0 ${W} ${SUB_H}`}
                      preserveAspectRatio="none"
                      className="h-14 w-full border-b"
                      onMouseLeave={() => setHoverIdx(null)}
                    >
                      <line x1={0} y1={SUB_H / 2} x2={W} y2={SUB_H / 2} stroke="#e5e5e5" strokeWidth="1" />
                      {macdHist.map((v, i) => {
                        const y0 = SUB_H / 2;
                        const y1 = yMacd(v);
                        return (
                          <rect
                            key={i}
                            x={(i + 0.5) * stepW - bodyW / 2}
                            y={Math.min(y0, y1)}
                            width={bodyW}
                            height={Math.max(Math.abs(y1 - y0), 0.5)}
                            fill={v >= 0 ? '#86efac' : '#fca5a5'}
                          />
                        );
                      })}
                      <polyline
                        fill="none"
                        stroke="#0a0a0a"
                        strokeWidth="1.25"
                        points={macdLine.map((v, i) => `${(i + 0.5) * stepW},${yMacd(v)}`).join(' ')}
                      />
                      <polyline
                        fill="none"
                        stroke="#2563eb"
                        strokeWidth="1.25"
                        points={macdSignal.map((v, i) => `${(i + 0.5) * stepW},${yMacd(v)}`).join(' ')}
                      />
                      {hoverIdx !== null && (
                        <line
                          x1={(hoverIdx + 0.5) * stepW}
                          y1={0}
                          x2={(hoverIdx + 0.5) * stepW}
                          y2={SUB_H}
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
                          height={SUB_H}
                          fill="transparent"
                          onMouseEnter={() => setHoverIdx(i)}
                        />
                      ))}
                    </svg>
                  </div>
                </div>
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between font-mono text-[10px] text-muted-foreground">
                  <span className="group relative cursor-help">
                    ATR (14)
                    <Tip text="Average True Range (14): average price volatility per bar, in price units." />
                  </span>
                  <span>
                    {hoverIdx !== null
                      ? atr[hoverIdx].toFixed(2)
                      : atr[atr.length - 1].toFixed(2)}
                  </span>
                </div>
                <div className="flex gap-2">
                  <div className="flex h-14 w-10 flex-col justify-between text-right font-mono text-[10px] text-muted-foreground">
                    <span>{maxAtr.toFixed(2)}</span>
                    <span>0</span>
                  </div>
                  <div className="min-w-0 flex-1 space-y-1">
                    <svg
                      viewBox={`0 0 ${W} ${SUB_H}`}
                      preserveAspectRatio="none"
                      className="h-14 w-full border-b"
                      onMouseLeave={() => setHoverIdx(null)}
                    >
                      <polyline
                        fill="none"
                        stroke="#0a0a0a"
                        strokeWidth="1.25"
                        points={atr.map((v, i) => `${(i + 0.5) * stepW},${yAtr(v)}`).join(' ')}
                      />
                      {hoverIdx !== null && (
                        <line
                          x1={(hoverIdx + 0.5) * stepW}
                          y1={0}
                          x2={(hoverIdx + 0.5) * stepW}
                          y2={SUB_H}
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
                          height={SUB_H}
                          fill="transparent"
                          onMouseEnter={() => setHoverIdx(i)}
                        />
                      ))}
                    </svg>
                  </div>
                </div>
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between font-mono text-[10px] text-muted-foreground">
                  <span className="group relative cursor-help">
                    OBV
                    <Tip text="On-Balance Volume: cumulative volume added on up closes and subtracted on down closes." />
                  </span>
                  <span>
                    {fmtCompact(hoverIdx !== null ? obv[hoverIdx] : obv[obv.length - 1])}
                  </span>
                </div>
                <div className="flex gap-2">
                  <div className="flex h-12 w-10 flex-col justify-between text-right font-mono text-[10px] text-muted-foreground">
                    <span>{fmtCompact(maxObv)}</span>
                    <span>{fmtCompact(minObv)}</span>
                  </div>
                  <svg
                    viewBox={`0 0 ${W} ${SUB_H}`}
                    preserveAspectRatio="none"
                    className="h-12 min-w-0 flex-1 border-b"
                    onMouseLeave={() => setHoverIdx(null)}
                  >
                    <polyline
                      fill="none"
                      stroke="#0a0a0a"
                      strokeWidth="1.25"
                      points={obv.map((v, i) => `${(i + 0.5) * stepW},${yObv(v)}`).join(' ')}
                    />
                    {hoverIdx !== null && (
                      <line
                        x1={(hoverIdx + 0.5) * stepW}
                        y1={0}
                        x2={(hoverIdx + 0.5) * stepW}
                        y2={SUB_H}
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
                        height={SUB_H}
                        fill="transparent"
                        onMouseEnter={() => setHoverIdx(i)}
                      />
                    ))}
                  </svg>
                </div>
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between font-mono text-[10px] text-muted-foreground">
                  <span className="group relative cursor-help">
                    ADX (14)
                    <Tip text="Average Directional Index (14): trend strength (0–100), regardless of direction. Above 25 = strong trend." />
                  </span>
                  <span>
                    {hoverIdx !== null
                      ? adx[hoverIdx].toFixed(1)
                      : adx[adx.length - 1].toFixed(1)}
                  </span>
                </div>
                <div className="flex gap-2">
                  <div className="flex h-12 w-10 flex-col justify-between text-right font-mono text-[10px] text-muted-foreground">
                    <span>100</span>
                    <span>25</span>
                  </div>
                  <div className="min-w-0 flex-1 space-y-1">
                    <svg
                      viewBox={`0 0 ${W} ${SUB_H}`}
                      preserveAspectRatio="none"
                      className="h-12 w-full border-b"
                      onMouseLeave={() => setHoverIdx(null)}
                    >
                      <line x1={0} y1={yAdx(25)} x2={W} y2={yAdx(25)} stroke="#e5e5e5" strokeDasharray="3 3" />
                      <polyline
                        fill="none"
                        stroke="#0a0a0a"
                        strokeWidth="1.25"
                        points={adx.map((v, i) => `${(i + 0.5) * stepW},${yAdx(v)}`).join(' ')}
                      />
                      {hoverIdx !== null && (
                        <line
                          x1={(hoverIdx + 0.5) * stepW}
                          y1={0}
                          x2={(hoverIdx + 0.5) * stepW}
                          y2={SUB_H}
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
                          height={SUB_H}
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
              </div>
            </div>
          );
        })()}
      </div>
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
}: {
  title: string;
  rows: SeriesPoint[] | null;
  error: string;
  unit?: string;
  fill?: string;
  stroke?: string;
  compact?: boolean;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const W = 800;
  const H = compact ? 100 : 200;
  const hClass = compact ? 'h-24' : 'h-48';
  const total = rows ? rows.reduce((acc, r) => acc + r.bars, 0) : 0;
  const totalErrors = rows ? rows.reduce((acc, r) => acc + r.errors, 0) : 0;
  const maxVal = rows ? Math.max(...rows.map((r) => r.bars), 1) : 1;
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
        {!rows && !error && <p className="text-sm text-muted-foreground">Loading...</p>}
        {rows && rows.length > 0 && (() => {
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
          const xTicks = [0, 0.25, 0.5, 0.75, 1].map((t) =>
            rows[Math.min(n - 1, Math.round(t * (n - 1)))].label
          );

          return (
            <div className="flex gap-2">
              <div className={`flex ${hClass} flex-col justify-between text-right font-mono text-[10px] text-muted-foreground`}>
                <span>{maxVal.toLocaleString()}</span>
                {!compact && <span>{Math.round(maxVal / 2).toLocaleString()}</span>}
                <span>0</span>
              </div>
              <div className="min-w-0 flex-1 space-y-1">
                <svg
                  viewBox={`0 0 ${W} ${H}`}
                  preserveAspectRatio="none"
                  className={`${hClass} w-full border-b`}
                  onMouseLeave={() => setHoverIdx(null)}
                >
                  <line x1={0} y1={yOf(maxVal)} x2={W} y2={yOf(maxVal)} stroke="#f0f0f0" strokeWidth="1" />
                  <line x1={0} y1={yOf(maxVal / 2)} x2={W} y2={yOf(maxVal / 2)} stroke="#f0f0f0" strokeWidth="1" />
                  <path d={stepArea} fill={fill} />
                  <path d={stepLine} fill="none" stroke={stroke} strokeWidth="1" />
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
                    ) : null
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
  const [tab, setTab] = useState<Tab>('health');
  const [schemaOpen, setSchemaOpen] = useState(true);
  const [schema, setSchema] = useState<SchemaMap>({});
  const [openDatasets, setOpenDatasets] = useState<Record<string, boolean>>({ external: true });
  const [sql, setSql] = useState(DEFAULT_SQL);
  const [result, setResult] = useState<QueryResult | null>(null);
  const [error, setError] = useState('');
  const [hourlyRows, setHourlyRows] = useState<SeriesPoint[] | null>(null);
  const [dailyRows, setDailyRows] = useState<SeriesPoint[] | null>(null);
  const [hourlyErrRows, setHourlyErrRows] = useState<SeriesPoint[] | null>(null);
  const [dailyErrRows, setDailyErrRows] = useState<SeriesPoint[] | null>(null);
  const [dashError, setDashError] = useState('');
  const [tickers, setTickers] = useState<string[]>([]);
  const [ticker, setTicker] = useState('');
  const [barsDays, setBarsDays] = useState(7);
  const [barRows, setBarRows] = useState<BarPoint[] | null>(null);
  const [assetInfo, setAssetInfo] = useState<QueryResult | null>(null);
  const [barsError, setBarsError] = useState('');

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
    const runSeries = (q: string) =>
      fetch('/api/sql', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql: q }),
      })
        .then(async (r) => {
          if (!r.ok) throw new Error(await r.text());
          return r.json() as Promise<QueryResult>;
        })
        .then((d) =>
          d.rows.map((r) => ({
            label: String(r.label ?? ''),
            bars: Number(r.bars ?? 0),
            errors: Number(r.errors ?? 0),
          }))
        );

    Promise.all([
      runSeries(HOURLY_7D_SQL),
      runSeries(DAILY_7D_SQL),
      runSeries(HOURLY_ERRORS_7D_SQL),
      runSeries(DAILY_ERRORS_7D_SQL),
    ])
      .then(([h, d, he, de]) => {
        setHourlyRows(h);
        setDailyRows(d);
        setHourlyErrRows(he);
        setDailyErrRows(de);
      })
      .catch((e) => setDashError(String(e instanceof Error ? e.message : e)));
  }, [signedIn, tab]);

  useEffect(() => {
    if (!signedIn || tab !== 'bars' || tickers.length > 0) return;
    fetch('/api/sql', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql: TICKERS_SQL }),
    })
      .then(async (r) => {
        if (!r.ok) throw new Error(await r.text());
        return r.json() as Promise<QueryResult>;
      })
      .then((d) => {
        const list = d.rows.map((r) => String(r.symbol ?? '')).filter(Boolean);
        setTickers(list);
        if (list.length > 0) setTicker((prev) => prev || (list.includes('SPY') ? 'SPY' : list[0]));
      })
      .catch((e) => setBarsError(String(e instanceof Error ? e.message : e)));
  }, [signedIn, tab, tickers.length]);

  useEffect(() => {
    if (!signedIn || tab !== 'bars' || !ticker || !/^[A-Z0-9._-]+$/.test(ticker)) return;
    setBarsError('');
    setBarRows(null);
    setAssetInfo(null);
    const barsQ = `SELECT
  FORMAT_TIMESTAMP('%m-%d %H:00', ts) AS label,
  open, high, low, close, volume
FROM ext_bar
WHERE timeframe = '1Hour'
  AND symbol = '${ticker}'
  AND ts >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL ${barsDays} DAY)
ORDER BY ts ASC`;
    const assetQ = `SELECT name, exchange, asset_class
FROM ext_asset
WHERE symbol = '${ticker}'
ORDER BY checked_at DESC
LIMIT 1`;
    const runQ = (q: string) =>
      fetch('/api/sql', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql: q }),
      }).then(async (r) => {
        if (!r.ok) throw new Error(await r.text());
        return r.json() as Promise<QueryResult>;
      });

    Promise.all([runQ(barsQ), runQ(assetQ)])
      .then(([barsData, assetData]) => {
        setBarRows(
          barsData.rows.map((r) => ({
            label: String(r.label ?? ''),
            open: Number(r.open ?? 0),
            high: Number(r.high ?? 0),
            low: Number(r.low ?? 0),
            close: Number(r.close ?? 0),
            volume: Number(r.volume ?? 0),
          }))
        );
        setAssetInfo(assetData);
      })
      .catch((e) => setBarsError(String(e instanceof Error ? e.message : e)));
  }, [signedIn, tab, ticker, barsDays]);

  if (email === null) {
    return null;
  }

  if (!signedIn) {
    return (
      <div className="flex min-h-screen flex-col bg-background text-foreground">
        <header className="border-b">
          <div className="mx-auto flex h-14 max-w-5xl items-center justify-between px-4">
            <span className="text-sm font-semibold tracking-tight">moneybot</span>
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
    if (ia !== -1 || ib !== -1) return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
    return a.localeCompare(b);
  });

  return (
    <div className="flex min-h-screen bg-background text-foreground">
      {sidebarOpen && (
        <aside className="flex w-48 shrink-0 flex-col border-r">
          <div className="flex h-14 items-center border-b px-4">
            <span className="text-sm font-semibold tracking-tight">moneybot</span>
          </div>
          <nav className="flex-1 p-2 text-sm">
            <button
              type="button"
              onClick={() => setDataOpen((v) => !v)}
              className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left font-medium hover:bg-muted"
            >
              <span>Data</span>
              <span className="text-xs text-muted-foreground">{dataOpen ? '▾' : '▸'}</span>
            </button>
            {dataOpen && (
              <div className="mt-1 space-y-0.5 pl-3">
                <button
                  type="button"
                  onClick={() => setTab('health')}
                  className={`flex w-full items-center rounded-md px-2 py-1.5 text-left text-xs font-medium ${
                    tab === 'health' ? 'bg-muted' : 'text-muted-foreground hover:bg-muted'
                  }`}
                >
                  Health
                </button>
                <button
                  type="button"
                  onClick={() => setTab('bars')}
                  className={`flex w-full items-center rounded-md px-2 py-1.5 text-left text-xs font-medium ${
                    tab === 'bars' ? 'bg-muted' : 'text-muted-foreground hover:bg-muted'
                  }`}
                >
                  Bars
                </button>
                <button
                  type="button"
                  onClick={() => setTab('sql')}
                  className={`flex w-full items-center rounded-md px-2 py-1.5 text-left text-xs font-medium ${
                    tab === 'sql' ? 'bg-muted' : 'text-muted-foreground hover:bg-muted'
                  }`}
                >
                  SQL
                </button>
              </div>
            )}
          </nav>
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
          <div className="flex items-center gap-3">
            <span className="text-sm text-muted-foreground">{email || 'local'}</span>
            {email ? (
              <a
                href="/?gcp-iap-mode=CLEAR_LOGIN_COOKIE"
                className="inline-flex h-8 items-center rounded-md border px-3 text-xs font-medium transition-colors hover:bg-muted"
              >
                Log out
              </a>
            ) : (
              <button
                type="button"
                onClick={() => setLocalSignedIn(false)}
                className="inline-flex h-8 items-center rounded-md border px-3 text-xs font-medium transition-colors hover:bg-muted"
              >
                Log out
              </button>
            )}
          </div>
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
                    <p className="px-2 py-1 text-muted-foreground">No schemas</p>
                  )}
                  {datasets.map((ds) => {
                    const open = Boolean(openDatasets[ds]);
                    return (
                      <div key={ds} className="mb-1">
                        <button
                          type="button"
                          onClick={() => setOpenDatasets((prev) => ({ ...prev, [ds]: !open }))}
                          className="flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left font-medium hover:bg-muted"
                        >
                          <span className="text-muted-foreground">{open ? '▾' : '▸'}</span>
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
                {error && <p className="p-4 text-sm text-destructive">{error}</p>}
                {!result && !error && <p className="p-4 text-sm text-muted-foreground">Loading...</p>}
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
          <main className="flex-1 p-4">
            <div className="mx-auto max-w-6xl space-y-2">
              <div className="flex flex-wrap items-center gap-3">
                <select
                  aria-label="Ticker"
                  value={ticker}
                  onChange={(e) => setTicker(e.target.value)}
                  className="h-8 rounded-md border bg-background px-2 font-mono text-xs focus:outline-none"
                >
                  {tickers.map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                </select>
                {assetInfo && assetInfo.rows[0] && (
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <span className="font-medium text-foreground">
                      {String(assetInfo.rows[0].name ?? '')}
                    </span>
                    <span>·</span>
                    <span className="font-mono">{String(assetInfo.rows[0].exchange ?? '')}</span>
                    <span>·</span>
                    <span className="font-mono">{String(assetInfo.rows[0].asset_class ?? '')}</span>
                  </div>
                )}
                <div className="ml-auto flex items-center gap-2">
                  <label htmlFor="days-slider" className="font-mono text-xs text-muted-foreground">
                    {barsDays}d
                  </label>
                  <input
                    id="days-slider"
                    type="range"
                    min={1}
                    max={30}
                    value={barsDays}
                    onChange={(e) => setBarsDays(Number(e.target.value))}
                    className="h-1.5 w-28 accent-primary"
                  />
                </div>
              </div>
              <CandlestickChart ticker={ticker || '...'} days={barsDays} rows={barRows} error={barsError} />
            </div>
          </main>
        ) : (
          <main className="flex-1 p-6">
            <div className="mx-auto grid max-w-6xl grid-cols-1 gap-6 lg:grid-cols-2">
              <StepAreaChart title="Hourly runs (7d)" rows={hourlyRows} error={dashError} />
              <StepAreaChart title="Daily runs (7d)" rows={dailyRows} error={dashError} />
              <StepAreaChart
                title="Hourly run errors (7d)"
                rows={hourlyErrRows}
                error={dashError}
                unit="errors"
                fill="#fee2e2"
                stroke="#dc2626"
                compact
              />
              <StepAreaChart
                title="Daily run errors (7d)"
                rows={dailyErrRows}
                error={dashError}
                unit="errors"
                fill="#fee2e2"
                stroke="#dc2626"
                compact
              />
            </div>
          </main>
        )}
      </div>
    </div>
  );
}
