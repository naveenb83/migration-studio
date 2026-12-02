import { describe, expect, it } from 'vitest';
import { checkSkill, parseFrontMatter, skillFromUpload, SkillError } from './lib/skills';
import { STARTER_SKILLS } from './lib/starter_skills';
import { readZip, writeZip } from './lib/zip';

const md = (name: string, desc = 'Convert things. Use when converting things.', body = '# Steps\nDo it.') => `---\nname: ${name}\ndescription: ${desc}\n---\n\n${body}\n`;
const f = (path: string, text: string) => ({ path, data: Buffer.from(text, 'utf8') });
const limits = { maxEntries: 50, maxTotalBytes: 1_000_000, maxEntryBytes: 500_000 };

describe('zip', () => {
  it('round-trips files, including deflated ones', () => {
    const files = [f('a/SKILL.md', md('a')), f('a/ref/big.md', 'x'.repeat(20000)), f('a/run.sh', '#!/bin/sh\necho hi\n')];
    const back = readZip(writeZip(files), limits);
    expect(back.map((e) => e.path)).toEqual(files.map((e) => e.path));
    expect(back[1].data.toString()).toBe('x'.repeat(20000));
  });
  it('rejects non-zips and oversized entries', () => {
    expect(() => readZip(Buffer.from('not a zip at all, definitely not'), limits)).toThrow(/Not a zip/);
    expect(() => readZip(writeZip([f('big.txt', 'y'.repeat(600_000))]), limits)).toThrow(/too large/);
  });
});

describe('front matter', () => {
  it('parses name and description', () => {
    const fm = parseFrontMatter(md('my-skill'));
    expect(fm.data?.name).toBe('my-skill');
    expect(fm.body.trim()).toBe('# Steps\nDo it.');
  });
  it('reports a missing block', () => {
    expect(parseFrontMatter('# just markdown').error).toMatch(/front matter/);
  });
});

describe('checkSkill', () => {
  it('accepts a single SKILL.md', () => {
    const s = skillFromUpload('SKILL.md', Buffer.from(md('alteryx-x')));
    expect(s.name).toBe('alteryx-x');
    expect(s.files.map((x) => x.path)).toEqual(['SKILL.md']);
  });
  it('strips a single top folder from a zip and keeps SKILL.md first', () => {
    const zip = writeZip([f('my-skill/ref/a.md', 'a'), f('my-skill/SKILL.md', md('my-skill')), f('__MACOSX/my-skill/._x', 'junk')]);
    const s = skillFromUpload('my-skill.zip', zip);
    expect(s.files.map((x) => x.path)).toEqual(['SKILL.md', 'ref/a.md']);
  });
  it('lists every problem at once', () => {
    try {
      checkSkill([f('SKILL.md', md('Bad Name', '')), f('../escape.md', 'x'), f('.studio.json', '{}')]);
      expect.unreachable();
    } catch (e) {
      const p = (e as SkillError).problems.join(' | ');
      expect(p).toMatch(/Unsafe/);
      expect(p).toMatch(/lowercase/);
    }
  });
  it('skips hidden files with a warning', () => {
    const s = checkSkill([f('SKILL.md', md('ok')), f('.studio.json', '{}'), f('ref/.hidden', 'x')]);
    expect(s.files.map((x) => x.path)).toEqual(['SKILL.md']);
    expect(s.warnings.join(' ')).toMatch(/Skipped hidden/);
  });
  it('needs a description and a body', () => {
    expect(() => checkSkill([f('SKILL.md', '---\nname: x\n---\n')])).toThrow(/description/);
    expect(() => checkSkill([f('SKILL.md', md('x', 'ok', ''))])).toThrow(/no instructions/);
  });
  it('renames skill.md and warns', () => {
    const s = checkSkill([f('skill.md', md('lower'))]);
    expect(s.files[0].path).toBe('SKILL.md');
    expect(s.warnings.join(' ')).toMatch(/Renamed/);
  });
  it('rejects other upload types', () => {
    expect(() => skillFromUpload('x.txt', Buffer.from('hi'))).toThrow(SkillError);
  });
});

describe('starter skills', () => {
  it('all pass validation', () => {
    for (const s of STARTER_SKILLS) {
      const parsed = checkSkill(Object.entries(s.files).map(([path, text]) => f(path, text)));
      expect(parsed.name).toBe(s.name);
      expect(parsed.description.length).toBeLessThan(1024);
    }
  });
});
