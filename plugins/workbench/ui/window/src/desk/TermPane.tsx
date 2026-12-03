/**
 * A shell, shown as a stream: every command is a block (what ran, where, how it ended, its output
 * in its own colours) and every question to the terminal flow is a block in the same timeline,
 * like a conversation. You type in the Line, never at a prompt here. The live terminal (xterm.js
 * over `terminal.*`) is underneath all along: it takes the pane when a program needs the keyboard
 * (a full-screen tool, a password, a question it asks), and the TERMINAL toggle shows it any time.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import '@xterm/xterm/css/xterm.css';
import { activeTheme, currentGround, useRuntime, subscribeTheme, useEvent, useJournal, connectTerminal } from '@cortex/sdk';
import type { Ask, AskTarget, Assessment, OutputLine, Run, RunOutput, Threat } from './api';
import { quote, seconds, shortPath } from './api';
import { live, useLive, type PaneRec } from './store';
import { LineActions, RunPane } from './Views';
import { AnswerText } from './AnswerText';
import { CompareRuns } from './CompareRuns';
import type { WatchQuestion } from './WatchQuestion';
import { CommandOutput } from './CommandOutput';
import { TerminalProgress, type RunProgress, type ProgressItem } from './terminal-progress';

function palette() {
  return activeTheme()?.xterm[currentGround()];
}


export interface TermActions {
  runCommand: (termId: string, command: string) => void;
  editCommand: (command: string) => void;
  openRun: (run: Pick<Run, 'id' | 'term_id'>, line?: number, sourceNode?: string) => void;
  fix: (pane: PaneRec, run: Run) => void;
  ask: (pane: PaneRec, text: string, intent: 'ask' | 'fix' | 'explain', runId?: string, target?: AskTarget) => void;
  openTrace: (pane: PaneRec, range: { id: string; from: number; to: number }) => void;
  peers: (pane: PaneRec) => PaneRec[];
  watch: (pane: PaneRec, run: Run, question: string, minutes: number) => Promise<void>;
  watching: (run: Run) => WatchQuestion | undefined;
  stopWatch: (id: string) => void;
}

/** Lines fetched per block (the full output is the LOG view's). */
const FETCHED_LINES = 400;
/** Blocks kept in the stream (older ones stay in the Run ledger). */
const KEPT_RUNS = 60;

export function TermPane({ pane, focused, sessionId, computer, home, onFocus, onKeyboard, actions }: {
  pane: PaneRec;
  focused: boolean;
  sessionId?: string;
  /** The joined computer the shell runs on, by name (none: this one). */
  computer?: string;
  home: string;
  slot: number;
  onFocus: () => void;
  onKeyboard: (termId: string, active: boolean) => void;
  onShelf: () => void;
  onClose: () => void;
  actions: TermActions;
}) {
  useLive();
  const termId = pane.termId ?? '';
  useEffect(() => {
    if (termId) live.ensure(termId, pane.node);
  }, [termId, pane.node]);
  const state = live.states.get(termId);
  const [raw, setRaw] = useState(false);
  const [alternate, setAlternate] = useState(false);
  const [progress, setProgress] = useState<RunProgress>({ runId: null, items: [] });
  // Raw foreground jobs and alternate-screen apps use the same real terminal. A shell whose
  // integration is unavailable stays usable through the terminal rather than an inert stream.
  const needsKeys = Boolean(alternate || state?.interactive || state?.alternate_screen);
  const showTerminal = raw || needsKeys || !state?.integrated;
  const wasTerminal = useRef(showTerminal);
  useEffect(() => {
    if (termId) onKeyboard(termId, showTerminal);
    return () => { if (termId) onKeyboard(termId, false); };
  }, [termId, showTerminal, onKeyboard]);
  useEffect(() => {
    const returned = wasTerminal.current && !showTerminal;
    wasTerminal.current = showTerminal;
    if (returned && focused) {
      const frame = requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('.ct-line-input')?.focus());
      return () => cancelAnimationFrame(frame);
    }
  }, [showTerminal, focused]);

  return (
    <section className={`ct-pane ct-term${focused ? ' focused' : ''}`} onMouseDown={onFocus} aria-label={`Shell ${pane.title}`}>
      <div className="ct-term-float">
        {computer && <span className="ct-label ct-blue">{computer.toUpperCase()}</span>}
        <Crumbs cwd={state?.cwd || pane.cwd} home={home} branch={state?.git_branch ?? null} onGo={(path) => { if (state?.at_prompt) actions.runCommand(termId, `cd ${quote(path)}`); }} />
        <span className="grow" />
        {state?.running && <span className="ct-label ct-blue">RUNNING</span>}
        {needsKeys && <span className="ct-label ct-lift" title={state?.running?.command}>THE PROGRAM HAS THE KEYBOARD</span>}
        <button type="button" className="ct-act" disabled={needsKeys || !state?.integrated} onClick={() => setRaw((value) => !value)}
          title="The live terminal, as the shell draws it">{showTerminal ? 'blocks' : 'terminal'}</button>
      </div>
      {termId && <div className={`ct-blocks${showTerminal ? ' hidden' : ''}`} inert={showTerminal || undefined}>
        <Stream pane={pane} termId={termId} sessionId={sessionId} home={home} actions={actions} progress={progress} visible={!showTerminal} />
      </div>}
      {termId ? <XTerm termId={termId} runId={state?.running?.id ?? null} visible={showTerminal} focused={focused} onProgress={setProgress} onAlternate={setAlternate} /> : <p className="ct-empty">This pane has no shell.</p>}
    </section>
  );
}

// --- the stream --------------------------------------------------------------------------------

interface Exchange {
  runId: string;
  at: number;
  term: string;
  session: string;
  targetRun?: string;
  targetLine?: number;
  verifiedBy?: string;
  consumed?: boolean;
  trace?: {id:string; from:number; to:number};
  question: string;
  intent: string;
  answer: string;
  reasoning: string;
  reasoningActive: boolean;
  streaming: boolean;
  /** What the turn is doing until the answer's text streams (`reading the skills`, `waiting for a free model`). */
  phase?: string;
  command?: string;
  assessment?: Assessment | null;
  error?: string;
  state?: string;
  /** Read-only checks the flow ran to answer, in order. */
  steps: Step[];
}

interface Step { tool: string; refused: boolean; command: string; output: string; exitCode: number | null; running: boolean }

type Item = { kind: 'run'; at: number; run: Run } | { kind: 'ask'; at: number; exchange: Exchange };

function useRuns(termIds: string[]): Run[] {
  const client = useRuntime().client;
  const [runs, setRuns] = useState<Run[]>([]);
  const key = termIds.join(',');
  useEffect(() => {
    let stopped = false;
    Promise.all(termIds.map((id) => client.call<{ runs: Run[] }>('terminal.runs', { term_id: id, limit: KEPT_RUNS }).catch(() => ({ runs: [] as Run[] }))))
      .then((lists) => {
        if (stopped) return;
        const all = lists.flatMap((list) => list?.runs ?? []).sort((a, b) => a.started - b.started);
        setRuns(all.slice(-KEPT_RUNS));
      });
    return () => { stopped = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, client]);
  const upsert = (run: Run) => {
    if (!run || !termIds.includes(run.term_id)) return;
    setRuns((all) => {
      const at = all.findIndex((entry) => entry.id === run.id);
      const next = at >= 0 ? all.map((entry, index) => (index === at ? run : entry)) : [...all, run];
      return next.slice(-KEPT_RUNS);
    });
  };
  useEvent('terminal.run.started', (_topic, data) => upsert(data as Run));
  useEvent('terminal.run.finished', (_topic, data) => upsert(data as Run));
  return runs;
}

function useExchanges(sessionId: string | undefined, termId: string): { exchanges: Exchange[]; loaded: boolean } {
  const journal = useJournal(sessionId ?? null);
  const exchanges = useMemo(() => {
    const byRun = new Map<string, Exchange>();
    const order: Exchange[] = [];
    for (const entry of journal.entries) {
      const data = (entry.data ?? {}) as Record<string, unknown>;
      const runId = String(data.run_id ?? '');
      if (entry.kind === 'user_message') {
        if ((data.display_term_id ?? data.term_id) !== termId) continue;
        const exchange: Exchange = { runId, term: String(data.term_id ?? termId), session: sessionId ?? '', targetLine: typeof data.target_line === 'number' ? data.target_line : undefined, targetRun: typeof data.target_run_id === 'string' ? data.target_run_id : undefined, at: entry.ts_ms, question: String(data.text ?? ''), intent: String(data.intent ?? 'ask'), answer: '', reasoning: '', reasoningActive: false, streaming: false, steps: [] };
        const trace = data.trace_selection as Exchange['trace'];
        if (trace && typeof trace.id === 'string' && Number.isFinite(trace.from) && Number.isFinite(trace.to)) exchange.trace = trace;
        byRun.set(runId, exchange);
        order.push(exchange);
        continue;
      }
      const exchange = byRun.get(runId);
      if (!exchange) continue;
      if (entry.kind === 'assistant_message') {
        exchange.answer = String(data.text ?? '');
        exchange.reasoning = String(data.reasoning ?? '');
        exchange.reasoningActive = Boolean(data.reasoning_active);
        exchange.streaming = Boolean(data.streaming);
        exchange.phase = typeof data.phase === 'string' ? data.phase : undefined;
      } else if (entry.kind === 'command_step') {
        exchange.steps.push({ tool: String(data.tool ?? 'run'), refused: data.refused === true, command: String(data.command ?? ''), output: String(data.output ?? ''), exitCode: typeof data.exit_code === 'number' ? data.exit_code : null, running: Boolean(data.running) });
      } else if (entry.kind === 'command_proposal') {
        exchange.verifiedBy = typeof data.verification === 'string' ? data.verification : undefined;
        exchange.command = String(data.command ?? '');
        exchange.assessment = (data.assessment as Assessment | null) ?? null;
      } else if (entry.kind === 'note' && ['terminal_proposal_run', 'terminal_proposal_outcome'].includes(String(data.purpose))) {
        exchange.consumed = true;
      } else if (entry.kind === 'error') {
        exchange.error = String(data.message ?? 'The answer failed.');
      } else if (entry.kind === 'status') {
        exchange.state = String(data.state ?? '');
      }
    }
    return order.map((exchange) => ({ ...exchange, steps: [...exchange.steps] }));
  }, [journal.entries, termId, sessionId]);
  return { exchanges, loaded: journal.status !== 'loading' };
}

function Stream({ pane, termId, sessionId, home, actions, progress, visible }: { pane: PaneRec; termId: string; sessionId?: string; home: string; actions: TermActions; progress: RunProgress; visible: boolean }) {
  const runs = useRuns([termId, ...(pane.workers ?? [])]);
  const { exchanges, loaded } = useExchanges(sessionId, termId);
  const scroller = useRef<HTMLDivElement>(null);
  const known = useRef<Set<string> | null>(null);
  if (known.current === null && loaded) known.current = new Set(exchanges.map((exchange) => exchange.runId));

  const items = useMemo<Item[]>(() => {
    const all: Item[] = [
      ...runs.map((run) => ({ kind: 'run' as const, at: run.started, run })),
      ...exchanges.map((exchange) => ({ kind: 'ask' as const, at: exchange.at, exchange })),
    ];
    return all.sort((a, b) => a.at - b.at);
  }, [runs, exchanges]);

  // A fresh answer with a command waiting is the pane's attention until it is seen.
  const lastAsk = exchanges.at(-1);
  useEffect(() => {
    const fresh = lastAsk && !known.current?.has(lastAsk.runId) && lastAsk.command && !lastAsk.streaming;
    if (fresh) live.unseen.add(pane.id);
    else live.unseen.delete(pane.id);
    live.changed();
  }, [lastAsk, pane.id]);

  // Follow the end while the reader is there (cards grow after they are drawn: their output loads
  // and streams in, so the content's size is watched); scrolled up, they keep their place and
  // "Latest" brings them back. A new command or question follows the end again.
  const content = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const [away, setAway] = useState(false);
  useEffect(() => {
    const element = scroller.current;
    const inner = content.current;
    if (!element || !inner) return;
    const follow = () => { if (atEnd.current) element.scrollTop = element.scrollHeight; };
    const observer = new ResizeObserver(follow);
    observer.observe(inner);
    follow();
    return () => observer.disconnect();
  }, []);
  const latestAt = items.at(-1)?.at ?? 0;
  useEffect(() => {
    atEnd.current = true;
    setAway(false);
    const element = scroller.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [latestAt]);
  const toEnd = () => {
    const element = scroller.current;
    if (!element) return;
    element.scrollTo({ top: element.scrollHeight, behavior: 'smooth' });
    atEnd.current = true;
    setAway(false);
  };

  return (
    <div className="ct-stream-wrap">
      <div className="ct-stream" ref={scroller} onScroll={(event) => {
        const element = event.currentTarget;
        const end = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
        atEnd.current = end;
        setAway(!end);
      }}>
        <div className="ct-stream-inner" ref={content}>
          {items.map((item) => item.kind === 'run'
            ? <RunBlock lineAnswers={exchanges.filter(e => e.targetRun === item.run.id && e.targetLine && e.answer)} key={item.run.id} run={item.run} pane={pane} home={home} actions={actions} latest={item.run.id === runs.at(-1)?.id} progress={progress.runId === item.run.id ? progress.items : []} visible={visible} />
            : <AskBlock key={`ask:${item.exchange.runId}`} exchange={item.exchange} pane={pane} actions={actions} />)}
        </div>
      </div>
      <div className="conversation-end">
        <button type="button" className="detent conversation-toend" data-shown={away} onClick={toEnd}>
          Latest
          <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M2 3.5 5 6.5 8 3.5" /></svg>
        </button>
      </div>
    </div>
  );
}

function RunBlock({ run, pane, home, actions, latest, progress, visible, lineAnswers }: { lineAnswers: Exchange[]; run: Run; pane: PaneRec; home: string; actions: TermActions; latest: boolean; progress: ProgressItem[]; visible: boolean }) {
  const client = useRuntime().client;
  const [output, setOutput] = useState<RunOutput | null>(null);
  const outputRef = useRef(output);
  outputRef.current = output;
  // A fixed line window keeps the reader's place when the live tail moves beyond 400 lines.
  const windowFrom = useRef<number | null>(null);
  const windowVersion = useRef(0);
  const readOutput = useRef<() => void>(() => undefined);
  // Open by default: a card shows its output; folding one is the person's choice.
  const answers = new Map(lineAnswers.map(answer => [answer.targetLine, answer.answer]));
  const [open, setOpen] = useState(true);
  void latest;
  const [view, setView] = useState<'out' | 'table' | 'log' | 'errors'>('out');
  const running = run.ended == null;
  const failed = run.exit_code != null && run.exit_code !== 0;

  useEffect(() => {
    if (!visible || !open || run.fullscreen) return;
    let stopped = false;
    let pending = false;
    const read = () => {
      if (pending) return;
      pending = true;
      const version = windowVersion.current;
      void client.call<RunOutput>('terminal.run.output', { run_id: run.id, from: windowFrom.current ?? -FETCHED_LINES, count: FETCHED_LINES })
        .then((result) => { if (!stopped && version === windowVersion.current) setOutput(result); })
        .catch(() => undefined)
        .finally(() => {
          pending = false;
          if (!stopped && version !== windowVersion.current) read();
        });
    };
    readOutput.current = read;
    void read();
    if (!running) return () => { stopped = true; };
    const timer = setInterval(read, 500);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [visible, open, run.id, running, run.fullscreen, run.lines, client]);

  const lines = output?.lines ?? [];
  const followOutput = (following: boolean) => {
    windowFrom.current = following ? null : (outputRef.current?.lines[0]?.n ?? 0);
    windowVersion.current += 1;
    readOutput.current();
  };
  const earlier = lines[0]?.n ?? 0;
  const table = useMemo(() => toTable(lines.map((line) => line.text), run.format), [lines, run.format]);
  const views: ['out' | 'table' | 'log' | 'errors', string][] = [['out', 'output']];
  if (table) views.push(['table', 'table']);
  if (run.lines > 20 || run.format === 'log' || run.format === 'json' || run.format === 'logfmt') views.push(['log', 'log']);
  if (run.errors + run.warnings > 0) views.push(['errors', `errors ${run.errors + run.warnings}`]);
  const copy = () => void navigator.clipboard?.writeText(lines.map((line) => line.text).join('\n')).catch(() => undefined);

  return (
    <article className={`ct-block${failed ? ' failed' : ''}${running ? ' running' : ''}`}>
      <header className="ct-block-head">
        <button type="button" className="ct-block-toggle" aria-expanded={open} title={open ? 'Fold' : 'Show the output'} onClick={() => setOpen((value) => !value)}>
          <code className="ct-mono ct-block-cmd" title={run.command}>{run.command}</code>
        </button>
        <span className="grow" />
        <span className="ct-block-meta">
          {running ? <span className="ct-blue">running</span> : failed ? <span className="ct-warn">✗ exit {run.exit_code}</span> : <span className="ct-ok">✓</span>}
          {!running && <span className="ct-faint">{seconds(run.duration_ms)}</span>}
          {run.usual_ms > 0 && run.duration_ms > run.usual_ms * 2 && !running && <span className="ct-warn">{Math.round(run.duration_ms / run.usual_ms)}× usual</span>}
          {run.errors > 0 && <span className="ct-warn">{run.errors} errors</span>}
          <span className="ct-faint" title={run.cwd}>{shortPath(run.cwd, home)}</span>
        </span>
        {open && !run.fullscreen && views.length > 1 && (
          <span className="ct-views-switch" role="tablist">
            {views.map(([name, label]) => <button key={name} type="button" role="tab" aria-selected={view === name} className={`ct-act${view === name ? ' on' : ''}`} onClick={() => setView(name)}>{label}</button>)}
          </span>
        )}
      </header>
      {running && progress.length > 0 && <div className="ct-command-progress">
        {progress.map((item, index) => <div key={index} className={`ct-progress ${item.state}`}>
          <div className="ct-progress-label"><span title={item.label}>{item.label}</span>
            <span>{item.state === 'error' ? 'error' : item.state === 'paused' ? 'paused' : item.percent === null ? 'working' : `${Math.round(item.percent)}%`}</span>
          </div>
          <div className="ct-progress-track" role="progressbar" aria-label={item.label} aria-valuemin={0} aria-valuemax={100}
            aria-valuenow={item.percent ?? undefined} aria-valuetext={item.percent === null ? 'Working; progress unknown' : `${Math.round(item.percent)} percent reported by the program`}>
            <span style={item.percent === null ? undefined : { width: `${item.percent}%` }} />
          </div>
        </div>)}
      </div>}
      {open && view === 'table' && table && <TableView table={table} />}
      {open && view === 'log' && <div className="ct-block-log"><RunPane pane={{ id: `log-${run.id}`, kind: 'run', title: run.command, cwd: run.cwd, runId: run.id }} focused={false} bare inCard lineAnswers={answers} home={home} onRun={(command) => actions.runCommand(run.term_id, command)} onFocus={() => undefined} onShelf={() => undefined} onClose={() => setView('out')} onAsk={(text, intent, _, target) => actions.ask(pane, text, intent, run.id, { ...target, termId: run.term_id })} /></div>}
      {open && view === 'errors' && (
        <CommandOutput className="ct-block-out ct-mono" label="Command warnings and errors" initialFollowing={windowFrom.current === null} onFollowChange={followOutput}>
          {lines.filter((line) => line.level === 'error' || line.level === 'warn').map((line) => <Ansi key={line.n} line={line} />)}
        </CommandOutput>
      )}
      {open && view === 'out' && !run.fullscreen && lines.length > 0 && (
        <CommandOutput className="ct-block-out ct-mono" label="Command output" initialFollowing={windowFrom.current === null} onFollowChange={followOutput}
          earlier={earlier} onEarlier={() => {
            windowFrom.current = Math.max(0, earlier - FETCHED_LINES);
            windowVersion.current += 1;
            readOutput.current();
          }}>
          {lines.map((line) => (
            <div key={line.n} className="ct-line-wrap">
              <Ansi line={line} />
              {line.hidden ? <span className="ct-frames ct-warn" title="Invisible characters or terminal codes were removed from this line; you and the assistant read the same text">hidden text removed</span> : null}
              <LineActions text={line.text} cwd={run.cwd} command={run.command} onExplain={() => actions.ask(pane, `Explain line ${line.n + 1} of this Run in context.`, 'explain', run.id, { termId: run.term_id, line: line.n + 1, observation: line.text })} onRun={(command) => actions.runCommand(run.term_id, command)} />
              {answers.has(line.n + 1) && <div className="ct-line-answer"><AnswerText
                text={answers.get(line.n + 1)!}
                open={n => actions.openRun(run, n, pane.node)} /></div>}
            </div>
          ))}
        </CommandOutput>
      )}
      {open && run.fullscreen && <p className="ct-block-note ct-faint">full-screen program</p>}
      {(running || actions.watching(run)) && <WatchControls run={run} pane={pane} actions={actions} />}
      {running && !run.fullscreen && <AskRow run={run} />}
      {open && !running && (
        <footer className="ct-block-acts">
          {failed && <button type="button" className="detent sm warn" onClick={() => actions.fix(pane, run)}>EXPLAIN · FIX</button>}
          <button type="button" className="ct-act" onClick={() => actions.ask(pane, 'Explain what this command did here, using its recorded output.', 'explain', run.id, { termId: run.term_id, observation: run.command })}>explain</button>
          <button type="button" className="ct-act" onClick={() => actions.openRun(run)}>log</button>
          {(failed || actions.peers(pane).length > 0) && <CompareRuns run={run} pane={pane} peers={actions.peers(pane)}
            openLog={id => actions.openRun({ ...run, id })} ask={(text, target) => actions.ask(pane, text, 'explain', run.id, target)} />}
          <button type="button" className="ct-act" onClick={copy}>copy</button>
          <button type="button" className="ct-act" onClick={() => actions.runCommand(pane.termId ?? '', run.command)}>run again</button>
          <button type="button" className="ct-act" onClick={() => actions.editCommand(run.command)}>edit</button>
        </footer>
      )}
    </article>
  );
}

/** Where the shell is: each folder from home (or /) down, each one a cd there; then the git branch. */
function Crumbs({ cwd, home, branch, onGo }: { cwd: string; home: string; branch: string | null; onGo: (path: string) => void }) {
  if (!cwd) return null;
  const underHome = home && (cwd === home || cwd.startsWith(`${home}/`));
  const rest = underHome ? cwd.slice(home.length) : cwd;
  const parts = rest.split('/').filter(Boolean);
  const root = underHome ? home : '';
  const crumbs = [{ name: underHome ? '~' : '/', path: root || '/' }, ...parts.map((name, index) => ({ name, path: `${root}/${parts.slice(0, index + 1).join('/')}` }))];
  return (
    <nav className="ct-crumbs" aria-label="Where this shell is">
      {crumbs.map((crumb, index) => (
        <span key={crumb.path} className="ct-crumb">
          {index > 0 && <span className="ct-crumb-sep" aria-hidden>›</span>}
          <button type="button" className={index === crumbs.length - 1 ? 'here' : ''} title={`cd ${crumb.path}`} onClick={() => onGo(crumb.path)} disabled={index === crumbs.length - 1}>{crumb.name}</button>
        </span>
      ))}
      {branch && <span className="ct-crumb-branch" title="git branch"><span aria-hidden>⎇ </span>{branch}</span>}
    </nav>
  );
}

interface Table { head: string[]; rows: string[][] }

/** Output that is a table (`df`, `ps`, `ls -l`, JSON lines) as columns; None when it is not one. */
function toTable(lines: string[], format: string): Table | null {
  const text = lines.filter((line) => line.trim());
  if (text.length < 2) return null;
  if (format === 'json') {
    const rows = text.map((line) => { try { return JSON.parse(line) as Record<string, unknown>; } catch { return null; } }).filter(Boolean) as Record<string, unknown>[];
    if (rows.length < 2) return null;
    const head = [...new Set(rows.flatMap((row) => Object.keys(row)))].slice(0, 12);
    return { head, rows: rows.map((row) => head.map((key) => { const value = row[key]; return value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value); })) };
  }
  const split = (line: string) => line.trim().split(/\s+/);
  const counts = text.slice(1).map((line) => split(line).length);
  const width = Math.min(...counts);
  if (width < 3 || text.length < 3 || counts.filter((count) => count === width).length < counts.length * 0.6) return null;
  let head = split(text[0]!);
  if (head.length > width) head = [...head.slice(0, width - 1), head.slice(width - 1).join(' ')];
  if (head.length < width) return null;
  const rows = text.slice(1).map((line) => { const cells = split(line); return [...cells.slice(0, width - 1), cells.slice(width - 1).join(' ')]; });
  return { head, rows };
}

function TableView({ table }: { table: Table }) {
  const [sort, setSort] = useState<{ col: number; down: boolean } | null>(null);
  const [filter, setFilter] = useState('');
  const value = (cell: string) => { const n = parseFloat(cell.replace(/[%,]/g, '')); return Number.isNaN(n) ? cell.toLowerCase() : n * (/[0-9.]+Ti?$/i.test(cell) ? 1e12 : /[0-9.]+Gi?$/i.test(cell) ? 1e9 : /[0-9.]+Mi?$/i.test(cell) ? 1e6 : /[0-9.]+Ki?$/i.test(cell) ? 1e3 : 1); };
  const rows = table.rows.filter((row) => !filter || row.join(' ').toLowerCase().includes(filter.toLowerCase()));
  if (sort) rows.sort((a, b) => { const x = value(a[sort.col] ?? ''), y = value(b[sort.col] ?? ''); const order = x < y ? -1 : x > y ? 1 : 0; return sort.down ? -order : order; });
  return (
    <div className="ct-table-wrap">
      <input className="ct-table-filter" value={filter} placeholder="filter rows" onChange={(event) => setFilter(event.target.value)} />
      <table className="ct-table ct-mono">
        <thead><tr>{table.head.map((name, col) => (
          <th key={col}><button type="button" className="ct-act" onClick={() => setSort((current) => ({ col, down: current?.col === col ? !current.down : true }))}>{name}{sort?.col === col ? (sort.down ? ' ↓' : ' ↑') : ''}</button></th>
        ))}</tr></thead>
        <tbody>{rows.map((row, index) => <tr key={index}>{row.map((cell, col) => <td key={col}>{cell}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

/**
 * What a running command asks, answered in its card: yes/no, a line of text, or a password (the
 * terminal stopped echoing). A password can be remembered in the Keychain; the next time the same
 * program asks the same thing the terminal plugin fills it in, and this row says so.
 */
function AskRow({ run }: { run: Run }) {
  const client = useRuntime().client;
  useLive();
  const state = live.states.get(run.term_id);
  const mine = state?.running?.id === run.id;
  const ask = mine ? state?.ask ?? null : null;
  const keychain = mine ? state?.keychain ?? null : null;
  const quiet = mine && state?.attention === 'input';
  if (ask) return <AskForm key={`${ask.kind}:${ask.key || ask.text}:${ask.refused}`} termId={run.term_id} ask={ask} />;
  if (keychain) {
    return (
      <div className="ct-asks quiet">
        <div className="ct-asks-head">
          <span className="ct-label ct-blue">FROM KEYCHAIN</span>
          <code className="ct-mono ct-asks-prompt dim">{keychain}</code>
          <span className="grow" />
          <button type="button" className="ct-act" title="Remove it from the Keychain"
            onClick={() => void client.call('terminal.ask.forget', { key: keychain }).catch(() => undefined)}>forget</button>
        </div>
      </div>
    );
  }
  // Quiet with no prompt line: it may still be reading input.
  if (quiet) return <AskForm termId={run.term_id} ask={null} />;
  return null;
}

function AskForm({ termId, ask }: { termId: string; ask: Ask | null }) {
  const [text, setText] = useState('');
  const [typing, setTyping] = useState(false);
  const [remember, setRemember] = useState(Boolean(ask?.refused));
  const [error, setError] = useState('');
  const client = useRuntime().client;
  const answer = (value: string) => {
    setError('');
    client.call('terminal.ask.answer', { term_id: termId, text: value, remember: ask?.kind === 'secret' && remember })
      .then(() => setText(''))
      .catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)));
  };
  const stop = () => void client.call('terminal.write', { term_id: termId, data: '\x03' }).catch(() => undefined);
  const kind = ask?.kind ?? 'text';
  const secret = kind === 'secret';
  const confirm = kind === 'confirm' && !typing;
  const [yes, no] = ask?.options ?? ['y', 'n'];
  const label = secret ? 'PASSWORD' : ask ? 'ASKS' : 'INPUT';
  const stopButton = <button type="button" className="ct-act" onClick={stop} title="Ctrl-C">stop ⌃C</button>;

  return (
    <div className="ct-asks" onKeyDown={(event) => {
      if (!confirm || event.metaKey || event.ctrlKey || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === 'y') { event.preventDefault(); answer(yes!); }
      else if (key === 'n') { event.preventDefault(); answer(no!); }
    }}>
      <div className="ct-asks-head">
        <span className="ct-label ct-lift">{label}</span>
        {ask?.refused
          ? <span className="ct-asks-note ct-warn">The saved password was refused. Type it; it replaces the saved one.</span>
          : ask?.text ? <code className="ct-mono ct-asks-prompt">{ask.text}</code> : !ask && <span className="ct-asks-note">The command is quiet; it may be reading input.</span>}
        <span className="grow" />
        {ask?.program && !ask.refused && <span className="ct-label ct-faint">{ask.program}</span>}
      </div>
      {confirm ? (
        <div className="ct-asks-row">
          {[[yes!, 'YES', 'Y'], [no!, 'NO', 'N']].map(([value, word, key]) => {
            const isDefault = ask?.default === value;
            return (
              <button key={value} type="button" className={`detent${isDefault ? ' solid' : ''}`} autoFocus={isDefault} onClick={() => answer(value!)}>
                {word} <span className="k">{key}{isDefault ? ' ↵' : ''}</span>
              </button>
            );
          })}
          <span className="grow" />
          <button type="button" className="ct-act" onClick={() => setTyping(true)}>type answer</button>
          {stopButton}
        </div>
      ) : (
        <form className="ct-asks-row" onSubmit={(event) => { event.preventDefault(); answer(text); }}>
          <input type={secret ? 'password' : 'text'} value={text} autoFocus spellCheck={false} autoComplete="off"
            placeholder={secret ? '' : ask?.default ? `↵ keeps ${ask.default}` : 'answer ↵'}
            onChange={(event) => setText(event.target.value)} aria-label={secret ? 'Password for the running command' : 'Answer for the running command'} />
          <button type="submit" className="detent" aria-pressed="true">SEND <span className="k">↵</span></button>
          {stopButton}
        </form>
      )}
      {secret && (
        <div className="ct-asks-keep">
          <button type="button" className="sw" aria-pressed={remember} aria-label="Remember in Keychain" onClick={() => setRemember((value) => !value)} />
          <span>Remember in Keychain for <code className="ct-mono">{ask!.key}</code></span>
        </div>
      )}
      {error && <p className="ct-asks-note ct-warn">{error}</p>}
    </div>
  );
}

function WatchControls({ run, pane, actions }: { run: Run; pane: PaneRec; actions: TermActions }) {
  const [open, setOpen] = useState(false);
  const [question, setQuestion] = useState('');
  const [minutes, setMinutes] = useState('10');
  const [error, setError] = useState('');
  const watch = actions.watching(run);
  if (watch) return <div className="ct-ask-reply"><span>{watch.question} · until {new Date(watch.until).toLocaleTimeString()}</span>
    <button type="button" className="ct-act" onClick={() => actions.stopWatch(watch.id)}>Cancel watch</button></div>;
  if (!open) return <button type="button" className="ct-act" onClick={() => setOpen(true)}>Watch with a question</button>;
  return <form className="ct-ask-reply" onSubmit={async event => {
    event.preventDefault();
    try { await actions.watch(pane, run, question.trim(), Number(minutes)); setOpen(false); }
    catch (cause) { setError(String(cause)); }
  }}>
    <input required maxLength={1000} value={question} onChange={e => setQuestion(e.target.value)} aria-label="Watch question" placeholder="What should I look for during this Run?" />
    <label>Minutes <input type="text" inputMode="numeric" pattern="([1-9]|[1-5][0-9]|60)" required value={minutes} onChange={e => setMinutes(e.target.value)} size={2} /></label>
    <button className="detent sm" disabled={!question.trim()}>Watch</button>
    <button type="button" className="ct-act" onClick={() => setOpen(false)}>Cancel</button>{error && <span role="alert">{error}</span>}
  </form>;
}

function AskBlock({ exchange, pane, actions }: { exchange: Exchange; pane: PaneRec; actions: TermActions }) {
  const [open, setOpen] = useState(true);
  const [done, setDone] = useState(false);
  const { client } = useRuntime();
  const [reply, setReply] = useState<string | null>(null);
  const [edited, setEdited] = useState<string | null>(null);
  const [editRisk, setEditRisk] = useState<Assessment | null>(null);
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState('');
  useEffect(() => {
    if (edited === null) return;
    let active = true;
    const timer = setTimeout(() => { void client.call<Assessment>('terminal.assess', { term_id: exchange.term, input: edited })
      .then(result => { if (active) setEditRisk(result); }).catch(cause => { if (active) setProblem(String(cause)); }); }, 150);
    return () => { active = false; clearTimeout(timer); };
  }, [edited, client, exchange.term]);
  const risk = edited === null ? exchange.assessment : editRisk;
  const accept = async () => {
    if (!risk || sending) return;
    setSending(true); setProblem('');
    try {
      await client.call('chatflow-terminal.accept', {session_id: exchange.session, term_id:exchange.term,
        turn_id:exchange.runId, command:edited ?? exchange.command, assessment:risk});
      seen();
    } catch (cause) { setProblem(String(cause)); } finally { setSending(false); }
  };
  const prose = exchange.answer;
  const checking = exchange.steps.find((step) => step.running);
  const thinking = exchange.state === 'running' && !exchange.answer && !checking;
  const seen = () => {
    setDone(true);
    live.unseen.delete(pane.id);
    live.changed();
  };
  return (
    <article className="ct-block ask">
      <header className="ct-block-head">
        <button type="button" className="ct-block-toggle" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <span className="ct-ask-q" data-intent={exchange.intent}>{exchange.intent !== 'ask' && <span className="ct-ask-label">{exchange.intent === 'fix' ? 'FIX' : 'EXPLAIN'}</span>}{exchange.question}</span>
        </button>
        {thinking && !exchange.reasoningActive && <span className="ct-act static">{exchange.phase ? `${exchange.phase}…` : exchange.steps.length ? 'reading the output…' : 'reading the shell…'}</span>}
        {checking && <span className="ct-act static">checking…</span>}
      </header>
      {open && (
        <div className="ct-ask-body">
          {exchange.steps.map((step, index) => <CheckStep key={index} step={step} />)}
          {exchange.reasoning.trim() && <ThinkingLine text={exchange.reasoning} active={exchange.reasoningActive && exchange.streaming && exchange.state === 'running'} />}
          {prose && <div className="ct-reading">{exchange.targetRun ? <AnswerText text={prose} open={line => actions.openRun({ id: exchange.targetRun!, term_id: exchange.term }, line, pane.node)} /> : <AnswerText text={prose} />}{exchange.streaming ? ' ▍' : ''}</div>}
          {exchange.error && <p className="ct-reading ct-warn">{exchange.error}</p>}
          {exchange.command && !exchange.streaming && (
            <div className="ct-proposal">
              {edited === null ? <code className="ct-mono">{exchange.command}</code> : <textarea aria-label="Edit proposed command" value={edited}
                onChange={e => { setEdited(e.target.value); setEditRisk(null); }} />}
              {exchange.verifiedBy && <p>Verify after running · {exchange.verifiedBy}</p>}
              {risk && !risk.safe && <p className="ct-warn">{[...new Set([...risk.reasons, ...(risk.threats ?? []).map(t => t.text)])].join(' · ')}</p>}
              <div className="ct-proposal-row">
                {risk && <span className={`ct-label ${risk.safe ? 'ct-ok' : 'ct-warn'}`}>{riskLabel(risk)}</span>}
                {!done && !exchange.consumed && <>
                  <button type="button" className="detent solid" disabled={sending || !risk} onClick={() => void accept()}>{sending ? 'SENDING' : risk?.safe ? 'RUN' : 'RUN ANYWAY'}</button>
                  <button type="button" className="detent" onClick={() => { setEdited(edited === null ? exchange.command! : null); setEditRisk(null); }}>{edited === null ? 'EDIT' : 'CANCEL EDIT'}</button>
                </>}
                {problem && <><span role="alert">{problem}</span><button type="button" className="ct-act" onClick={() => actions.editCommand(edited ?? exchange.command!)}>Review in Line</button></>}

              </div>
            </div>
          )}
          {exchange.trace && <button type="button" className="ct-act" onClick={() => actions.openTrace(pane, exchange.trace!)}>Open observed trace interval</button>}
          {reply === null ? <button type="button" className="ct-act" onClick={() => setReply('')}>Reply to this</button> :
            <form className="ct-ask-reply" onSubmit={event => {
              event.preventDefault();
              if (!reply.trim()) return;
              actions.ask(pane, reply.trim(), 'ask', exchange.targetRun, { termId: exchange.term, replyTo: exchange.runId });
              setReply(null);
            }}>
              <input autoFocus aria-label="Reply to this answer" value={reply} onChange={e => setReply(e.target.value)} />
              <button className="detent sm" disabled={!reply.trim()}>Reply</button>
              <button type="button" className="ct-act" onClick={() => setReply(null)}>Cancel</button>
            </form>}
        </div>
      )}
    </article>
  );
}

/** A single live line gives way to the answer; the complete thinking stays keyboard-accessible. */
function ThinkingLine({ text, active }: { text: string; active: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const body = useRef<HTMLPreElement>(null);
  const preview = text.trim().replace(/\s+/g, ' ').slice(-180);
  useEffect(() => {
    if (active && expanded && body.current) body.current.scrollTop = body.current.scrollHeight;
  }, [text, active, expanded]);
  return (
    <details className={`ct-thinking${active ? ' active' : ''}`} onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary>
        <svg className="ct-thinking-caret" width="8" height="8" viewBox="0 0 8 8" fill="none" aria-hidden="true"><path d="m2.5 1.5 2.5 2.5-2.5 2.5" stroke="currentColor" strokeWidth="1" /></svg>
        <span className="ct-thinking-label">{active ? 'thinking' : 'thoughts'}</span>
        <span className="ct-thinking-preview" aria-hidden="true"><span>{preview}</span></span>
      </summary>
      <pre ref={body} className="ct-thinking-text" tabIndex={0} aria-label="Model thinking">{text.trim()}</pre>
    </details>
  );
}

// --- colours -------------------------------------------------------------------------------------

const BASE = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'] as const;

function colour(index: number): string | undefined {
  const theme = palette() as unknown as Record<string, string> | undefined;
  if (index < 8) return theme?.[BASE[index]!];
  if (index < 16) {
    const name = BASE[index - 8]!;
    return theme?.[`bright${name[0]!.toUpperCase()}${name.slice(1)}`];
  }
  if (index < 232) {
    const n = index - 16;
    const step = (v: number) => (v === 0 ? 0 : 55 + v * 40);
    return `rgb(${step(Math.floor(n / 36))},${step(Math.floor(n / 6) % 6)},${step(n % 6)})`;
  }
  const grey = 8 + (index - 232) * 10;
  return `rgb(${grey},${grey},${grey})`;
}

/** One output line in the colours the program gave it (SGR codes only; the rest was removed). */
function Ansi({ line }: { line: OutputLine }) {
  const cls = `ct-outline${line.level ? ` ${line.level}` : ''}`;
  if (!line.ansi) return <div className={cls}>{line.text || ' '}</div>;
  const parts: { text: string; style: React.CSSProperties }[] = [];
  let style: React.CSSProperties = {};
  const pattern = /\x1b\[([0-9;]*)m/g;
  let at = 0;
  for (const match of line.ansi.matchAll(pattern)) {
    if (match.index! > at) parts.push({ text: line.ansi.slice(at, match.index), style });
    at = match.index! + match[0].length;
    const codes = (match[1] || '0').split(';').map(Number);
    style = { ...style };
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i]!;
      if (code === 0) style = {};
      else if (code === 1) style.fontWeight = 600;
      else if (code === 2) style.opacity = 0.7;
      else if (code === 3) style.fontStyle = 'italic';
      else if (code === 4) style.textDecoration = 'underline';
      else if (code === 22) { delete style.fontWeight; delete style.opacity; }
      else if (code === 39) delete style.color;
      else if (code === 49) delete style.background;
      else if (code >= 30 && code <= 37) style.color = colour(code - 30);
      else if (code >= 90 && code <= 97) style.color = colour(code - 90 + 8);
      else if (code >= 40 && code <= 47) style.background = colour(code - 40);
      else if ((code === 38 || code === 48) && codes[i + 1] === 5) { const value = colour(codes[i + 2] ?? 0); if (code === 38) style.color = value; else style.background = value; i += 2; }
      else if ((code === 38 || code === 48) && codes[i + 1] === 2) { const value = `rgb(${codes[i + 2]},${codes[i + 3]},${codes[i + 4]})`; if (code === 38) style.color = value; else style.background = value; i += 4; }
    }
  }
  if (at < line.ansi.length) parts.push({ text: line.ansi.slice(at), style });
  return <div className={cls}>{parts.map((part, index) => <span key={index} style={part.style}>{part.text}</span>)}</div>;
}

/** A read-only command the flow ran on its own: the command and how it ended; the output folded. */
function CheckStep({ step }: { step: Step }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="ct-check">
      <button type="button" className="ct-check-head" aria-expanded={open} title={open ? 'Fold' : 'Show the output'} onClick={() => setOpen((value) => !value)}>
        <code className="ct-mono">{step.command}</code>
        <span className="ct-block-meta">
          {step.running ? <span className="ct-blue">running</span> : step.refused ? <span className="ct-warn">not run</span> : step.tool !== 'run' ? <span>result</span> : step.exitCode === null ? <span className="ct-warn">incomplete</span> : step.exitCode === 0 ? <span className="ct-ok">✓</span> : <span className="ct-warn">✗ exit {step.exitCode}</span>}
        </span>
      </button>
      {open && <CommandOutput className="ct-check-out ct-mono" label="Assistant command output" freezeWhilePaused>{step.output || (step.running ? 'Waiting for output…' : '(no output)')}</CommandOutput>}
    </div>
  );
}

export function riskLabel(risk: Assessment): string {
  if (risk.safe) return 'READ ONLY';
  const words: Record<string, string> = { write: 'CHANGES FILES', network: 'USES THE NETWORK', secret: 'READS SECRETS', delete: 'DELETES', admin: 'NEEDS ADMIN', unknown: "CAN'T PROVE SAFE", read: 'READ ONLY' };
  return words[risk.risk] ?? risk.risk.toUpperCase();
}

// --- the live terminal -----------------------------------------------------------------------------

/**
 * The live terminal. Text pasted straight into it goes through the paste guard first
 * (`terminal.scan`): a paste with a high finding is held until the person says to paste it.
 */
function XTerm({ termId, runId, visible, focused, onProgress, onAlternate }: { termId: string; runId: string | null; visible: boolean; focused: boolean; onProgress: (progress: RunProgress) => void; onAlternate: (active: boolean) => void }) {
  const host = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const progressRef = useRef<TerminalProgress | null>(null);
  const onProgressRef = useRef(onProgress);
  onProgressRef.current = onProgress;
  const [held, setHeld] = useState<{ text: string; threats: Threat[]; runId: string | null } | null>(null);
  const [problem, setProblem] = useState('');
  const transportRef = useRef<ReturnType<typeof connectTerminal> | null>(null);
  const view = useRef({ visible, focused });
  view.current = { visible, focused };
  const client = useRuntime().client;

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const term = new Terminal({
      fontFamily: activeTheme()?.fonts.mono ?? 'ui-monospace, Menlo, monospace',
      fontSize: 13,
      lineHeight: 1.2,
      cursorBlink: true,
      cursorStyle: 'block',
      macOptionIsMeta: true,
      allowProposedApi: true,
      scrollback: 5_000,
      theme: palette(),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(element);
    termRef.current = term;
    fitRef.current = fit;
    const progress = new TerminalProgress(term, (value) => onProgressRef.current(value));
    progressRef.current = progress;
    progress.setRun(live.states.get(termId)?.running?.id ?? null);
    const offProgress = client.on('terminal.output', (_topic, data) => {
      const event = data as { term_id?: string; data?: string };
      if (event?.term_id !== termId || typeof event.data !== 'string') return;
      progress.setRun(live.states.get(termId)?.running?.id ?? null);
      progress.observe(Uint8Array.from(atob(event.data), (char) => char.charCodeAt(0)));
    });
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => webgl.dispose());
      term.loadAddon(webgl);
    } catch {
      // DOM renderer.
    }
    const resize = () => {
      if (!element.offsetWidth || !element.offsetHeight) return;
      try { fit.fit(); } catch { /* The pane has not been laid out yet. */ }
    };
    const bufferChange = term.buffer.onBufferChange((buffer) => onAlternate(buffer.type === 'alternate'));
    const transport = connectTerminal(client, term, termId, {
      onReady: () => {
        setProblem('');
        resize();
        if (view.current.visible && view.current.focused) term.focus();
      },
      onError: (message) => setProblem(message),
    });
    transportRef.current = transport;
    let alive = true;
    // Before xterm sees a paste: scan it, and hold it when the scan finds something grave.
    const onPaste = (event: ClipboardEvent) => {
      const text = event.clipboardData?.getData('text/plain') ?? '';
      if (!text) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const runId = live.states.get(termId)?.running?.id ?? null;
      client.call<{ threats: Threat[] }>('terminal.scan', { text, pasted: true })
        .then((result) => {
          if (!alive) return;
          if ((live.states.get(termId)?.running?.id ?? null) !== runId) {
            setProblem('Paste cancelled because the program changed. Paste again into the current screen.');
            return;
          }
          const high = (result?.threats ?? []).filter((threat) => threat.severity === 'high');
          if (high.length) setHeld({ text, threats: high, runId });
          else term.paste(text);
        })
        .catch(() => {
          if (alive && (live.states.get(termId)?.running?.id ?? null) === runId) term.paste(text);
        });
    };
    element.addEventListener('paste', onPaste, true);
    const observer = new ResizeObserver(() => resize());
    observer.observe(element);
    requestAnimationFrame(resize);
    const restyle = () => {
      const colors = palette();
      if (colors) term.options.theme = colors;
    };
    const offTheme = subscribeTheme(restyle);
    return () => {
      alive = false;
      transport.dispose();
      bufferChange.dispose();
      transportRef.current = null;
      element.removeEventListener('paste', onPaste, true);
      observer.disconnect();
      offTheme();
      offProgress();
      progress.dispose();
      progressRef.current = null;
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [termId, client, onAlternate]);

  useEffect(() => { progressRef.current?.setRun(runId); }, [runId]);

  // Shown: fit to the pane and take the keyboard.
  useEffect(() => {
    if (!visible) return;
    requestAnimationFrame(() => {
      try {
        fitRef.current?.fit();
      } catch {
        // Not laid out yet.
      }
      if (focused) termRef.current?.focus();
    });
  }, [visible, focused]);

  const pasteAnyway = () => {
    if (held && (live.states.get(termId)?.running?.id ?? null) === held.runId) termRef.current?.paste(held.text);
    else if (held) setProblem('Paste cancelled because the program changed. Paste again into the current screen.');
    setHeld(null);
    termRef.current?.focus();
  };

  return (
    <>
      {problem && visible && <p className="ct-hint ct-warn" role="status">Terminal: {problem} <button type="button" className="ct-act" onClick={() => transportRef.current?.refresh()}>retry</button></p>}
      {held && visible && (
        <div className="ct-asks" onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); setHeld(null); termRef.current?.focus(); } }}>
          <div className="ct-asks-head">
            <span className="ct-label ct-warn">PASTE HELD</span>
            <span className="ct-asks-note ct-warn">This paste looks like the commands Mac malware arrives as. Nothing was sent to the shell.</span>
          </div>
          {held.threats.map((threat) => <p key={threat.rule} className="ct-asks-note"><span className="ct-label ct-warn">DANGER</span> {threat.text}</p>)}
          <code className="ct-mono ct-asks-prompt dim" title={held.text}>{held.text.slice(0, 200)}</code>
          <div className="ct-asks-row">
            <button type="button" className="detent solid" autoFocus onClick={() => { setHeld(null); termRef.current?.focus(); }}>DISCARD <span className="k">ESC</span></button>
            <button type="button" className="detent" onClick={pasteAnyway}>PASTE ANYWAY</button>
          </div>
        </div>
      )}
      <div className={`ct-xterm${visible ? '' : ' hidden'}`} ref={host} data-term-id={termId} />
    </>
  );
}

/** Focus the xterm of a pane (clicking into it, or a full-screen program). */
export function focusXterm(termId: string) {
  const element = document.querySelector<HTMLElement>(`.ct-xterm[data-term-id="${termId}"] textarea`);
  element?.focus();
}
