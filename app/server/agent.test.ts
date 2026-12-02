import { describe, expect, it } from 'vitest';
import { explainable, pageLines, systemPrompt, TOOLS } from './lib/agent';

describe('explainable', () => {
  it('passes plain queries through', () => {
    expect(explainable('SELECT 1')).toBe('SELECT 1');
    expect(explainable('with a as (select 1 x) select * from a;')).toMatch(/^with a/);
  });
  it('extracts the query from views, CTAS and inserts', () => {
    expect(explainable('CREATE OR REPLACE TEMPORARY VIEW t1_in AS SELECT * FROM c.s.t')).toBe('SELECT * FROM c.s.t');
    expect(explainable("CREATE VIEW c.s.v (a, b) COMMENT 'x' AS WITH q AS (SELECT 1 a, 2 b) SELECT * FROM q")).toMatch(/^WITH q/);
    expect(explainable('CREATE OR REPLACE TABLE c.s.t USING DELTA AS SELECT 1 AS x')).toBe('SELECT 1 AS x');
    expect(explainable('INSERT INTO c.s.t (a) SELECT a FROM c.s.u')).toBe('SELECT a FROM c.s.u');
  });
  it('refuses what EXPLAIN cannot plan on its own', () => {
    expect(explainable('MERGE INTO t USING s ON t.k = s.k WHEN MATCHED THEN UPDATE SET *')).toBeNull();
    expect(explainable('SELECT 1; SELECT 2')).toBeNull();
    expect(explainable('DROP TABLE t')).toBeNull();
  });
});

describe('pageLines', () => {
  const text = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n');
  it('pages with a pointer to the next page', () => {
    const p = pageLines(text, 1, 4);
    expect(p).toMatch(/^\[lines 1-4 of 10; next: start_line=5\]/);
    expect(p).toContain('line 4');
    expect(p).not.toContain('line 5');
  });
  it('marks the end of the file', () => {
    expect(pageLines(text, 8, 10)).toMatch(/\[lines 8-10 of 10; end of file\]/);
  });
});

describe('prompt and tools', () => {
  it('puts the skill, sources and scope in the system prompt', () => {
    const p = systemPrompt({
      skillName: 'alteryx-to-databricks',
      skillMd: '# Alteryx rules',
      skillFiles: ['reference/tool-map.md'],
      target: 'dbsql',
      instructions: 'Write to the sandbox',
      sources: [{ id: 'upload:wf.yxmd', origin: 'upload', name: 'wf.yxmd', bytes: 100 }],
      scope: { sandbox: 'cat.team_sandbox', read_schemas: ['cat.team_legacy'] },
    });
    expect(p).toContain('# Alteryx rules');
    expect(p).toContain('reference/tool-map.md');
    expect(p).toContain('wf.yxmd (100 bytes)');
    expect(p).toContain('cat.team_sandbox');
    expect(p).toMatch(/Never claim the conversion is verified/);
  });
  it('declares a finish tool with a structured hand-over', () => {
    const fin = TOOLS.find((t) => t.function.name === 'finish');
    expect(fin?.function.parameters.required).toEqual(expect.arrayContaining(['summary', 'not_converted', 'checks_for_reviewer']));
  });
});
