import { useCallback, useEffect, useState } from 'react';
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
type SchemaMap = Record<string, string[]>;
type Tab = 'health' | 'sql';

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
