// The editor's saved state: one server revision per finished interaction, saved in order, never per pointer move.
// Unsaved edits stay on screen (and on this device) until they are saved or the person discards them.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from '../../api';
import { ask } from '../../ask';
import { useToast } from '../../ui';
import { segmentTurn } from '../../../../shared/src/motion-segments';
import { applyMotionOps } from '../../../../shared/src/motion-ops';
import type { EditorOp, IsWithin, OpMotion } from '../../../../shared/src/motion-ops';

export interface EditHistory { original: string; undo: string[]; redo: string[] }
export interface DraftRecord { revision: string; state: string; animation: OpMotion; history?: EditHistory }
export type Batch = { kind: 'editor'; ops: EditorOp[] } | { kind: 'undo' | 'redo' | 'restore-original' } | { kind: 'restore-revision'; sourceRevision: string };
export type SaveStatus = 'saved' | 'saving' | 'failed' | 'conflict';

const isBatch = (b: any) => b && (b.kind === 'editor' ? Array.isArray(b.ops) : b.kind === 'restore-revision' ? typeof b.sourceRevision === 'string' : ['undo', 'redo', 'restore-original'].includes(b.kind));

/** The first rig joint whose placement plus keys would leave its limits, which the server would refuse. */
function brokenLimit(motion: OpMotion, joints: Limit[]): Limit | undefined {
  return joints.find((j) => {
    const placed = motion.layers?.[j.target]?.rotate ?? 0;
    const keys = motion.tracks.find((t) => t.target === j.target && t.property === 'rotate')?.keys.map((k) => k.value as number) ?? [0];
    const [less, more] = segmentTurn(motion.segments?.[j.target]);
    return keys.some((k) => k + placed + less < (j.min ?? -720) - 1e-6 || k + placed + more > (j.max ?? 720) + 1e-6);
  });
}
type Limit = { id: string; target: string; min?: number; max?: number };

export function useMotionDraft({ path, index, listPath, record, isWithin, joints, onSaved }: {
  path: string; index: number; listPath: string; record: DraftRecord; isWithin: IsWithin; joints: Limit[]; onSaved: () => void;
}) {
  const { fail, push } = useToast();
  const storageKey = `wander-motion-pending:${path}`;
  const [server, setServer] = useState<DraftRecord>(record);
  const [queue, setQueue] = useState<Batch[]>([]);
  const [error, setError] = useState<{ status: 'failed' | 'conflict'; message: string }>();
  const [recovery, setRecovery] = useState<Batch[]>(() => {
    try {
      const kept = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
      return Array.isArray(kept) ? kept.filter(isBatch) : [];
    } catch { return []; }
  });
  const own = useRef(new Set([record.revision]));
  const inflight = useRef(false);
  const reopen = useRef(false);
  const serverRef = useRef(server);
  serverRef.current = server;

  // Adopt changes made elsewhere (generation, another tool, approval). Our own saves already updated `server`.
  const seenState = useRef(record.state);
  useEffect(() => {
    // a go-ahead to reopen lasts until the scene is approved again (or rendered) after it
    if (record.state !== seenState.current) { seenState.current = record.state; reopen.current = false; }
    if (record.revision === serverRef.current.revision) {
      setServer((s) => (s.state === record.state ? s : { ...s, state: record.state }));
    } else if (!own.current.has(record.revision) && !queue.length) {
      own.current.add(record.revision);
      reopen.current = false;
      setServer(record);
    }
  }, [record.revision, record.state, queue.length]);

  const wrote = useRef(false);
  useEffect(() => {
    if (recovery.length) return; // do not overwrite unrestored edits
    try {
      // only this window's own record is removed: another window may be keeping unsaved edits of the same scene
      if (queue.length) { localStorage.setItem(storageKey, JSON.stringify(queue)); wrote.current = true; }
      else if (wrote.current) { localStorage.removeItem(storageKey); wrote.current = false; }
    } catch { /* storage may be unavailable; saving still works */ }
  }, [queue, recovery.length, storageKey]);

  useEffect(() => {
    if (!queue.length || error || inflight.current) return;
    inflight.current = true;
    const batch = queue[0], base = serverRef.current;
    api.post<{ revision: string; animation: OpMotion; history: EditHistory; state: string }>(`${path}/motion/edit`, {
      revision: base.revision, operation: batch.kind, ...(batch.kind === 'editor' ? { ops: batch.ops } : {}), ...(batch.kind === 'restore-revision' ? { sourceRevision: batch.sourceRevision } : {}), ...(reopen.current ? { reopen: true } : {}),
    }).then((saved) => {
      own.current.add(saved.revision);
      const next = { revision: saved.revision, state: saved.state, animation: saved.animation, history: saved.history };
      serverRef.current = next;
      inflight.current = false;
      reopen.current = false;
      setServer(next);
      setQueue((q) => q.slice(1));
      onSaved();
    }).catch((e: unknown) => {
      inflight.current = false;
      const code = e instanceof ApiError ? e.code : '';
      setError({ status: code === 'STALE' ? 'conflict' : 'failed', message: e instanceof Error ? e.message : 'The edit could not be saved.' });
    });
  }, [queue, error, server.revision, path]);

  // Leaving with unsaved edits asks first; they are also kept on this device.
  useEffect(() => {
    if (!queue.length) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [queue.length]);

  const motion = useMemo(() => queue.reduce((m, batch) => {
    if (batch.kind !== 'editor') return m;
    try { return applyMotionOps(m, batch.ops, isWithin); } catch { return m; }
  }, server.animation), [server, queue, isWithin]);
  const motionRef = useRef(motion);
  motionRef.current = motion;

  const allowed = useCallback(async () => {
    if (serverRef.current.state === 'draft' || reopen.current) return true;
    const yes = await ask({ title: 'Edit approved motion?', confirm: 'Edit as new draft', message: 'This motion is approved. Your change is saved as a new draft that needs approval again. The approved revision stays in history, and clips already attached are not touched.' });
    if (yes) reopen.current = true;
    return yes;
  }, []);

  /** Queue one finished interaction as one saved revision and one undo step. */
  const commit = useCallback(async (ops: EditorOp[]) => {
    if (!ops.length) return false;
    try {
      const next = applyMotionOps(motionRef.current, ops, isWithin);
      if (JSON.stringify(next) === JSON.stringify(motionRef.current)) return false;
      const broken = brokenLimit(next, joints);
      if (broken) { push('warn', `That would turn ${broken.id} past its limit of ${broken.min ?? '−∞'}° to ${broken.max ?? '∞'}°.`); return false; }
    } catch (e) { push('warn', (e as Error).message); return false; }
    if (!await allowed()) return false;
    setQueue((q) => [...q, { kind: 'editor', ops }]);
    return true;
  }, [allowed, isWithin, joints, push]);

  const step = useCallback(async (kind: 'undo' | 'redo' | 'restore-original') => {
    if (queue.length || !await allowed()) return;
    setQueue([{ kind }]);
  }, [allowed, queue.length]);
  const restore = useCallback(async (sourceRevision: string) => {
    if (queue.length || !await allowed()) return false;
    setQueue([{ kind: 'restore-revision', sourceRevision }]);
    return true;
  }, [allowed, queue.length]);

  const retry = async () => {
    try {
      if (error?.status === 'conflict') {
        const latest = (await api.get<(DraftRecord | null)[]>(listPath))[index];
        if (!latest?.animation) throw new Error('The scene no longer has motion to edit.');
        if (latest.state !== 'draft') reopen.current = false;
        own.current.add(latest.revision);
        serverRef.current = latest;
        setServer(latest);
        onSaved();
      }
      if (!await allowed()) return;
      setError(undefined);
    } catch (e) { fail(e); }
  };
  const discard = () => { setQueue([]); setError(undefined); reopen.current = false; onSaved(); };

  const restoreRecovered = async () => {
    if (!await allowed()) return;
    setQueue((q) => [...q, ...recovery]);
    setRecovery([]);
  };
  const dropRecovered = () => { setRecovery([]); try { localStorage.removeItem(storageKey); } catch { /* nothing to remove */ } };

  const status: SaveStatus = error ? error.status : queue.length ? 'saving' : 'saved';
  return {
    motion, status, message: error?.message, pending: queue.length > 0, revision: server.revision, state: server.state, history: server.history,
    commit, step, restore, retry, discard, recovery, restoreRecovered, dropRecovered,
  };
}
