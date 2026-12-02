/** Shared pieces of the Convert page: what the agent and the hand-offs need to know about the team's files and skills. */
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { Button, Checkbox, Input, Label, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Textarea } from '@databricks/appkit-ui/react';
import { RefreshCw } from 'lucide-react';
import { EmptyState } from '@/components/common';

export interface SourceRef {
  id: string;
  origin: 'upload' | 'legacy' | 'genie_in';
  name: string;
  bytes: number;
}
export interface Options {
  configured: boolean;
  model: string | null;
  targets: Array<{ id: string; label: string }>;
  skills: Array<{ name: string; description: string }>;
  sources: SourceRef[];
  scope: { sandbox: string; read_schemas: string[] } | null;
  limits: { max_sources: number; max_turns: number };
}
export interface Choice {
  skill: string;
  target: string;
  instructions: string;
  picked: Set<string>;
}

const ORIGIN: Record<string, string> = { upload: 'Your own code', legacy: 'Legacy code', genie_in: 'Genie Migrate input' };
export const kb = (n: number) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

export function SourcePicker({ sources, picked, onToggle, max, onRefresh }: { sources: SourceRef[]; picked: Set<string>; onToggle: (id: string) => void; max: number; onRefresh?: () => void }) {
  const [filter, setFilter] = useState('');
  const groups = useMemo(() => {
    const f = filter.trim().toLowerCase();
    const g: Record<string, SourceRef[]> = {};
    for (const s of sources) if (!f || s.name.toLowerCase().includes(f)) (g[s.origin] ??= []).push(s);
    return g;
  }, [sources, filter]);
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <Label className="shrink-0">Legacy files</Label>
        <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="filter" className="h-8" />
        {onRefresh && (
          <Button size="sm" variant="ghost" onClick={onRefresh} aria-label="Refresh files">
            <RefreshCw className="h-4 w-4" />
          </Button>
        )}
      </div>
      {sources.length === 0 ? (
        <EmptyState title="No legacy files yet">
          Upload them on <Link className="underline" to="/own-code">Your own code</Link>.
        </EmptyState>
      ) : (
        <div className="max-h-72 space-y-3 overflow-y-auto rounded-md border p-2">
          {Object.entries(groups).map(([origin, list]) => (
            <div key={origin}>
              <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{ORIGIN[origin] ?? origin}</div>
              {list.map((s) => (
                <label key={s.id} className="flex items-center gap-2 py-0.5 text-sm">
                  <Checkbox checked={picked.has(s.id)} onCheckedChange={() => onToggle(s.id)} />
                  <span className="font-mono text-xs">{s.name}</span>
                  <span className="text-xs text-muted-foreground">{kb(s.bytes)}</span>
                </label>
              ))}
            </div>
          ))}
        </div>
      )}
      <div className="text-xs text-muted-foreground">Up to {max} files at a time. Smaller, related sets convert better.</div>
    </div>
  );
}

export function ChoiceFields({ opts, value, onChange }: { opts: Options; value: Choice; onChange: (c: Choice) => void }) {
  const desc = opts.skills.find((s) => s.name === value.skill)?.description;
  return (
    <div className="space-y-3">
      <div className="space-y-1">
        <Label>Skill</Label>
        <Select value={value.skill} onValueChange={(skill) => onChange({ ...value, skill })}>
          <SelectTrigger aria-label="Skill">
            <SelectValue placeholder="Pick a skill" />
          </SelectTrigger>
          <SelectContent>
            {opts.skills.map((s) => (
              <SelectItem key={s.name} value={s.name}>
                {s.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {desc && <div className="text-xs text-muted-foreground">{desc}</div>}
      </div>
      <div className="space-y-1">
        <Label>Convert to</Label>
        <Select value={value.target} onValueChange={(target) => onChange({ ...value, target })}>
          <SelectTrigger aria-label="Target">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {opts.targets.map((t) => (
              <SelectItem key={t.id} value={t.id}>
                {t.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1">
        <Label>Extra instructions (optional)</Label>
        <Textarea value={value.instructions} onChange={(e) => onChange({ ...value, instructions: e.target.value })} placeholder="For example: one view per step, keep the legacy column names, write the final table to the sandbox." className="min-h-20" />
      </div>
      {opts.scope && (
        <div className="text-xs text-muted-foreground">
          Converted code may read {opts.scope.read_schemas.join(', ')} and write only to {opts.scope.sandbox}.
        </div>
      )}
    </div>
  );
}

export function togglePick(picked: Set<string>, id: string, max: number): Set<string> {
  const n = new Set(picked);
  if (n.has(id)) n.delete(id);
  else if (n.size < max) n.add(id);
  return n;
}
