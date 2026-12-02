/**
 * Conversion agent: converts legacy code with a skill from the Skills library, inside the app.
 *
 * Genie Code and Genie Code CLI have no API an app can call, so this is the app's own agent loop. It runs on the
 * workspace's model serving endpoint (through Unity AI Gateway, as the app service principal), reads the skill's
 * SKILL.md and reference files, reads the chosen legacy files, writes converted files into the team folder, can
 * compile-check SQL with EXPLAIN (nothing is executed), and finishes with a structured hand-over: what was converted,
 * what was not, assumptions and checks for a reviewer. Everything it writes is an AI draft: it reaches the team's
 * files only when someone saves it, and runs only through "Run my files".
 *
 * Runs are asynchronous (the Apps proxy times out requests after 120 s). State is a JSON file per run in the team
 * folder; a run whose server restarted mid-way shows as "interrupted".
 */
import { randomBytes } from 'node:crypto';
import { cfg, ws } from './config';
import { decodeText, list, readBytes, sha256, tryReadText, walk, writeText } from './files';
import { genieFolder, legacyCodeDir, teamWorkDir, type TeamT } from './pack';
import { readSkill, type SkillFile } from './skills';
import { query } from './sql';
import { splitSql } from './validate';

// ------------------------------------------------------------------ types

export type Origin = 'upload' | 'legacy' | 'genie_in';
export interface SourceRef {
  id: string; // `${origin}:${relative path}`
  origin: Origin;
  name: string;
  bytes: number;
}

export interface Step {
  ts: string;
  kind: 'plan' | 'tool' | 'result' | 'error' | 'message';
  tool?: string;
  text: string;
  ok?: boolean;
}

export interface OutputFile {
  name: string;
  bytes: number;
  description: string;
  sha256: string;
  saved_as?: string;
}

export interface Handover {
  summary: string;
  converted: string[];
  not_converted: string[];
  assumptions: string[];
  checks_for_reviewer: string[];
  confidence: 'low' | 'medium' | 'high';
}

export interface AgentRun {
  id: string;
  team_id: string;
  started_by: string;
  started_at: string;
  updated_at: string;
  status: 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted';
  skill: string;
  target: string;
  instructions: string;
  sources: string[];
  model: string;
  steps: Step[];
  outputs: OutputFile[];
  handover: Handover | null;
  error: string | null;
  usage: { turns: number; prompt_tokens: number; completion_tokens: number };
}

export const TARGETS: Record<string, string> = {
  dbsql: 'Databricks SQL (views, CREATE TABLE AS, MERGE; SQL scripting only where needed)',
  pyspark: 'PySpark (a Databricks notebook in .py source format)',
  sdp_sql: 'Lakeflow Spark Declarative Pipelines in SQL (CREATE OR REFRESH STREAMING TABLE / MATERIALIZED VIEW)',
  sdp_python: 'Lakeflow Spark Declarative Pipelines in Python (pyspark.pipelines)',
};

export const LIMITS = { maxSources: 20, maxTurns: 30, maxOutputs: 30, maxOutputBytes: 1_000_000, maxToolText: 60_000, readLines: 1500, maxRunsActivePerTeam: 2 };
const OUT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.(sql|py|ya?ml|json|md|txt)$/;

const runsDir = (t: TeamT) => `${teamWorkDir(t)}/agent_runs`;
const runDir = (t: TeamT, id: string) => `${runsDir(t)}/${id}`;
export const outputPath = (t: TeamT, id: string, name: string) => `${runDir(t, id)}/out/${name}`;

// ------------------------------------------------------------------ sources

const uploadsDir = (t: TeamT) => `${teamWorkDir(t)}/uploads`;
const SOURCE_EXT = /\.(sql|dtsx|ya?ml|txt|xml|yxmd|yxwz|yxmc|json|py|ktr|kjb|bteq|sh|ps1|cfg|ini|md)$/i;

/** Every legacy file the team can feed the agent (team uploads, the team's legacy code, its Genie Migrate input). */
export async function listSources(team: TeamT): Promise<SourceRef[]> {
  const out: SourceRef[] = [];
  const up = uploadsDir(team);
  for (const e of await list(up)) {
    if (!e.is_directory && !e.name.startsWith('.') && !e.name.endsWith('.meta.json') && SOURCE_EXT.test(e.name)) out.push({ id: `upload:${e.name}`, origin: 'upload', name: e.name, bytes: e.size });
  }
  const lc = legacyCodeDir(team);
  for (const e of await walk(lc, 300)) {
    const rel = e.path.slice(lc.length + 1);
    if (!rel.split('/').some((x) => x.startsWith('.')) && SOURCE_EXT.test(e.name)) out.push({ id: `legacy:${rel}`, origin: 'legacy', name: rel, bytes: e.size });
  }
  try {
    const root = genieFolder(team, 'genie_in');
    const stack = [root];
    const w = ws().toLegacyWorkspaceClient().workspace;
    while (stack.length && out.length < 600) {
      const d = stack.pop() as string;
      for await (const o of w.list({ path: d })) {
        const p = o.path ?? '';
        const rel = p.slice(root.length + 1);
        if (String(o.object_type) === 'DIRECTORY') {
          if (!rel.split('/').some((x) => x.startsWith('.'))) stack.push(p);
        } else if (String(o.object_type) === 'FILE' && SOURCE_EXT.test(p)) out.push({ id: `genie_in:${rel}`, origin: 'genie_in', name: rel, bytes: Number(o.size ?? 0) });
      }
    }
  } catch {
    /* no Genie Migrate input folder for this team */
  }
  return out;
}

/** Read one source by id; the id is checked against the team's own source list (never a client path). */
export async function readSource(team: TeamT, id: string, known: SourceRef[]): Promise<string> {
  const ref = known.find((s) => s.id === id);
  if (!ref) throw new Error(`Unknown source ${id}`);
  const rel = id.slice(ref.origin.length + 1);
  if (rel.includes('..')) throw new Error('bad path');
  if (ref.origin === 'upload') return decodeText(await readBytes(`${uploadsDir(team)}/${rel}`));
  if (ref.origin === 'legacy') return decodeText(await readBytes(`${legacyCodeDir(team)}/${rel}`));
  const r = await ws().toLegacyWorkspaceClient().workspace.export({ path: `${genieFolder(team, 'genie_in')}/${rel}`, format: 'SOURCE' });
  return decodeText(Buffer.from(r.content ?? '', 'base64'));
}

// ------------------------------------------------------------------ run store

export async function saveRun(team: TeamT, run: AgentRun): Promise<void> {
  run.updated_at = new Date().toISOString();
  await writeText(`${runDir(team, run.id)}/run.json`, JSON.stringify(run, null, 1));
}

const active = new Map<string, { cancel: boolean }>(); // run id → control, for runs in THIS server process

export async function loadRun(team: TeamT, id: string): Promise<AgentRun | null> {
  if (!/^[a-z0-9_]+$/.test(id)) return null;
  const raw = await tryReadText(`${runDir(team, id)}/run.json`);
  if (!raw) return null;
  const run = JSON.parse(raw) as AgentRun;
  if (run.team_id !== team.id) return null;
  if (run.status === 'running' && !active.has(run.id)) run.status = 'interrupted'; // the server restarted mid-run
  return run;
}

export async function listRuns(team: TeamT, limit = 30): Promise<AgentRun[]> {
  const dirs = (await list(runsDir(team))).filter((e) => e.is_directory).map((e) => e.name).sort().reverse().slice(0, limit);
  const out: AgentRun[] = [];
  for (const d of dirs) {
    const r = await loadRun(team, d).catch(() => null);
    if (r) out.push(r);
  }
  return out;
}

export function cancelRun(id: string): boolean {
  const c = active.get(id);
  if (!c) return false;
  c.cancel = true;
  return true;
}

export const activeCount = (teamId: string) => [...active.keys()].filter((k) => k.includes(`_${teamId}_`)).length;

export function newRunId(teamId: string): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `agent_${teamId}_${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}_${randomBytes(2).toString('hex')}`;
}

// ------------------------------------------------------------------ model

interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}
interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

const tool = (name: string, description: string, properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } },
});

export const TOOLS = [
  tool('list_sources', 'List the legacy files chosen for this conversion (name and size).', {}),
  tool(
    'read_source',
    `Read part of a legacy file, by line range. Large files come back in pages of up to ${LIMITS.readLines} lines; keep reading until you have seen every line you need.`,
    { name: { type: 'string', description: 'File name exactly as list_sources shows it' }, start_line: { type: 'integer', minimum: 1, description: '1-based first line (default 1)' }, max_lines: { type: 'integer', minimum: 1, maximum: LIMITS.readLines } },
    ['name'],
  ),
  tool('read_skill_file', "Read a reference file from the skill folder (paths as listed in the system prompt). SKILL.md is already in your instructions.", { path: { type: 'string' } }, ['path']),
  tool('list_tables', 'List the Unity Catalog tables the converted code may read, and the sandbox schema it may write to.', {}),
  tool('describe_table', 'Column names and types of one table from list_tables.', { table: { type: 'string', description: 'catalog.schema.table' } }, ['table']),
  tool(
    'check_sql',
    'Compile-check ONE Databricks SQL statement with EXPLAIN (nothing runs, nothing is written). Works for SELECT/WITH queries and for the query part of CREATE VIEW / CREATE TABLE AS / INSERT. Each check runs on its own: temporary views from other statements do not exist, so inline them as CTEs when checking.',
    { sql: { type: 'string' } },
    ['sql'],
  ),
  tool(
    'write_output',
    'Save one converted file. Call once per file; calling again with the same name replaces it. Allowed extensions: .sql .py .yml .yaml .json .md .txt.',
    { name: { type: 'string', description: 'File name, e.g. 01_stage_customers.sql' }, content: { type: 'string' }, description: { type: 'string', description: 'One line: what this file does' } },
    ['name', 'content', 'description'],
  ),
  tool(
    'finish',
    'End the conversion with the hand-over for the reviewer. Call exactly once, after writing every output.',
    {
      summary: { type: 'string', description: 'What you converted and how, in 2-5 sentences' },
      converted: { type: 'array', items: { type: 'string' }, description: 'Legacy objects/steps converted' },
      not_converted: { type: 'array', items: { type: 'string' }, description: 'Anything not converted, and what a human must do' },
      assumptions: { type: 'array', items: { type: 'string' } },
      checks_for_reviewer: { type: 'array', items: { type: 'string' }, description: 'Concrete checks to run (row counts, totals, keys...)' },
      confidence: { type: 'string', enum: ['low', 'medium', 'high'] },
    },
    ['summary', 'converted', 'not_converted', 'assumptions', 'checks_for_reviewer', 'confidence'],
  ),
];

async function chat(messages: ChatMessage[], signal: AbortSignal): Promise<{ message: ChatMessage; usage: { prompt_tokens?: number; completion_tokens?: number } }> {
  const host = (ws().config.host ?? '').replace(/\/$/, '');
  const headers = new Headers({ 'Content-Type': 'application/json' });
  await ws().config.authenticate(headers);
  const r = await fetch(`${host}/serving-endpoints/${encodeURIComponent(cfg.servingEndpoint)}/invocations`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ messages, tools: TOOLS, tool_choice: 'auto', max_tokens: 16000 }),
    signal,
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`Model endpoint ${r.status}: ${text.slice(0, 500)}`);
  const j = JSON.parse(text) as { choices?: Array<{ message?: { content?: unknown; tool_calls?: ToolCall[] } }>; usage?: { prompt_tokens?: number; completion_tokens?: number } };
  const m = j.choices?.[0]?.message ?? {};
  const content = Array.isArray(m.content)
    ? (m.content as Array<{ type?: string; text?: string }>).filter((c) => c.type === 'text' || typeof c.text === 'string').map((c) => c.text ?? '').join('\n')
    : typeof m.content === 'string'
      ? m.content
      : null;
  return { message: { role: 'assistant', content, tool_calls: m.tool_calls?.length ? m.tool_calls : undefined }, usage: j.usage ?? {} };
}

// ------------------------------------------------------------------ prompt

export interface Scope {
  sandbox: string | null;
  read_schemas: string[];
}

export function systemPrompt(args: { skillName: string; skillMd: string; skillFiles: string[]; target: string; instructions: string; sources: SourceRef[]; scope: Scope }): string {
  const { skillName, skillMd, skillFiles, target, instructions, sources, scope } = args;
  return [
    'You are the conversion agent inside Migration Studio, a Databricks App. You convert legacy code to Databricks, following the skill below.',
    '',
    '## Rules',
    '- Read every chosen source before writing code. Use read_source page by page for large files.',
    '- Follow the skill. Where the skill and these rules disagree, these rules win.',
    `- Target: ${TARGETS[target] ?? target}.`,
    '- Keep the code traceable: a comment above each step naming the legacy object, tool or step it comes from.',
    '- Use real Unity Catalog names from list_tables where they clearly match; otherwise use an obvious placeholder like <catalog>.<schema>.<table> and list it under not_converted or assumptions.',
    scope.sandbox ? `- Converted code may write only to the sandbox schema ${scope.sandbox}.` : '- Write targets as placeholders unless the user says where to write.',
    '- Compile-check SQL with check_sql where you can, fix what fails, and say what you checked. A passing check means "it compiles", not "it is correct".',
    '- Never claim the conversion is verified or production-ready. A reviewer validates it against legacy data in the app.',
    '- Save every file with write_output (a few well-named files, numbered in run order), then call finish exactly once.',
    '- Do not ask the user questions: there is no one to answer. Make the safest assumption, write it down, and continue.',
    '',
    '## Context',
    `- Allowed read schemas: ${scope.read_schemas.length ? scope.read_schemas.join(', ') : '(none configured: use placeholders)'}`,
    `- Chosen sources (${sources.length}): ${sources.map((s) => `${s.name} (${s.bytes} bytes)`).join('; ')}`,
    instructions.trim() ? `- Instructions from the user: ${instructions.trim()}` : '- No extra instructions from the user.',
    '',
    `## Skill: ${skillName}`,
    skillFiles.length ? `Reference files you can read with read_skill_file: ${skillFiles.join(', ')}` : 'This skill has no reference files.',
    '',
    skillMd,
  ].join('\n');
}

// ------------------------------------------------------------------ tools

export function pageLines(text: string, start = 1, max = LIMITS.readLines): string {
  const lines = text.split(/\r?\n/);
  const s = Math.max(1, Math.floor(start));
  const m = Math.min(LIMITS.readLines, Math.max(1, Math.floor(max)));
  const slice = lines.slice(s - 1, s - 1 + m);
  let body = slice.join('\n');
  if (body.length > LIMITS.maxToolText) body = body.slice(0, LIMITS.maxToolText) + '\n[... cut: this page is very long; read fewer lines]';
  const end = s - 1 + slice.length;
  return `[lines ${s}-${end} of ${lines.length}${end < lines.length ? `; next: start_line=${end + 1}` : '; end of file'}]\n${body}`;
}

/** The query that EXPLAIN can plan for a statement, or null when it cannot be checked on its own. */
export function explainable(sql: string): string | null {
  const parts = splitSql(sql);
  if (parts.length !== 1) return null;
  const s = parts[0].trim();
  if (/^(select|with|values)\b/i.test(s)) return s;
  const m =
    /^create\s+(?:or\s+replace\s+)?(?:temporary\s+|temp\s+)?(?:materialized\s+)?view\s+(?:if\s+not\s+exists\s+)?[\w.`]+\s*(?:\([^)]*\)\s*)?(?:comment\s+'[^']*'\s*)?as\s+([\s\S]+)$/i.exec(s) ??
    /^create\s+(?:or\s+replace\s+)?(?:or\s+refresh\s+)?(?:streaming\s+)?table\s+[\w.`]+[\s\S]*?\bas\s+((?:select|with)\b[\s\S]+)$/i.exec(s) ??
    /^insert\s+(?:into|overwrite)\s+(?:table\s+)?[\w.`]+\s*(?:\([^)]*\)\s*)?((?:select|with)\b[\s\S]+)$/i.exec(s);
  return m ? m[1].trim() : null;
}

interface Ctx {
  team: TeamT;
  run: AgentRun;
  sources: SourceRef[];
  sourceText: Map<string, string>;
  skill: SkillFile[];
  scope: Scope;
  tablesCache: string[] | null;
}

async function allowedTables(ctx: Ctx): Promise<string[]> {
  if (ctx.tablesCache) return ctx.tablesCache;
  const schemas = [...ctx.scope.read_schemas, ...(ctx.scope.sandbox ? [ctx.scope.sandbox] : [])];
  const out: string[] = [];
  for (const sc of schemas) {
    const [cat, sch] = sc.split('.');
    if (!/^[a-z0-9_]+$/.test(cat) || !/^[a-z0-9_]+$/.test(sch)) continue;
    const rows = await query<{ t: string }>(`SELECT table_name AS t FROM ${cat}.information_schema.tables WHERE table_schema = :s ORDER BY 1 LIMIT 500`, { s: sch }).catch(() => []);
    out.push(...rows.map((r) => `${cat}.${sch}.${r.t}`));
  }
  ctx.tablesCache = out;
  return out;
}

type Args = Record<string, unknown>;
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 60) : []);

async function runTool(ctx: Ctx, name: string, args: Args): Promise<{ text: string; ok: boolean; finish?: Handover }> {
  switch (name) {
    case 'list_sources':
      return { ok: true, text: ctx.sources.map((s) => `${s.name}\t${s.bytes} bytes\t(${s.origin})`).join('\n') || '(none)' };
    case 'read_source': {
      const src = ctx.sources.find((s) => s.name === str(args.name) || s.id === str(args.name));
      if (!src) return { ok: false, text: `No source called "${str(args.name)}". Use list_sources.` };
      let text = ctx.sourceText.get(src.id);
      if (text === undefined) {
        text = await readSource(ctx.team, src.id, ctx.sources);
        ctx.sourceText.set(src.id, text);
      }
      return { ok: true, text: pageLines(text, Number(args.start_line ?? 1), Number(args.max_lines ?? LIMITS.readLines)) };
    }
    case 'read_skill_file': {
      const f = ctx.skill.find((x) => x.path === str(args.path));
      if (!f) return { ok: false, text: `No file "${str(args.path)}" in the skill. Files: ${ctx.skill.map((x) => x.path).join(', ')}` };
      return { ok: true, text: f.data.toString('utf8').slice(0, LIMITS.maxToolText) };
    }
    case 'list_tables': {
      const t = await allowedTables(ctx);
      return { ok: true, text: `${ctx.scope.sandbox ? `Sandbox (write here): ${ctx.scope.sandbox}\n` : ''}${t.length ? t.join('\n') : '(no tables configured: use placeholders)'}` };
    }
    case 'describe_table': {
      const t = str(args.table).replace(/`/g, '');
      if (!(await allowedTables(ctx)).includes(t)) return { ok: false, text: `"${t}" is not one of the tables from list_tables.` };
      const [cat, sch, tab] = t.split('.');
      const rows = await query<{ c: string; ty: string }>(
        `SELECT column_name AS c, full_data_type AS ty FROM ${cat}.information_schema.columns WHERE table_schema = :s AND table_name = :t ORDER BY ordinal_position`,
        { s: sch, t: tab },
      );
      return { ok: true, text: rows.map((r) => `${r.c} ${r.ty}`).join('\n') || '(no columns visible)' };
    }
    case 'check_sql': {
      const q = explainable(str(args.sql));
      if (!q) return { ok: false, text: 'Cannot check this on its own: pass ONE SELECT/WITH query, or one CREATE VIEW / CREATE TABLE AS / INSERT ... SELECT statement. MERGE and scripts are checked when the team runs the files.' };
      try {
        const rows = await query<Record<string, unknown>>(`EXPLAIN ${q}`);
        const first = Object.values(rows[0] ?? {})[0];
        const plan = typeof first === 'string' ? first : JSON.stringify(first ?? '');
        if (/^\s*Error occurred during query planning|AnalysisException|\[[A-Z_]+\]/m.test(plan.slice(0, 400))) return { ok: false, text: plan.slice(0, 3000) };
        return { ok: true, text: 'Compiles (EXPLAIN planned it). This does not prove the results are right.' };
      } catch (e) {
        return { ok: false, text: String((e as Error).message).slice(0, 3000) };
      }
    }
    case 'write_output': {
      const n = str(args.name);
      const content = str(args.content);
      if (!OUT_NAME.test(n)) return { ok: false, text: 'Bad file name: letters, digits, . _ - and one of .sql .py .yml .yaml .json .md .txt' };
      if (Buffer.byteLength(content) > LIMITS.maxOutputBytes) return { ok: false, text: `Too large (limit ${LIMITS.maxOutputBytes} bytes): split it into several files.` };
      if (!content.trim()) return { ok: false, text: 'Empty file.' };
      const existing = ctx.run.outputs.findIndex((o) => o.name === n);
      if (existing < 0 && ctx.run.outputs.length >= LIMITS.maxOutputs) return { ok: false, text: `At most ${LIMITS.maxOutputs} files.` };
      await writeText(outputPath(ctx.team, ctx.run.id, n), content);
      const rec: OutputFile = { name: n, bytes: Buffer.byteLength(content), description: str(args.description).slice(0, 300), sha256: sha256(content) };
      if (existing >= 0) ctx.run.outputs[existing] = rec;
      else ctx.run.outputs.push(rec);
      return { ok: true, text: `Saved ${n} (${rec.bytes} bytes).` };
    }
    case 'finish': {
      const conf = str(args.confidence);
      const h: Handover = {
        summary: str(args.summary).slice(0, 4000),
        converted: strs(args.converted),
        not_converted: strs(args.not_converted),
        assumptions: strs(args.assumptions),
        checks_for_reviewer: strs(args.checks_for_reviewer),
        confidence: conf === 'high' || conf === 'medium' ? conf : 'low',
      };
      if (!ctx.run.outputs.length) return { ok: false, text: 'You have not written any output yet: call write_output first.' };
      return { ok: true, text: 'Hand-over recorded.', finish: h };
    }
    default:
      return { ok: false, text: `Unknown tool ${name}.` };
  }
}

const brief = (name: string, args: Args) => {
  if (name === 'read_source') return `read ${str(args.name)} from line ${Number(args.start_line ?? 1)}`;
  if (name === 'write_output') return `write ${str(args.name)}: ${str(args.description)}`;
  if (name === 'check_sql') return `check SQL: ${str(args.sql).replace(/\s+/g, ' ').slice(0, 160)}`;
  if (name === 'describe_table') return `describe ${str(args.table)}`;
  if (name === 'read_skill_file') return `read skill file ${str(args.path)}`;
  return name.replace('_', ' ');
};

// ------------------------------------------------------------------ the loop

export async function startRun(team: TeamT, email: string, opts: { skill: string; sourceIds: string[]; target: string; instructions: string; scope: Scope }): Promise<AgentRun> {
  if (!cfg.servingEndpoint) throw Object.assign(new Error('No model serving endpoint is configured for the app (DATABRICKS_SERVING_ENDPOINT_NAME).'), { status: 503 });
  if (activeCount(team.id) >= LIMITS.maxRunsActivePerTeam) throw Object.assign(new Error(`Your team already has ${LIMITS.maxRunsActivePerTeam} conversions running. Wait for one to finish.`), { status: 409 });
  const all = await listSources(team);
  const sources = opts.sourceIds.map((id) => all.find((s) => s.id === id)).filter((s): s is SourceRef => Boolean(s));
  if (!sources.length) throw Object.assign(new Error('Pick at least one legacy file.'), { status: 400 });
  if (sources.length !== opts.sourceIds.length) throw Object.assign(new Error('Some chosen files are not in your team folder any more. Refresh and pick again.'), { status: 400 });
  const skill = await readSkill(opts.skill);
  const md = skill.find((f) => f.path === 'SKILL.md');
  if (!md) throw Object.assign(new Error(`The skill "${opts.skill}" has no SKILL.md.`), { status: 400 });
  const now = new Date().toISOString();
  const run: AgentRun = {
    id: newRunId(team.id),
    team_id: team.id,
    started_by: email,
    started_at: now,
    updated_at: now,
    status: 'running',
    skill: opts.skill,
    target: opts.target,
    instructions: opts.instructions,
    sources: sources.map((s) => s.id),
    model: cfg.servingEndpoint,
    steps: [{ ts: now, kind: 'plan', text: `Converting ${sources.length} file(s) with the skill "${opts.skill}" to ${TARGETS[opts.target] ?? opts.target}.` }],
    outputs: [],
    handover: null,
    error: null,
    usage: { turns: 0, prompt_tokens: 0, completion_tokens: 0 },
  };
  await saveRun(team, run);
  const control = { cancel: false };
  active.set(run.id, control);
  const ctx: Ctx = { team, run, sources, sourceText: new Map(), skill, scope: opts.scope, tablesCache: null };
  void loop(ctx, control, md.data.toString('utf8'))
    .catch(async (e: unknown) => {
      run.status = 'failed';
      run.error = String((e as Error)?.message ?? e).slice(0, 2000);
      run.steps.push({ ts: new Date().toISOString(), kind: 'error', text: run.error });
      await saveRun(team, run).catch(() => undefined);
    })
    .finally(() => active.delete(run.id));
  return run;
}

async function loop(ctx: Ctx, control: { cancel: boolean }, skillMd: string): Promise<void> {
  const { run, team } = ctx;
  const messages: ChatMessage[] = [
    {
      role: 'system',
      content: systemPrompt({ skillName: run.skill, skillMd, skillFiles: ctx.skill.map((f) => f.path).filter((p) => p !== 'SKILL.md'), target: run.target, instructions: run.instructions, sources: ctx.sources, scope: ctx.scope }),
    },
    { role: 'user', content: 'Convert the chosen sources now. Start by reading them.' },
  ];
  const step = async (s: Omit<Step, 'ts'>) => {
    run.steps.push({ ts: new Date().toISOString(), ...s, text: s.text.slice(0, 2000) });
    if (run.steps.length > 400) run.steps.splice(1, run.steps.length - 400);
    await saveRun(team, run);
  };
  let nudged = false;
  for (let turn = 0; turn < LIMITS.maxTurns; turn++) {
    if (control.cancel) {
      run.status = 'cancelled';
      await step({ kind: 'message', text: 'Cancelled by the user.' });
      return;
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 240_000);
    let res;
    try {
      res = await chat(messages, ac.signal);
    } finally {
      clearTimeout(timer);
    }
    run.usage.turns += 1;
    run.usage.prompt_tokens += Number(res.usage.prompt_tokens ?? 0);
    run.usage.completion_tokens += Number(res.usage.completion_tokens ?? 0);
    messages.push(res.message);
    if (res.message.content?.trim()) await step({ kind: 'message', text: res.message.content.trim() });
    const calls = res.message.tool_calls ?? [];
    if (!calls.length) {
      if (!nudged) {
        nudged = true;
        messages.push({ role: 'user', content: 'Continue: use the tools. Write every output with write_output, then call finish.' });
        continue;
      }
      throw new Error('The model stopped without calling finish.');
    }
    for (const call of calls) {
      let args: Args = {};
      try {
        args = JSON.parse(call.function.arguments || '{}') as Args;
      } catch {
        messages.push({ role: 'tool', tool_call_id: call.id, content: 'Your arguments were not valid JSON (often a file too long for one call). Split the file and try again.' });
        await step({ kind: 'error', tool: call.function.name, text: 'invalid JSON arguments' });
        continue;
      }
      await step({ kind: 'tool', tool: call.function.name, text: brief(call.function.name, args) });
      let out: { text: string; ok: boolean; finish?: Handover };
      try {
        out = await runTool(ctx, call.function.name, args);
      } catch (e) {
        out = { ok: false, text: `Tool error: ${String((e as Error)?.message ?? e).slice(0, 1500)}` };
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content: out.text });
      if (call.function.name !== 'read_source' && call.function.name !== 'read_skill_file') await step({ kind: 'result', tool: call.function.name, ok: out.ok, text: out.text.slice(0, 600) });
      if (out.finish) {
        run.handover = out.finish;
        run.status = 'done';
        await step({ kind: 'message', text: 'Finished. Review the files and the hand-over before saving anything.' });
        return;
      }
    }
  }
  throw new Error(`Stopped after ${LIMITS.maxTurns} turns without finishing. The files written so far are kept.`);
}
