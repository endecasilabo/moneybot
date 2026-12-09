import { useEffect, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

type Run = {
  job: string;
  status: string;
  detail: string;
  started_at: string;
  finished_at: string | null;
};

export default function App() {
  const [email, setEmail] = useState('');
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    fetch('/api/me')
      .then((r) => (r.ok ? r.json() : { email: '' }))
      .then((d) => setEmail(d.email || ''))
      .catch(() => {});

    fetch('/api/runs')
      .then(async (r) => {
        if (!r.ok) throw new Error(await r.text());
        return r.json();
      })
      .then(setRuns)
      .catch((e) => setError(String(e.message || e)));
  }, []);

  return (
    <div className="min-h-screen bg-background text-foreground">
      <header className="border-b">
        <div className="mx-auto flex h-14 max-w-5xl items-center justify-between px-4">
          <span className="text-sm font-semibold tracking-tight">moneybot</span>
          <span className="text-sm text-muted-foreground">{email || 'local'}</span>
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-4 py-8">
        <div className="mb-4 flex items-baseline justify-between">
          <h1 className="text-lg font-semibold tracking-tight">Runs</h1>
          <span className="text-xs text-muted-foreground">external.ext_run</span>
        </div>

        <div className="rounded-lg border">
          {error && <p className="p-4 text-sm text-destructive">{error}</p>}
          {!runs && !error && <p className="p-4 text-sm text-muted-foreground">Loading...</p>}
          {runs && runs.length === 0 && (
            <p className="p-4 text-sm text-muted-foreground">No runs yet.</p>
          )}
          {runs && runs.length > 0 && (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Job</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Detail</TableHead>
                  <TableHead>Started</TableHead>
                  <TableHead>Finished</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {runs.map((r) => (
                  <TableRow key={`${r.started_at}-${r.job}`}>
                    <TableCell className="font-mono text-xs">{r.job}</TableCell>
                    <TableCell>
                      <Badge
                        variant={
                          r.status === 'ok'
                            ? 'default'
                            : r.status === 'error'
                              ? 'destructive'
                              : 'secondary'
                        }
                      >
                        {r.status}
                      </Badge>
                    </TableCell>
                    <TableCell className="max-w-md whitespace-pre-wrap font-mono text-xs">
                      {r.detail}
                    </TableCell>
                    <TableCell className="whitespace-nowrap font-mono text-xs text-muted-foreground">
                      {r.started_at}
                    </TableCell>
                    <TableCell className="whitespace-nowrap font-mono text-xs text-muted-foreground">
                      {r.finished_at ?? ''}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </div>
      </main>
    </div>
  );
}
