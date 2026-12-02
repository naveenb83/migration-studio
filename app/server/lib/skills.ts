/**
 * Skills library. A skill is a folder with a SKILL.md (YAML front matter: name + description, then instructions) and
 * optional supporting files. One upload serves every conversion route:
 *  - Genie Code in the workspace reads workspace skills from /Workspace/.assistant/skills/<name>/ (new chats only);
 *  - the Genie CLI kit copies the same folders into .agents/skills/ (the CLI does not read workspace skills);
 *  - the app's own conversion agent reads them from the workspace folder.
 * The workspace folder IS the library: nothing to keep in sync. Installing needs the app service principal to hold
 * CAN_MANAGE on /Workspace/.assistant/skills (the installer grants it).
 */
import YAML from 'yaml';
import { wsFull } from './config';
import { sha256Bytes } from './files';
import { readZip, ZipError, type ZipEntry } from './zip';

export const SKILLS_ROOT = '/Workspace/.assistant/skills';
export const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const META_FILE = '.studio.json';
export const LIMITS = { maxEntries: 120, maxTotalBytes: 5 * 1024 * 1024, maxEntryBytes: 2 * 1024 * 1024 };
const JUNK = /(^|\/)(__MACOSX|\.DS_Store|Thumbs\.db|\.git)(\/|$)/;

export class SkillError extends Error {
  constructor(public problems: string[]) {
    super(problems.join(' '));
  }
}

export interface SkillFile {
  path: string;
  data: Buffer;
}

export interface ParsedSkill {
  name: string;
  description: string;
  body: string;
  files: SkillFile[];
  warnings: string[];
}

/** A front matter value as text (numbers are fine, objects and lists are not). */
export const fmText = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '').trim();

export interface FrontMatter {
  data: Record<string, unknown> | null;
  body: string;
  error?: string;
}

/** Split `---\n<yaml>\n---\n<body>`; never throws. */
export function parseFrontMatter(md: string): FrontMatter {
  const text = md.replace(/^\u{FEFF}/u, '').replace(/\r\n/g, '\n');
  const m = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)([\s\S]*)$/.exec(text);
  if (!m) return { data: null, body: text, error: 'SKILL.md must start with YAML front matter between two "---" lines.' };
  try {
    const data = YAML.parse(m[1]) as unknown;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { data: null, body: m[2], error: 'The front matter must be a YAML mapping (name: ..., description: ...).' };
    return { data: data as Record<string, unknown>, body: m[2] };
  } catch (e) {
    return { data: null, body: m[2], error: `The front matter is not valid YAML: ${(e as Error).message.split('\n')[0]}` };
  }
}

function cleanPath(p: string): string | null {
  const s = p.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!s || s.startsWith('/') || /^[A-Za-z]:/.test(s)) return null;
  const parts = s.split('/');
  if (parts.some((x) => x === '' || x === '.' || x === '..')) return null;
  if (!parts.every((x) => /^[A-Za-z0-9][A-Za-z0-9 ._()+-]{0,120}$/.test(x))) return null;
  return parts.join('/');
}

const looksBinary = (b: Buffer) => b.subarray(0, 4096).includes(0);

/** Validate a set of files as one skill. Throws SkillError listing every problem found. */
export function checkSkill(input: SkillFile[]): ParsedSkill {
  const problems: string[] = [];
  const warnings: string[] = [];
  let files: SkillFile[] = [];
  for (const f of input) {
    if (JUNK.test(f.path)) continue;
    if (f.path.replace(/\\/g, '/').split('/').some((x) => x.startsWith('.') && x !== '.' && x !== '..')) {
      warnings.push(`Skipped hidden file ${f.path}.`);
      continue;
    }
    const p = cleanPath(f.path);
    if (!p) {
      problems.push(`Unsafe or unsupported file path: "${f.path}".`);
      continue;
    }
    files.push({ path: p, data: f.data });
  }
  // A zip of the folder itself: <name>/SKILL.md ... → strip the single top folder
  if (!files.some((f) => f.path === 'SKILL.md' || f.path.toLowerCase() === 'skill.md')) {
    const tops = new Set(files.map((f) => f.path.split('/')[0]));
    if (tops.size === 1 && files.every((f) => f.path.includes('/'))) {
      const top = [...tops][0];
      files = files.map((f) => ({ path: f.path.slice(top.length + 1), data: f.data }));
    }
  }
  const lower = files.find((f) => f.path.toLowerCase() === 'skill.md');
  if (lower && lower.path !== 'SKILL.md') {
    warnings.push(`Renamed ${lower.path} to SKILL.md (Genie Code looks for that exact name).`);
    lower.path = 'SKILL.md';
  }
  const md = files.find((f) => f.path === 'SKILL.md');
  if (!md) problems.push('No SKILL.md at the top of the skill.');
  if (files.length > LIMITS.maxEntries) problems.push(`Too many files (${files.length}; limit ${LIMITS.maxEntries}).`);
  const total = files.reduce((a, f) => a + f.data.length, 0);
  if (total > LIMITS.maxTotalBytes) problems.push(`The skill is too large (${total} bytes; limit ${LIMITS.maxTotalBytes}).`);
  for (const f of files) {
    if (f.data.length > LIMITS.maxEntryBytes) problems.push(`${f.path} is too large (limit ${LIMITS.maxEntryBytes} bytes).`);
    if (f.path === META_FILE || f.path.startsWith('.studio')) problems.push(`${f.path} is a reserved name.`);
    else if (f.path !== 'SKILL.md' && looksBinary(f.data)) warnings.push(`${f.path} looks like a binary file; agents can't read it.`);
  }
  let name = '';
  let description = '';
  let body = '';
  if (md) {
    const fm = parseFrontMatter(md.data.toString('utf8'));
    body = fm.body.trim();
    if (fm.error) problems.push(fm.error);
    else {
      name = fmText(fm.data?.name);
      description = fmText(fm.data?.description);
      if (!name) problems.push('The front matter needs a "name".');
      else if (!SKILL_NAME.test(name)) problems.push(`The name "${name}" must be lowercase letters, digits and hyphens (max 64), starting with a letter or digit.`);
      if (!description) problems.push('The front matter needs a "description" (what the skill does and when to use it).');
      else if (description.length > 1024) problems.push(`The description is ${description.length} characters; keep it under 1024.`);
      if (!body) problems.push('SKILL.md has no instructions after the front matter.');
    }
  }
  if (problems.length) throw new SkillError(problems);
  files.sort((a, b) => (a.path === 'SKILL.md' ? -1 : b.path === 'SKILL.md' ? 1 : a.path.localeCompare(b.path)));
  return { name, description, body, files, warnings };
}

/** An upload is either a single SKILL.md (or any .md with front matter) or a .zip of the skill folder. */
export function skillFromUpload(filename: string, data: Buffer): ParsedSkill {
  if (/\.md$/i.test(filename)) return checkSkill([{ path: 'SKILL.md', data }]);
  if (/\.zip$/i.test(filename)) {
    let entries: ZipEntry[];
    try {
      entries = readZip(data, { ...LIMITS, maxEntries: LIMITS.maxEntries + 40 });
    } catch (e) {
      throw new SkillError([e instanceof ZipError ? e.message : `Could not read the zip: ${(e as Error).message}`]);
    }
    return checkSkill(entries);
  }
  throw new SkillError(['Upload a SKILL.md file or a .zip of the skill folder.']);
}

// ---------------------------------------------------------------- workspace operations (app service principal)

export interface SkillMeta {
  installed_by: string;
  ts: string;
  source_file: string;
  sha256: string;
  files: Array<{ path: string; bytes: number }>;
}

export interface SkillSummary {
  name: string;
  description: string;
  path: string;
  managed: boolean;
  meta: SkillMeta | null;
  problem: string | null;
}

const ws = () => wsFull().workspace;

export async function exists(path: string): Promise<boolean> {
  try {
    await ws().getStatus({ path });
    return true;
  } catch {
    return false;
  }
}

export async function objectId(path: string): Promise<number | null> {
  try {
    return Number((await ws().getStatus({ path })).object_id) || null;
  } catch {
    return null;
  }
}

export async function exportBytes(path: string): Promise<Buffer> {
  const r = await ws().export({ path, format: 'SOURCE' });
  return Buffer.from(r.content ?? '', 'base64');
}

async function tryExportText(path: string): Promise<string | null> {
  try {
    return (await exportBytes(path)).toString('utf8');
  } catch {
    return null;
  }
}

export async function importBytes(path: string, data: Buffer): Promise<void> {
  await ws().import({ path, format: 'RAW', overwrite: true, content: data.toString('base64') });
}

/** Files of one skill folder (relative paths), recursive and bounded. */
export async function skillFilePaths(name: string): Promise<string[]> {
  const root = `${SKILLS_ROOT}/${name}`;
  const out: string[] = [];
  const stack = [root];
  while (stack.length && out.length < LIMITS.maxEntries + 20) {
    const d = stack.pop() as string;
    for await (const o of ws().list({ path: d })) {
      const p = o.path ?? '';
      if (String(o.object_type) === 'DIRECTORY') stack.push(p);
      else out.push(p.slice(root.length + 1));
    }
  }
  return out.sort();
}

export async function listSkills(): Promise<SkillSummary[]> {
  const dirs: string[] = [];
  try {
    for await (const o of ws().list({ path: SKILLS_ROOT })) if (String(o.object_type) === 'DIRECTORY' && o.path) dirs.push(o.path);
  } catch (e) {
    const msg = String((e as Error)?.message ?? e);
    if (/not.?found|does not exist|RESOURCE_DOES_NOT_EXIST/i.test(msg)) return [];
    throw e;
  }
  const one = async (path: string): Promise<SkillSummary> => {
    const name = path.split('/').pop() ?? '';
    const [md, metaRaw] = await Promise.all([tryExportText(`${path}/SKILL.md`), tryExportText(`${path}/${META_FILE}`)]);
    let meta: SkillMeta | null = null;
    try {
      meta = metaRaw ? (JSON.parse(metaRaw) as SkillMeta) : null;
    } catch {
      meta = null;
    }
    if (md === null) return { name, description: '', path, managed: Boolean(meta), meta, problem: 'No SKILL.md (or the app cannot read it).' };
    const fm = parseFrontMatter(md);
    return {
      name,
      description: fmText(fm.data?.description),
      path,
      managed: Boolean(meta),
      meta,
      problem: fm.error ?? null,
    };
  };
  const out: SkillSummary[] = [];
  for (let i = 0; i < dirs.length; i += 8) out.push(...(await Promise.all(dirs.slice(i, i + 8).map(one))));
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** All files of one installed skill (for downloads, the Genie CLI kit and the conversion agent). */
export async function readSkill(name: string): Promise<SkillFile[]> {
  if (!SKILL_NAME.test(name)) throw new SkillError([`Bad skill name "${name}".`]);
  const paths = (await skillFilePaths(name)).filter((p) => p !== META_FILE);
  const out: SkillFile[] = [];
  for (const p of paths) out.push({ path: p, data: await exportBytes(`${SKILLS_ROOT}/${name}/${p}`) });
  return out;
}

async function grantRead(path: string, group: string): Promise<string | null> {
  const id = await objectId(path);
  if (!id) return `could not find ${path} to share it`;
  try {
    await wsFull().permissions.update({
      request_object_type: 'directories',
      request_object_id: String(id),
      access_control_list: [{ group_name: group, permission_level: 'CAN_READ' }],
    });
    return null;
  } catch (e) {
    return `could not give "${group}" read access: ${String((e as Error)?.message ?? e).slice(0, 200)}`;
  }
}

/** Install (or replace) a skill in the workspace skills folder. */
export async function installSkill(s: ParsedSkill, by: string, sourceFile: string, opts: { overwrite: boolean; shareWith?: string }): Promise<{ path: string; replaced: boolean; warnings: string[] }> {
  const dir = `${SKILLS_ROOT}/${s.name}`;
  const there = await exists(dir);
  if (there && !opts.overwrite) throw Object.assign(new Error(`A skill called "${s.name}" is already installed. Tick "Replace" to overwrite it.`), { status: 409 });
  if (there) await ws().delete({ path: dir, recursive: true });
  await ws().mkdirs({ path: dir });
  const made = new Set<string>([dir]);
  for (const f of s.files) {
    const parent = `${dir}/${f.path}`.split('/').slice(0, -1).join('/');
    if (!made.has(parent)) {
      await ws().mkdirs({ path: parent });
      made.add(parent);
    }
    await importBytes(`${dir}/${f.path}`, f.data);
  }
  const all = Buffer.concat(s.files.map((f) => Buffer.concat([Buffer.from(f.path + '\0'), f.data])));
  const meta: SkillMeta = { installed_by: by, ts: new Date().toISOString(), source_file: sourceFile, sha256: sha256Bytes(all), files: s.files.map((f) => ({ path: f.path, bytes: f.data.length })) };
  await importBytes(`${dir}/${META_FILE}`, Buffer.from(JSON.stringify(meta, null, 2)));
  const warnings = [...s.warnings];
  if (opts.shareWith) {
    const w = await grantRead(dir, opts.shareWith);
    if (w) warnings.push(w);
  }
  return { path: dir, replaced: there, warnings };
}

export async function deleteSkill(name: string): Promise<void> {
  if (!SKILL_NAME.test(name)) throw new SkillError([`Bad skill name "${name}".`]);
  await ws().delete({ path: `${SKILLS_ROOT}/${name}`, recursive: true });
}
