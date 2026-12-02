import { Alert, AlertDescription } from '@databricks/appkit-ui/react';
import { ExternalLink, Info } from 'lucide-react';
import { PageHeader } from '@/components/common';

/** The ported page is a static file (client/public/constellation), so it is framed as-is. */
const SRC = '/constellation/index.html';

export default function ConstellationPage() {
  return (
    <div className="space-y-4">
      <PageHeader title="Job Constellation" kicker="Every job this app can see in this workspace, and how they connect">
        <a href={SRC} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-sm underline">
          Open in a new tab <ExternalLink className="h-4 w-4" />
        </a>
      </PageHeader>
      <p className="text-sm text-muted-foreground">
        Jobs, notebooks, tables and pipelines, how they connect (job triggers and shared tables), and what is running now.
      </p>
      <Alert>
        <Info className="h-4 w-4" />
        <AlertDescription>
          The app can only see jobs its service principal has <b>CAN_VIEW</b> on, and notebooks it can <b>read</b>. Grant the app&apos;s service
          principal CAN_VIEW on the jobs and read on the notebook folders. Anything it cannot see is missing from the map.
        </AlertDescription>
      </Alert>
      <iframe
        src={SRC}
        title="Job Constellation"
        className="w-full rounded-lg border"
        style={{ height: 'calc(100vh - 140px)' }}
      />
      <p className="text-xs text-muted-foreground">
        Job Constellation by Troy Kirkland, used with permission.{' '}
        <a href="https://github.com/TroyKirkland/JobConstellation" target="_blank" rel="noreferrer" className="underline">
          github.com/TroyKirkland/JobConstellation
        </a>
      </p>
    </div>
  );
}
