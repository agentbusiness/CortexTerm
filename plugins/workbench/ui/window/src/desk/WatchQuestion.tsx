import { useEffect, useRef } from 'react';
import { errorMessage, runtimeFor } from '@cortex/sdk';
import type { Run, RunOutput, TraceInfo, TraceSummary } from './api';

export interface WatchQuestion {
  id: string; question: string; session: string; node?: string;
  term: string; display: string; run: string; from: number; until: number; errors: number;
}

/** Mounted by the Desk for every persisted watch, including shells on the Shelf. Reads only
 * the selected Run. A stable request ID lets a reconnect retry an unacknowledged delivery. */
export function WatchMonitor({ watch, finish }: { watch: WatchQuestion; finish: (message: string) => void }) {
  const notify = useRef(finish);
  notify.current = finish;
  useEffect(() => {
    const controller = new AbortController();
    const client = runtimeFor(watch.node ?? null).client;
    let timer: ReturnType<typeof setTimeout>;
    let traceId: string | undefined;
    let submitted = false;
    let finished = false;
    const call = <T,>(method: string, params: Record<string, unknown>) => client.call<T>(method, params,
      { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]) });
    const check = async () => {
      if (controller.signal.aborted) return;
      try {
        if (submitted) {
          const state = await call<{running:boolean; run_id?:string}>('chatflow-terminal.state', { session_id: watch.session });
          if (state.running && state.run_id === watch.id) return;
          const journal = await call<{entries:{kind:string;data:Record<string,unknown>}[]}>('frame.journal.read', { session_id: watch.session });
          const status = journal.entries.findLast(e => e.kind === 'status' && e.data.run_id === watch.id)?.data.state;
          if (status === 'done' || status === 'failed' || status === 'cancelled') {
            finished = true;
            if (!controller.signal.aborted) notify.current(status === 'done' ? 'The answer to your watched question is ready.' : `Watch analysis ${status}. See the Run’s conversation.`);
            return;
          }
          submitted = false;
        }
        const now = Date.now();
        const runs = await call<{runs:Run[]}>('terminal.runs', { term_id: watch.term, limit: 32 });
        const run = runs.runs.find(r => r.id === watch.run);
        if (!traceId) {
          const list = await call<{traces:TraceInfo[]}>('system.trace.list', {limit:200}).catch(() => null);
          traceId = list?.traces.find(t => t.run_id === watch.run)?.id;
        }
        if (!run?.ended && now < watch.until && (run?.errors ?? 0) <= watch.errors) return;
        const to = Math.max(watch.from, Math.min(now, watch.until, run?.ended ?? now));
        const summary = traceId ? await call<TraceSummary>('system.trace.read', {id:traceId, size:'summary', from:watch.from, to}).catch(() => null) : null;
        const output = await call<RunOutput>('terminal.run.output', {run_id:watch.run, from:-24, count:24}).catch(() => null);
        const excerpt = output?.lines.filter(line => line.at >= watch.from && line.at <= to)
          .slice(-8).map(line => `L${line.n + 1}: ${line.text.slice(0, 160)}`) ?? [];
        const observation = JSON.stringify({ from: watch.from, to, run: watch.run, trace: traceId,
          reason: run?.ended && run.ended <= watch.until ? 'Run ended' : now >= watch.until ? 'Observation deadline' : 'New error recorded',
          tailInWindow:excerpt, traceSummary: summary?.text.slice(0, 1800) ?? 'No trace summary available for this window.', limits: summary?.trace.limits });
        if (controller.signal.aborted) return;
        await call('chatflow-terminal.turn', {session_id:watch.session, term_id:watch.term, display_term_id:watch.display,
          run_id:watch.run, watch_id:watch.id, trace_selection: traceId ? {id:traceId, from:watch.from, to} : undefined, intent:'explain', text:watch.question, evidence_only:true, observation});
        submitted = true;
      } catch (error) {
        if (!controller.signal.aborted && Date.now() > watch.until + 10 * 60_000) {
          finished = true;
          notify.current(`Watch could not deliver its answer: ${errorMessage(error)}`);
          return;
        }
      } finally {
        if (!controller.signal.aborted && !finished) timer = setTimeout(() => void check(), submitted ? 3000 : 12000);
      }
    };
    void check();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [watch.id, watch.session, watch.run, watch.from, watch.until, watch.node, watch.term, watch.display, watch.question, watch.errors]);
  return null;
}
