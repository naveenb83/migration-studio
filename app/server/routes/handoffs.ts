/** Hand-offs to Genie Code (workspace, job) and Genie Code CLI, plus import back into drafts. See lib/handoffs.ts. */
import type { Application as Express } from 'express';
import { z } from 'zod';
import { ws } from '../lib/config';
import { listSources, TARGETS } from '../lib/agent';
import { HttpError, requireFacilitator, requireTeam } from '../lib/identity';
import {
  buildKit,
  createHandoff,
  folderUrl,
  genieJobId,
  JOB_PARAMETERS,
  JOB_PROMPT,
  listHandoffs,
  loadHandoff,
  outFiles,
  promptFor,
  PROVENANCE,
  readOut,
  saveHandoff,
  setGenieJobId,
  startGenieJob,
} from '../lib/handoffs';
import { runInfo } from '../lib/jobs';
import { listSkills, SKILL_NAME } from '../lib/skills';
import { conversionScope } from './conversion';
import { sendZip } from './skills';
import { logEvent, route } from './util';
import { draftsDir, saveWithMeta } from './work';

const HID = z.string().regex(/^(workspace|job|cli)_[0-9_]+_[0-9a-f]{4}$/);
const MODE = z.enum(['workspace', 'job', 'cli']);

async function jobStatus(jobId: number): Promise<{ ok: boolean; name: string | null; problem: string | null }> {
  if (!jobId) return { ok: false, name: null, problem: 'not set up' };
  try {
    const j = await ws().jobs.get({ job_id: jobId });
    const tasks = j.settings?.tasks ?? [];
    const params = (j.settings?.parameters ?? []).map((p) => p.name);
    const missing = JOB_PARAMETERS.filter((p) => !params.includes(p));
    return { ok: missing.length === 0, name: j.settings?.name ?? null, problem: missing.length ? `the job is missing parameters: ${missing.join(', ')}` : tasks.length ? null : 'the job has no task' };
  } catch (e) {
    return { ok: false, name: null, problem: `the app cannot read job ${jobId}: give its service principal "Can manage run" on the job (${String((e as Error)?.message ?? e).slice(0, 160)})` };
  }
}

export function registerHandoffs(app: Express): void {
  app.get(
    '/api/handoffs',
    route(async (req) => {
      const c = await requireTeam(req);
      const jobId = await genieJobId();
      return {
        handoffs: await listHandoffs(c.team),
        job: { job_id: jobId || null, ...(await jobStatus(jobId)), prompt: JOB_PROMPT, parameters: JOB_PARAMETERS, can_configure: c.isFacilitator },
        workspace_url: (ws().config.host ?? '').replace(/\/$/, ''),
      };
    }),
  );

  /** Facilitator: tell the app which job holds the Genie Code task. */
  app.post(
    '/api/handoffs/job-config',
    route(async (req) => {
      const c = await requireFacilitator(req);
      const body = z.object({ job_id: z.coerce.number().int().positive() }).parse(req.body);
      const st = await jobStatus(body.job_id);
      if (!st.name) throw new HttpError(400, `That job is not usable yet: ${st.problem}`);
      await setGenieJobId(body.job_id, c.email);
      await logEvent(null, c.email, 'genie_job_configured', null, { job_id: body.job_id });
      return { saved: true, ...st };
    }),
  );

  app.post(
    '/api/handoffs',
    route(async (req) => {
      const c = await requireTeam(req);
      const body = z
        .object({
          mode: MODE,
          skill: z.string().regex(SKILL_NAME),
          sources: z.array(z.string().max(400)).min(1).max(30),
          target: z.enum(Object.keys(TARGETS) as [string, ...string[]]).default('dbsql'),
          instructions: z.string().max(4000).default(''),
          kit_skills: z.array(z.string().regex(SKILL_NAME)).max(30).optional(),
        })
        .parse(req.body);
      const installed = await listSkills();
      if (!installed.some((s) => s.name === body.skill)) throw new HttpError(400, `The skill "${body.skill}" is not installed.`);
      const all = await listSources(c.team);
      const sources = body.sources.map((id) => all.find((s) => s.id === id)).filter((s): s is NonNullable<typeof s> => Boolean(s));
      if (sources.length !== body.sources.length) throw new HttpError(400, 'Some chosen files are not in your team folder any more. Refresh and pick again.');
      let jobId = 0;
      if (body.mode === 'job') {
        jobId = await genieJobId();
        const st = await jobStatus(jobId);
        if (!st.ok) throw new HttpError(409, `The Genie Code job is not ready: ${st.problem}.`);
      }
      const { h, prompt } = await createHandoff(c.team, c.email, body.mode, { skill: body.skill, target: body.target, instructions: body.instructions, sources });
      if (body.mode === 'job') {
        const r = await startGenieJob(jobId, c.team, h);
        h.job = { job_id: jobId, run_id: r.run_id, run_url: r.run_url };
        await saveHandoff(c.team, h);
      }
      await logEvent(c.team.id, c.email, 'handoff_created', 'convert', { id: h.id, mode: body.mode, skill: body.skill, sources: sources.length });
      return { ok: true, id: h.id, prompt, folder: h.folder, folder_url: await folderUrl(h.folder), kit_url: body.mode === 'cli' ? `/api/handoffs/${h.id}/kit${body.kit_skills ? `?skills=${body.kit_skills.join(',')}` : ''}` : null };
    }),
  );

  app.get(
    '/api/handoffs/:id',
    route(async (req) => {
      const c = await requireTeam(req);
      const h = await loadHandoff(c.team, HID.parse(req.params.id));
      if (!h) throw new HttpError(404, 'No such hand-off for your team.');
      const files = await outFiles(c.team, h.id);
      let job: unknown = null;
      if (h.job) {
        try {
          const i = await runInfo(h.job.run_id);
          job = { ...h.job, life: i.life, result: i.result, active: i.active, message: i.message, error: i.error };
        } catch (e) {
          job = { ...h.job, error: String((e as Error).message).slice(0, 300) };
        }
      }
      const handover = files.find((f) => /(^|\/)HANDOVER\.md$/i.test(f.path));
      return {
        ...h,
        folder_url: await folderUrl(h.folder),
        in_url: h.mode === 'cli' ? null : await folderUrl(`${h.folder}/in`),
        out_url: await folderUrl(`${h.folder}/out`),
        files,
        handover: handover ? await readOut(c.team, h.id, handover.path).catch(() => null) : null,
        job,
      };
    }),
  );

  app.get(
    '/api/handoffs/:id/file',
    route(async (req) => {
      const c = await requireTeam(req);
      const h = await loadHandoff(c.team, HID.parse(req.params.id));
      if (!h) throw new HttpError(404, 'No such hand-off for your team.');
      const path = z.string().max(300).parse(req.query.path);
      return { path, content: await readOut(c.team, h.id, path) };
    }),
  );

  /** The Genie Code CLI kit (zip). Skills: the chosen ones (?skills=a,b), else every installed skill. */
  app.get(
    '/api/handoffs/:id/kit',
    route(async (req, res) => {
      const c = await requireTeam(req);
      const h = await loadHandoff(c.team, HID.parse(req.params.id));
      if (!h || h.mode !== 'cli') throw new HttpError(404, 'No such Genie CLI kit for your team.');
      const installed = (await listSkills()).filter((s) => !s.problem).map((s) => s.name);
      const want = typeof req.query.skills === 'string' && req.query.skills ? req.query.skills.split(',').filter((s) => installed.includes(s)) : installed;
      const skills = [...new Set([h.skill, ...want])].filter((s) => installed.includes(s));
      const all = await listSources(c.team);
      const sources = h.sources.map((s) => all.find((x) => x.id === s.id)).filter((s): s is NonNullable<typeof s> => Boolean(s));
      const prompt = promptFor({ skill: h.skill, target: h.target, instructions: h.instructions, inDir: 'sources/', outDir: 'out/', skillPath: `.agents/skills/${h.skill}`, cli: true });
      const zip = await buildKit(c.team, h, prompt, skills, sources, conversionScope(c.team));
      await logEvent(c.team.id, c.email, 'genie_cli_kit_downloaded', 'convert', { id: h.id, skills, sources: sources.length });
      sendZip(res, `migration-studio-${h.id}.zip`, zip);
      return undefined;
    }),
  );

  /** Bring a converted file back into the team's drafts (provenance by route; not ticked to run). */
  app.post(
    '/api/handoffs/:id/bring-back',
    route(async (req) => {
      const c = await requireTeam(req);
      const h = await loadHandoff(c.team, HID.parse(req.params.id));
      if (!h) throw new HttpError(404, 'No such hand-off for your team.');
      const body = z.object({ path: z.string().max(300) }).parse(req.body);
      if (!/\.sql$/i.test(body.path)) throw new HttpError(400, 'Only .sql files go into drafts (Run my files runs SQL). Open the others in the workspace.');
      const text = await readOut(c.team, h.id, body.path);
      const draft = `${PROVENANCE[h.mode]}_${body.path.replace(/[^A-Za-z0-9._-]/g, '_')}`;
      const meta = await saveWithMeta(`${draftsDir(c.team)}/${draft}`, text, PROVENANCE[h.mode], c.email, `${h.folder}/out/${body.path}`, false);
      await logEvent(c.team.id, c.email, 'draft_saved', 'convert', { name: draft, source: meta.source, handoff: h.id });
      return { ok: true, saved_as: `drafts/${draft}` };
    }),
  );
}
