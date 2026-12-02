/**
 * Skills library: the migration skills every conversion route uses. One upload serves Genie Code in the workspace
 * (workspace skills folder), the Genie CLI kit (.agents/skills) and the app's conversion agent.
 */
import { useRef, useState } from 'react';
import { Link } from 'react-router';
import { Alert, AlertDescription, Badge, Button, Checkbox, Dialog, DialogContent, DialogHeader, DialogTitle, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@databricks/appkit-ui/react';
import { Download, Eye, PackagePlus, ShieldAlert, Sparkles, Trash2, Upload } from 'lucide-react';
import { EmptyState, ErrorState, Loading, PageHeader, Section, fmtTime, notify } from '@/components/common';
import { CodeView } from '@/components/common/CodeView';
import { api, ApiError } from '@/lib/api';
import { useApi } from '@/lib/poll';

interface SkillRow {
  name: string;
  description: string;
  path: string;
  managed: boolean;
  meta: { installed_by: string; ts: string; source_file: string; files: Array<{ path: string; bytes: number }> } | null;
  problem: string | null;
}
interface SkillsResp {
  root: string;
  can_manage: boolean;
  limits: { maxEntries: number; maxTotalBytes: number };
  starters: string[];
  skills: SkillRow[];
}
interface Preview {
  name: string;
  description: string;
  files: Array<{ path: string; bytes: number }>;
  warnings: string[];
  skill_md: string;
}

const kb = (n: number) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function Viewer({ name, onClose }: { name: string; onClose: () => void }) {
  const d = useApi<{ name: string; path: string; skill_md: string; files: Array<{ path: string; bytes: number }> }>(`/api/skills/detail?name=${encodeURIComponent(name)}`);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-4xl">
        <DialogHeader>
          <DialogTitle>{name}</DialogTitle>
        </DialogHeader>
        {d.loading && !d.data ? (
          <Loading rows={4} />
        ) : d.error ? (
          <ErrorState error={d.error} retry={() => void d.reload()} />
        ) : d.data ? (
          <div className="space-y-3">
            <div className="text-xs text-muted-foreground">
              {d.data.path} · {d.data.files.length} file(s): {d.data.files.map((f) => f.path).join(', ')}
            </div>
            <CodeView value={d.data.skill_md} name="SKILL.md" height="60vh" />
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function UploadPanel({ onDone }: { onDone: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<{ name: string; b64: string } | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [overwrite, setOverwrite] = useState(false);
  const [busy, setBusy] = useState(false);

  async function pick(f: File) {
    setProblem(null);
    setPreview(null);
    const b64 = toBase64(await f.arrayBuffer());
    setFile({ name: f.name, b64 });
    setBusy(true);
    try {
      const r = await api.post<{ preview: Preview }>('/api/skills/upload', { filename: f.name, content_b64: b64, dry_run: true });
      setPreview(r.preview);
    } catch (e) {
      setProblem((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function install() {
    if (!file) return;
    setBusy(true);
    try {
      const r = await api.post<{ installed: string; replaced: boolean; warnings: string[] }>('/api/skills/upload', { filename: file.name, content_b64: file.b64, dry_run: false, overwrite });
      notify.ok(`${r.replaced ? 'Replaced' : 'Installed'} ${r.installed}${r.warnings.length ? ` (${r.warnings.join(' ')})` : ''}`);
      setFile(null);
      setPreview(null);
      onDone();
    } catch (e) {
      setProblem(e instanceof ApiError && e.status === 409 ? `${e.message}` : (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <input
          ref={input}
          type="file"
          accept=".md,.zip"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void pick(f);
            e.target.value = '';
          }}
        />
        <Button onClick={() => input.current?.click()} disabled={busy}>
          <Upload className="mr-1 h-4 w-4" /> Choose SKILL.md or .zip
        </Button>
        {file && <span className="text-sm text-muted-foreground">{file.name}</span>}
      </div>
      {problem && (
        <Alert variant="destructive">
          <ShieldAlert className="h-4 w-4" />
          <AlertDescription>{problem}</AlertDescription>
        </Alert>
      )}
      {preview && (
        <div className="space-y-2 rounded-md border p-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{preview.name}</span>
            <Badge variant="secondary">{preview.files.length} file(s)</Badge>
          </div>
          <div className="text-sm text-muted-foreground">{preview.description}</div>
          <div className="text-xs text-muted-foreground">{preview.files.map((f) => `${f.path} (${kb(f.bytes)})`).join(' · ')}</div>
          {preview.warnings.map((w) => (
            <div key={w} className="text-xs text-amber-700">
              {w}
            </div>
          ))}
          <CodeView value={preview.skill_md} name="SKILL.md" height="240px" />
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={overwrite} onCheckedChange={(v) => setOverwrite(v === true)} /> Replace if a skill with this name is installed
            </label>
            <Button onClick={() => void install()} disabled={busy}>
              <PackagePlus className="mr-1 h-4 w-4" /> Install for the workspace
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

export default function SkillsPage() {
  const s = useApi<SkillsResp>('/api/skills');
  const [view, setView] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const data = s.data;

  async function starters() {
    setBusy(true);
    try {
      const r = await api.post<{ results: Array<{ name: string; status: string }> }>('/api/skills/starters', {});
      notify.ok(r.results.map((x) => `${x.name}: ${x.status}`).join('; '));
      void s.reload();
    } catch (e) {
      notify.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function remove(name: string) {
    if (!window.confirm(`Remove the skill "${name}" from the workspace? Genie Code and the conversion agent will stop using it.`)) return;
    try {
      await api.post('/api/skills/delete', { name, confirm: true });
      notify.ok(`Removed ${name}`);
      void s.reload();
    } catch (e) {
      notify.error((e as Error).message);
    }
  }

  return (
    <div className="space-y-4">
      <PageHeader title="Skills library" kicker="Convert">
        <div className="flex gap-2">
          <Button variant="outline" asChild>
            <a href="/api/skills/download?all=1">
              <Download className="mr-1 h-4 w-4" /> Download all
            </a>
          </Button>
          <Button variant="outline" asChild>
            <Link to="/convert">
              <Sparkles className="mr-1 h-4 w-4" /> Convert with a skill
            </Link>
          </Button>
        </div>
      </PageHeader>
      <Alert>
        <AlertDescription>
          A skill teaches an agent how to do one kind of migration (for example Alteryx, Informatica or T-SQL to Databricks): what to read, how to map it and what
          to flag. One upload is used everywhere: <b>Genie Code</b> in this workspace (new chats pick it up), the <b>Genie CLI kit</b> (copied into
          <code className="mx-1">.agents/skills</code>) and the app&apos;s <b>conversion agent</b>.
        </AlertDescription>
      </Alert>

      {s.loading && !data ? (
        <Loading rows={4} />
      ) : s.error ? (
        <ErrorState error={s.error} retry={() => void s.reload()} />
      ) : data ? (
        <>
          <Section
            title="Installed skills"
            description={<>Folder: <code>{data.root}</code></>}
            actions={
              data.can_manage ? (
                <Button size="sm" variant="secondary" onClick={() => void starters()} disabled={busy}>
                  <PackagePlus className="mr-1 h-4 w-4" /> Install starter skills
                </Button>
              ) : undefined
            }
          >
            {data.skills.length === 0 ? (
              <EmptyState title="No skills installed yet">
                {data.can_manage ? `Upload one below, or install the starter skills (${data.starters.join(', ')}).` : 'Ask a facilitator to install the migration skills.'}
              </EmptyState>
            ) : (
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Skill</TableHead>
                      <TableHead>What it is for</TableHead>
                      <TableHead>Installed</TableHead>
                      <TableHead className="text-right">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.skills.map((k) => (
                      <TableRow key={k.name}>
                        <TableCell className="align-top font-medium">
                          {k.name}
                          {!k.managed && <div className="text-xs font-normal text-muted-foreground">installed outside the app</div>}
                          {k.problem && <div className="text-xs font-normal text-red-700">{k.problem}</div>}
                        </TableCell>
                        <TableCell className="max-w-xl align-top text-sm text-muted-foreground">{k.description}</TableCell>
                        <TableCell className="align-top text-xs text-muted-foreground">
                          {k.meta ? (
                            <>
                              {fmtTime(k.meta.ts)}
                              <br />
                              {k.meta.installed_by}
                            </>
                          ) : (
                            '—'
                          )}
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-right align-top">
                          <Button size="sm" variant="ghost" onClick={() => setView(k.name)} aria-label={`View ${k.name}`}>
                            <Eye className="h-4 w-4" />
                          </Button>
                          <Button size="sm" variant="ghost" asChild aria-label={`Download ${k.name}`}>
                            <a href={`/api/skills/download?name=${encodeURIComponent(k.name)}`}>
                              <Download className="h-4 w-4" />
                            </a>
                          </Button>
                          {data.can_manage && (
                            <Button size="sm" variant="ghost" onClick={() => void remove(k.name)} aria-label={`Remove ${k.name}`}>
                              <Trash2 className="h-4 w-4" />
                            </Button>
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </Section>

          {data.can_manage ? (
            <Section
              title="Add a skill"
              description={`Upload a SKILL.md, or a .zip of the skill folder (SKILL.md at the top, plus any reference files; up to ${data.limits.maxEntries} files, ${kb(data.limits.maxTotalBytes)}). SKILL.md needs YAML front matter with a name (lowercase, hyphens) and a description that says when to use it. You see a preview before anything is installed.`}
            >
              <UploadPanel onDone={() => void s.reload()} />
            </Section>
          ) : (
            <Alert>
              <AlertDescription>Only facilitators can install or remove skills, because a skill changes what Genie Code does for everyone in the workspace.</AlertDescription>
            </Alert>
          )}
        </>
      ) : null}
      {view && <Viewer name={view} onClose={() => setView(null)} />}
    </div>
  );
}
