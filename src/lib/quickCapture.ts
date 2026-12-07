import type { TextEdit } from './types';

/**
 * Quick capture hands each entry to the main window, which owns the open notes. When the inbox
 * note is on screen the entry goes into the editor, so unsaved typing there is kept. Background
 * tabs use autosave; disk appends serialize with tab reads and recheck that the note is closed.
 */

export const CAPTURE_REQUEST_EVENT = 'quick-capture-request';
export const CAPTURE_RESULT_EVENT = 'quick-capture-result';

export interface CaptureRequest {
  id: string;
  note: string;
  text: string;
  /** The capture profile to use. Without it, the entry goes to `note` as typed. */
  profile?: string;
}

export type CaptureResult = { id: string; path: string } | { id: string; error: string };

/** The inbox path as the vault stores it: forward slashes, no leading slash, ending in `.md`. */
export function normalizeCaptureNote(note: string): string {
  const clean = note.trim().replace(/\\/g, '/').replace(/^\/+/, '') || 'Inbox.md';
  return /\.md$/i.test(clean) ? clean : `${clean}.md`;
}

/**
 * The edit that appends `text` to a note, matching the backend: trailing whitespace goes, then
 * one blank line (or one line break when `compact`), the trimmed entry, and a final line
 * break. Null when the entry is empty.
 */
export function captureEdit(doc: string, text: string, compact = false): TextEdit | null {
  const entry = text.trim();
  if (!entry) return null;
  const from = doc.trimEnd().length;
  const gap = from === 0 ? '' : compact ? '\n' : '\n\n';
  return {
    from,
    to: doc.length,
    expected: doc.slice(from),
    insert: `${gap}${entry}\n`,
  };
}
