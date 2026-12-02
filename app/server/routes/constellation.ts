/**
 * Job Constellation endpoints under /api/constellation/*. Read-only.
 *
 * Any signed-in user of the app may view it (no team needed). Data is read with the app's service principal, so
 * users see what that principal can see. The client never sends a job id, table name or path: the only inputs are
 * the run id (numeric), booleans and a window in minutes, all validated here. `profile` is accepted and ignored,
 * so the ported UI works unchanged (the app has one environment, "this-workspace").
 *
 * Ported from Troy Kirkland's Job Constellation (https://github.com/TroyKirkland/JobConstellation), used with the
 * author's permission. See NOTICE.md.
 */
import type { Application as Express, Request, Response } from 'express';
import { ZodError, z } from 'zod';
import * as C from '../lib/constellation';
import { emailOf } from '../lib/identity';

const PROFILE = z.string().max(200).optional();
const BOOL = (dflt: boolean) =>
  z
    .enum(['true', 'false'])
    .default(dflt ? 'true' : 'false')
    .transform((v) => v === 'true');
const RUN_ID = z.string().regex(/^\d{1,15}$/, 'run_id must be a number').transform(Number);
const RECENT = z.coerce.number().int().min(1).max(1440).default(120);

const GraphQuery = z.object({ profile: PROFILE, scan: BOOL(true), refresh: BOOL(false) });
const ActiveQuery = z.object({ profile: PROFILE, recent_minutes: RECENT });
const RunQuery = z.object({ profile: PROFILE, run_id: RUN_ID });
const SnapshotQuery = z.object({ profile: PROFILE, redact: BOOL(true) });

/** Errors: bad input is 400, a missing sign-in is 401, anything from the workspace is 502 (the UI reads `detail`). */
function handle(fn: (req: Request) => unknown) {
  return (req: Request, res: Response): void => {
    Promise.resolve()
      .then(() => fn(req))
      .then((out) => {
        if (!res.headersSent) res.json(out);
      })
      .catch((e: unknown) => {
        if (res.headersSent) return;
        if (e instanceof ZodError) {
          const msg = e.issues.slice(0, 4).map((i) => `${i.path.join('.') || 'query'}: ${i.message}`).join('; ');
          res.status(400).json({ error: `Invalid request: ${msg}`, detail: `Invalid request: ${msg}` });
          return;
        }
        const status = Number((e as { status?: number })?.status) || 502;
        const msg = String((e as Error)?.message ?? e).slice(0, 500);
        if (status >= 500) console.error('[constellation]', req.path, msg);
        res.status(status).json({ error: msg, detail: msg });
      });
  };
}

export function registerConstellation(app: Express): void {
  app.get(
    '/api/constellation/environments',
    handle((req) => {
      emailOf(req);
      return { app_mode: true, environments: [{ name: C.ENV_NAME, host: C.workspaceHost() }] };
    }),
  );

  app.get(
    '/api/constellation/check',
    handle((req) => {
      emailOf(req);
      return C.check();
    }),
  );

  app.get(
    '/api/constellation/graph',
    handle((req) => {
      emailOf(req);
      const q = GraphQuery.parse(req.query);
      return C.graph({ scan: q.scan, refresh: q.refresh });
    }),
  );

  app.get(
    '/api/constellation/active',
    handle((req) => {
      emailOf(req);
      const q = ActiveQuery.parse(req.query);
      return C.active(q.recent_minutes);
    }),
  );

  app.get(
    '/api/constellation/run',
    handle((req) => {
      emailOf(req);
      const q = RunQuery.parse(req.query);
      return C.runDetail(q.run_id);
    }),
  );

  // The snapshot is one self-contained HTML file, sent as a download (same as the original Job Constellation).
  app.get('/api/constellation/snapshot', (req: Request, res: Response) => {
    (async () => {
      emailOf(req);
      const q = SnapshotQuery.parse(req.query);
      const html = await C.snapshotHtml(q.redact);
      const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, (c) => (c === 'T' ? '-' : ''));
      res.setHeader('Content-Disposition', `attachment; filename="job-constellation-${C.ENV_NAME}-${stamp}.html"`);
      res.type('html').send(html);
    })().catch((e: unknown) => {
      if (res.headersSent) return;
      if (e instanceof ZodError) {
        res.status(400).json({ error: 'Invalid request', detail: 'Invalid request' });
        return;
      }
      const status = Number((e as { status?: number })?.status) || 502;
      const msg = String((e as Error)?.message ?? e).slice(0, 500);
      res.status(status).json({ error: msg, detail: msg });
    });
  });
}
