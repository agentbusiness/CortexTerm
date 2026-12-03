import { useState } from 'react';
import { errorMessage, runtimeFor, useRuntime } from '@cortex/sdk';
import type { AskTarget, Run, RunOutput } from './api';
import type { PaneRec } from './store';

interface Pair { current: string; previous?: string | null; report: string }

export function CompareRuns({ run, pane, peers, ask, openLog }: {
  run: Run; pane: PaneRec; peers: PaneRec[];
  ask: (question: string, context: AskTarget) => void; openLog: (id: string) => void;
}) {
  const { client } = useRuntime();
  const [pair, setPair] = useState<Pair | null>(null);
  const [differences, setDifferences] = useState<string[]>([]);
  const [outputs, setOutputs] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [open, setOpen] = useState(false);
  const target = { node: pane.node, termId: run.term_id };
  const lookup = async () => {
    setBusy(true); setProblem(''); setPair(null); setOutputs([]);
    try {
      const pair = await client.call<Pair>('chatflow-terminal.comparison', { run_id: run.id });
      if (pair.current !== run.id) throw new Error('Comparison belongs to another Run.');
      if (pair.previous) {
        const tails = await Promise.all([pair.previous, run.id].map(async id => {
          try {
            const out = await client.call<RunOutput>('terminal.run.output', { run_id: id, from: -8, count: 8 });
            return out.lines.map(line => `L${line.n + 1}  ${line.text.slice(0, 320)}`).join('\n') || 'No recorded output.';
          } catch { return 'Recorded output unavailable.'; }
        }));
        setOutputs(tails);
      }
      setPair(pair);
    } catch (error) { setProblem(errorMessage(error)); } finally { setBusy(false); }
  };
  const comparePane = async (other: PaneRec) => {
    setBusy(true); setProblem('');
    // Resolve the same program in both selected shells. Never execute it to obtain a version.
    const program = run.command.trim().match(/^[a-zA-Z0-9._+-]+(?=\s|$)/)?.[0] ?? '';
    const read = (node: string | undefined, term: string) => runtimeFor(node ?? null).client.call<Record<string, unknown>>(
      'chatflow-terminal.pane', { term_id: term, program }, { signal: AbortSignal.timeout(8000) });
    try {
      const here = await read(pane.node, run.term_id);
      const there = await read(other.node, other.termId!);
      const files = (snapshot: Record<string, unknown>) => snapshot.project_files as Record<string, string> | null;
      const left = files(here), right = files(there);
      const differences = left && right ? [...new Set([...Object.keys(left), ...Object.keys(right)])].sort().map(name => {
        if (left[name] === 'unreadable' || right[name] === 'unreadable') return `${name}: could not read both copies`;
        if (!left[name] || !right[name]) return `${name}: present only in ${left[name] ? 'selected' : 'comparison'} folder`;
        return `${name}: ${left[name] === right[name] ? 'same contents' : 'different contents'}`;
      }) : ['Project file comparison unavailable'];
      setDifferences(differences);
      ask('Compare these two shells for the selected command. Explain observed differences and identify the smallest useful check.', {
        ...target, evidenceOnly: true, observation: JSON.stringify({ program, selected: { name: pane.title, ...here, project_files: undefined }, comparison: { name: other.title, ...there, project_files: undefined }, differences }),
      });
    } catch (error) { setProblem(errorMessage(error)); } finally { setBusy(false); }
  };
  if (!open) return <button type="button" className="ct-act" onClick={() => { setOpen(true); if (run.exit_code) void lookup(); }}>compare</button>;
  return <section className="ct-run-compare" aria-label="Compare this Run">
    <button type="button" className="ct-act" onClick={() => setOpen(false)}>Close comparison</button>
    {busy && <span role="status"> Reading the selected evidence…</span>}
    {problem && <p role="alert">{problem}</p>}
    {pair && <><p>{pair.report || 'No earlier successful comparison is available.'}</p>
      {pair.previous && <><div className="ct-run-pair">{[pair.previous, run.id].map((id, i) => <div key={id}>
        <button type="button" className="ct-act" onClick={() => openLog(id)}>{i === 0 ? 'Earlier successful Run' : 'Selected Run'} ↗</button>
        <pre>{outputs[i]}</pre></div>)}</div>
        <button type="button" className="detent sm" onClick={() => ask('What changed since this last worked? Cite the selected Run by line number and distinguish possible causes.', {
          ...target, evidenceOnly: true, observation: JSON.stringify({ report: pair.report, previousRun: pair.previous,
            previousOutput: outputs[0]?.replace(/^L(\d+)/gm, 'Earlier line $1'), selectedRun: run.id, selectedOutput: outputs[1] }),
        })}>Explain the difference</button></>}
    </>}
    {differences.length > 0 && <p>{differences.join('\n')}</p>}
    {peers.map(other => <button type="button" key={other.id} className="ct-act" disabled={busy} onClick={() => void comparePane(other)}>Compare with {other.title} · {other.cwd}</button>)}
  </section>;
}
