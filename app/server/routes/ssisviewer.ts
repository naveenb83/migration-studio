/**
 * SSIS Viewer: lists the team's SSIS packages (.dtsx in its own code, legacy code and Genie Migrate input) and returns
 * their text so the browser can open them in the viewer (client/public/ssis-viewer/viewer.html). Packages are parsed
 * in the browser only. Ids come from the team's own source list, never a client path.
 */
import type { Application as Express } from 'express';
import { z } from 'zod';
import { listSources, readSource } from '../lib/agent';
import { HttpError, requireTeam } from '../lib/identity';
import { route } from './util';

const isDtsx = (n: string) => /\.dtsx$/i.test(n);

export function registerSsisViewer(app: Express): void {
  app.get(
    '/api/ssis-viewer/packages',
    route(async (req) => {
      const c = await requireTeam(req);
      return { packages: (await listSources(c.team)).filter((s) => isDtsx(s.name)) };
    }),
  );

  app.post(
    '/api/ssis-viewer/load',
    route(async (req) => {
      const c = await requireTeam(req);
      const body = z.object({ ids: z.array(z.string().max(400)).min(1).max(40) }).parse(req.body);
      const all = (await listSources(c.team)).filter((s) => isDtsx(s.name));
      const out: Array<{ name: string; text: string }> = [];
      for (const id of body.ids) {
        const s = all.find((x) => x.id === id);
        if (!s) throw new HttpError(404, `Not one of your team's packages: ${id}`);
        out.push({ name: s.name.split('/').pop() ?? s.name, text: await readSource(c.team, s.id, all) });
      }
      return { packages: out };
    }),
  );
}
