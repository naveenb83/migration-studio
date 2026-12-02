/**
 * Genie Code & Genie CLI: neither has an API the app can call, so the app prepares the work, hands it over and
 * imports the result. Three routes share one form and one import list.
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { Alert, AlertDescription, Badge, Button, Dialog, DialogContent, DialogHeader, DialogTitle, Input, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@databricks/appkit-ui/react';
import { Download, ExternalLink, Eye, FileCheck2, FolderOpen, Play, RefreshCw, Terminal, Workflow } from 'lucide-react';
import { CopyButton, EmptyState, ErrorState, Loading, Section, fmtTime, notify } from '@/components/common';
import { CodeView } from '@/components/common/CodeView';
import { api } from '@/lib/api';
import { useApi, useInterval } from '@/lib/poll';
import { ChoiceFields, SourcePicker, togglePick, type Choice, type Options } from './shared';

interface Handoff {
  id: string;
  mode: 'workspace' | 'job' | 'cli';
  created_by: string;
  created_at: string;
  skill: string;
  target: string;
  sources: Array<{ id: string; name: string }>;
  folder: string;
  job?: { job_id: number; run_id: number; run_url: string | null };
}
interface HandoffList {
  handoffs: Handoff[];
  job: { job_id: number | null; ok: boolean; name: string | null; problem: string | null; prompt: string; parameters: string[]; can_configure: boolean };
  workspace_url: string;
}
interface HandoffDetail extends Handoff {
  folder_url: string | null;
  in_url: string | null;
  out_url: string | null;
  files: Array<{ path: string; url: string; modified: number | null; kind: string }>;
  handover: string | null;
  job: (Handoff['job'] & { life?: string; result?: string; active?: boolean; message?: string; error?: string }) | undefined;
}

const MODE_LABEL: Record<string, string> = { workspace: 'Genie Code (workspace)', job: 'Genie Code job', cli: 'Genie CLI' };

function JobSetup({ job, onSaved }: { job: HandoffList['job']; onSaved: () => void }) {
  const [id, setId] = useState(job.job_id ? String(job.job_id) : '');
  const [open, setOpen] = useState(!job.ok);
  async function save() {
    try {
      const r = await api.post<{ name: string; ok: boolean; problem: string | null }>('/api/handoffs/job-config', { job_id: id });
      notify.ok(`Using job "${r.name}"${r.problem ? ` (${r.problem})` : ''}`);
      onSaved();
    } catch (e) {
      notify.error((e as Error).message);
    }
  }
  return (
    <div className="space-y-2 rounded-md border border-dashed p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="outline">experimental</Badge>
        <span>{job.ok ? `Job "${job.name}" (${job.job_id}) is ready.` : `Not set up yet${job.problem && job.problem !== 'not set up' ? `: ${job.problem}` : ''}.`}</span>
        <Button size="sm" variant="ghost" onClick={() => setOpen(!open)}>
          {open ? 'Hide setup' : 'Show setup'}
        </Button>
      </div>
      {open && (
        <div className="space-y-2">
          <p>The Jobs API cannot create a Genie Code task, so a facilitator creates the job once in the workspace (about 10 minutes):</p>
          <ol className="ml-5 list-decimal space-y-1">
            <li>Jobs &amp; Pipelines → Create job, name it <code>migration-studio genie-code</code>.</li>
            <li>
              Add job parameters (any default): <code>{job.parameters.join(', ')}</code>.
            </li>
            <li>Add a task of type <b>Genie Code</b> and paste this prompt:</li>
          </ol>
          <CodeView value={job.prompt} name="prompt.md" height="180px" />
          <div className="flex gap-2">
            <CopyButton text={job.prompt} label="Copy prompt" />
          </div>
          <ol start={4} className="ml-5 list-decimal space-y-1">
            <li>Run as: yourself (it reads and writes only the hand-off folders). Permissions: give the app&apos;s service principal <b>Can manage run</b>.</li>
            <li>Paste the job id here.</li>
          </ol>
          {job.can_configure ? (
            <div className="flex items-center gap-2">
              <Input className="h-8 w-56" value={id} onChange={(e) => setId(e.target.value.replace(/\D/g, ''))} placeholder="job id" />
              <Button size="sm" onClick={() => void save()} disabled={!id}>
                Save
              </Button>
            </div>
          ) : (
            <div className="text-muted-foreground">Ask a facilitator to set this up.</div>
          )}
          <div className="text-xs text-muted-foreground">
            Not documented yet: whether a Genie Code job task loads workspace skills. The prompt also points it at the skill&apos;s SKILL.md, so it works either way.
          </div>
        </div>
      )}
    </div>
  );
}

function Detail({ id, onChanged }: { id: string; onChanged: () => void }) {
  const d = useApi<HandoffDetail>(`/api/handoffs/${id}`, [id]);
  const [view, setView] = useState<{ path: string; content: string } | null>(null);
  const jobActive = Boolean(d.data?.job?.active);
  useInterval(() => void d.reload(), jobActive ? 8000 : null);
  useEffect(() => {
    if (d.data && !jobActive) onChanged();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobActive]);

  async function open(path: string) {
    try {
      setView(await api.get<{ path: string; content: string }>(`/api/handoffs/${id}/file?path=${encodeURIComponent(path)}`));
    } catch (e) {
      notify.error((e as Error).message);
    }
  }
  async function bring(path: string) {
    try {
      const r = await api.post<{ saved_as: string }>(`/api/handoffs/${id}/bring-back`, { path });
      notify.ok(`Saved as ${r.saved_as}. Review it in Task 2 → Review & save, then tick Run.`);
    } catch (e) {
      notify.error((e as Error).message);
    }
  }

  if (d.loading && !d.data) return <Loading rows={3} />;
  if (d.error) return <ErrorState error={d.error} retry={() => void d.reload()} />;
  const h = d.data;
  if (!h) return null;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Badge variant="secondary">{MODE_LABEL[h.mode]}</Badge>
        <span className="font-medium">{h.skill}</span>
        <span className="text-muted-foreground">
          · {h.sources.length} file(s) · {fmtTime(h.created_at)} by {h.created_by}
        </span>
        <Button size="sm" variant="ghost" onClick={() => void d.reload()} aria-label="Refresh">
          <RefreshCw className="h-4 w-4" />
        </Button>
      </div>
      <div className="flex flex-wrap gap-2">
        {h.mode === 'cli' && (
          <Button size="sm" asChild>
            <a href={`/api/handoffs/${h.id}/kit`}>
              <Download className="mr-1 h-4 w-4" /> Download the kit
            </a>
          </Button>
        )}
        {h.folder_url && (
          <Button size="sm" variant="outline" asChild>
            <a href={h.folder_url} target="_blank" rel="noreferrer">
              <FolderOpen className="mr-1 h-4 w-4" /> Open the folder
            </a>
          </Button>
        )}
        {h.job?.run_url && (
          <Button size="sm" variant="outline" asChild>
            <a href={h.job.run_url} target="_blank" rel="noreferrer">
              <ExternalLink className="mr-1 h-4 w-4" /> Job run
            </a>
          </Button>
        )}
      </div>
      {h.job && (
        <div className="text-sm">
          Job run {h.job.run_id}: <b>{h.job.active ? h.job.life : h.job.result || h.job.life}</b>
          {h.job.message ? ` · ${h.job.message}` : ''}
          {h.job.error && <div className="text-xs text-red-700">{h.job.error}</div>}
        </div>
      )}
      {h.mode === 'workspace' && (
        <div className="text-sm text-muted-foreground">
          Open the folder, open <b>PROMPT.md</b>, open the Genie Code pane and paste the prompt. When Genie Code has written into <code>out/</code>, refresh here and import.
        </div>
      )}
      {h.mode === 'cli' && (
        <div className="text-sm text-muted-foreground">
          Unzip the kit, follow its README (install, sign in, <code>genie</code>), then run <code>push_results</code>. The results land in <code>out/</code> of this hand-off.
        </div>
      )}
      {h.handover && (
        <div className="rounded-md border border-violet-200 p-2">
          <div className="mb-1 text-sm font-medium">HANDOVER.md (written by Genie Code; check it)</div>
          <pre className="max-h-60 overflow-y-auto whitespace-pre-wrap text-xs">{h.handover}</pre>
        </div>
      )}
      <div>
        <div className="mb-1 text-sm font-medium">Results in out/</div>
        {h.files.length === 0 ? (
          <div className="text-sm text-muted-foreground">Nothing yet.</div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>File</TableHead>
                <TableHead>Changed</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {h.files.map((f) => (
                <TableRow key={f.path}>
                  <TableCell className="font-mono text-xs">{f.path}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{f.modified ? fmtTime(f.modified) : '—'}</TableCell>
                  <TableCell className="whitespace-nowrap text-right">
                    <Button size="sm" variant="ghost" onClick={() => void open(f.path)} aria-label={`View ${f.path}`}>
                      <Eye className="h-4 w-4" />
                    </Button>
                    {/\.sql$/i.test(f.path) && (
                      <Button size="sm" variant="outline" onClick={() => void bring(f.path)}>
                        <FileCheck2 className="mr-1 h-4 w-4" /> Import to drafts
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        <div className="mt-2 text-sm">
          After importing: <Link className="underline" to="/task2">Task 2 → Review &amp; save</Link>, tick <b>Run</b>, <b>Run my files</b>, then validate against legacy.
        </div>
      </div>
      {view && (
        <Dialog open onOpenChange={(o) => !o && setView(null)}>
          <DialogContent className="max-w-5xl">
            <DialogHeader>
              <DialogTitle>{view.path}</DialogTitle>
            </DialogHeader>
            <CodeView value={view.content} name={view.path} height="65vh" />
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

export default function GenieTab() {
  const o = useApi<Options>('/api/agent/options');
  const list = useApi<HandoffList>('/api/handoffs');
  const [choice, setChoice] = useState<Choice>({ skill: '', target: 'dbsql', instructions: '', picked: new Set() });
  const [selected, setSelected] = useState<string | null>(null);
  const [prompt, setPrompt] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const opts = o.data;
  const max = 30;

  useEffect(() => {
    if (opts && !choice.skill && opts.skills[0]) setChoice((c) => ({ ...c, skill: opts.skills[0].name }));
  }, [opts, choice.skill]);
  useEffect(() => {
    if (!selected && list.data?.handoffs[0]) setSelected(list.data.handoffs[0].id);
  }, [list.data, selected]);

  async function go(mode: 'workspace' | 'job' | 'cli') {
    setBusy(true);
    try {
      const r = await api.post<{ id: string; prompt: string; folder_url: string | null; kit_url: string | null }>('/api/handoffs', { mode, skill: choice.skill, sources: [...choice.picked], target: choice.target, instructions: choice.instructions });
      setSelected(r.id);
      setPrompt(mode === 'job' ? null : r.prompt);
      void list.reload();
      if (mode === 'cli' && r.kit_url) window.location.href = r.kit_url;
      if (mode === 'workspace' && r.folder_url) window.open(r.folder_url, '_blank', 'noopener');
      notify.ok(mode === 'job' ? 'Genie Code job started.' : mode === 'cli' ? 'Kit ready: downloading.' : 'Folder ready: it opens in a new tab. Paste the prompt into Genie Code.');
    } catch (e) {
      notify.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (o.loading && !opts) return <Loading rows={5} />;
  if (o.error) return <ErrorState error={o.error} retry={() => void o.reload()} />;
  if (!opts) return null;
  const ready = Boolean(choice.skill) && choice.picked.size > 0 && !busy;

  return (
    <div className="space-y-4">
      <Alert>
        <AlertDescription>
          Genie Code and Genie Code CLI have no API an app can call. The app prepares the files, the skill and the prompt, you (or a job) run Genie Code, and the
          app imports the results. The same skills are used in every route.
        </AlertDescription>
      </Alert>
      <Section title="What to convert">
        {opts.skills.length === 0 ? (
          <EmptyState title="No skills installed">
            Install one in the <Link className="underline" to="/skills">Skills library</Link> first.
          </EmptyState>
        ) : (
          <div className="grid gap-4 lg:grid-cols-2">
            <ChoiceFields opts={opts} value={choice} onChange={setChoice} />
            <SourcePicker sources={opts.sources} picked={choice.picked} max={max} onToggle={(id) => setChoice((c) => ({ ...c, picked: togglePick(c.picked, id, max) }))} onRefresh={() => void o.reload()} />
          </div>
        )}
      </Section>
      <div className="grid gap-4 lg:grid-cols-3">
        <Section title="Genie Code in the workspace" description="Opens a folder with your files and a ready prompt. Paste it into the Genie Code pane.">
          <Button onClick={() => void go('workspace')} disabled={!ready}>
            <FolderOpen className="mr-1 h-4 w-4" /> Prepare and open
          </Button>
        </Section>
        <Section title="Genie Code as a job" description="Runs Genie Code unattended in a Lakeflow job, then you import what it wrote.">
          <div className="space-y-2">
            <Button onClick={() => void go('job')} disabled={!ready || !list.data?.job.ok}>
              <Workflow className="mr-1 h-4 w-4" /> Run with Genie Code
            </Button>
            {list.data && <JobSetup job={list.data.job} onSaved={() => void list.reload()} />}
          </div>
        </Section>
        <Section title="Genie Code CLI" description="A kit for your laptop: skills, context, prompt, your files and an upload script.">
          <Button onClick={() => void go('cli')} disabled={!ready}>
            <Terminal className="mr-1 h-4 w-4" /> Download the kit
          </Button>
        </Section>
      </div>
      {prompt && (
        <Section title="The prompt" actions={<CopyButton text={prompt} label="Copy" />}>
          <CodeView value={prompt} name="prompt.md" height="160px" />
        </Section>
      )}
      <Section title="Hand-offs" description="Everything handed to Genie Code or Genie CLI by your team, newest first." actions={<Button size="sm" variant="ghost" onClick={() => void list.reload()} aria-label="Refresh"><RefreshCw className="h-4 w-4" /></Button>}>
        {list.error ? (
          <ErrorState error={list.error} retry={() => void list.reload()} />
        ) : !list.data?.handoffs.length ? (
          <EmptyState title="No hand-offs yet">
            <Play className="mx-auto mb-1 h-5 w-5" />
            Pick a route above.
          </EmptyState>
        ) : (
          <div className="grid gap-4 lg:grid-cols-[18rem_1fr]">
            <div className="space-y-1">
              {list.data.handoffs.map((h) => (
                <button key={h.id} onClick={() => setSelected(h.id)} className={`w-full rounded-md border px-2 py-1.5 text-left text-sm ${selected === h.id ? 'border-primary bg-muted' : 'hover:bg-muted/50'}`}>
                  <div className="flex items-center gap-2">
                    <Badge variant="secondary">{MODE_LABEL[h.mode]}</Badge>
                    <span className="truncate">{h.skill}</span>
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {fmtTime(h.created_at)} · {h.sources.length} file(s)
                  </div>
                </button>
              ))}
            </div>
            <div>{selected && <Detail key={selected} id={selected} onChanged={() => void list.reload()} />}</div>
          </div>
        )}
      </Section>
    </div>
  );
}
