/**
 * Job Constellation, pure part: no network and no workspace client, so it can be unit-tested.
 *
 * Ported from Troy Kirkland's Job Constellation (https://github.com/TroyKirkland/JobConstellation, server.py),
 * used with the author's permission. See NOTICE.md. Regexes and dependency rules follow the original. Known
 * differences: JavaScript's \w is ASCII-only (Python's is Unicode), and the run-state fallbacks treat an empty
 * object the same as a missing one.
 */
import { posix } from 'node:path';

// ---------------------------------------------------------------------------
// Workspace API shapes (only the fields we read)
// ---------------------------------------------------------------------------
export interface ApiSqlTask {
  file?: { path?: string };
  query?: { query_id?: string };
  alert?: { alert_id?: string };
  dashboard?: { dashboard_id?: string };
}

export interface ApiTask {
  task_key?: string;
  description?: string;
  run_if?: string;
  depends_on?: { task_key?: string; outcome?: string }[];
  notebook_task?: { notebook_path?: string };
  run_job_task?: { job_id?: number | string };
  pipeline_task?: { pipeline_id?: string };
  spark_python_task?: { python_file?: string };
  python_wheel_task?: { package_name?: string };
  sql_task?: ApiSqlTask;
  dbt_task?: Record<string, unknown>;
  condition_task?: Record<string, unknown>;
  for_each_task?: { task?: ApiTask };
  spark_jar_task?: { main_class_name?: string };
  dashboard_task?: { dashboard_id?: string };
  clean_rooms_notebook_task?: { notebook_name?: string };
}

export interface ApiJobSettings {
  name?: string;
  tasks?: ApiTask[];
  schedule?: { quartz_cron_expression?: string; timezone_id?: string; pause_status?: string };
  trigger?: {
    pause_status?: string;
    table_update?: { table_names?: string[] };
    file_arrival?: { url?: string };
    periodic?: { interval?: number; unit?: string };
  };
  continuous?: { pause_status?: string };
  tags?: Record<string, string>;
  max_concurrent_runs?: number;
  deployment?: { kind?: string };
}

export interface ApiJob {
  job_id: number;
  creator_user_name?: string;
  run_as_user_name?: string;
  created_time?: number;
  settings?: ApiJobSettings;
}

export interface ApiRunState {
  life_cycle_state?: string;
  result_state?: string;
  state_message?: string;
}

export interface ApiRunTask {
  task_key?: string;
  state?: ApiRunState;
  run_page_url?: string;
  execution_duration?: number;
  run_duration?: number;
  start_time?: number;
}

export interface ApiRun {
  run_id?: number;
  job_id?: number;
  run_name?: string;
  state?: ApiRunState;
  status?: { state?: string; termination_details?: { code?: string } };
  start_time?: number;
  end_time?: number;
  run_duration?: number;
  execution_duration?: number;
  trigger?: string;
  run_page_url?: string;
  trigger_info?: { run_id?: number };
  tasks?: ApiRunTask[];
}

export interface ApiPipeline {
  pipeline_id: string;
  name?: string;
  state?: string;
  health?: string;
}

// ---------------------------------------------------------------------------
// Output shapes (what the UI reads)
// ---------------------------------------------------------------------------
export type NodeType = 'job' | 'notebook' | 'table' | 'file' | 'pipeline';

export interface RunState {
  run_id: number | undefined;
  life: string | null;
  result: string | null;
  start: number | null;
  end: number | null;
  duration: number | null;
  trigger: string | null;
  url: string | null;
}

export interface Schedule {
  type: string;
  expr?: string | null;
  tz?: string | null;
  paused?: string | null;
  tables?: string[];
  url?: string | null;
}

export interface TaskOut {
  task_key: string | null;
  kind: string;
  ref: string | null;
  depends_on: { task_key: string | null; outcome: string | null }[];
  run_if: string | null;
  description: string | null;
  condition: Record<string, unknown> | null;
}

export interface GraphNode {
  id: string;
  type: NodeType;
  label?: string;
  path?: string;
  full_name?: string;
  job_id?: number | string;
  ghost?: boolean;
  health?: string | null;
  runs?: RunState[];
  tasks?: TaskOut[];
  schedule?: Schedule | null;
  reads?: string[];
  writes?: string[];
  used_by_jobs?: number[];
  shared?: boolean;
  [field: string]: unknown;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  kind: string;
  label?: string | null;
  tables?: string[];
}

export interface FeedItem {
  job_id: number;
  job: string | undefined;
  run_id: number | undefined;
  start: number | undefined;
  end: number | undefined;
  life: string | null | undefined;
  result: string | null | undefined;
  url: string | null | undefined;
  trigger: string | undefined;
  duration: number | undefined;
}

export interface RunSummary {
  run_id: number | undefined;
  job_id: number | undefined;
  run_name: string | undefined;
  life: string | null | undefined;
  result: string | null | undefined;
  message: string | null | undefined;
  start: number | undefined;
  end: number | undefined;
  trigger: string | undefined;
  url: string | undefined;
  parent_run_id: number | undefined;
  tasks_total: number;
  tasks_done: number;
  running_tasks: (string | null)[];
  waiting_tasks: (string | null)[];
  failed_tasks: (string | null)[];
}

export interface Graph {
  profile: string;
  host: string;
  generated_at: number;
  nodes: GraphNode[];
  edges: GraphEdge[];
  stats: Record<string, number>;
  feed: FeedItem[];
  /** True when a time budget or the notebook scan cap cut the work short. The UI shows the reasons. */
  partial: boolean;
  partial_reasons: string[];
}

export interface RunDetail {
  run_id: number;
  url: string | null;
  tasks: Record<string, { life: string | null; result: string | null; message: string | null; duration: number | null; url: string | null; start: number | null }>;
  life: string | null;
  result: string | null;
  start: number | null;
}

// ---------------------------------------------------------------------------
// Budget and bounded parallelism
// ---------------------------------------------------------------------------
/** A time budget for one request. Work that starts after the deadline is skipped and the result is marked partial. */
export class Budget {
  private readonly deadline: number;
  private readonly now: () => number;
  private readonly flags = new Set<string>();

  constructor(ms: number, now: () => number = Date.now) {
    this.now = now;
    this.deadline = now() + ms;
  }

  ok(): boolean {
    return this.now() < this.deadline;
  }

  markPartial(reason: string): void {
    this.flags.add(reason);
  }

  reasons(): string[] {
    return [...this.flags].sort();
  }
}

/** Map with at most `limit` calls in flight. Results keep the input order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return out;
}

// ---------------------------------------------------------------------------
// Notebook source scanning (%run, dbutils.notebook.run, table reads and writes)
// ---------------------------------------------------------------------------
const RUN_MAGIC = /^\s*(?:#\s*MAGIC\s*)?%run\s+["']?([^\s"']+)/gm;
const NB_RUN = /dbutils\.notebook\.run\(\s*[fr]?["']([^"']+)["']/g;
const TABLE_WRITE =
  /(?:saveAsTable|insertInto|toTable)\(\s*[fr]?["']([\w`.\-{}]+)["']|(?:INSERT\s+(?:INTO|OVERWRITE)(?:\s+TABLE)?|MERGE\s+INTO|CREATE\s+(?:OR\s+REPLACE\s+)?TABLE(?:\s+IF\s+NOT\s+EXISTS)?)\s+([\w`.\-{}]+)/gi;
const TABLE_READ =
  /(?:spark\.table|spark\.read\.table|readStream\.table)\(\s*[fr]?["']([\w`.\-{}]+)["']|\b(?:FROM|JOIN)\s+([a-zA-Z_`][\w`\-{}]*\.[\w`\-{}]+(?:\.[\w`\-{}]+)?)(?![\w.]*\s+import\b)/gi;

const NON_TABLE_ROOTS = new Set([
  'pyspark', 'databricks', 'delta', 'dbruntime', 'os', 'typing', 'datetime', 'concurrent', 'collections', 'json',
  'sklearn', 'mlflow', 'pandas', 'numpy',
]);
const FILE_EXTS = new Set(['cs', 'py', 'sql', 'csv', 'json', 'txt', 'parquet', 'dtsx', 'yml', 'yaml', 'xml', 'scala']);

/** Normalise a table reference found in source. Returns null for placeholders, files and Python modules. */
export function normTable(raw: string): string | null {
  const t = raw.replace(/`/g, '').toLowerCase();
  if (t.includes('{') || t.split('.').length - 1 < 1 || t.startsWith('system.information_schema')) return null;
  if (NON_TABLE_ROOTS.has(t.split('.')[0]) || FILE_EXTS.has(t.slice(t.lastIndexOf('.') + 1))) return null;
  return t;
}

/** Resolve a %run or notebook.run reference against the notebook that contains it. */
export function resolvePath(base: string, ref: string): string {
  const r = ref.trim();
  let p = r.startsWith('/') ? r : posix.normalize(posix.join(posix.dirname(base), r));
  if (p.startsWith('/Workspace/')) p = p.slice('/Workspace'.length);
  return p;
}

export function normNb(path: string): string {
  return path.startsWith('/Workspace/') ? path.slice('/Workspace'.length) : path;
}

export interface SourceScan {
  calls: string[];
  writes: string[];
  reads: string[];
}

/** Pure part of the notebook scan: find notebook calls and table reads and writes in one source file. */
export function scanSource(src: string, basePath: string): SourceScan {
  const calls = new Set<string>();
  for (const m of src.matchAll(RUN_MAGIC)) calls.add(resolvePath(basePath, m[1]));
  for (const m of src.matchAll(NB_RUN)) calls.add(resolvePath(basePath, m[1]));

  const writes = new Set<string>();
  for (const m of src.matchAll(TABLE_WRITE)) {
    const t = normTable(m[1] || m[2] || '');
    if (t) writes.add(t);
  }
  const reads = new Set<string>();
  for (const m of src.matchAll(TABLE_READ)) {
    const t = normTable(m[1] || m[2] || '');
    if (t) reads.add(t);
  }
  return {
    calls: [...calls].sort(),
    writes: [...writes].sort(),
    reads: [...reads].filter((t) => !writes.has(t)).sort(),
  };
}

// ---------------------------------------------------------------------------
// Tasks, schedules, health
// ---------------------------------------------------------------------------
/** What a job task runs. Order matches the original, so a task with several keys resolves the same way. */
export function taskKind(t: ApiTask): { kind: string; ref: string | null } {
  const out = (kind: string, value: string | number | null | undefined): { kind: string; ref: string | null } => ({
    kind,
    ref: value === undefined || value === null ? null : String(value),
  });
  if (t.notebook_task) return out('notebook', t.notebook_task.notebook_path);
  if (t.run_job_task) return out('run_job', t.run_job_task.job_id);
  if (t.pipeline_task) return out('pipeline', t.pipeline_task.pipeline_id);
  if (t.spark_python_task) return out('spark_python', t.spark_python_task.python_file);
  if (t.python_wheel_task) return out('python_wheel', t.python_wheel_task.package_name);
  if (t.sql_task) {
    const s = t.sql_task;
    return out('sql', s.file?.path || s.query?.query_id || s.alert?.alert_id || s.dashboard?.dashboard_id);
  }
  if (t.dbt_task) return out('dbt', null);
  if (t.condition_task) return out('condition', null);
  if (t.for_each_task) return out('for_each', null);
  if (t.spark_jar_task) return out('spark_jar', t.spark_jar_task.main_class_name);
  if (t.dashboard_task) return out('dashboard', t.dashboard_task.dashboard_id);
  if (t.clean_rooms_notebook_task) return out('clean_rooms_notebook', t.clean_rooms_notebook_task.notebook_name);
  return { kind: 'other', ref: null };
}

export function scheduleOf(s: ApiJobSettings): Schedule | null {
  let schedule: Schedule | null = null;
  if (s.schedule) {
    schedule = { type: 'cron', expr: s.schedule.quartz_cron_expression, tz: s.schedule.timezone_id, paused: s.schedule.pause_status };
  }
  const trig = s.trigger;
  if (trig && Object.keys(trig).length > 0) {
    if (trig.table_update) {
      schedule = { type: 'table_update', tables: trig.table_update.table_names ?? [], paused: trig.pause_status };
    } else if (trig.file_arrival) {
      schedule = { type: 'file_arrival', url: trig.file_arrival.url, paused: trig.pause_status };
    } else if (trig.periodic) {
      const p = trig.periodic;
      schedule = { type: 'periodic', expr: `every ${p.interval} ${(p.unit ?? '').toLowerCase()}`, paused: trig.pause_status };
    }
  }
  if (s.continuous) schedule = { type: 'continuous', paused: s.continuous.pause_status };
  return schedule;
}

const RUNNING_LIFE = new Set(['RUNNING', 'PENDING', 'QUEUED', 'BLOCKED', 'WAITING_FOR_RETRY']);
const FAILED_RESULT = new Set(['FAILED', 'TIMEDOUT', 'INTERNAL_ERROR', 'UPSTREAM_FAILED', 'MAXIMUM_CONCURRENT_RUNS_REACHED']);
const CANCELLED_RESULT = new Set(['CANCELED', 'SKIPPED', 'EXCLUDED', 'UPSTREAM_CANCELED', 'SUCCESS_WITH_FAILURES']);

/** Job health from its most recent run. */
export function healthOf(last: RunState | null): string {
  if (!last) return 'idle';
  if (last.life && RUNNING_LIFE.has(last.life)) return 'running';
  if (last.result === 'SUCCESS') return 'success';
  if (last.result && FAILED_RESULT.has(last.result)) return 'failed';
  if (last.result && CANCELLED_RESULT.has(last.result)) return 'cancelled';
  return 'idle';
}

export function runStateOf(r: ApiRun): RunState {
  const life = r.state?.life_cycle_state || r.status?.state || null;
  const result = r.state?.result_state || r.status?.termination_details?.code || null;
  return {
    run_id: r.run_id,
    life,
    result,
    start: r.start_time ?? null,
    end: r.end_time ?? null,
    duration: r.run_duration || r.execution_duration || null,
    trigger: r.trigger ?? null,
    url: r.run_page_url ?? null,
  };
}

/** Live run summary for the Live view (one run from runs/list). */
export function runSummary(r: ApiRun): RunSummary {
  const tasks = r.tasks ?? [];
  const lifeOf = (t: ApiRunTask): string | undefined => t.state?.life_cycle_state;
  const resultOf = (t: ApiRunTask): string | undefined => t.state?.result_state;
  const keys = (pred: (t: ApiRunTask) => boolean): (string | null)[] => tasks.filter(pred).map((t) => t.task_key ?? null);
  return {
    run_id: r.run_id,
    job_id: r.job_id,
    run_name: r.run_name,
    life: r.state?.life_cycle_state,
    result: r.state?.result_state,
    message: r.state?.state_message,
    start: r.start_time,
    end: r.end_time,
    trigger: r.trigger,
    url: r.run_page_url,
    parent_run_id: r.trigger_info?.run_id,
    tasks_total: tasks.length,
    tasks_done: tasks.filter((t) => ['TERMINATED', 'SKIPPED', 'INTERNAL_ERROR'].includes(lifeOf(t) ?? '')).length,
    running_tasks: keys((t) => ['RUNNING', 'TERMINATING', 'QUEUED'].includes(lifeOf(t) ?? '')),
    waiting_tasks: keys((t) => ['PENDING', 'BLOCKED', 'WAITING_FOR_RETRY'].includes(lifeOf(t) ?? '')),
    failed_tasks: keys((t) => ['FAILED', 'TIMEDOUT', 'INTERNAL_ERROR'].includes(resultOf(t) ?? '')),
  };
}

/** Per-task state of one run (colours the task DAG). */
export function runDetailOf(runId: number, r: ApiRun): RunDetail {
  const tasks: RunDetail['tasks'] = {};
  for (const t of r.tasks ?? []) {
    const st = t.state ?? {};
    tasks[t.task_key ?? ''] = {
      life: st.life_cycle_state ?? null,
      result: st.result_state ?? null,
      message: st.state_message ?? null,
      duration: t.execution_duration || t.run_duration || null,
      url: t.run_page_url ?? null,
      start: t.start_time ?? null,
    };
  }
  const st = r.state ?? {};
  return { run_id: runId, url: r.run_page_url ?? null, tasks, life: st.life_cycle_state ?? null, result: st.result_state ?? null, start: r.start_time ?? null };
}

// ---------------------------------------------------------------------------
// Dependency derivation
// ---------------------------------------------------------------------------
function addToSet(map: Map<string, Set<string>>, key: string, value: string): void {
  const s = map.get(key) ?? new Set<string>();
  s.add(value);
  map.set(key, s);
}

/**
 * Roll notebook and file level table I/O up to jobs, and add job to job "data_dependency" edges.
 *
 * A job owns every notebook or file its tasks run, plus the notebooks those reach through %run and notebook.run.
 * If job A writes table T and job B reads T (or is triggered by an update to T), then A → B.
 * Mutates nodes (job reads and writes) and edges (adds data_dependency edges).
 */
export function deriveJobDependencies(nodes: Map<string, GraphNode>, edges: Map<string, GraphEdge>): void {
  const outBySrc = new Map<string, GraphEdge[]>();
  for (const e of edges.values()) {
    const list = outBySrc.get(e.source) ?? [];
    list.push(e);
    outBySrc.set(e.source, list);
  }

  const jobAssets = new Map<string, Set<string>>();
  for (const [jid, n] of nodes) {
    if (n.type !== 'job') continue;
    const assets = new Set<string>();
    const stack = (outBySrc.get(jid) ?? [])
      .filter((e) => e.kind === 'runs_notebook' || e.kind === 'runs_file')
      .map((e) => e.target);
    while (stack.length) {
      const a = stack.pop() as string;
      if (assets.has(a)) continue;
      assets.add(a);
      for (const e of outBySrc.get(a) ?? []) if (e.kind === 'calls_notebook') stack.push(e.target);
    }
    jobAssets.set(jid, assets);
  }

  const writers = new Map<string, Set<string>>();
  const readers = new Map<string, Set<string>>();
  for (const [jid, assets] of jobAssets) {
    for (const e of edges.values()) {
      if (e.kind === 'writes_table' && assets.has(e.source)) addToSet(writers, e.target, jid);
      else if (e.kind === 'reads_table' && assets.has(e.target)) addToSet(readers, e.source, jid);
    }
  }
  for (const e of edges.values()) {
    if (e.kind === 'table_trigger') addToSet(readers, e.source, e.target);
  }

  for (const [jid, n] of nodes) {
    if (n.type !== 'job') continue;
    n.writes = [...writers].filter(([, js]) => js.has(jid)).map(([t]) => t.slice(4)).sort();
    n.reads = [...readers].filter(([, js]) => js.has(jid)).map(([t]) => t.slice(4)).sort();
  }

  const deps = new Map<string, { src: string; dst: string; tables: Set<string> }>();
  for (const [tbl, ws] of writers) {
    for (const wj of ws) {
      for (const rj of readers.get(tbl) ?? []) {
        if (wj === rj) continue;
        const key = `${wj}\n${rj}`;
        const d = deps.get(key) ?? { src: wj, dst: rj, tables: new Set<string>() };
        d.tables.add(tbl.slice(4));
        deps.set(key, d);
      }
    }
  }
  for (const { src, dst, tables } of deps.values()) {
    const tl = [...tables].sort();
    const label = tl.length === 1 ? tl[0] : `${tl[0]} +${tl.length - 1}`;
    const id = `${src}->${dst}:data_dependency`;
    edges.set(id, { id, source: src, target: dst, kind: 'data_dependency', label, tables: tl });
  }
}

// ---------------------------------------------------------------------------
// Snapshot: redaction and the self-contained HTML
// ---------------------------------------------------------------------------
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Replace every email with userN@redacted, and hide the local part wherever it appears on its own. */
export function redactJson(payload: string): string {
  const mapping = new Map<string, string>();
  let out = payload.replace(EMAIL_RE, (m) => {
    const key = m.toLowerCase();
    const existing = mapping.get(key);
    if (existing) return existing;
    const alias = `user${mapping.size + 1}@redacted`;
    mapping.set(key, alias);
    return alias;
  });
  for (const [email, alias] of mapping) {
    const local = email.split('@')[0];
    const variants = new Set([local, local.replace(/\./g, '_'), local.replace(/\./g, '-')]);
    for (const variant of variants) {
      if (variant.length >= 4) out = out.replace(new RegExp(escapeRegExp(variant), 'gi'), () => alias.split('@')[0]);
    }
  }
  return out;
}

export const SNAPSHOT_MARKER = '<!--SNAPSHOT-DATA-->';

/**
 * Build the portable snapshot: the page template with the vendor libraries inlined and the data embedded.
 * The template must contain `<script src="vendor/<lib>"></script>` tags and the SNAPSHOT_MARKER comment.
 */
export function renderSnapshot(template: string, vendor: Record<string, string>, snap: unknown, redact: boolean): string {
  if (!template.includes(SNAPSHOT_MARKER)) throw new Error(`index.html is missing the ${SNAPSHOT_MARKER} marker`);
  let payload = JSON.stringify(snap);
  if (redact) payload = redactJson(payload);
  payload = payload.replace(/<\//g, '<\\/'); // never let the data close the <script> early

  let html = template;
  for (const [lib, src] of Object.entries(vendor)) {
    const inline = src.replace(/<\/script/g, '<\\/script');
    html = html.split(`<script src="vendor/${lib}"></script>`).join(`<script>${inline}</script>`);
  }
  return html.replace(SNAPSHOT_MARKER, () => `<script>window.SNAPSHOT=${payload};</script>`);
}
