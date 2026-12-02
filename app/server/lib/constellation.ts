/**
 * Job Constellation, workspace side: Jobs, Pipelines and Workspace reads through the app's own service principal
 * (ws()), the cached graph build, live runs and the portable snapshot.
 *
 * Ported from Troy Kirkland's Job Constellation (https://github.com/TroyKirkland/JobConstellation, server.py, app
 * mode only), used with the author's permission. See NOTICE.md. The pure logic lives in constellation-logic.ts.
 *
 * The app's service principal sees only what it has CAN_VIEW on (jobs) and read on notebooks. Anything else is
 * simply absent from the graph.
 *
 * Time: the Apps proxy gives up at 120 s, so each request has a budget (BUDGET_MS). Work that starts after the
 * budget is spent is skipped and the response carries partial: true with the reasons.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import { ws } from './config';
import {
  Budget,
  deriveJobDependencies,
  healthOf,
  mapLimit,
  normNb,
  renderSnapshot,
  runDetailOf,
  runStateOf,
  runSummary,
  scanSource,
  scheduleOf,
  taskKind,
  type ApiJob,
  type ApiJobSettings,
  type ApiPipeline,
  type ApiRun,
  type ApiTask,
  type FeedItem,
  type Graph,
  type GraphEdge,
  type GraphNode,
  type RunDetail,
  type RunSummary,
  type TaskOut,
} from './constellation-logic';

export const ENV_NAME = 'this-workspace';
/** Stay well inside the Apps proxy's 120 s limit. */
export const BUDGET_MS = 85_000;
const CONCURRENCY = 8;
const RUNS_PER_JOB = 10;
const CACHE_TTL_MS = 120_000;
const MAX_PAGES = 200;
const VENDOR_LIBS = ['cytoscape.min.js', 'dagre.min.js', 'cytoscape-dagre.js'];
const TEMPLATE_DIRS = ['client/dist/constellation', 'client/public/constellation', 'dist/constellation'];

export const MAX_NOTEBOOK_SCANS = Number(process.env.CONSTELLATION_MAX_NOTEBOOK_SCANS) || 400;

type Query = Record<string, string | number | boolean>;

export function workspaceHost(): string {
  return (ws().config.host ?? '').replace(/\/+$/, '');
}

/** GET a Databricks REST path as the app's service principal. */
export async function apiGet<R>(path: string, query: Query = {}): Promise<R> {
  const url = new URL(path, `${workspaceHost()}/`);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));
  const headers = new Headers({ Accept: 'application/json' });
  await ws().config.authenticate(headers);
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${r.status} on ${path}: ${text.slice(0, 200)}`);
  return (text ? JSON.parse(text) : {}) as R;
}

async function paginate<T>(path: string, key: string, query: Query, budget?: Budget): Promise<T[]> {
  const items: T[] = [];
  let token: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    if (budget && !budget.ok()) {
      budget.markPartial('time_budget');
      break;
    }
    const resp = await apiGet<Record<string, unknown>>(path, token ? { ...query, page_token: token } : query);
    const batch = resp[key];
    if (Array.isArray(batch)) for (const x of batch as T[]) items.push(x);
    token = typeof resp.next_page_token === 'string' ? resp.next_page_token : undefined;
    if (!token || resp.has_more === false) break;
  }
  return items;
}

// ---------------------------------------------------------------------------
// Notebook and file scan
// ---------------------------------------------------------------------------
export interface NotebookScan {
  path: string;
  calls: string[];
  writes: string[];
  reads: string[];
  language: string | null;
  object_id: number | null;
  error: string | null;
}

/** Read one notebook or file's source and extract its calls and table I/O. Errors are recorded, not thrown. */
export async function scanNotebook(path: string): Promise<NotebookScan> {
  const info: NotebookScan = { path, calls: [], writes: [], reads: [], language: null, object_id: null, error: null };
  try {
    const st = await apiGet<{ object_id?: number; language?: string }>('/api/2.0/workspace/get-status', { path });
    info.object_id = st.object_id ?? null;
    info.language = st.language ?? null;
    let exp: { content?: string };
    try {
      exp = await apiGet<{ content?: string }>('/api/2.0/workspace/export', { path, format: 'SOURCE' });
    } catch {
      exp = await apiGet<{ content?: string }>('/api/2.0/workspace/export', { path, format: 'AUTO' }); // workspace files need RAW/AUTO
    }
    const src = Buffer.from(exp.content ?? '', 'base64').toString('utf8');
    const found = scanSource(src, path);
    info.calls = found.calls;
    info.writes = found.writes;
    info.reads = found.reads;
  } catch (e) {
    info.error = String((e as Error)?.message ?? e).slice(0, 200);
  }
  return info;
}

// ---------------------------------------------------------------------------
// Graph
// ---------------------------------------------------------------------------
async function buildGraph(scan: boolean, budget: Budget): Promise<Graph> {
  const t0 = Date.now();
  const host = workspaceHost();

  const jobsSummary = await paginate<ApiJob>('/api/2.2/jobs/list', 'jobs', { limit: 100, expand_tasks: 'true' });
  const jobs = await mapLimit(jobsSummary, CONCURRENCY, async (j) => {
    if (!budget.ok()) {
      budget.markPartial('time_budget');
      return j;
    }
    try {
      return await apiGet<ApiJob>('/api/2.2/jobs/get', { job_id: j.job_id });
    } catch {
      return j;
    }
  });
  const runLists = await mapLimit(jobs, CONCURRENCY, async (j) => {
    if (!budget.ok()) {
      budget.markPartial('time_budget');
      return [] as ApiRun[];
    }
    try {
      return (await apiGet<{ runs?: ApiRun[] }>('/api/2.2/jobs/runs/list', { job_id: j.job_id, limit: RUNS_PER_JOB })).runs ?? [];
    } catch {
      return [] as ApiRun[];
    }
  });
  const runsByJob = new Map<number, ApiRun[]>();
  jobs.forEach((j, i) => runsByJob.set(j.job_id, runLists[i]));

  const pipelines = new Map<string, ApiPipeline>();
  try {
    for (const p of await paginate<ApiPipeline>('/api/2.0/pipelines', 'statuses', { max_results: 100 }, budget)) {
      pipelines.set(p.pipeline_id, p);
    }
  } catch {
    // pipelines are optional: the graph still builds without them
  }

  const nodes = new Map<string, GraphNode>();
  const edges = new Map<string, GraphEdge>();
  const addNode = (id: string, data: Partial<GraphNode> & Pick<GraphNode, 'type'>): void => {
    const existing = nodes.get(id);
    if (!existing) {
      nodes.set(id, { id, ...data });
      return;
    }
    for (const [k, v] of Object.entries(data)) if (v !== undefined && v !== null) existing[k] = v;
  };
  const addEdge = (source: string, target: string, kind: string, label: string | null = null): void => {
    const id = `${source}->${target}:${kind}`;
    if (!edges.has(id) && source !== target) edges.set(id, { id, source, target, kind, label });
  };

  const notebookUsers = new Map<string, Set<number>>();

  for (const j of jobs) {
    const jid = j.job_id;
    const jobNode = `job:${jid}`;
    const s: ApiJobSettings = j.settings ?? {};
    const runStates = (runsByJob.get(jid) ?? []).map(runStateOf);
    const health = healthOf(runStates[0] ?? null);
    const schedule = scheduleOf(s);

    // unwrap for_each inner tasks so they show as their own nodes
    const allTasks: ApiTask[] = [...(s.tasks ?? [])];
    for (const t of [...allTasks]) {
      const inner = t.for_each_task?.task;
      if (inner) {
        allTasks.push({
          ...inner,
          task_key: `${t.task_key} ⟳ ${inner.task_key ?? 'iteration'}`,
          depends_on: [{ task_key: t.task_key }],
        });
      }
    }

    const tasksOut: TaskOut[] = [];
    for (const t of allTasks) {
      const { kind, ref } = taskKind(t);
      tasksOut.push({
        task_key: t.task_key ?? null,
        kind,
        ref,
        depends_on: (t.depends_on ?? []).map((d) => ({ task_key: d.task_key ?? null, outcome: d.outcome ?? null })),
        run_if: t.run_if ?? null,
        description: t.description ?? null,
        condition: t.condition_task ?? null,
      });
      if (kind === 'notebook' && ref) {
        const nb = normNb(ref);
        const users = notebookUsers.get(nb) ?? new Set<number>();
        users.add(jid);
        notebookUsers.set(nb, users);
        addNode(`nb:${nb}`, { type: 'notebook', label: posix.basename(nb), path: nb });
        addEdge(jobNode, `nb:${nb}`, 'runs_notebook', t.task_key ?? null);
      } else if (kind === 'run_job' && ref) {
        addEdge(jobNode, `job:${ref}`, 'triggers_job', t.task_key ?? null);
      } else if (kind === 'pipeline' && ref) {
        const p = pipelines.get(ref);
        addNode(`pl:${ref}`, {
          type: 'pipeline',
          label: p?.name ?? ref,
          pipeline_id: ref,
          state: p?.state ?? null,
          health: p?.health ?? null,
          url: `${host}/pipelines/${ref}`,
        });
        addEdge(jobNode, `pl:${ref}`, 'runs_pipeline', t.task_key ?? null);
      } else if ((kind === 'spark_python' || kind === 'sql') && ref && ref.includes('/')) {
        const fid = `file:${ref}`;
        addNode(fid, { type: 'file', label: posix.basename(ref), path: ref, lang: kind });
        addEdge(jobNode, fid, 'runs_file', t.task_key ?? null);
      }
    }

    if (schedule?.type === 'table_update') {
      for (const tbl of schedule.tables ?? []) {
        const lt = tbl.toLowerCase();
        addNode(`tbl:${lt}`, { type: 'table', label: lt, full_name: lt });
        addEdge(`tbl:${lt}`, jobNode, 'table_trigger', 'on update');
      }
    }

    addNode(jobNode, {
      type: 'job',
      label: s.name ?? String(jid),
      job_id: jid,
      creator: j.creator_user_name ?? null,
      run_as: j.run_as_user_name ?? null,
      tags: s.tags ?? {},
      schedule,
      health,
      runs: runStates,
      tasks: tasksOut,
      task_count: tasksOut.length,
      url: `${host}/jobs/${jid}`,
      max_concurrent: s.max_concurrent_runs ?? null,
      bundle: s.deployment?.kind === 'BUNDLE',
      created: j.created_time ?? null,
    });
  }

  // jobs referenced by run_job but not visible to the app (no CAN_VIEW, or deleted)
  for (const e of [...edges.values()]) {
    if (!nodes.has(e.target) && e.target.startsWith('job:')) {
      addNode(e.target, {
        type: 'job',
        label: `job ${e.target.slice(4)} (not visible)`,
        job_id: e.target.slice(4),
        health: 'unknown',
        ghost: true,
        tasks: [],
        runs: [],
      });
    }
  }

  // deep scan: notebook to notebook calls and table I/O, breadth first, capped
  let scanned = 0;
  if (scan) {
    let frontier = [...nodes.values()].filter((n) => n.type === 'notebook' && n.path).map((n) => n.path as string);
    const seen = new Set<string>();
    while (frontier.length && scanned < MAX_NOTEBOOK_SCANS) {
      const candidates = [...new Set(frontier)].filter((p) => !seen.has(p));
      const batch = candidates.slice(0, MAX_NOTEBOOK_SCANS - scanned);
      if (candidates.length > batch.length) budget.markPartial('notebook_scan_cap');
      frontier = [];
      for (const p of batch) seen.add(p);
      const infos = await mapLimit(batch, CONCURRENCY, async (p) => (budget.ok() ? scanNotebook(p) : null));
      for (const info of infos) {
        if (!info) {
          budget.markPartial('time_budget');
          continue;
        }
        scanned++;
        const nid = `nb:${info.path}`;
        addNode(nid, {
          type: 'notebook',
          label: posix.basename(info.path),
          path: info.path,
          language: info.language,
          scan_error: info.error,
          url: info.object_id ? `${host}/#notebook/${info.object_id}` : null,
        });
        for (const c of info.calls) {
          addNode(`nb:${c}`, { type: 'notebook', label: posix.basename(c), path: c, called_only: true });
          addEdge(nid, `nb:${c}`, 'calls_notebook', '%run / notebook.run');
          if (!seen.has(c)) frontier.push(c);
        }
        for (const tbl of info.writes) {
          addNode(`tbl:${tbl}`, { type: 'table', label: tbl, full_name: tbl });
          addEdge(nid, `tbl:${tbl}`, 'writes_table', 'writes');
        }
        for (const tbl of info.reads) {
          addNode(`tbl:${tbl}`, { type: 'table', label: tbl, full_name: tbl });
          addEdge(`tbl:${tbl}`, nid, 'reads_table', 'reads');
        }
      }
    }

    // Python and SQL files that tasks run directly (not capped, as in the original; time budget still applies)
    const files = [...nodes.values()].filter((n) => n.type === 'file' && (n.path ?? '').startsWith('/'));
    const fileInfos = await mapLimit(files, CONCURRENCY, async (f) =>
      budget.ok() ? scanNotebook(normNb(f.path as string)) : null,
    );
    files.forEach((n, i) => {
      const info = fileInfos[i];
      if (!info) {
        budget.markPartial('time_budget');
        return;
      }
      scanned++;
      n.scan_error = info.error;
      for (const tbl of info.writes) {
        addNode(`tbl:${tbl}`, { type: 'table', label: tbl, full_name: tbl });
        addEdge(n.id, `tbl:${tbl}`, 'writes_table', 'writes');
      }
      for (const tbl of info.reads) {
        addNode(`tbl:${tbl}`, { type: 'table', label: tbl, full_name: tbl });
        addEdge(`tbl:${tbl}`, n.id, 'reads_table', 'reads');
      }
    });
  }

  deriveJobDependencies(nodes, edges);

  for (const [nb, users] of notebookUsers) {
    const n = nodes.get(`nb:${nb}`);
    if (n) {
      n.used_by_jobs = [...users].sort((a, b) => a - b);
      n.shared = users.size > 1;
    }
  }

  // stats
  const nowMs = Date.now();
  const allRuns = jobs.flatMap((j) => runsByJob.get(j.job_id) ?? []);
  const DAY_MS = 24 * 3600 * 1000;
  const recent = allRuns.filter(
    (r) =>
      (r.start_time ?? 0) > nowMs - DAY_MS &&
      ['TERMINATED', 'INTERNAL_ERROR', 'SKIPPED'].includes(r.state?.life_cycle_state ?? ''),
  );
  const allNodes = [...nodes.values()];
  const count = (pred: (e: GraphEdge) => boolean): number => [...edges.values()].filter(pred).length;
  const stats: Record<string, number> = {
    jobs: allNodes.filter((n) => n.type === 'job' && !n.ghost).length,
    tasks: allNodes.reduce((acc, n) => acc + (n.type === 'job' ? (n.task_count as number | undefined) ?? 0 : 0), 0),
    notebooks: allNodes.filter((n) => n.type === 'notebook').length,
    pipelines: allNodes.filter((n) => n.type === 'pipeline').length,
    tables: allNodes.filter((n) => n.type === 'table').length,
    job_links: count((e) => e.kind === 'triggers_job'),
    notebook_links: count((e) => e.kind === 'calls_notebook'),
    data_deps: count((e) => e.kind === 'data_dependency'),
    shared_notebooks: allNodes.filter((n) => n.shared).length,
    runs_24h: recent.length,
    success_24h: recent.filter((r) => r.state?.result_state === 'SUCCESS').length,
    failed_24h: recent.filter((r) => ['FAILED', 'TIMEDOUT', 'INTERNAL_ERROR'].includes(r.state?.result_state ?? '')).length,
    running: allRuns.filter((r) => ['RUNNING', 'PENDING', 'QUEUED', 'BLOCKED'].includes(r.state?.life_cycle_state ?? '')).length,
    scheduled: allNodes.filter((n) => n.type === 'job' && n.schedule).length,
    scanned_notebooks: scanned,
    build_seconds: Math.round((Date.now() - t0) / 10) / 100,
  };

  const feed: FeedItem[] = jobs
    .flatMap((j) =>
      (runsByJob.get(j.job_id) ?? []).map((r) => ({
        job_id: j.job_id,
        job: j.settings?.name,
        run_id: r.run_id,
        start: r.start_time,
        end: r.end_time,
        life: r.state?.life_cycle_state,
        result: r.state?.result_state,
        url: r.run_page_url,
        trigger: r.trigger,
        duration: r.run_duration,
      })),
    )
    .sort((a, b) => (b.start ?? 0) - (a.start ?? 0))
    .slice(0, 60);

  const reasons = budget.reasons();
  return {
    profile: ENV_NAME,
    host,
    generated_at: nowMs,
    nodes: allNodes,
    edges: [...edges.values()],
    stats,
    feed,
    partial: reasons.length > 0,
    partial_reasons: reasons,
  };
}

const cache = new Map<boolean, { at: number; data: Graph }>();
const inflight = new Map<boolean, Promise<Graph>>();

/** Cached graph (per scan flag, 120 s). Concurrent requests share one build. */
export async function graph(opts: { scan: boolean; refresh: boolean }, budget: Budget = new Budget(BUDGET_MS)): Promise<Graph> {
  const hit = cache.get(opts.scan);
  if (!opts.refresh && hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.data;
  let p = inflight.get(opts.scan);
  if (!p) {
    p = buildGraph(opts.scan, budget)
      .then((data) => {
        cache.set(opts.scan, { at: Date.now(), data });
        return data;
      })
      .finally(() => inflight.delete(opts.scan));
    inflight.set(opts.scan, p);
  }
  return p;
}

// ---------------------------------------------------------------------------
// Live views
// ---------------------------------------------------------------------------
export interface ActiveView {
  generated_at: number;
  active: RunSummary[];
  recent: RunSummary[];
}

export async function active(recentMinutes: number, budget: Budget = new Budget(BUDGET_MS)): Promise<ActiveView> {
  const act = await paginate<ApiRun>('/api/2.2/jobs/runs/list', 'runs', { active_only: 'true', limit: 25, expand_tasks: 'true' }, budget);
  const since = Math.trunc(Date.now() - recentMinutes * 60_000);
  const rec = await apiGet<{ runs?: ApiRun[] }>('/api/2.2/jobs/runs/list', {
    completed_only: 'true',
    limit: 25,
    start_time_from: since,
    expand_tasks: 'true',
  });
  return { generated_at: Date.now(), active: act.map(runSummary), recent: (rec.runs ?? []).map(runSummary) };
}

export async function runDetail(runId: number): Promise<RunDetail> {
  const r = await apiGet<ApiRun>('/api/2.2/jobs/runs/get', { run_id: runId });
  return runDetailOf(runId, r);
}

export async function check(): Promise<{ ok: true; user: string; host: string } | { ok: false; error: string }> {
  try {
    const me = await apiGet<{ userName?: string }>('/api/2.0/preview/scim/v2/Me');
    return { ok: true, user: me.userName ?? '', host: workspaceHost() };
  } catch (e) {
    return { ok: false, error: String((e as Error)?.message ?? e).slice(0, 400) };
  }
}

// ---------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------
/** The page template lives in client/public (dev) or client/dist (built and release). Both are relative to cwd. */
function readTemplate(): { html: string; vendor: Record<string, string> } {
  const dir = TEMPLATE_DIRS.map((d) => resolve(process.cwd(), d)).find((d) => existsSync(join(d, 'index.html')));
  if (!dir) throw new Error('Job Constellation page not found (expected client/dist/constellation/index.html)');
  const vendor: Record<string, string> = {};
  for (const lib of VENDOR_LIBS) vendor[lib] = readFileSync(join(dir, 'vendor', lib), 'utf8');
  return { html: readFileSync(join(dir, 'index.html'), 'utf8'), vendor };
}

export async function snapshotHtml(redact: boolean): Promise<string> {
  const budget = new Budget(BUDGET_MS);
  const g = await graph({ scan: true, refresh: false }, budget);
  let live: ActiveView;
  try {
    live = await active(120, budget);
  } catch {
    live = { generated_at: g.generated_at, active: [], recent: [] };
  }

  const runIds = new Set<number>();
  for (const n of g.nodes) if (n.type === 'job' && n.runs && n.runs.length) runIds.add(n.runs[0].run_id as number);
  for (const r of g.feed) if ((r.start ?? 0) > g.generated_at - 24 * 3600 * 1000 && r.run_id) runIds.add(r.run_id);
  for (const r of live.active) if (r.run_id) runIds.add(r.run_id);

  const runs: Record<string, RunDetail | { run_id: number; tasks: Record<string, never> }> = {};
  await mapLimit([...runIds], CONCURRENCY, async (rid) => {
    if (!budget.ok()) {
      budget.markPartial('time_budget');
      return;
    }
    try {
      runs[String(rid)] = await runDetail(rid);
    } catch {
      runs[String(rid)] = { run_id: rid, tasks: {} };
    }
  });

  let user = '';
  try {
    user = (await apiGet<{ userName?: string }>('/api/2.0/preview/scim/v2/Me')).userName ?? '';
  } catch {
    user = '';
  }

  const tpl = readTemplate();
  const snap = {
    taken_at: Date.now(),
    profile: ENV_NAME,
    environments: { app_mode: true, environments: [{ name: ENV_NAME, host: g.host }] },
    check: { ok: true, user, host: g.host },
    graph: g,
    active: live,
    runs,
    partial_reasons: budget.reasons(),
  };
  return renderSnapshot(tpl.html, tpl.vendor, snap, redact);
}
