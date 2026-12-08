import { appStorage } from './appStorage';

/**
 * Recovery records for multi-note operations.
 *
 * A record is written to app data — and flushed to disk — before the operation's first
 * multi-note write, and removed when the operation finishes. If Jotter closes before it
 * removes the record, the next launch reports what the interrupted operation left behind.
 * Each kind has one slot, because each operation runs one at a time. Paths are kept raw so
 * the report can translate when it runs, which may be on another day and in another language.
 */

const PENDING_OPS_KEY = 'jotter.pendingOps';

export type PendingOp =
  | { kind: 'extract'; source: string; dest: string; startedMs: number }
  | { kind: 'extractUndo'; source: string; dest: string; startedMs: number }
  | { kind: 'linkUpdate'; from: string; to: string; startedMs: number }
  | { kind: 'linkUndo'; count: number; startedMs: number }
  | { kind: 'tagRename'; from: string; to: string; startedMs: number }
  | { kind: 'tagUndo'; count: number; startedMs: number }
  | { kind: 'import'; vault: string; startedMs: number };

export type PendingOpKind = PendingOp['kind'];

/** The operation without its timestamp, as the caller records it. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type PendingOpInput = DistributiveOmit<PendingOp, 'startedMs'>;

const STALE_MS = 24 * 60 * 60 * 1000;

function isOpKind(value: string): value is PendingOpKind {
  return (
    value === 'extract' ||
    value === 'extractUndo' ||
    value === 'linkUpdate' ||
    value === 'linkUndo' ||
    value === 'tagRename' ||
    value === 'tagUndo' ||
    value === 'import'
  );
}

function isValidOp(value: unknown): value is PendingOp {
  if (typeof value !== 'object' || value === null) return false;
  const op = value as Record<string, unknown>;
  if (typeof op.startedMs !== 'number' || !Number.isFinite(op.startedMs)) return false;
  switch (op.kind) {
    case 'extract':
    case 'extractUndo':
      return typeof op.source === 'string' && typeof op.dest === 'string';
    case 'tagRename':
    case 'linkUpdate':
      return typeof op.from === 'string' && typeof op.to === 'string';
    case 'linkUndo':
    case 'tagUndo':
      return typeof op.count === 'number' && Number.isSafeInteger(op.count) && op.count >= 0;
    case 'import':
      return typeof op.vault === 'string';
    default:
      return false;
  }
}

export function parsePendingOps(raw: string | null): PendingOp[] {
  if (!raw) return [];
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  if (typeof value !== 'object' || value === null) return [];
  const ops: PendingOp[] = [];
  for (const [kind, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!isOpKind(kind)) continue;
    const fields = entry as Record<string, unknown> | null;
    if (typeof fields !== 'object' || fields === null) continue;
    const candidate = { ...fields, kind } as unknown;
    if (!isValidOp(candidate)) continue;
    const startedMs = (candidate as PendingOp).startedMs;
    // A stale record would report an operation from days ago; drop it silently.
    if (Date.now() - startedMs >= STALE_MS) continue;
    ops.push(candidate as PendingOp);
  }
  return ops.sort((a, b) => a.startedMs - b.startedMs);
}

function loadRecord(): Record<string, unknown> {
  try {
    const raw = appStorage.getItem(PENDING_OPS_KEY);
    const value: unknown = raw === null ? null : JSON.parse(raw);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Claims the slot for this operation. The caller flushes app storage before its first write. */
export function recordPendingOp(op: PendingOpInput) {
  const record = loadRecord();
  record[op.kind] = { ...op, startedMs: Date.now() };
  appStorage.setItem(PENDING_OPS_KEY, JSON.stringify(record));
}

/** Frees a slot after completion or a failure the caller knows left no unfinished writes. */
export function removePendingOp(kind: PendingOpKind) {
  const record = loadRecord();
  if (!(kind in record)) return;
  delete record[kind];
  if (Object.keys(record).length === 0) appStorage.removeItem(PENDING_OPS_KEY);
  else appStorage.setItem(PENDING_OPS_KEY, JSON.stringify(record));
}

/** The interrupted operations to report at the next launch, oldest first. */
export function listPendingOps(): PendingOp[] {
  const raw = appStorage.getItem(PENDING_OPS_KEY);
  const ops = parsePendingOps(raw);
  const clean = JSON.stringify(Object.fromEntries(ops.map((op) => [op.kind, op])));
  if (raw !== null && raw !== clean) {
    if (ops.length) appStorage.setItem(PENDING_OPS_KEY, clean);
    else appStorage.removeItem(PENDING_OPS_KEY);
  }
  return ops;
}
