/** Conversion agent: pick a skill and legacy files, the app's agent converts them, a person reviews and saves. */
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { Alert, AlertDescription, Badge, Button, Dialog, DialogContent, DialogHeader, DialogTitle, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@databricks/appkit-ui/react';
import { Bot, CircleStop, Eye, FileCheck2, Play, RefreshCw } from 'lucide-react';
import { AiBadge, EmptyState, ErrorState, Loading, Section, fmtTime, notify } from '@/components/common';
import { CodeView } from '@/components/common/CodeView';
import { api } from '@/lib/api';
import { useApi, useInterval } from '@/lib/poll';
import { ChoiceFields, kb, SourcePicker, togglePick, type Choice, type Options } from './shared';

interface RunSummary {
  id: string;
  status: string;
  skill: string;
  target: string;
  started_by: string;
  started_at: string;
  outputs: number;
  sources: number;
  confidence: string | null;
}
interface Step {
  ts: string;
  kind: string;
  tool?: string;
  text: string;
  ok?: boolean;
}
interface Run {
  id: string;
  status: string;
  skill: string;
  target: string;
  instructions: string;
  sources: string[];
  model: string;
  started_by: string;
  started_at: string;
  updated_at: string;
  steps: Step[];
  outputs: Array<{ name: string; bytes: number; description: string; saved_as?: string }>;
  handover: { summary: string; converted: string[]; not_converted: string[]; assumptions: string[]; checks_for_reviewer: string[]; confidence: string } | null;
  error: string | null;
  usage: { turns: number; prompt_tokens: number; completion_tokens: number };
}

const STATUS_TONE: Record<string, string> = { running: 'bg-blue-600', done: 'bg-emerald-600', failed: 'bg-red-600', cancelled: 'bg-slate-500', interrupted: 'bg-amber-600' };

export function StatusBadge({ status }: { status: string }) {
  return <Badge className={STATUS_TONE[status] ?? ''}>{status}</Badge>;
}

function List({ title, items, tone }: { title: string; items: string[]; tone?: string }) {
  if (!items.length) return null;
  return (
    <div>
      <div className={`text-sm font-medium ${tone ?? ''}`}>{title}</div>
      <ul className="ml-5 list-disc text-sm">
        {items.map((x, i) => (
          <li key={i}>{x}</li>
        ))}
      </ul>
    </div>
  );
}

function RunDetail({ id, onChanged }: { id: string; onChanged: () => void }) {
  const r = useApi<Run>(`/api/agent/runs/${id}`, [id]);
  const [view, setView] = useState<{ name: string; content: string } | null>(null);
  const running = r.data?.status === 'running';
  useInterval(() => void r.reload(), running ? 3000 : null);
  useEffect(() => {
    if (r.data && !running) onChanged();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [r.data?.status]);

  async function open(name: string) {
    try {
      setView(await api.get<{ name: string; content: string }>(`/api/agent/runs/${id}/output?name=${encodeURIComponent(name)}`));
    } catch (e) {
      notify.error((e as Error).message);
    }
  }
  async function save(name: string) {
    try {
      const x = await api.post<{ saved_as: string }>(`/api/agent/runs/${id}/save`, { name });
      notify.ok(`Saved as ${x.saved_as}. Review it in Task 2 → Review & save, then tick Run.`);
      void r.reload();
    } catch (e) {
      notify.error((e as Error).message);
    }
  }
  async function cancel() {
    await api.post(`/api/agent/runs/${id}/cancel`).catch((e: Error) => notify.error(e.message));
    void r.reload();
  }

  if (r.loading && !r.data) return <Loading rows={4} />;
  if (r.error) return <ErrorState error={r.error} retry={() => void r.reload()} />;
  const run = r.data;
  if (!run) return null;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <StatusBadge status={run.status} />
        <span className="font-medium">{run.skill}</span>
        <span className="text-muted-foreground">
          · {run.sources.length} file(s) · {run.model} · {run.usage.turns} turn(s), {Math.round((run.usage.prompt_tokens + run.usage.completion_tokens) / 1000)}k tokens · started {fmtTime(run.started_at)} by {run.started_by}
        </span>
        {running && (
          <Button size="sm" variant="outline" onClick={() => void cancel()}>
            <CircleStop className="mr-1 h-4 w-4" /> Stop
          </Button>
        )}
      </div>
      {run.status === 'interrupted' && (
        <Alert>
          <AlertDescription>The app restarted while this conversion was running. The files it wrote are kept; start it again to finish.</AlertDescription>
        </Alert>
      )}
      {run.error && (
        <Alert variant="destructive">
          <AlertDescription>{run.error}</AlertDescription>
        </Alert>
      )}

      {run.handover && (
        <div className="space-y-3 rounded-md border border-violet-200 p-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">Hand-over from the agent</span>
            <AiBadge text="AI draft: check every file against the legacy code" />
            <Badge variant="outline">confidence: {run.handover.confidence}</Badge>
          </div>
          <p className="text-sm">{run.handover.summary}</p>
          <div className="grid gap-3 md:grid-cols-2">
            <List title="Converted" items={run.handover.converted} />
            <List title="Not converted (a person must do these)" items={run.handover.not_converted} tone="text-red-700" />
            <List title="Assumptions" items={run.handover.assumptions} tone="text-amber-700" />
            <List title="Checks for the reviewer" items={run.handover.checks_for_reviewer} />
          </div>
        </div>
      )}

      <div>
        <div className="mb-1 text-sm font-medium">Files written</div>
        {run.outputs.length === 0 ? (
          <div className="text-sm text-muted-foreground">{running ? 'None yet.' : 'None.'}</div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>File</TableHead>
                <TableHead>What it does</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {run.outputs.map((o) => (
                <TableRow key={o.name}>
                  <TableCell className="font-mono text-xs">
                    {o.name}
                    <div className="text-muted-foreground">{kb(o.bytes)}</div>
                  </TableCell>
                  <TableCell className="text-sm">{o.description}</TableCell>
                  <TableCell className="whitespace-nowrap text-right">
                    <Button size="sm" variant="ghost" onClick={() => void open(o.name)} aria-label={`View ${o.name}`}>
                      <Eye className="h-4 w-4" />
                    </Button>
                    {/\.sql$/i.test(o.name) &&
                      (o.saved_as ? (
                        <Badge variant="secondary">in {o.saved_as}</Badge>
                      ) : (
                        <Button size="sm" variant="outline" disabled={running} onClick={() => void save(o.name)}>
                          <FileCheck2 className="mr-1 h-4 w-4" /> Save to drafts
                        </Button>
                      ))}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        {run.outputs.some((o) => o.saved_as) && (
          <div className="mt-2 text-sm">
            Next: <Link className="underline" to="/task2">Task 2 → Review &amp; save</Link>, tick <b>Run</b>, then <b>Run my files</b> and validate against legacy.
          </div>
        )}
      </div>

      <div>
        <div className="mb-1 text-sm font-medium">What the agent did</div>
        <div className="max-h-80 space-y-1 overflow-y-auto rounded-md border bg-muted/30 p-2 font-mono text-xs">
          {run.steps.map((s, i) => (
            <div key={i} className={s.kind === 'error' || s.ok === false ? 'text-red-700' : s.kind === 'message' ? 'text-foreground' : 'text-muted-foreground'}>
              <span className="mr-2 opacity-60">{new Date(s.ts).toLocaleTimeString()}</span>
              {s.kind === 'tool' ? `→ ${s.text}` : s.kind === 'result' ? `  ${s.ok ? '✓' : '✗'} ${s.text}` : s.text}
            </div>
          ))}
          {running && <div className="animate-pulse">working…</div>}
        </div>
      </div>

      {view && (
        <Dialog open onOpenChange={(o) => !o && setView(null)}>
          <DialogContent className="max-w-5xl">
            <DialogHeader>
              <DialogTitle>{view.name}</DialogTitle>
            </DialogHeader>
            <AiBadge text="AI draft: check it against the legacy code" />
            <CodeView value={view.content} name={view.name} height="65vh" />
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

export default function AgentTab() {
  const o = useApi<Options>('/api/agent/options');
  const runs = useApi<{ runs: RunSummary[] }>('/api/agent/runs');
  const [choice, setChoice] = useState<Choice>({ skill: '', target: 'dbsql', instructions: '', picked: new Set() });
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const opts = o.data;

  useEffect(() => {
    if (opts && !choice.skill && opts.skills[0]) setChoice((c) => ({ ...c, skill: opts.skills[0].name }));
  }, [opts, choice.skill]);
  useEffect(() => {
    if (!selected && runs.data?.runs[0]) setSelected(runs.data.runs[0].id);
  }, [runs.data, selected]);

  async function start() {
    setBusy(true);
    try {
      const r = await api.post<{ id: string }>('/api/agent/runs', { skill: choice.skill, sources: [...choice.picked], target: choice.target, instructions: choice.instructions });
      notify.ok('Conversion started. It usually takes a few minutes.');
      setSelected(r.id);
      void runs.reload();
    } catch (e) {
      notify.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (o.loading && !opts) return <Loading rows={5} />;
  if (o.error) return <ErrorState error={o.error} retry={() => void o.reload()} />;
  if (!opts) return null;

  return (
    <div className="space-y-4">
      {!opts.configured && (
        <Alert variant="destructive">
          <AlertDescription>No model serving endpoint is configured for the app, so the agent cannot run. A facilitator adds one in the app&apos;s resources.</AlertDescription>
        </Alert>
      )}
      <Section
        title="Convert with a skill"
        description={
          <>
            The app&apos;s own agent reads your legacy files, follows the skill, writes converted files and compile-checks the SQL. Nothing runs and nothing reaches
            your team files until you save a file and run it. Model: <code>{opts.model ?? 'none'}</code> (through Unity AI Gateway).
          </>
        }
      >
        {opts.skills.length === 0 ? (
          <EmptyState title="No skills installed">
            Install one in the <Link className="underline" to="/skills">Skills library</Link> first.
          </EmptyState>
        ) : (
          <div className="grid gap-4 lg:grid-cols-2">
            <div className="space-y-3">
              <ChoiceFields opts={opts} value={choice} onChange={setChoice} />
              <Button onClick={() => void start()} disabled={busy || !choice.skill || choice.picked.size === 0 || !opts.configured}>
                <Play className="mr-1 h-4 w-4" /> Start conversion ({choice.picked.size} file{choice.picked.size === 1 ? '' : 's'})
              </Button>
            </div>
            <SourcePicker sources={opts.sources} picked={choice.picked} max={opts.limits.max_sources} onToggle={(id) => setChoice((c) => ({ ...c, picked: togglePick(c.picked, id, opts.limits.max_sources) }))} onRefresh={() => void o.reload()} />
          </div>
        )}
      </Section>

      <Section title="Conversions" description="Your team's conversions, newest first." actions={<Button size="sm" variant="ghost" onClick={() => void runs.reload()} aria-label="Refresh"><RefreshCw className="h-4 w-4" /></Button>}>
        {runs.error ? (
          <ErrorState error={runs.error} retry={() => void runs.reload()} />
        ) : !runs.data?.runs.length ? (
          <EmptyState title="No conversions yet">
            <Bot className="mx-auto mb-1 h-5 w-5" />
            Start one above.
          </EmptyState>
        ) : (
          <div className="grid gap-4 lg:grid-cols-[18rem_1fr]">
            <div className="space-y-1">
              {runs.data.runs.map((r) => (
                <button key={r.id} onClick={() => setSelected(r.id)} className={`w-full rounded-md border px-2 py-1.5 text-left text-sm ${selected === r.id ? 'border-primary bg-muted' : 'hover:bg-muted/50'}`}>
                  <div className="flex items-center gap-2">
                    <StatusBadge status={r.status} />
                    <span className="truncate font-medium">{r.skill}</span>
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {fmtTime(r.started_at)} · {r.sources} in · {r.outputs} out
                  </div>
                </button>
              ))}
            </div>
            <div>{selected && <RunDetail key={selected} id={selected} onChanged={() => void runs.reload()} />}</div>
          </div>
        )}
      </Section>
    </div>
  );
}
