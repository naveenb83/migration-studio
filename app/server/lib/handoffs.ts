/**
 * Hand-offs to Genie Code and Genie Code CLI. Neither has an API an app can call, so the app prepares everything,
 * hands over, and imports the result:
 *  - workspace: copies the chosen legacy files into a workspace folder (in/), writes the prompt (PROMPT.md, with the
 *    @skill mention) and an empty out/ folder; the person opens Genie Code there and pastes the prompt.
 *  - job (experimental): the same folder, then starts a Lakeflow job with a Genie Code task (created once in the UI,
 *    because the Jobs API cannot define that task type) with the folders, skill, target and instructions as job
 *    parameters. Whether a Genie Code job task loads workspace skills is not documented, so the prompt also points it
 *    at the skill's SKILL.md path.
 *  - cli: a zip for Genie Code CLI on a laptop: AGENTS.md (context and rules), PROMPT.md, the skills in
 *    .agents/skills/ (the CLI does not read workspace skills), the legacy files in sources/, and push_results scripts
 *    that upload out/ to this hand-off's workspace folder.
 * Every route ends the same way: files in <handoff>/out/ are listed and brought back into the team's drafts with
 * provenance genie_code / genie_code_job / genie_cli.
 */
import { randomBytes } from 'node:crypto';
import { cfg, ws, wsFull } from './config';
import { tryReadText, writeText } from './files';
import { readSource, TARGETS, type SourceRef } from './agent';
import { workspaceRoot, type TeamT } from './pack';
import { readSkill, SKILLS_ROOT } from './skills';
import { writeZip, type ZipEntry } from './zip';

export type Mode = 'workspace' | 'job' | 'cli';
export const PROVENANCE: Record<Mode, 'genie_code' | 'genie_code_job' | 'genie_cli'> = { workspace: 'genie_code', job: 'genie_code_job', cli: 'genie_cli' };

export interface Handoff {
  id: string;
  mode: Mode;
  team_id: string;
  created_by: string;
  created_at: string;
  skill: string;
  target: string;
  instructions: string;
  sources: Array<{ id: string; name: string }>;
  folder: string;
  job?: { job_id: number; run_id: number; run_url: string | null };
}

export const handoffsRoot = (t: TeamT) => `${workspaceRoot()}/teams/${t.id}/handoffs`;
export const handoffDir = (t: TeamT, id: string) => `${handoffsRoot(t)}/${id}`;
const w = () => wsFull().workspace;
const host = () => (ws().config.host ?? '').replace(/\/$/, '');

export function newHandoffId(mode: Mode): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${mode}_${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}_${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}_${randomBytes(2).toString('hex')}`;
}

export const SAFE_REL = /^[A-Za-z0-9][A-Za-z0-9 ._()+/-]{0,300}$/;
const flat = (name: string) => name.replace(/\//g, '__');

/** The prompt for Genie Code (workspace and job) and Genie CLI. Paths differ per route. */
export function promptFor(h: { skill: string; target: string; instructions: string; inDir: string; outDir: string; skillPath: string; cli?: boolean }): string {
  const t = TARGETS[h.target] ?? h.target;
  return [
    `@${h.skill} Convert the legacy files in ${h.inDir} to ${t}.`,
    `Follow the ${h.skill} skill${h.cli ? '' : ` (its instructions are in ${h.skillPath}/SKILL.md if you cannot see it)`}.`,
    h.instructions.trim() ? `Extra instructions: ${h.instructions.trim()}` : '',
    `Write each converted file into ${h.outDir} (a few files, numbered in run order, .sql or .py), with a comment above each step naming the legacy object or step it comes from.`,
    `Then write ${h.outDir}/HANDOVER.md listing: what you converted, what you did not convert and what a person must do, your assumptions, and the checks a reviewer should run (row counts, totals, keys).`,
    'Do not run the converted code and do not change anything outside these folders. Do not claim the conversion is verified.',
  ]
    .filter(Boolean)
    .join('\n');
}

async function importText(path: string, text: string): Promise<void> {
  await w().import({ path, format: 'RAW', overwrite: true, content: Buffer.from(text, 'utf8').toString('base64') });
}

export async function objectId(path: string): Promise<number | null> {
  try {
    return Number((await w().getStatus({ path })).object_id) || null;
  } catch {
    return null;
  }
}

export const folderUrl = async (path: string) => {
  const id = await objectId(path);
  return id ? `${host()}/browse/folders/${id}` : null;
};

export async function saveHandoff(team: TeamT, h: Handoff): Promise<void> {
  await importText(`${handoffDir(team, h.id)}/handoff.json`, JSON.stringify(h, null, 1));
}

export async function loadHandoff(team: TeamT, id: string): Promise<Handoff | null> {
  if (!/^(workspace|job|cli)_[0-9_]+_[0-9a-f]{4}$/.test(id)) return null;
  try {
    const r = await w().export({ path: `${handoffDir(team, id)}/handoff.json`, format: 'SOURCE' });
    const h = JSON.parse(Buffer.from(r.content ?? '', 'base64').toString('utf8')) as Handoff;
    return h.team_id === team.id ? h : null;
  } catch {
    return null;
  }
}

export async function listHandoffs(team: TeamT, limit = 40): Promise<Handoff[]> {
  const ids: string[] = [];
  try {
    for await (const o of w().list({ path: handoffsRoot(team) })) if (String(o.object_type) === 'DIRECTORY' && o.path) ids.push(o.path.split('/').pop() ?? '');
  } catch {
    return [];
  }
  const out: Handoff[] = [];
  for (const id of ids.sort().reverse().slice(0, limit)) {
    const h = await loadHandoff(team, id);
    if (h) out.push(h);
  }
  return out.sort((a, b) => b.created_at.localeCompare(a.created_at));
}

/** Files under <handoff>/out (recursive, bounded), relative to out/. */
export async function outFiles(team: TeamT, id: string): Promise<Array<{ path: string; url: string; modified: number | null; kind: string }>> {
  const root = `${handoffDir(team, id)}/out`;
  const files: Array<{ path: string; url: string; modified: number | null; kind: string }> = [];
  const stack = [root];
  try {
    while (stack.length && files.length < 200) {
      const d = stack.pop() as string;
      for await (const o of w().list({ path: d })) {
        const p = o.path ?? '';
        const type = String(o.object_type);
        if (type === 'DIRECTORY') stack.push(p);
        else if (!p.endsWith('/README_OUT.md'))
          files.push({ path: p.slice(root.length + 1), url: `${host()}/${type === 'NOTEBOOK' ? 'editor/notebooks' : 'editor/files'}/${String(o.object_id)}`, modified: o.modified_at ? Number(o.modified_at) : null, kind: type });
      }
    }
  } catch {
    return [];
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

export async function readOut(team: TeamT, id: string, rel: string): Promise<string> {
  if (!SAFE_REL.test(rel) || rel.includes('..')) throw Object.assign(new Error('bad path'), { status: 400 });
  const r = await w().export({ path: `${handoffDir(team, id)}/out/${rel}`, format: 'SOURCE' });
  return Buffer.from(r.content ?? '', 'base64').toString('utf8');
}

/** Create the hand-off folder: in/ with the legacy files (workspace and job modes), out/, PROMPT.md, handoff.json. */
export async function createHandoff(team: TeamT, email: string, mode: Mode, opts: { skill: string; target: string; instructions: string; sources: SourceRef[] }): Promise<{ h: Handoff; prompt: string }> {
  const id = newHandoffId(mode);
  const dir = handoffDir(team, id);
  await w().mkdirs({ path: `${dir}/out` });
  await importText(`${dir}/out/README_OUT.md`, `# Converted files go here\n\nWrite the converted files and HANDOVER.md into this folder. Migration Studio lists everything here (except this README) for import.\n`);
  if (mode !== 'cli') {
    await w().mkdirs({ path: `${dir}/in` });
    for (const s of opts.sources) await importText(`${dir}/in/${flat(s.name)}`, await readSource(team, s.id, opts.sources));
  }
  const h: Handoff = { id, mode, team_id: team.id, created_by: email, created_at: new Date().toISOString(), skill: opts.skill, target: opts.target, instructions: opts.instructions, sources: opts.sources.map((s) => ({ id: s.id, name: s.name })), folder: dir };
  const prompt =
    mode === 'cli'
      ? promptFor({ ...opts, inDir: 'sources/', outDir: 'out/', skillPath: `.agents/skills/${opts.skill}`, cli: true })
      : promptFor({ ...opts, inDir: `${dir}/in`, outDir: `${dir}/out`, skillPath: `${SKILLS_ROOT}/${opts.skill}` });
  await importText(`${dir}/PROMPT.md`, `# Prompt for Genie Code\n\nPaste this into Genie Code${mode === 'cli' ? ' CLI' : ''}:\n\n\`\`\`\n${prompt}\n\`\`\`\n`);
  await saveHandoff(team, h);
  return { h, prompt };
}

// ------------------------------------------------------------------ Genie Code job (experimental)

const jobSettingPath = () => (cfg.exportsVolume ? `${cfg.exportsVolume}/settings/genie_code_job.json` : '');

export async function genieJobId(): Promise<number> {
  const env = Number(process.env.DATABRICKS_JOB_GENIE_CODE ?? 0);
  if (env) return env;
  const p = jobSettingPath();
  if (!p) return 0;
  const raw = await tryReadText(p);
  try {
    return raw ? Number((JSON.parse(raw) as { job_id?: number }).job_id) || 0 : 0;
  } catch {
    return 0;
  }
}

export async function setGenieJobId(jobId: number, by: string): Promise<void> {
  const p = jobSettingPath();
  if (!p) throw Object.assign(new Error('No exports volume is configured, so the job id cannot be saved. Set DATABRICKS_JOB_GENIE_CODE instead.'), { status: 503 });
  await writeText(p, JSON.stringify({ job_id: jobId, set_by: by, ts: new Date().toISOString() }, null, 1));
}

export const JOB_PARAMETERS = ['input_folder', 'output_folder', 'skill', 'skill_path', 'target', 'instructions'];

export const JOB_PROMPT = [
  'You are converting legacy code to Databricks for Migration Studio.',
  'Use the skill @{{job.parameters.skill}} (its instructions are in {{job.parameters.skill_path}}/SKILL.md).',
  'Read every file in the workspace folder {{job.parameters.input_folder}} and convert it to {{job.parameters.target}}.',
  'Extra instructions (may be empty): {{job.parameters.instructions}}',
  'Write each converted file into the workspace folder {{job.parameters.output_folder}} (a few files, numbered in run order, .sql or .py), with a comment above each step naming the legacy object or step it comes from.',
  'Then write {{job.parameters.output_folder}}/HANDOVER.md listing what you converted, what you did not convert and what a person must do, your assumptions, and the checks a reviewer should run.',
  'Do not run the converted code and do not change anything outside these two folders. Do not claim the conversion is verified.',
].join('\n');

export async function startGenieJob(jobId: number, team: TeamT, h: Handoff): Promise<{ run_id: number; run_url: string | null }> {
  const r = await ws().jobs.runNow({
    job_id: jobId,
    job_parameters: {
      input_folder: `${h.folder}/in`,
      output_folder: `${h.folder}/out`,
      skill: h.skill,
      skill_path: `${SKILLS_ROOT}/${h.skill}`,
      target: TARGETS[h.target] ?? h.target,
      instructions: h.instructions.slice(0, 2000) || '(none)',
    },
  });
  const runId = Number(r.run_id);
  let url: string | null = null;
  try {
    url = String((await ws().jobs.getRun({ run_id: runId })).run_page_url ?? '') || null;
  } catch {
    url = null;
  }
  void team;
  return { run_id: runId, run_url: url };
}

// ------------------------------------------------------------------ Genie CLI kit

export function agentsMd(args: { team: TeamT; h: Handoff; scope: { sandbox: string; read_schemas: string[] } | null; host: string }): string {
  const { team, h, scope } = args;
  return [
    '# Migration Studio: Genie Code CLI kit',
    '',
    `Team: ${team.name}. Kit: ${h.id}. Workspace: ${args.host}`,
    '',
    '## What this folder is',
    '- `sources/`: the legacy files to convert (copies; the originals stay in Migration Studio).',
    '- `.agents/skills/`: the migration skills from the Migration Studio Skills library. Genie Code CLI loads them from here.',
    '- `out/`: write the converted files and HANDOVER.md here.',
    '- `PROMPT.md`: a first prompt to paste.',
    '- `push_results.sh` / `push_results.ps1`: upload `out/` to the workspace so Migration Studio can import it.',
    '',
    '## Rules',
    `- Target: ${TARGETS[h.target] ?? h.target}.`,
    '- Keep the code traceable: a comment above each step naming the legacy object, tool or step it comes from.',
    scope ? `- Converted code may read ${scope.read_schemas.join(', ')} and write only to ${scope.sandbox}.` : '- Use placeholders like <catalog>.<schema>.<table> where the target table is not known, and list them.',
    '- Do not run the converted code against production data. Migration Studio runs and validates it against legacy.',
    '- Never claim the conversion is verified. Write HANDOVER.md: converted, not converted, assumptions, checks for the reviewer.',
    h.instructions.trim() ? `- Extra instructions: ${h.instructions.trim()}` : '',
    '',
  ]
    .filter((x) => x !== '')
    .join('\n');
}

export function readmeMd(args: { h: Handoff; host: string }): string {
  const { h, host: hst } = args;
  const out = `${h.folder}/out`;
  return [
    '# Genie Code CLI kit from Migration Studio',
    '',
    '## 1. Install Genie Code CLI (once)',
    'You need the Databricks CLI 1.0 or later first (https://docs.databricks.com/dev-tools/cli/install).',
    '```',
    '# macOS / Linux',
    'curl -fsSL https://github.com/databricks/genie-code-cli/releases/latest/download/install.sh | bash',
    '# Windows PowerShell',
    'powershell -ExecutionPolicy Bypass -c "irm https://github.com/databricks/genie-code-cli/releases/latest/download/install.ps1 | iex"',
    'genie --version',
    '```',
    '',
    '## 2. Sign in to the workspace (once)',
    '```',
    `databricks auth login --host ${hst} --profile migration-studio`,
    '```',
    'Genie Code CLI signs in as you (OAuth). Personal access tokens and service principals are not supported.',
    '',
    '## 3. Convert',
    '```',
    'cd <this folder>',
    'genie',
    '```',
    'Pick the `migration-studio` profile, then paste the prompt from PROMPT.md. The skills in `.agents/skills/` load automatically.',
    '',
    '## 4. Send the results back',
    '```',
    './push_results.sh            # macOS / Linux',
    '.\\push_results.ps1           # Windows',
    '```',
    `This uploads out/ to ${out}. Then in Migration Studio: Convert → Genie Code & CLI → this kit → Import.`,
    '',
  ].join('\n');
}

const pushSh = (out: string) => `#!/bin/sh
# Upload out/ to the workspace so Migration Studio can import it.
set -e
cd "$(dirname "$0")"
PROFILE="\${DATABRICKS_CONFIG_PROFILE:-migration-studio}"
databricks workspace import-dir out "${out}" --overwrite --profile "$PROFILE"
echo "Uploaded. In Migration Studio: Convert -> Genie Code & CLI -> Import."
`;

const pushPs1 = (out: string) => `# Upload out/ to the workspace so Migration Studio can import it.
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
$profile = if ($env:DATABRICKS_CONFIG_PROFILE) { $env:DATABRICKS_CONFIG_PROFILE } else { "migration-studio" }
databricks workspace import-dir out "${out}" --overwrite --profile $profile
Write-Host "Uploaded. In Migration Studio: Convert -> Genie Code & CLI -> Import."
`;

export async function buildKit(team: TeamT, h: Handoff, prompt: string, skills: string[], sources: SourceRef[], scope: { sandbox: string; read_schemas: string[] } | null): Promise<Buffer> {
  const hst = host();
  const enc = (s: string) => Buffer.from(s, 'utf8');
  const entries: ZipEntry[] = [
    { path: 'README.md', data: enc(readmeMd({ h, host: hst })) },
    { path: 'AGENTS.md', data: enc(agentsMd({ team, h, scope, host: hst })) },
    { path: 'PROMPT.md', data: enc(`${prompt}\n`) },
    { path: 'push_results.sh', data: enc(pushSh(`${h.folder}/out`)) },
    { path: 'push_results.ps1', data: enc(pushPs1(`${h.folder}/out`)) },
    { path: 'out/README_OUT.md', data: enc('# Converted files go here\n\nWrite the converted files and HANDOVER.md here, then run push_results.\n') },
  ];
  for (const s of skills) for (const f of await readSkill(s)) entries.push({ path: `.agents/skills/${s}/${f.path}`, data: f.data });
  for (const s of sources) entries.push({ path: `sources/${s.name}`, data: enc(await readSource(team, s.id, sources)) });
  return writeZip(entries);
}
