/**
 * SSIS Viewer: open the team's SSIS packages in Troy Kirkland's viewer (control flow, data flow, event handlers,
 * connection managers, variables, SQL). Packages are parsed in the browser; nothing is sent anywhere.
 */
import { useState } from 'react';
import { Link } from 'react-router';
import { Alert, AlertDescription, Button, Checkbox } from '@databricks/appkit-ui/react';
import { Download, ExternalLink, Eye, RefreshCw } from 'lucide-react';
import { EmptyState, ErrorState, Loading, PageHeader, Section, notify } from '@/components/common';
import { api } from '@/lib/api';
import { useApi } from '@/lib/poll';

interface Pkg {
  id: string;
  origin: string;
  name: string;
  bytes: number;
}
const ORIGIN: Record<string, string> = { upload: 'Your own code', legacy: 'Legacy code', genie_in: 'Genie Migrate input' };
const VIEWER = '/ssis-viewer/viewer.html';

/** Same embedding as the original dtsx2html.py: JSON in the embedded-packages block, with "</" escaped. */
export function embed(viewerHtml: string, packages: Array<{ name: string; text: string }>): string {
  const data = JSON.stringify(packages).replace(/<\//g, '<\\/');
  const re = /(<script type="application\/json" id="embedded-packages">)([\s\S]*?)(<\/script>)/;
  if (!re.test(viewerHtml)) throw new Error('The viewer file has no embedded-packages block.');
  return viewerHtml.replace(re, (_m, a: string, _b: string, c: string) => a + data + c);
}

export default function SsisViewerPage() {
  const list = useApi<{ packages: Pkg[] }>('/api/ssis-viewer/packages');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [html, setHtml] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function build(): Promise<string | null> {
    setBusy(true);
    try {
      const [viewer, data] = await Promise.all([fetch(VIEWER, { cache: 'no-store' }).then((r) => r.text()), api.post<{ packages: Array<{ name: string; text: string }> }>('/api/ssis-viewer/load', { ids: [...picked] })]);
      return embed(viewer, data.packages);
    } catch (e) {
      notify.error((e as Error).message);
      return null;
    } finally {
      setBusy(false);
    }
  }
  async function open() {
    const h = await build();
    if (h) setHtml(h);
  }
  async function download() {
    const h = await build();
    if (!h) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([h], { type: 'text/html' }));
    a.download = picked.size === 1 ? `${(list.data?.packages.find((p) => picked.has(p.id))?.name ?? 'package').replace(/\.dtsx$/i, '')}.html` : 'ssis-packages.html';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }
  const toggle = (id: string) =>
    setPicked((p) => {
      const n = new Set(p);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const pkgs = list.data?.packages ?? [];
  return (
    <div className="space-y-4">
      <PageHeader title="SSIS Viewer" kicker="Explore">
        <Button variant="outline" asChild>
          <a href={VIEWER} target="_blank" rel="noreferrer">
            <ExternalLink className="mr-1 h-4 w-4" /> Empty viewer (drop your own .dtsx)
          </a>
        </Button>
      </PageHeader>
      <Alert>
        <AlertDescription>
          Control flow (with precedence constraints), data flow, event handlers, connection managers, variables and parameters, with the SQL and expressions
          behind each task. Packages are parsed in your browser. Add packages on <Link className="underline" to="/own-code">Your own code</Link>.
        </AlertDescription>
      </Alert>
      <Section title="Your team's SSIS packages" actions={<Button size="sm" variant="ghost" onClick={() => void list.reload()} aria-label="Refresh"><RefreshCw className="h-4 w-4" /></Button>}>
        {list.loading && !list.data ? (
          <Loading rows={3} />
        ) : list.error ? (
          <ErrorState error={list.error} retry={() => void list.reload()} />
        ) : pkgs.length === 0 ? (
          <EmptyState title="No .dtsx packages in your team folders yet">Upload them on Your own code, or open the empty viewer and drop files on it.</EmptyState>
        ) : (
          <div className="space-y-3">
            <div className="max-h-56 space-y-1 overflow-y-auto rounded-md border p-2">
              {pkgs.map((p) => (
                <label key={p.id} className="flex items-center gap-2 text-sm">
                  <Checkbox checked={picked.has(p.id)} onCheckedChange={() => toggle(p.id)} />
                  <span className="font-mono text-xs">{p.name}</span>
                  <span className="text-xs text-muted-foreground">
                    {ORIGIN[p.origin] ?? p.origin} · {Math.max(1, Math.round(p.bytes / 1024))} KB
                  </span>
                </label>
              ))}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => void open()} disabled={!picked.size || busy}>
                <Eye className="mr-1 h-4 w-4" /> Open {picked.size || ''} in the viewer
              </Button>
              <Button variant="outline" onClick={() => void download()} disabled={!picked.size || busy}>
                <Download className="mr-1 h-4 w-4" /> Download as one HTML file
              </Button>
            </div>
          </div>
        )}
      </Section>
      {html && (
        <iframe title="SSIS Viewer" srcDoc={html} className="w-full rounded-md border" style={{ height: 'calc(100vh - 160px)', minHeight: 520 }} sandbox="allow-scripts allow-downloads allow-popups" />
      )}
      <div className="text-xs text-muted-foreground">
        SSIS Viewer by Troy Kirkland (
        <a className="underline" href="https://github.com/TroyKirkland/SSISViewer" target="_blank" rel="noreferrer">
          github.com/TroyKirkland/SSISViewer
        </a>
        ), used with permission.
      </div>
    </div>
  );
}
