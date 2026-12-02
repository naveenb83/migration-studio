/** Conversion agent routes (see lib/agent.ts). Everything is scoped to the caller's team. */
import type { Application as Express } from 'express';
import { z } from 'zod';
import { cfg } from '../lib/config';
import { readText } from '../lib/files';
import { HttpError, requireTeam } from '../lib/identity';
import { cancelRun, LIMITS, listRuns, listSources, loadRun, outputPath, saveRun, startRun, TARGETS, type AgentRun } from '../lib/agent';
import { listSkills, SKILL_NAME } from '../lib/skills';
import { conversionScope } from './conversion';
import { logEvent, route } from './util';
import { draftsDir, saveWithMeta } from './work';

const RUN_ID = z.string().regex(/^agent_[a-z0-9_]+$/);

const summary = (r: AgentRun) => ({
  id: r.id,
  status: r.status,
  skill: r.skill,
  target: r.target,
  started_by: r.started_by,
  started_at: r.started_at,
  updated_at: r.updated_at,
  sources: r.sources.length,
  outputs: r.outputs.length,
  confidence: r.handover?.confidence ?? null,
});

export function registerAgent(app: Express): void {
  app.get(
    '/api/agent/options',
    route(async (req) => {
      const c = await requireTeam(req);
      const [sources, skills] = await Promise.all([listSources(c.team), listSkills()]);
      return {
        configured: Boolean(cfg.servingEndpoint),
        model: cfg.servingEndpoint || null,
        targets: Object.entries(TARGETS).map(([id, label]) => ({ id, label })),
        skills: skills.filter((s) => !s.problem).map((s) => ({ name: s.name, description: s.description })),
        sources,
        scope: conversionScope(c.team),
        limits: { max_sources: LIMITS.maxSources, max_turns: LIMITS.maxTurns },
      };
    }),
  );

  app.get(
    '/api/agent/runs',
    route(async (req) => {
      const c = await requireTeam(req);
      return { runs: (await listRuns(c.team)).map(summary) };
    }),
  );

  app.post(
    '/api/agent/runs',
    route(async (req) => {
      const c = await requireTeam(req);
      const body = z
        .object({
          skill: z.string().regex(SKILL_NAME),
          sources: z.array(z.string().max(400)).min(1).max(LIMITS.maxSources),
          target: z.enum(Object.keys(TARGETS) as [string, ...string[]]).default('dbsql'),
          instructions: z.string().max(4000).default(''),
        })
        .parse(req.body);
      const s = conversionScope(c.team);
      const run = await startRun(c.team, c.email, { skill: body.skill, sourceIds: body.sources, target: body.target, instructions: body.instructions, scope: { sandbox: s?.sandbox ?? null, read_schemas: s?.read_schemas ?? [] } });
      await logEvent(c.team.id, c.email, 'agent_started', 'convert', { id: run.id, skill: body.skill, sources: body.sources.length, target: body.target });
      return { ok: true, id: run.id };
    }),
  );

  app.get(
    '/api/agent/runs/:id',
    route(async (req) => {
      const c = await requireTeam(req);
      const run = await loadRun(c.team, RUN_ID.parse(req.params.id));
      if (!run) throw new HttpError(404, 'No such conversion for your team.');
      return run;
    }),
  );

  app.get(
    '/api/agent/runs/:id/output',
    route(async (req) => {
      const c = await requireTeam(req);
      const run = await loadRun(c.team, RUN_ID.parse(req.params.id));
      const name = z.string().max(200).parse(req.query.name);
      if (!run || !run.outputs.some((o) => o.name === name)) throw new HttpError(404, 'No such file.');
      return { name, content: await readText(outputPath(c.team, run.id, name)) };
    }),
  );

  app.post(
    '/api/agent/runs/:id/cancel',
    route(async (req) => {
      const c = await requireTeam(req);
      const run = await loadRun(c.team, RUN_ID.parse(req.params.id));
      if (!run) throw new HttpError(404, 'No such conversion for your team.');
      return { ok: cancelRun(run.id) };
    }),
  );

  /** Save a converted SQL file into the team's drafts (provenance: agent). It is NOT ticked to run: a person decides. */
  app.post(
    '/api/agent/runs/:id/save',
    route(async (req) => {
      const c = await requireTeam(req);
      const run = await loadRun(c.team, RUN_ID.parse(req.params.id));
      const body = z.object({ name: z.string().max(200) }).parse(req.body);
      const out = run?.outputs.find((o) => o.name === body.name);
      if (!run || !out) throw new HttpError(404, 'No such file.');
      if (run.status === 'running') throw new HttpError(409, 'Wait for the conversion to finish before saving its files.');
      if (!/\.sql$/i.test(out.name)) throw new HttpError(400, 'Only .sql files go into drafts (Run my files runs SQL). Download the others.');
      const draft = `agent_${out.name.replace(/[^A-Za-z0-9._-]/g, '_')}`;
      const text = await readText(outputPath(c.team, run.id, out.name));
      await saveWithMeta(`${draftsDir(c.team)}/${draft}`, text, 'agent', c.email, `${run.id}/${out.name}`, false);
      out.saved_as = `drafts/${draft}`;
      await saveRun(c.team, run);
      await logEvent(c.team.id, c.email, 'draft_saved', 'convert', { name: draft, source: 'agent', run: run.id });
      return { ok: true, saved_as: out.saved_as };
    }),
  );
}
