import { shortcutLabel } from '../platform';
import { readNote, saveNote, saveStandaloneMarkdown } from '../ipc';
import { clipboardStore } from './clipboard.svelte';
import { settingsStore } from './settings.svelte';
import { m } from '../i18n.svelte';
import { sameNotePath, notePathKey } from '../notePaths';
import type { PaneId, TextEdit } from '../types';
import { editsMatch, hasOpenNoteEditor } from '../linkUpdates';

/** CodeMirror represents all line endings as a single LF. Disk baselines keep their raw bytes. */
export const editorText = (content: string): string => content.replace(/\r\n?/g, '\n');

export interface OpenTab {
  relPath: string;
  title: string;
  content: string;
  savedContent: string;
  /** Set only when the user explicitly keeps local edits after the disk copy was deleted. */
  diskCopyMissing?: boolean;
  dirty: boolean;
  externalChangePending: boolean;
  standalonePath?: string;
  locallyEdited?: boolean;
}

export const SAMPLE_NOTE = shortcutLabel(`# Jotter — Live Preview & Clipboard Verification

Copy any block below with Ctrl+C (or the Copy button) and paste it into Google Chat, Slack, Gmail, Microsoft Word, or a plain-text editor.

## 1. Consecutive Single Line Breaks & Inline Formatting
Line A: First line with **bold text** and *italic text*.
Line B: Immediately below Line A (single newline, never collapsed into a space).
Line C: Immediately below Line B with \`inline code\` and ~~strikethrough~~.

## 2. Preserved Blank Lines (Single and Double Gaps)
Paragraph 1: Separated from Paragraph 2 by one blank line.

Paragraph 2: Separated from Paragraph 3 by two blank lines.


Paragraph 3: Exact blank line count stays intact just like a plain-text editor.

## 3. Obsidian Vault Syntax, Task Lists & Blockquotes
See [[Product Spec|Jotter Product Spec]] and [[Architecture#Clipboard Engine]] for #notes details.
- [x] Write text/plain with real \\n line breaks
- [x] Write text/html where every newline becomes <br>
- [ ] Click this task checkbox in Live mode to toggle it directly
> Tip: Place your cursor on any formatted line in Live mode to reveal its raw Markdown syntax, or press Ctrl+/ to switch between Live and Source modes.

## 4. Tables & Code Blocks
| Shortcut | Action | Mode |
| --- | --- | --- |
| Ctrl+Shift+M | Minimal Focus Mode | Editor + thin title bar |
| F11 | Zen Full Screen Mode | Text canvas only |
| Ctrl+P | Command Palette | Reachable everywhere |

\`\`\`rust
fn copy_preserves_newlines(input: &str) -> String {
    input.replace("\\r\\n", "\\n")
}
\`\`\``);

export interface PendingScrollTarget {
  pane?: PaneId;
  relPath: string;
  heading?: string;
  lineNumber?: number;
  seq: number;
}

class TabsStore {
  openTabs = $state<OpenTab[]>([]);
  private activePath = $state<string | null>(null);
  get activeTabPath(): string | null { return this.activePath; }
  set activeTabPath(path: string | null) {
    if (sameNotePath(path, settingsStore.splitNotePath)) {
      settingsStore.splitNotePath = this.openTabs.some((t) => sameNotePath(t.relPath, this.activePath))
        && !sameNotePath(path, this.activePath) ? this.activePath : null;
    }
    if (path !== this.activePath) this.pendingScrollTarget = null;
    this.activePath = path;
  }
  scratchpadMode = $state(false);
  scratchpadContent = $state(SAMPLE_NOTE);
  pendingScrollTarget = $state<PendingScrollTarget | null>(null);
  docStats = $state({
    lines: 0,
    words: 0,
    chars: 0,
    selectedChars: 0,
    selectedLines: 0,
    cursorLine: 1,
  });

  onNoteSaved: (() => void) | null = null;
  private scrollSeq = 0;
  private autosaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private saves = new Map<string, Promise<boolean>>();
  private noteAccess = new Map<string, Promise<void>>();
  private generation = 0;
  private vaultGeneration: number | undefined;
  get activeVaultGeneration() { return this.vaultGeneration; }
  vaultTransition = $state(false);

  activeTab = $derived(
    this.openTabs.find((t) => t.relPath === this.activeTabPath) ?? null
  );

  focusedTab = $derived(
    settingsStore.effectivePane === 'secondary'
      ? this.openTabs.find((t) => sameNotePath(t.relPath, settingsStore.splitNotePath)) ?? null
      : this.activeTab
  );

  get focusedTabPath(): string | null { return this.focusedTab?.relPath ?? null; }

  resetTabs(vaultGeneration?: number) {
    this.vaultGeneration = vaultGeneration;
    this.generation++;
    this.clearAllTimers();
    this.saves.clear();
    this.openTabs = [];
    this.activeTabPath = null;
    this.pendingScrollTarget = null;
    // Both split modes show an open note, so the second pane closes with the tabs.
    settingsStore.closeSplit();
  }

  clearPendingScrollTarget() {
    this.pendingScrollTarget = null;
  }

  /** Recheck after the animation frame: a tab switch or newer request cancels this jump. */
  consumeScrollTarget(target: PendingScrollTarget): boolean {
    if (this.pendingScrollTarget?.seq !== target.seq) return false;
    this.pendingScrollTarget = null;
    return sameNotePath(target.pane === 'secondary' ? settingsStore.splitNotePath : this.activeTabPath, target.relPath);
  }

  /** Scrolls the open note to a line, for panels that have no handle on the editor. */
  requestScrollToLine(lineNumber: number) {
    const relPath = this.activeTabPath;
    if (!relPath) return;
    // The sequence makes a repeat jump to the same line a fresh request.
    this.pendingScrollTarget = { relPath, lineNumber, pane: 'primary', seq: ++this.scrollSeq };
  }

  clearAllTimers() {
    for (const timer of this.autosaveTimers.values()) {
      clearTimeout(timer);
    }
    this.autosaveTimers.clear();
  }

  async openNoteInTab(
    relPath: string,
    options?: { heading?: string; lineNumber?: number }
  ) {
    let pane = settingsStore.effectivePane;
    const loaded = await this.loadTab(relPath);
    if (!loaded) return;
    if (pane === 'secondary' && settingsStore.effectivePane === 'secondary') {
      if (sameNotePath(loaded, this.activeTabPath)) {
        const previous = settingsStore.splitNotePath;
        settingsStore.splitNotePath = null;
        this.activeTabPath = previous;
      }
      settingsStore.splitNotePath = loaded;
    } else {
      pane = 'primary';
      this.activeTabPath = loaded;
    }
    if (options?.heading || options?.lineNumber) {
      this.pendingScrollTarget = {
        relPath: loaded,
        pane,
        heading: options.heading,
        lineNumber: options.lineNumber,
        seq: ++this.scrollSeq,
      };
    }
  }

  /**
   * Reads a note into an open tab without making it the active one, and returns the path the
   * vault gave it. The second editor pane opens notes this way.
   */
  async loadTab(relPath: string): Promise<string | null> {
    try {
      return await this.withNoteAccess(relPath, () => this.loadTabUnlocked(relPath));
    } catch (err) {
      clipboardStore.setStatus(m.status_open_failed({ error: err instanceof Error ? err.message : String(err) }));
      return null;
    }
  }

  /** Serializes closed-note writes with tab reads, including reads already in flight. */
  async withNoteAccess<T>(relPath: string, action: () => Promise<T>): Promise<T> {
    const generation = this.generation;
    const key = `${generation}:${notePathKey(relPath)}`;
    const previous = this.noteAccess.get(key);
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    this.noteAccess.set(key, current);
    try {
      if (previous) await previous;
      if (generation !== this.generation) throw new Error(m.capture_unsaved());
      return await action();
    } finally {
      release();
      if (this.noteAccess.get(key) === current) this.noteAccess.delete(key);
    }
  }

  private async loadTabUnlocked(relPath: string): Promise<string | null> {
    const existing = this.openTabs.find(
      (t) => sameNotePath(t.relPath, relPath)
    );
    if (existing) return existing.relPath;

    try {
      const generation = this.generation;
      const doc = await readNote(relPath);
      if (generation !== this.generation) return null;
      const alreadyLoaded = this.openTabs.find((t) => sameNotePath(t.relPath, doc.relPath));
      if (alreadyLoaded) return alreadyLoaded.relPath;
      const tab: OpenTab = {
        relPath: doc.relPath,
        title: doc.title,
        content: editorText(doc.content),
        savedContent: doc.content,
        dirty: false,
        externalChangePending: false,
      };
      this.openTabs = [...this.openTabs, tab];
      clipboardStore.setStatus(m.status_opened({ path: doc.relPath }));
      return tab.relPath;
    } catch (err) {
      clipboardStore.setStatus(
        m.status_open_failed({ error: err instanceof Error ? err.message : String(err) })
      );
      return null;
    }
  }

  addOrActivateCreatedDoc(relPath: string, title: string, content: string) {
    const newTab: OpenTab = {
      relPath,
      title,
      content: editorText(content),
      savedContent: content,
      dirty: false,
      externalChangePending: false,
    };
    this.openTabs = [
      ...this.openTabs.filter((t) => !sameNotePath(t.relPath, relPath)),
      newTab,
    ];
    if (settingsStore.effectivePane === 'secondary' && !sameNotePath(relPath, this.activeTabPath)) {
      settingsStore.splitNotePath = relPath;
    } else this.activeTabPath = relPath;
  }

  addStandaloneFile(path: string, name: string, content: string) {
    const existing = this.openTabs.find(t => t.standalonePath === path);
    if (!existing) {
      this.addOrActivateCreatedDoc(path, name.replace(/\.md$/i, ''), content);
      this.openTabs = this.openTabs.map(t => t.relPath === path ? {...t, standalonePath: path} : t);
    }
    this.activeTabPath = path;
  }

  async closeTab(relPath: string, e?: MouseEvent) {
    e?.stopPropagation();
    if (!(await this.flushAutosaveFor(relPath))) return;
    const idx = this.openTabs.findIndex((t) => sameNotePath(t.relPath, relPath));
    if (idx < 0) return;

    const nextTabs = this.openTabs.filter((t) => !sameNotePath(t.relPath, relPath));
    this.openTabs = nextTabs;
    // The second pane empties rather than closing, so the sash stays where the user put it.
    if (sameNotePath(settingsStore.splitNotePath, relPath)) settingsStore.splitNotePath = null;

    if (sameNotePath(this.activeTabPath, relPath)) {
      if (nextTabs.length === 0) {
        this.activeTabPath = null;
      } else {
        const nextIdx = Math.min(idx, nextTabs.length - 1);
        this.activeTabPath = nextTabs[nextIdx].relPath;
      }
    }
  }

  handleEditorDocChange(
    docId: string,
    newContent: string,
    onAfterScratchpadEdit?: () => void
  ) {
    if (docId === '__scratchpad__') {
      this.scratchpadContent = newContent;
      onAfterScratchpadEdit?.();
      return;
    }

    this.openTabs = this.openTabs.map((t) =>
      sameNotePath(t.relPath, docId)
        ? {
            ...t,
            content: newContent,
            dirty: newContent !== t.savedContent,
            locallyEdited: true,
          }
        : t
    );

    this.scheduleAutosave(docId);
  }

  scheduleAutosave(relPath: string) {
    const prev = this.autosaveTimers.get(relPath);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.autosaveTimers.delete(relPath);
      void this.flushAutosaveFor(relPath);
    }, 380);
    this.autosaveTimers.set(relPath, timer);
  }

  async flushAutosaveFor(relPath: string): Promise<boolean> {
    const timer = this.autosaveTimers.get(relPath);
    if (timer) {
      clearTimeout(timer);
      this.autosaveTimers.delete(relPath);
    }

    const pending = this.saves.get(relPath);
    if (pending) return pending;
    const save = this.saveUntilClean(relPath);
    this.saves.set(relPath, save);
    try {
      return await save;
    } finally {
      if (this.saves.get(relPath) === save) this.saves.delete(relPath);
    }
  }

  private async saveUntilClean(relPath: string): Promise<boolean> {
    const generation = this.generation;
    const vaultGeneration = this.vaultGeneration;
    // Include edits made while an earlier save is waiting for disk.
    while (true) {
      const tab = this.openTabs.find((t) => sameNotePath(t.relPath, relPath));
      if (!tab || !tab.dirty) return true;

      const contentToSave = tab.content;
      try {
        const expected = tab.diskCopyMissing ? null : tab.savedContent;
        const savedDoc = tab.standalonePath
          ? await saveStandaloneMarkdown(tab.standalonePath, contentToSave, expected).then(() => ({ relPath, title: tab.title, content: contentToSave }))
          : await saveNote(relPath, contentToSave, vaultGeneration, expected);
        if (generation !== this.generation) return false;
        if (!savedDoc) {
          clipboardStore.setStatus(m.status_autosave_failed({ error: m.status_external_edit({path: relPath}) }));
          return false;
        }
        this.openTabs = this.openTabs.map((t) =>
          sameNotePath(t.relPath, relPath)
            ? {
                ...t,
                savedContent: contentToSave,
                diskCopyMissing: false,
                externalChangePending: false,
                locallyEdited: true,
                dirty: t.content !== contentToSave,
                title: savedDoc.title,
              }
            : t
        );
        this.onNoteSaved?.();
        clipboardStore.setStatus(m.status_saved({ path: savedDoc.relPath }));
      } catch (err) {
        clipboardStore.setStatus(
          m.status_autosave_failed({ error: err instanceof Error ? err.message : String(err) })
        );
        return false;
      }
    }
  }

  async flushAllAutosaves() {
    const paths = this.openTabs.filter((t) => t.dirty).map((t) => t.relPath);
    for (const p of paths) {
      if (!(await this.flushAutosaveFor(p))) return false;
    }
    return !this.openTabs.some((t) => t.dirty);
  }

  updatePathsAfterRename(oldRelPath: string, newRelPath: string) {
    const oldPrefix = `${oldRelPath}/`;

    this.openTabs = this.openTabs.map((t) => {
      if (sameNotePath(t.relPath, oldRelPath)) {
        const base = newRelPath.split('/').pop() ?? newRelPath;
        const title = base.toLowerCase().endsWith('.md')
          ? base.slice(0, -3)
          : base;
        return { ...t, relPath: newRelPath, title };
      }
      if (notePathKey(t.relPath).startsWith(notePathKey(oldPrefix))) {
        const updatedRel = `${newRelPath}/${t.relPath.slice(oldPrefix.length)}`;
        return { ...t, relPath: updatedRel };
      }
      return t;
    });

    if (sameNotePath(this.activeTabPath, oldRelPath)) {
      this.activeTabPath = newRelPath;
    } else if (this.activeTabPath && notePathKey(this.activeTabPath).startsWith(notePathKey(oldPrefix))) {
      this.activeTabPath = `${newRelPath}/${this.activeTabPath.slice(
        oldPrefix.length
      )}`;
    }

    const split = settingsStore.splitNotePath;
    if (sameNotePath(split, oldRelPath)) {
      settingsStore.splitNotePath = newRelPath;
    } else if (split && notePathKey(split).startsWith(notePathKey(oldPrefix))) {
      settingsStore.splitNotePath = `${newRelPath}/${split.slice(oldPrefix.length)}`;
    }
  }

  removeTabsUnderPath(relPath: string) {
    const prefix = `${relPath}/`;
    for (const [k, timer] of this.autosaveTimers.entries()) {
      if (sameNotePath(k, relPath) || notePathKey(k).startsWith(notePathKey(prefix))) {
        clearTimeout(timer);
        this.autosaveTimers.delete(k);
      }
    }

    const remaining = this.openTabs.filter(
      (t) => !sameNotePath(t.relPath, relPath) && !notePathKey(t.relPath).startsWith(notePathKey(prefix))
    );
    this.openTabs = remaining;
    const split = settingsStore.splitNotePath;
    if (split && (sameNotePath(split, relPath) || notePathKey(split).startsWith(notePathKey(prefix)))) {
      settingsStore.splitNotePath = null;
    }
    if (
      this.activeTabPath &&
      (sameNotePath(this.activeTabPath, relPath) || notePathKey(this.activeTabPath).startsWith(notePathKey(prefix)))
    ) {
      this.activeTabPath =
        remaining.length > 0 ? remaining[remaining.length - 1].relPath : null;
    }
  }

  /**
   * Appends a capture entry to a note whose tab is open but not on screen, so no editor is
   * mounted for it and no disk write can race the tab. The next autosave writes the entry.
   * False when the tab is gone or the entry no longer matches the tab's text.
   */
  addCaptureToTab(relPath: string, edit: TextEdit): boolean {
    return this.applyEditsToTab(relPath, [edit]);
  }

  /** Changes only an unmounted tab. Its autosave owns the disk write and any in-flight save. */
  applyEditsToTab(relPath: string, edits: TextEdit[], baseline?: string | null): boolean {
    const tab = this.openTabs.find((t) => sameNotePath(t.relPath, relPath));
    if (!tab || hasOpenNoteEditor(relPath)) return false;
    const content = editorText(tab.content);
    if (baseline != null && content !== editorText(baseline)) return false;
    if (!editsMatch({ length: content.length, sliceString: (from, to) => content.slice(from, to) }, edits)) return false;
    let updated = content;
    for (const edit of [...edits].sort((a, b) => b.from - a.from)) {
      updated = updated.slice(0, edit.from) + edit.insert + updated.slice(edit.to);
    }
    this.openTabs = this.openTabs.map((t) =>
      sameNotePath(t.relPath, relPath)
        ? { ...t, content: updated, dirty: updated !== t.savedContent, locallyEdited: true }
        : t
    );
    this.scheduleAutosave(relPath);
    return true;
  }

  /** Takes text written to a note outside the editor, such as a restored version. */
  applyRestoredContent(relPath: string, content: string) {
    this.openTabs = this.openTabs.map((t) =>
      sameNotePath(t.relPath, relPath)
        ? { ...t, content: editorText(content), savedContent: content, diskCopyMissing: false, dirty: false, externalChangePending: false }
        : t
    );
  }

  /** Records a coordinated disk write without replacing edits made while IPC was pending. */
  acknowledgeDiskWrite(relPath: string, content: string) {
    this.openTabs = this.openTabs.map((tab) =>
      sameNotePath(tab.relPath, relPath)
        ? {
            ...tab, savedContent: content, diskCopyMissing: false, externalChangePending: false,
            dirty: editorText(tab.content) !== editorText(content), locallyEdited: true,
          }
        : tab
    );
  }

  async dismissExternalChangeBanner(relPath: string) {
    const generation = this.generation;
    let content: string | null;
    try {
      content = (await readNote(relPath)).content;
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      if (generation !== this.generation) return;
      if (!error.startsWith('Note does not exist: ')) {
        clipboardStore.setStatus(m.status_open_failed({ error }));
        return;
      }
      content = null;
    }
    if (generation !== this.generation) return;
    this.openTabs = this.openTabs.map((tab) =>
      sameNotePath(tab.relPath, relPath) && tab.externalChangePending
        ? { ...tab, savedContent: content ?? '', diskCopyMissing: content === null, externalChangePending: false }
        : tab
    );
    this.scheduleAutosave(relPath);
  }

  async reloadTabFromDisk(
    relPath: string,
    onReplaceEditor?: (relPath: string, newContent: string) => void,
    preserveLocal = false,
  ) {
    const generation = this.generation;
    try {
      const doc = await readNote(relPath);
      if (generation !== this.generation) return;
      const current = this.openTabs.find(t => sameNotePath(t.relPath, relPath));
      if (preserveLocal && (current?.dirty || current?.locallyEdited)) {
        if (current.content !== doc.content) {
          this.openTabs = this.openTabs.map(t => sameNotePath(t.relPath, relPath) ? {...t, dirty: true} : t);
          await this.flushAutosaveFor(relPath);
        }
        return;
      }
      this.openTabs = this.openTabs.map((t) =>
        sameNotePath(t.relPath, relPath)
          ? {
              ...t,
              content: editorText(doc.content),
              savedContent: doc.content,
              diskCopyMissing: false,
              dirty: false,
              externalChangePending: false,
            }
          : t
      );
      // Either pane may hold the note, so the caller matches the path to its editor.
      onReplaceEditor?.(relPath, doc.content);
      clipboardStore.setStatus(m.status_reloaded({ path: relPath }));
    } catch (err) {
      if (generation !== this.generation) return;
      // A sync client or a virus scanner can lock a note for a moment. Only a note that is gone
      // closes its tab; any other failure keeps the tab and the text it shows.
      const message = err instanceof Error ? err.message : String(err);
      if (!message.startsWith('Note does not exist: ')) {
        clipboardStore.setStatus(m.status_open_failed({ error: message }));
        return;
      }
      const current = this.openTabs.find(t => sameNotePath(t.relPath, relPath));
      if (preserveLocal && (current?.dirty || current?.locallyEdited)) {
        this.openTabs = this.openTabs.map(t => sameNotePath(t.relPath, relPath) ? {...t, dirty: true} : t);
        await this.flushAutosaveFor(relPath);
        return;
      }
      this.openTabs = this.openTabs.filter((t) => !sameNotePath(t.relPath, relPath));
      if (sameNotePath(this.activeTabPath, relPath)) {
        this.activeTabPath =
          this.openTabs.length > 0
            ? this.openTabs[this.openTabs.length - 1].relPath
            : null;
      }
    }
  }

  async handleExternalPathsChanged(
    changedPaths: string[],
    onReplaceEditor?: (relPath: string, newContent: string) => void
  ) {
    const generation = this.generation;
    for (const rel of changedPaths) {
      if (generation !== this.generation) return;
      const tab = this.openTabs.find(
        (t) => sameNotePath(t.relPath, rel)
      );
      if (!tab) continue;

      if (!tab.dirty && !tab.locallyEdited) {
        await this.reloadTabFromDisk(tab.relPath, onReplaceEditor, true);
      } else {
        // Wait for an earlier save before reasserting local text over a sync replay.
        await this.saves.get(tab.relPath);
        if (generation !== this.generation) return;
        const current = this.openTabs.find(t => sameNotePath(t.relPath, tab.relPath));
        if (!current) continue;
        this.openTabs = this.openTabs.map(t => sameNotePath(t.relPath, tab.relPath)
          ? {...t, dirty: true, externalChangePending: false} : t);
        await this.flushAutosaveFor(tab.relPath);
      }
    }
  }
}

export const tabsStore = new TabsStore();
