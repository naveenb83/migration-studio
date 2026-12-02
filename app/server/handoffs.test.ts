import { describe, expect, it } from 'vitest';
import { agentsMd, JOB_PARAMETERS, JOB_PROMPT, newHandoffId, promptFor, readmeMd, type Handoff } from './lib/handoffs';

const team = { id: 'migrate', name: 'Team Migrate', prefix: 'x_migrate_' };
const h: Handoff = {
  id: 'cli_20261202_101010_abcd',
  mode: 'cli',
  team_id: 'migrate',
  created_by: 'a@b.c',
  created_at: '2026-12-02T00:00:00Z',
  skill: 'alteryx-to-databricks',
  target: 'dbsql',
  instructions: 'keep names',
  sources: [{ id: 'upload:wf.yxmd', name: 'wf.yxmd' }],
  folder: '/Workspace/Shared/ms/teams/migrate/handoffs/cli_20261202_101010_abcd',
};

describe('hand-off ids', () => {
  it('match the id pattern the routes accept', () => {
    for (const m of ['workspace', 'job', 'cli'] as const) expect(newHandoffId(m)).toMatch(/^(workspace|job|cli)_[0-9_]+_[0-9a-f]{4}$/);
  });
});

describe('prompts', () => {
  it('mentions the skill, the folders and the hand-over', () => {
    const p = promptFor({ skill: 'alteryx-to-databricks', target: 'dbsql', instructions: 'keep names', inDir: '/in', outDir: '/out', skillPath: '/Workspace/.assistant/skills/alteryx-to-databricks' });
    expect(p).toMatch(/^@alteryx-to-databricks /);
    expect(p).toContain('/in');
    expect(p).toContain('/out/HANDOVER.md');
    expect(p).toContain('SKILL.md');
    expect(p).toContain('keep names');
    expect(p).toMatch(/Do not claim the conversion is verified/);
  });
  it('the CLI prompt does not point at workspace paths', () => {
    const p = promptFor({ skill: 's', target: 'pyspark', instructions: '', inDir: 'sources/', outDir: 'out/', skillPath: '.agents/skills/s', cli: true });
    expect(p).not.toContain('/Workspace');
    expect(p).toContain('PySpark');
  });
  it('the job prompt uses every job parameter', () => {
    for (const k of JOB_PARAMETERS) expect(JOB_PROMPT).toContain(`{{job.parameters.${k}}}`);
  });
});

describe('Genie CLI kit docs', () => {
  it('AGENTS.md carries the rules and the scope', () => {
    const a = agentsMd({ team, h, scope: { sandbox: 'cat.x_migrate_converted', read_schemas: ['cat.x_migrate_legacy'] }, host: 'https://example.cloud.databricks.com' });
    expect(a).toContain('.agents/skills/');
    expect(a).toContain('cat.x_migrate_converted');
    expect(a).toMatch(/Never claim the conversion is verified/);
  });
  it('README has install, sign-in and push steps', () => {
    const r = readmeMd({ h, host: 'https://example.cloud.databricks.com' });
    expect(r).toContain('genie-code-cli/releases/latest/download/install.sh');
    expect(r).toContain('databricks auth login --host https://example.cloud.databricks.com --profile migration-studio');
    expect(r).toContain(`${h.folder}/out`);
  });
});
