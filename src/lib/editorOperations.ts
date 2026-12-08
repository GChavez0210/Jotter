import type { EditorView } from '@codemirror/view';

/** Cancel delayed clipboard mutations if their document changed or was replaced. */
export function captureEditorOperation(view: EditorView, generation: number) {
  const doc = view.state.doc;
  const selection = view.state.selection.main;
  return {
    from: selection.from,
    to: selection.to,
    isCurrent(current: EditorView, currentGeneration: number) {
      return generation === currentGeneration && current.state.doc === doc;
    },
  };
}

/** A whole note captured from the editor, with the handle that detects later edits. */
export interface NoteTarget {
  /** The note's full text at capture time. */
  note: string;
  operation: ReturnType<typeof captureEditorOperation>;
}
