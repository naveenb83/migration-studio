import { describe, expect, it } from 'vitest';
import {
  Budget,
  deriveJobDependencies,
  healthOf,
  mapLimit,
  normNb,
  normTable,
  redactJson,
  renderSnapshot,
  resolvePath,
  runSummary,
  scanSource,
  scheduleOf,
  taskKind,
  type GraphEdge,
  type GraphNode,
} from './lib/constellation-logic';

// FICTIONAL fixtures only: the layouts match Databricks Jobs and workspace responses, the names are made up.
const BASE = '/Workspace/Shared/example/etl/load_orders';

describe('taskKind', () => {
  it('detects notebook, run_job and pipeline tasks', () => {
    expect(taskKind({ notebook_task: { notebook_path: '/Shared/x' } })).toEqual({ kind: 'notebook', ref: '/Shared/x' });
    expect(taskKind({ run_job_task: { job_id: 42 } })).toEqual({ kind: 'run_job', ref: '42' });
    expect(taskKind({ pipeline_task: { pipeline_id: 'p-1' } })).toEqual({ kind: 'pipeline', ref: 'p-1' });
  });
  it('reads the file path or query id of a sql task', () => {
    expect(taskKind({ sql_task: { file: { path: '/Repos/a/q.sql' } } })).toEqual({ kind: 'sql', ref: '/Repos/a/q.sql' });
    expect(taskKind({ sql_task: { query: { query_id: 'qid' } } })).toEqual({ kind: 'sql', ref: 'qid' });
  });
  it('falls back to other for unknown task types, and keeps the for_each kind', () => {
    expect(taskKind({ task_key: 'x' })).toEqual({ kind: 'other', ref: null });
    expect(taskKind({ for_each_task: { task: {} } })).toEqual({ kind: 'for_each', ref: null });
  });
});

describe('paths', () => {
  it('resolves relative %run references against the calling notebook', () => {
    expect(resolvePath(BASE, './helpers/util')).toBe('/Shared/example/etl/helpers/util');
    expect(resolvePath(BASE, '../common/config')).toBe('/Shared/example/common/config');
  });
  it('keeps absolute references and strips the /Workspace prefix', () => {
    expect(resolvePath(BASE, '/Workspace/Shared/example/x')).toBe('/Shared/example/x');
    expect(normNb('/Workspace/Users/a@example.com/n')).toBe('/Users/a@example.com/n');
  });
});

describe('normTable', () => {
  it('lower-cases and strips backticks', () => {
    expect(normTable('`Sales`.`Orders`')).toBe('sales.orders');
  });
  it('rejects placeholders, file names, Python modules and information_schema', () => {
    expect(normTable('cat.{env}.orders')).toBeNull();
    expect(normTable('orders')).toBeNull();
    expect(normTable('report.csv')).toBeNull();
    expect(normTable('pyspark.sql')).toBeNull();
    expect(normTable('system.information_schema.tables')).toBeNull();
  });
});

describe('scanSource', () => {
  const src = [
    '%run ./helpers/util',
    'dbutils.notebook.run("../publish/push", 60)',
    'df = spark.table("fict.raw.orders")',
    'df.write.saveAsTable("fict.gold.orders")',
    'spark.sql("INSERT OVERWRITE TABLE fict.gold.daily SELECT * FROM fict.raw.orders")',
    'from pyspark.sql import functions as F',
    'MERGE INTO fict.gold.customers USING src ON 1=1',
  ].join('\n');

  it('finds notebook calls relative to the caller', () => {
    const r = scanSource(src, BASE);
    // resolved against the caller's folder, with the /Workspace prefix removed (as the app stores paths)
    expect(r.calls).toEqual(['/Shared/example/etl/helpers/util', '/Shared/example/publish/push']);
  });
  it('finds table writes and reads, and drops reads that are also written', () => {
    const r = scanSource(src, BASE);
    expect(r.writes).toEqual(['fict.gold.customers', 'fict.gold.daily', 'fict.gold.orders']);
    expect(r.reads).toEqual(['fict.raw.orders']);
  });
  it('does not read Python imports as tables', () => {
    const r = scanSource('from pyspark.sql import functions as F', BASE);
    expect(r.reads).toEqual([]);
  });
});

describe('deriveJobDependencies', () => {
  // job A runs notebook nb_load, which %runs nb_helper; nb_helper writes fict.gold.orders.
  // job B reads fict.gold.orders, so A → B is a data dependency. Job B is also triggered by an update to a table.
  function fixture(): { nodes: Map<string, GraphNode>; edges: Map<string, GraphEdge> } {
    const nodes = new Map<string, GraphNode>([
      ['job:1', { id: 'job:1', type: 'job', label: 'job A' }],
      ['job:2', { id: 'job:2', type: 'job', label: 'job B' }],
      ['nb:/Shared/nb_load', { id: 'nb:/Shared/nb_load', type: 'notebook' }],
      ['nb:/Shared/nb_helper', { id: 'nb:/Shared/nb_helper', type: 'notebook' }],
      ['nb:/Shared/nb_report', { id: 'nb:/Shared/nb_report', type: 'notebook' }],
      ['tbl:fict.gold.orders', { id: 'tbl:fict.gold.orders', type: 'table' }],
      ['tbl:fict.gold.extra', { id: 'tbl:fict.gold.extra', type: 'table' }],
    ]);
    const edges = new Map<string, GraphEdge>();
    const e = (source: string, target: string, kind: string): void => {
      const id = `${source}->${target}:${kind}`;
      edges.set(id, { id, source, target, kind });
    };
    e('job:1', 'nb:/Shared/nb_load', 'runs_notebook');
    e('nb:/Shared/nb_load', 'nb:/Shared/nb_helper', 'calls_notebook');
    e('nb:/Shared/nb_helper', 'tbl:fict.gold.orders', 'writes_table');
    e('job:2', 'nb:/Shared/nb_report', 'runs_notebook');
    e('tbl:fict.gold.orders', 'nb:/Shared/nb_report', 'reads_table');
    e('tbl:fict.gold.extra', 'job:2', 'table_trigger');
    return { nodes, edges };
  }

  it('rolls notebook I/O up to jobs through %run chains', () => {
    const { nodes, edges } = fixture();
    deriveJobDependencies(nodes, edges);
    expect(nodes.get('job:1')?.writes).toEqual(['fict.gold.orders']);
    expect(nodes.get('job:2')?.reads).toEqual(['fict.gold.extra', 'fict.gold.orders']);
  });
  it('adds a job-to-job data_dependency edge labelled with the table', () => {
    const { nodes, edges } = fixture();
    deriveJobDependencies(nodes, edges);
    const dep = edges.get('job:1->job:2:data_dependency');
    expect(dep?.kind).toBe('data_dependency');
    expect(dep?.label).toBe('fict.gold.orders');
    expect(dep?.tables).toEqual(['fict.gold.orders']);
  });
  it('never creates a self dependency', () => {
    const { nodes, edges } = fixture();
    deriveJobDependencies(nodes, edges);
    expect([...edges.values()].some((e) => e.kind === 'data_dependency' && e.source === e.target)).toBe(false);
  });
});

describe('health and schedules', () => {
  it('maps the last run to a health colour', () => {
    expect(healthOf(null)).toBe('idle');
    expect(healthOf({ run_id: 1, life: 'RUNNING', result: null, start: null, end: null, duration: null, trigger: null, url: null })).toBe('running');
    expect(healthOf({ run_id: 1, life: 'TERMINATED', result: 'SUCCESS', start: null, end: null, duration: null, trigger: null, url: null })).toBe('success');
    expect(healthOf({ run_id: 1, life: 'TERMINATED', result: 'TIMEDOUT', start: null, end: null, duration: null, trigger: null, url: null })).toBe('failed');
    expect(healthOf({ run_id: 1, life: 'TERMINATED', result: 'CANCELED', start: null, end: null, duration: null, trigger: null, url: null })).toBe('cancelled');
  });
  it('reads cron, table-update and periodic schedules', () => {
    expect(scheduleOf({ schedule: { quartz_cron_expression: '0 0 2 * * ?', timezone_id: 'UTC', pause_status: 'UNPAUSED' } })?.type).toBe('cron');
    expect(scheduleOf({ trigger: { table_update: { table_names: ['fict.raw.orders'] } } })).toMatchObject({ type: 'table_update', tables: ['fict.raw.orders'] });
    expect(scheduleOf({ trigger: { periodic: { interval: 2, unit: 'HOURS' } } })?.expr).toBe('every 2 hours');
    expect(scheduleOf({})).toBeNull();
  });
});

describe('runSummary', () => {
  it('groups task states for the live view', () => {
    const s = runSummary({
      run_id: 9,
      state: { life_cycle_state: 'RUNNING' },
      tasks: [
        { task_key: 'a', state: { life_cycle_state: 'TERMINATED', result_state: 'SUCCESS' } },
        { task_key: 'b', state: { life_cycle_state: 'RUNNING' } },
        { task_key: 'c', state: { life_cycle_state: 'PENDING' } },
        { task_key: 'd', state: { life_cycle_state: 'TERMINATED', result_state: 'FAILED' } },
      ],
    });
    expect(s.tasks_total).toBe(4);
    expect(s.tasks_done).toBe(2);
    expect(s.running_tasks).toEqual(['b']);
    expect(s.waiting_tasks).toEqual(['c']);
    expect(s.failed_tasks).toEqual(['d']);
  });
});

describe('redactJson', () => {
  it('replaces each distinct email with a stable alias', () => {
    const out = redactJson('{"creator":"pat.smith@example.com","run_as":"PAT.SMITH@example.com","other":"lee@example.org"}');
    expect(out).not.toContain('example.com');
    expect(out).toContain('user1@redacted');
    expect(out).toContain('user2@redacted');
  });
  it('hides the local part where it appears on its own', () => {
    const out = redactJson('{"bundle":"[dev pat_smith] load","email":"pat.smith@example.com"}');
    expect(out).not.toContain('pat_smith');
    expect(out).toContain('[dev user1] load');
  });
});

describe('renderSnapshot', () => {
  const tpl =
    '<html><head><script src="vendor/lib.js"></script></head><body><!--SNAPSHOT-DATA--><script>app()</script></body></html>';

  it('inlines the vendor script and embeds the data', () => {
    const html = renderSnapshot(tpl, { 'lib.js': 'var x=1;' }, { hello: 'world' }, false);
    expect(html).toContain('<script>var x=1;</script>');
    expect(html).toContain('window.SNAPSHOT={"hello":"world"};');
    expect(html).not.toContain('<!--SNAPSHOT-DATA-->');
  });
  it('keeps data from closing the script tag, and keeps $ sequences literal', () => {
    const html = renderSnapshot(tpl, { 'lib.js': 'x' }, { name: 'a </script> $& $1' }, false);
    expect(html).not.toContain('</script> $&');
    expect(html).toContain('a <\\/script> $& $1');
  });
  it('fails if the template has no data marker', () => {
    expect(() => renderSnapshot('<html></html>', {}, {}, false)).toThrow(/marker/);
  });
});

describe('mapLimit and Budget', () => {
  it('never runs more than the limit at once and keeps order', async () => {
    let inFlight = 0;
    let peak = 0;
    const out = await mapLimit([1, 2, 3, 4, 5, 6], 2, async (n) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
      return n * 10;
    });
    expect(peak).toBeLessThanOrEqual(2);
    expect(out).toEqual([10, 20, 30, 40, 50, 60]);
  });
  it('reports time budget exhaustion and partial reasons', () => {
    let now = 1000;
    const b = new Budget(100, () => now);
    expect(b.ok()).toBe(true);
    now = 1200;
    expect(b.ok()).toBe(false);
    b.markPartial('time_budget');
    b.markPartial('notebook_scan_cap');
    expect(b.reasons()).toEqual(['notebook_scan_cap', 'time_budget']);
  });
});
