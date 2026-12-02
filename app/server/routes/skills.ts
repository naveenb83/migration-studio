/**
 * Skills library routes. Everyone signed in can list, read and download skills; installing, replacing and removing
 * change what Genie Code does for the whole workspace, so they are facilitator-only.
 */
import type { Application as Express, Request } from 'express';
import { z } from 'zod';
import { caller, HttpError, requireFacilitator } from '../lib/identity';
import { checkSkill, deleteSkill, LIMITS, listSkills, readSkill, SKILL_NAME, SkillError, SKILLS_ROOT, skillFromUpload, installSkill, type ParsedSkill } from '../lib/skills';
import { STARTER_SKILLS } from '../lib/starter_skills';
import { writeZip } from '../lib/zip';
import { logEvent, route } from './util';

const shareGroup = () => (process.env.STUDIO_USERS_GROUP ?? '').trim() || 'users';

function preview(s: ParsedSkill) {
  return {
    name: s.name,
    description: s.description,
    files: s.files.map((f) => ({ path: f.path, bytes: f.data.length })),
    warnings: s.warnings,
    skill_md: s.files.find((f) => f.path === 'SKILL.md')?.data.toString('utf8') ?? '',
  };
}

const asProblems = (e: unknown) => {
  if (e instanceof SkillError) throw new HttpError(422, e.problems.join(' '));
  throw e;
};

export function sendZip(res: import('express').Response, filename: string, buf: Buffer): void {
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${filename.replace(/[^A-Za-z0-9._-]/g, '_')}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.end(buf);
}

async function canManage(req: Request): Promise<boolean> {
  try {
    return (await caller(req)).isFacilitator;
  } catch {
    return false;
  }
}

export function registerSkills(app: Express): void {
  app.get(
    '/api/skills',
    route(async (req) => {
      await caller(req);
      return { root: SKILLS_ROOT, can_manage: await canManage(req), limits: LIMITS, starters: STARTER_SKILLS.map((s) => s.name), skills: await listSkills() };
    }),
  );

  app.get(
    '/api/skills/detail',
    route(async (req) => {
      await caller(req);
      const name = z.string().regex(SKILL_NAME).parse(req.query.name);
      const files = await readSkill(name).catch(asProblems);
      const md = files.find((f) => f.path === 'SKILL.md');
      return {
        name,
        path: `${SKILLS_ROOT}/${name}`,
        skill_md: md?.data.toString('utf8') ?? '',
        files: files.map((f) => ({ path: f.path, bytes: f.data.length })),
      };
    }),
  );

  /** Upload a SKILL.md or a .zip. dry_run=true only checks it and returns a preview. */
  app.post(
    '/api/skills/upload',
    route(async (req) => {
      const c = await requireFacilitator(req);
      const body = z
        .object({
          filename: z.string().min(1).max(200),
          content_b64: z.string().min(1).max(Math.ceil((LIMITS.maxTotalBytes * 4) / 3) + 1024),
          dry_run: z.boolean().default(true),
          overwrite: z.boolean().default(false),
        })
        .parse(req.body);
      const parsed = (() => {
        try {
          return skillFromUpload(body.filename, Buffer.from(body.content_b64, 'base64'));
        } catch (e) {
          return asProblems(e);
        }
      })();
      if (body.dry_run) return { ok: true, dry_run: true, preview: preview(parsed) };
      const r = await installSkill(parsed, c.email, body.filename, { overwrite: body.overwrite, shareWith: shareGroup() });
      await logEvent(null, c.email, 'skill_installed', null, { name: parsed.name, files: parsed.files.length, replaced: r.replaced });
      return { ok: true, dry_run: false, installed: parsed.name, path: r.path, replaced: r.replaced, warnings: r.warnings };
    }),
  );

  /** Install the starter skills that are not installed yet (or replace them all with overwrite). */
  app.post(
    '/api/skills/starters',
    route(async (req) => {
      const c = await requireFacilitator(req);
      const body = z.object({ names: z.array(z.string().regex(SKILL_NAME)).max(20).optional(), overwrite: z.boolean().default(false) }).parse(req.body);
      const have = new Set((await listSkills()).map((s) => s.name));
      const out: Array<{ name: string; status: string; warnings?: string[] }> = [];
      for (const s of STARTER_SKILLS) {
        if (body.names && !body.names.includes(s.name)) continue;
        if (have.has(s.name) && !body.overwrite) {
          out.push({ name: s.name, status: 'already installed' });
          continue;
        }
        const parsed = checkSkill(Object.entries(s.files).map(([path, text]) => ({ path, data: Buffer.from(text, 'utf8') })));
        const r = await installSkill(parsed, c.email, 'starter', { overwrite: true, shareWith: shareGroup() });
        out.push({ name: s.name, status: r.replaced ? 'replaced' : 'installed', warnings: r.warnings });
      }
      await logEvent(null, c.email, 'skill_starters_installed', null, { results: out });
      return { ok: true, results: out };
    }),
  );

  app.post(
    '/api/skills/delete',
    route(async (req) => {
      const c = await requireFacilitator(req);
      const body = z.object({ name: z.string().regex(SKILL_NAME), confirm: z.literal(true) }).parse(req.body);
      await deleteSkill(body.name);
      await logEvent(null, c.email, 'skill_removed', null, { name: body.name });
      return { ok: true, removed: body.name };
    }),
  );

  /** One skill, or every installed skill (all=1), as a zip of <name>/... folders. */
  app.get(
    '/api/skills/download',
    route(async (req, res) => {
      await caller(req);
      const all = req.query.all === '1';
      const names = all ? (await listSkills()).filter((s) => !s.problem).map((s) => s.name) : [z.string().regex(SKILL_NAME).parse(req.query.name)];
      const entries = [];
      for (const n of names) for (const f of await readSkill(n).catch(asProblems)) entries.push({ path: `${n}/${f.path}`, data: f.data });
      if (!entries.length) throw new HttpError(404, 'No skills to download.');
      sendZip(res, all ? 'skills.zip' : `${names[0]}.zip`, writeZip(entries));
      return undefined;
    }),
  );
}
