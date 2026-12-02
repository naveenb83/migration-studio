/**
 * Convert: one place for every way to convert legacy code. Each route ends in the same place: converted files in the
 * team's drafts, then Review & save → Run my files → Validate → Prove.
 */
import { Link } from 'react-router';
import { Alert, AlertDescription, Tabs, TabsContent, TabsList, TabsTrigger } from '@databricks/appkit-ui/react';
import { PageHeader, Section } from '@/components/common';
import AgentTab from './AgentTab';
import GenieTab from './GenieTab';

function GenieMigrateTab() {
  return (
    <Section title="Genie Migrate" description="Databricks' own migration tool, in the workspace. Use it for what it supports today (for example T-SQL to Databricks SQL, and SSIS in preview).">
      <div className="space-y-2 text-sm">
        <p>
          The app does not run Genie Migrate: it prepares the input folder, you run the project in the workspace, and the app imports what Genie Migrate wrote.
        </p>
        <p>
          Go to <Link className="underline" to="/task2">Task 2 → Convert</Link> to hand off and import, or <Link className="underline" to="/analyse">Genie Analyse</Link> for the
          analysis report.
        </p>
      </div>
    </Section>
  );
}

export default function ConvertPage() {
  return (
    <div className="space-y-4">
      <PageHeader title="Convert" kicker="One place for every conversion" />
      <Alert>
        <AlertDescription>
          Pick the route that fits the code. Use <b>Genie Migrate</b> for what it supports. For other sources (Alteryx, Informatica and so on), use the <b>conversion
          agent</b> or <b>Genie Code / Genie CLI</b> with a skill from the <Link className="underline" to="/skills">Skills library</Link>. Every route lands in your drafts. From there, review,
          run and validate against legacy as usual.
        </AlertDescription>
      </Alert>
      <Tabs defaultValue="agent">
        <TabsList>
          <TabsTrigger value="agent">Conversion agent</TabsTrigger>
          <TabsTrigger value="genie">Genie Code &amp; CLI</TabsTrigger>
          <TabsTrigger value="genie_migrate">Genie Migrate</TabsTrigger>
        </TabsList>
        <TabsContent value="agent">
          <AgentTab />
        </TabsContent>
        <TabsContent value="genie">
          <GenieTab />
        </TabsContent>
        <TabsContent value="genie_migrate">
          <GenieMigrateTab />
        </TabsContent>
      </Tabs>
    </div>
  );
}
