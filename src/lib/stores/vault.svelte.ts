import { sameNotePath, notePathKey } from '../notePaths';
import { detectSyncProvider, findConflictCopies, type ConflictCopy } from '../syncConflicts';
import {
  closeVault,
  createFolder,
  createNewVault,
  createNote,
  importMarkdownNote,
  deleteEntry,
  getRecentVaults,
  getVaultSnapshot,
  openVault,
  readNote,
  rebuildVaultIndex,
  restoreDeletedEntry,
  listPinnedNotes,
  setNotePinned,
  removeRecentVaultEntry,
  renameEntry,
  planLinkUpdates,
  applyLinkEdits,
  planTagRenames,
  takePendingAgentRename,
  quickCaptureAppend,
  pastePlainFromClipboard,
  pickMarkdownFiles,
  type OpenedMarkdown,
} from '../ipc';
import type { LinkUpdatePlan, RecentVault, TextEdit, VaultNode, VaultSnapshot } from '../types';
import { appStorage } from '../appStorage';
import { clipboardStore } from './clipboard.svelte';
import { settingsStore } from './settings.svelte';
import { tabsStore, editorText } from './tabs.svelte';
import { invalidateImagePreviews } from '../imagePreviewCache';
import { noteMoveDestination } from '../noteMove';
import { fillTemplate, formatIsoDate, templateUsesClipboard } from '../templates';
import { planCapture } from '../captureProfiles';
import {
  PENDING_EXTRACTION_KEY,
  buildExtractedNote,
  linkTargetFor,
  hasLinkUnsafeChars,
  parsePendingExtraction,
  planExtractionUndo,
  splitPadding,
} from '../extractNote';
import { applyToOpenNote, hasOpenNoteEditor, reverseEdits } from '../linkUpdates';
import { listPendingOps, recordPendingOp, removePendingOp, type PendingOpInput } from '../pendingOps';
import { captureEdit, normalizeCaptureNote } from '../quickCapture';
import { m, trashName } from '../i18n.svelte';
import { isMac, isWindows } from '../platform';

function pinPathKey(path: string): string {
  return isMac || isWindows ? path.replace(/[A-Z]/g, (letter) => letter.toLowerCase()) : path;
}

function findFirstFileNode(nodes: VaultNode[]): VaultNode | null {
  for (const node of nodes) {
    if (node.kind === 'file') return node;
    if (node.children.length > 0) {
      const found = findFirstFileNode(node.children);
      if (found) return found;
    }
  }
  return null;
}

function collectAllFiles(nodes: VaultNode[], out: VaultNode[] = []): VaultNode[] {
  for (const node of nodes) {
    if (node.kind === 'file') {
      out.push(node);
    } else if (node.children.length > 0) {
      collectAllFiles(node.children, out);
    }
  }
  return out;
}

const DEFAULT_DAILY_TEMPLATE = '## Today\n\n- [ ] \n\n## Log\n\n';

export function fillDailyTemplate(template: string, now: Date): string {
  return fillTemplate(template, { now, title: formatIsoDate(now) });
}

export function stripMdExt(pathOrName: string): string {
  return pathOrName.replace(/\.md$/i, '');
}

const DISMISSED_CONFLICTS_KEY = 'jotter.dismissedConflicts';

function loadDismissedConflicts(): Record<string, string[]> {
  try {
    const saved = JSON.parse(appStorage.getItem(DISMISSED_CONFLICTS_KEY) ?? '{}');
    return saved && typeof saved === 'object' ? saved : {};
  } catch {
    return {};
  }
}

export type LinkUpdateChoice = 'update' | 'rename' | 'cancel';

interface ChangedNote {
  path: string;
  /** Edits that put the note's links back as they were. */
  reverse: TextEdit[];
  /** The note's text after the update, so an undo can check it against the disk. */
  content: string | null;
}

/** The last successful extraction, for the undo that removes the note and restores the source. */
interface LastExtraction {
  /** The new note's path. */
  dest: string;
  /** The note the text came from. */
  source: string;
  /** The link that replaced the selection in the source. */
  link: string;
  /** The selection text that goes back into the source. */
  restoreText: string;
  /** The new note's text as Jotter wrote it, for the unchanged check. */
  createdContent: string;
}

class VaultStore {
  recoveryReports = $state<string[]>([]);
  /** The question shown before a rename that would break links. */
  linkUpdatePrompt = $state<{
    oldRel: string;
    noteCount: number;
    resolve: (choice: LinkUpdateChoice) => void;
  } | null>(null);
  /** The last link update, kept so it can be undone. */
  lastLinkUpdate = $state<ChangedNote[] | null>(null);
  /** The last tag rename, kept so it can be undone. */
  lastTagRename = $state<ChangedNote[] | null>(null);
  /** The last successful extraction, kept so both files can be undone at once. */
  lastExtraction = $state<LastExtraction | null>(null);
  private extractionUndoInFlight = false;

  vaultSnapshot = $state<VaultSnapshot | null>(null);
  vaultGeneration = $state<number>();
  recentVaults = $state<RecentVault[]>([]);
  onboardingError = $state('');
  indexVersion = $state(0);
  /** Relative paths pinned to the top of the sidebar, in the order they were pinned. */
  pinnedPaths = $state<string[]>([]);
  deletedVersion = $state(0);

  constructor() {
    tabsStore.onNoteSaved = () => {
      this.bumpIndexVersion();
    };
  }

  allFiles = $derived<VaultNode[]>(
    this.vaultSnapshot ? collectAllFiles(this.vaultSnapshot.tree) : []
  );

  /** Keep saved pins for restoration, but never offer missing notes as navigation targets. */
  visiblePinnedPaths = $derived.by(() => {
    const existing = new Map(this.allFiles.map((file) => [pinPathKey(file.relPath), file.relPath]));
    return this.pinnedPaths.flatMap((pin) => {
      const path = existing.get(pinPathKey(pin));
      return path === undefined ? [] : [path];
    });
  });

  /**
   * Lookup tables for wiki-link targets, rebuilt only when the vault's file list changes. Live
   * Preview resolves every link on screen, so a scan of all notes per link would not scale.
   */
  private wikiTargetIndex = $derived.by(() => {
    const byPath = new Map<string, VaultNode>();
    const byStem = new Map<string, VaultNode>();
    for (const file of this.allFiles) {
      const pathKey = notePathKey(stripMdExt(file.relPath));
      if (!byPath.has(pathKey)) byPath.set(pathKey, file);
      const stemKey = notePathKey(stripMdExt(file.name));
      const best = byStem.get(stemKey);
      if (
        !best ||
        file.relPath.length < best.relPath.length ||
        (file.relPath.length === best.relPath.length && file.relPath < best.relPath)
      ) {
        byStem.set(stemKey, file);
      }
    }
    return { byPath, byStem };
  });

  /** The cloud client syncing the vault folder, guessed from its path. */
  syncProvider = $derived(
    this.vaultSnapshot ? detectSyncProvider(this.vaultSnapshot.rootPath) : null
  );

  /** Copies the user marked as ordinary notes, per vault root. Local storage keeps them per computer. */
  private dismissedConflicts = $state<Record<string, string[]>>(loadDismissedConflicts());

  syncConflicts = $derived<ConflictCopy[]>(
    findConflictCopies(
      this.allFiles.map((f) => f.relPath),
      this.syncProvider,
      new Set(this.vaultSnapshot ? (this.dismissedConflicts[this.vaultSnapshot.rootPath] ?? []) : [])
    )
  );

  /** Stops listing an ambiguous name, such as `Lecture 2.md`, as a conflict copy. */
  dismissConflict(copyPath: string) {
    const root = this.vaultSnapshot?.rootPath;
    if (!root) return;
    const list = this.dismissedConflicts[root] ?? [];
    if (list.includes(copyPath)) return;
    this.dismissedConflicts = { ...this.dismissedConflicts, [root]: [...list, copyPath] };
    try {
      appStorage.setItem(DISMISSED_CONFLICTS_KEY, JSON.stringify(this.dismissedConflicts));
    } catch {
      // The choice lasts for this session only.
    }
  }

  bumpIndexVersion() {
    this.indexVersion += 1;
  }

  /**
   * Resolves a wiki-link target (e.g. `Architecture` or `Specs/Architecture` or `Specs/Architecture.md`)
   * to a matching `VaultNode` in the open vault using:
   * 1. Exact relative path first
   * 2. Same folder as the source note
   * 3. Shortest path among notes with that stem
   */
  resolveWikiTarget(rawTarget: string, sourceRelPath?: string): VaultNode | null {
    const clean = notePathKey(stripMdExt(rawTarget.trim().replace(/\\/g, '/')));
    if (!clean) return null;
    const { byPath, byStem } = this.wikiTargetIndex;

    // 1. Exact relative path match (without .md)
    const exact = byPath.get(clean);
    if (exact) return exact;

    // 2. Same folder as the source note
    const effectiveSource = (sourceRelPath ?? tabsStore.activeTab?.relPath ?? '').replace(/\\/g, '/');
    const lastSlash = effectiveSource.lastIndexOf('/');
    if (lastSlash > 0) {
      const sourceDir = effectiveSource.slice(0, lastSlash);
      const sameFolder = byPath.get(notePathKey(stripMdExt(`${sourceDir}/${clean}`)));
      if (sameFolder) return sameFolder;
    }

    // 3. Shortest path among notes with that stem
    return clean.includes('/') ? null : (byStem.get(clean) ?? null);
  }

  async refreshRecentVaults() {
    try {
      this.recentVaults = await getRecentVaults();
    } catch {
      this.recentVaults = [];
    }
  }

  async openVaultByPath(path: string) {
    if (tabsStore.vaultTransition) return null;
    tabsStore.vaultTransition = true;
    this.onboardingError = '';
    try {
      if (!(await tabsStore.flushAllAutosaves())) return null;
      const snap = await openVault(path);
      invalidateImagePreviews(snap.rootPath);
      this.vaultSnapshot = snap;
      this.vaultGeneration = snap.generation;
      // An extraction record from the previous vault must not undo against this one's files.
      this.lastExtraction = null;
      this.lastTagRename = null;
      this.lastLinkUpdate = null;
      this.bumpIndexVersion();
      tabsStore.scratchpadMode = false;
      tabsStore.resetTabs(snap.generation);
      try {
        appStorage.setItem('jotter.lastVaultPath', snap.rootPath);
      } catch {
        // ignore
      }
      await this.refreshRecentVaults();
      await this.refreshPins();
      // The Home page is the start screen when it is on; otherwise open the first note.
      const firstFile = settingsStore.showHomePage ? null : findFirstFileNode(snap.tree);
      if (firstFile) {
        await tabsStore.openNoteInTab(firstFile.relPath);
      }
      clipboardStore.setStatus(m.status_opened_vault({ vault: snap.name, count: snap.noteCount }));
      // A CLI rename that died midway leaves a record for this vault; take and report it.
      await this.reportPendingAgentRename();
      return snap;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.onboardingError = message;
      if (this.vaultSnapshot) {
        clipboardStore.setStatus(m.status_open_vault_failed({ error: message }));
      }
      return null;
    } finally {
      tabsStore.vaultTransition = false;
    }
  }

  async createVault(parentPath: string, vaultName: string) {
    if (tabsStore.vaultTransition) return;
    tabsStore.vaultTransition = true;
    this.onboardingError = '';
    try {
      if (!(await tabsStore.flushAllAutosaves())) return;
      const snap = await createNewVault(parentPath, vaultName);
      invalidateImagePreviews(snap.rootPath);
      this.vaultSnapshot = snap;
      this.vaultGeneration = snap.generation;
      this.lastExtraction = null;
      this.lastTagRename = null;
      this.lastLinkUpdate = null;
      this.bumpIndexVersion();
      tabsStore.scratchpadMode = false;
      tabsStore.resetTabs(snap.generation);
      try {
        appStorage.setItem('jotter.lastVaultPath', snap.rootPath);
      } catch {
        // ignore
      }
      await this.refreshRecentVaults();
      await this.refreshPins();
      // The Home page is the start screen when it is on; otherwise open the first note.
      const firstFile = settingsStore.showHomePage ? null : findFirstFileNode(snap.tree);
      if (firstFile) {
        await tabsStore.openNoteInTab(firstFile.relPath);
      }
      clipboardStore.setStatus(m.status_created_vault({ vault: snap.name }));
    } catch (err) {
      this.onboardingError = err instanceof Error ? err.message : String(err);
    } finally {
      tabsStore.vaultTransition = false;
    }
  }

  async switchVault() {
    if (tabsStore.vaultTransition) return;
    tabsStore.vaultTransition = true;
    try {
      if (!(await tabsStore.flushAllAutosaves())) return;
      try {
        await closeVault();
      } catch (err) {
        clipboardStore.setStatus(m.status_close_vault_failed({ error: String(err) }));
        return;
      }
      invalidateImagePreviews('');
      this.vaultSnapshot = null;
      this.vaultGeneration = undefined;
      this.lastExtraction = null;
      this.lastTagRename = null;
      this.lastLinkUpdate = null;
      this.pinnedPaths = [];
      this.bumpIndexVersion();
      tabsStore.scratchpadMode = false;
      tabsStore.resetTabs();
      try {
        appStorage.removeItem('jotter.lastVaultPath');
      } catch {
        // ignore
      }
      await this.refreshRecentVaults();
    } finally {
      tabsStore.vaultTransition = false;
    }
  }

  async removeRecent(path: string) {
    try {
      this.recentVaults = await removeRecentVaultEntry(path);
    } catch (err) {
      this.onboardingError = err instanceof Error ? err.message : String(err);
    }
  }

  /** Creates a note from a template note, filling in its variables. Returns the new note's path. */
  async createNoteFromTemplate(
    templateRelPath: string,
    parentFolderRel: string,
    noteName: string,
    prompts: Record<string, string>
  ): Promise<string | null> {
    try {
      const template = (await readNote(templateRelPath)).content;
      const title = noteName.replace(/\.md$/i, '');
      const clipboard = templateUsesClipboard(template)
        ? await pastePlainFromClipboard().catch(() => '')
        : undefined;
      const content = fillTemplate(template, { now: new Date(), title, prompts, clipboard });
      return await this.createNoteInVault(parentFolderRel, noteName, content);
    } catch (err) {
      clipboardStore.setStatus(
        m.status_create_note_failed({ error: err instanceof Error ? err.message : String(err) })
      );
      return null;
    }
  }

  importing = $state(false);
  importSource = $state<{ path: string; name: string } | null>(null);
  private fileOpenQueue: Promise<void> = Promise.resolve();

  async pickAndOpenMarkdown() {
    try {
      await this.openMarkdownDocuments(await pickMarkdownFiles(m.open_markdown()));
    } catch (error) {
      clipboardStore.setStatus(m.status_open_failed({ error: String(error) }));
    }
  }

  openMarkdownDocuments(documents: OpenedMarkdown[]): Promise<void> {
    const task = this.fileOpenQueue.then(async () => {
      for (const doc of documents) {
        if (!(await tabsStore.flushAllAutosaves())) return;
        if (doc.vaultRoot && doc.relPath) {
          if (this.vaultSnapshot?.rootPath !== doc.vaultRoot && !(await this.openVaultByPath(doc.vaultRoot))) return;
          await tabsStore.openNoteInTab(doc.relPath);
        } else {
          if (this.vaultSnapshot) {
            await this.switchVault();
            if (this.vaultSnapshot) return;
          }
          tabsStore.scratchpadMode = false;
          tabsStore.addStandaloneFile(doc.path, doc.name, doc.content);
        }
      }
    });
    this.fileOpenQueue = task.catch(error => {
      clipboardStore.setStatus(m.status_open_failed({ error: String(error) }));
    });
    return this.fileOpenQueue;
  }

  async importStandaloneToVault(path: string) {
    const source = this.importSource;
    if (!source) return;
    if (!(await tabsStore.flushAutosaveFor(source.path))) return;
    const tab = tabsStore.openTabs.find(t => t.standalonePath === source.path);
    if (!tab) return;
    const file = new File([tab.content], source.name, { type: 'text/markdown' });
    const destination = await this.openVaultByPath(path);
    if (!destination) throw new Error(this.onboardingError || m.status_open_failed({error: path}));
    this.importSource = null;
    await this.importMarkdownFiles([file]);
  }


  async importMarkdownFiles(files: File[]) {
    const target = this.vaultSnapshot;
    const generation = this.vaultGeneration;
    if (!target || generation === undefined || tabsStore.vaultTransition || this.importing) return;
    this.importing = true;
    let imported = 0;
    const failures: string[] = [];
    recordPendingOp({ kind: 'import', vault: target.name });
    try {
      await appStorage.flush();
      for (const file of files) {
        if (this.vaultSnapshot?.rootPath !== target.rootPath || this.vaultGeneration !== generation || tabsStore.vaultTransition) break;
        try {
          if (!/\.md$/i.test(file.name)) throw new Error(m.import_markdown_only());
          const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer());
          if (this.vaultGeneration !== generation || tabsStore.vaultTransition) break;
          const [snapshot, doc] = await importMarkdownNote(file.name, content, generation);
          if (this.vaultGeneration !== generation || tabsStore.vaultTransition) break;
          this.vaultSnapshot = snapshot;
          this.bumpIndexVersion();
          tabsStore.addOrActivateCreatedDoc(doc.relPath, doc.title, doc.content);
          imported++;
        } catch (error) {
          failures.push(`${file.name}: ${String(error)}`);
        }
      }
      clipboardStore.setStatus(m.import_markdown_result({ count: imported }) + (failures.length ? ` ${failures.join('; ')}` : ''));
    } finally {
      removePendingOp('import');
      this.importing = false;
    }
  }

  async createNoteInVault(
    parentFolderRel: string,
    noteName: string,
    content?: string
  ): Promise<string | null> {
    const targetRel = parentFolderRel
      ? `${parentFolderRel}/${noteName}`
      : noteName;
    try {
      const titleBase = noteName.replace(/\.md$/i, '');
      const [snap, doc] = await createNote(targetRel, content ?? `# ${titleBase}\n\n`, this.vaultGeneration);
      this.vaultSnapshot = snap;
      this.bumpIndexVersion();
      tabsStore.addOrActivateCreatedDoc(doc.relPath, doc.title, doc.content);
      clipboardStore.setStatus(m.status_created({ path: doc.relPath }));
      return doc.relPath;
    } catch (err) {
      clipboardStore.setStatus(
        m.status_create_note_failed({ error: err instanceof Error ? err.message : String(err) })
      );
      return null;
    }
  }

  async createFolderInVault(parentFolderRel: string, folderName: string) {
    const targetRel = parentFolderRel
      ? `${parentFolderRel}/${folderName}`
      : folderName;
    try {
      this.vaultSnapshot = await createFolder(targetRel, this.vaultGeneration);
      this.bumpIndexVersion();
      clipboardStore.setStatus(m.status_created_folder({ path: targetRel }));
    } catch (err) {
      clipboardStore.setStatus(
        m.status_create_folder_failed({ error: err instanceof Error ? err.message : String(err) })
      );
    }
  }

  async renameEntryInVault(oldRelPath: string, newRelPath: string, action: 'rename' | 'move' = 'rename'): Promise<boolean> {
    const root = this.vaultSnapshot?.rootPath;
    const generation = this.vaultGeneration;
    if (!(await tabsStore.flushAllAutosaves())) return false;
    if (!root || this.vaultSnapshot?.rootPath !== root) return false;
    let plan: LinkUpdatePlan | null = null;
    try {
      const found = await planLinkUpdates(oldRelPath, newRelPath);
      if (found.linkCount > 0) {
        const choice = await this.askLinkUpdate(oldRelPath, found.notes.length);
        if (choice === 'cancel') return false;
        if (choice === 'update') plan = found;
      }
    } catch {
      // Without a plan the rename still goes ahead, as it did before links were followed.
    }
    if (this.vaultSnapshot?.rootPath !== root) return false;
    // The rename is one file; rewriting the links touches many, so record it first.
    if (plan) recordPendingOp({ kind: 'linkUpdate', from: oldRelPath, to: newRelPath });
    let renameStarted = false;
    let completed = false;
    try {
      if (plan) await appStorage.flush();
      renameStarted = true;
      const res = await renameEntry(oldRelPath, newRelPath);
      if (this.vaultSnapshot?.rootPath !== root) return false;
      this.vaultSnapshot = res.snapshot;
      this.bumpIndexVersion();
      tabsStore.updatePathsAfterRename(res.oldRelPath, res.newRelPath);
      // Rust rewrote any pin under the old path.
      await this.refreshPins();
      clipboardStore.setStatus(
        (action === 'move' ? m.status_moved : m.status_renamed)({ from: res.oldRelPath, to: res.newRelPath })
      );
      if (!this.isVaultCurrent(generation)) return false;
      if (plan) await this.updateLinks(plan, generation);
      completed = true;
      return true;
    } catch (err) {
      clipboardStore.setStatus(
        (action === 'move' ? m.status_move_failed : m.status_rename_failed)({ error: err instanceof Error ? err.message : String(err) })
      );
      return false;
    } finally {
      if (plan && (!renameStarted || completed)) {
        removePendingOp('linkUpdate');
        try {
          await appStorage.flush();
        } catch (error) {
          // A leftover on disk is a conservative warning, not a failed file rename.
          console.warn('Cannot clear the rename recovery record', error);
        }
      }
    }
  }

  private askLinkUpdate(oldRel: string, noteCount: number): Promise<LinkUpdateChoice> {
    return new Promise((resolve) => {
      this.linkUpdatePrompt = { oldRel, noteCount, resolve };
    });
  }

  answerLinkUpdate(choice: LinkUpdateChoice) {
    const prompt = this.linkUpdatePrompt;
    this.linkUpdatePrompt = null;
    prompt?.resolve(choice);
  }

  private isVaultCurrent(generation: number | undefined): boolean {
    return this.vaultGeneration === generation && !tabsStore.vaultTransition;
  }

  /**
   * Applies edits to each note. The note on screen changes in one editor step, so Ctrl+Z undoes
   * it. Disk edits, including background tabs, refuse a note whole when it changed since the
   * plan. A background tab adopts our own disk write without watcher reconciliation.
   * `lastLinkUpdate` keeps the resulting text as the disk baseline for undo.
   */
  private async applyEdits(
    notes: { path: string; edits: TextEdit[]; content: string | null }[],
    generation = this.vaultGeneration
  ): Promise<{ changed: ChangedNote[]; skipped: number }> {
    const changed: ChangedNote[] = [];
    let skipped = 0;
    for (const note of notes) {
      if (!this.isVaultCurrent(generation)) break;
      if (applyToOpenNote(note.path, note.edits)) {
        const after = tabsStore.openTabs.find((t) => sameNotePath(t.relPath, note.path))?.content ?? null;
        changed.push({ path: note.path, reverse: reverseEdits(note.edits), content: after });
        continue;
      }
      // A mounted editor may have refused stale spans. Never write underneath it.
      if (hasOpenNoteEditor(note.path)) {
        skipped += note.edits.length;
        continue;
      }
      try {
        // Drain a background tab's earlier save before checking the disk baseline.
        if (!(await tabsStore.flushAutosaveFor(note.path))) {
          skipped += note.edits.length;
          continue;
        }
        if (!this.isVaultCurrent(generation)) break;
        // Tab reads cannot publish an old copy while this disk mutation is in flight.
        const result = await tabsStore.withNoteAccess(note.path, async () => {
          if (!this.isVaultCurrent(generation)) throw new Error(m.capture_unsaved());
          if (hasOpenNoteEditor(note.path)) return null;
          const tab = tabsStore.openTabs.find((tab) => sameNotePath(tab.relPath, note.path));
          if (tab && (tab.dirty || (note.content != null && editorText(tab.content) !== editorText(note.content)))) {
            return { applied: 0, skipped: note.edits.length, reverse: [], updated: null };
          }
          return applyLinkEdits(note.path, note.edits, note.content, generation);
        });
        if (!this.isVaultCurrent(generation)) break;
        if (!result) {
          // A pane mounted while this operation waited. Its editor is now authoritative.
          const retried = await this.applyEdits([note], generation);
          changed.push(...retried.changed);
          skipped += retried.skipped;
        } else {
          skipped += result.skipped;
          if (result.applied > 0 && result.updated !== null) {
            const tab = tabsStore.openTabs.find((tab) => sameNotePath(tab.relPath, note.path));
            if (tab) {
              // Adopt our own write directly, never through watcher reconciliation, which would
              // reassert the pre-update buffer. Preserve captures or typing made during IPC.
              const accepted = editorText(tab.content) === editorText(result.updated)
                || applyToOpenNote(note.path, note.edits)
                || tabsStore.applyEditsToTab(note.path, note.edits);
              tabsStore.acknowledgeDiskWrite(note.path, result.updated);
              if (!(await tabsStore.flushAutosaveFor(note.path))) throw new Error(m.capture_unsaved());
              if (!accepted) {
                skipped += result.applied;
                continue;
              }
            }
            const after = tabsStore.openTabs.find((tab) => sameNotePath(tab.relPath, note.path))?.content ?? result.updated;
            changed.push({ path: note.path, reverse: result.reverse, content: after });
          }
        }
      } catch {
        skipped += note.edits.length;
      }
    }
    if (this.isVaultCurrent(generation)) this.bumpIndexVersion();
    return { changed, skipped };
  }

  private async updateLinks(plan: LinkUpdatePlan, generation = this.vaultGeneration) {
    const { changed, skipped } = await this.applyEdits(plan.notes, generation);
    if (!this.isVaultCurrent(generation)) return;
    this.lastLinkUpdate = changed.length > 0 ? changed : null;
    const done = m.link_update_done({ count: changed.length });
    clipboardStore.setStatus(skipped > 0 ? `${done} ${m.link_update_skipped({ count: skipped })}` : done);
  }

  /**
   * Adds a quick capture entry to the inbox note and returns its path. A note with an open tab
   * takes the entry through that tab, so no write on disk can race the tab's own text: the note
   * on screen changes in the editor, and a background tab takes it through autosave. Only a
   * note with no open tab is appended on disk, after the other tabs are saved.
   */
  async captureEntry(note: string, text: string, compact = false): Promise<string> {
    const path = normalizeCaptureNote(note);
    const generation = this.vaultGeneration;
    const checkSession = () => {
      if (tabsStore.vaultTransition || this.vaultGeneration !== generation) throw new Error(m.capture_unsaved());
    };
    const captureInTab = (): string | null => {
      checkSession();
      const tab = tabsStore.openTabs.find((t) => sameNotePath(t.relPath, path));
      if (tab) {
        const edit = captureEdit(editorText(tab.content), text, compact);
        if (!edit) return tab.relPath;
        // On screen: one editor step keeps the unsaved typing and joins the undo history.
        if (applyToOpenNote(tab.relPath, [edit])) return tab.relPath;
        if (hasOpenNoteEditor(tab.relPath)) throw new Error(m.capture_unsaved());
        // A background tab has no mounted editor to race; autosave writes the entry like any edit.
        if (tabsStore.addCaptureToTab(tab.relPath, edit)) {
          this.bumpIndexVersion();
          return tab.relPath;
        }
        throw new Error(m.capture_unsaved());
      }
      return null;
    };
    const captured = captureInTab();
    if (captured) return captured;
    if (!(await tabsStore.flushAllAutosaves())) throw new Error(m.capture_unsaved());
    return tabsStore.withNoteAccess(path, async () => {
      const captured = captureInTab();
      if (captured) return captured;
      const saved = await quickCaptureAppend(path, text, compact);
      this.bumpIndexVersion();
      return saved;
    });
  }

  /**
   * Moves selected text into a new note and swaps it for a link. The order protects the text:
   * the new note is written and read back first, and `apply` replaces the selection only
   * after that. `apply` returns false when the source note changed since the selection was
   * captured, and then the original text stays. A record of the work in progress survives a
   * crash, so the next launch can say what was left behind.
   */
  async extractToNote(args: {
    sourceRel: string;
    text: string;
    name: string;
    folder: string;
    backLink: boolean;
    apply: (linkText: string) => boolean;
  }): Promise<{ path: string; replaced: boolean }> {
    const generation = this.vaultGeneration;
    const dest = `${args.folder ? `${args.folder}/` : ''}${args.name}.md`;
    if (hasLinkUnsafeChars(dest)) throw new Error(m.extract_path_link_chars({ path: dest }));
    const backTarget = args.backLink
      ? linkTargetFor(args.sourceRel, (t) => this.resolveWikiTarget(t, dest))
      : null;
    if (backTarget && hasLinkUnsafeChars(backTarget)) {
      throw new Error(m.extract_path_link_chars({ path: args.sourceRel }));
    }
    if (this.allFiles.some((f) => sameNotePath(f.relPath, dest))) {
      throw new Error(m.extract_exists({ path: dest }));
    }
    const backLinkLine = args.backLink
      ? m.extract_back_line({
          link: `[[${backTarget}]]`,
        })
      : null;
    const content = buildExtractedNote({
      title: args.name,
      body: splitPadding(args.text).core,
      backLinkLine,
    });

    const pending: PendingOpInput = { kind: 'extract', source: args.sourceRel, dest };
    recordPendingOp(pending);
    try {
      // The record has to reach the disk before the note does.
      await appStorage.flush();
      if (!this.isVaultCurrent(generation)) throw new Error(m.capture_unsaved());
      const [snapshot, written] = await createNote(dest, content, generation);
      if (!this.isVaultCurrent(generation)) throw new Error(m.capture_unsaved());
      this.vaultSnapshot = snapshot;
      this.bumpIndexVersion();
      if (written.content.replace(/\r\n/g, '\n') !== content) {
        throw new Error(m.extract_verify_failed({ path: dest }));
      }
      const link = linkTargetFor(dest, (t) => this.resolveWikiTarget(t, args.sourceRel));
      const replaced = args.apply(`[[${link}]]`);
      // The record keeps what the undo needs: what to remove, what to put back, and the new
      // note's text for the unchanged check.
      if (replaced) {
        this.lastExtraction = {
          dest,
          source: args.sourceRel,
          link: `[[${link}]]`,
          restoreText: splitPadding(args.text).core,
          createdContent: content,
        };
      }
      return { path: dest, replaced };
    } finally {
      removePendingOp('extract');
    }
  }

  /**
   * Reports the multi-note operations that a crash or a forced quit cut short, then forgets
   * them. Extraction records from before the shared journal keep their original message.
   */
  async reportInterruptedOperations() {
    const reports: string[] = [];
    const legacyRaw = appStorage.getItem(PENDING_EXTRACTION_KEY);
    const pendingRaw = appStorage.getItem('jotter.pendingOps');
    const legacy = parsePendingExtraction(legacyRaw);
    if (legacy) {
      appStorage.removeItem(PENDING_EXTRACTION_KEY);
      reports.push(m.extract_interrupted({ dest: legacy.dest, source: legacy.source }));
    }
    for (const pending of listPendingOps()) {
      removePendingOp(pending.kind);
      let report: string;
      switch (pending.kind) {
        case 'extract':
          report = m.extract_interrupted({ dest: pending.dest, source: pending.source });
          break;
        case 'extractUndo':
          report = m.recovery_extract_undo({ dest: pending.dest, source: pending.source });
          break;
        case 'tagRename':
          report = m.recovery_tag_rename({ from: pending.from, to: pending.to });
          break;
        case 'tagUndo':
          report = m.recovery_tag_undo({ count: pending.count });
          break;
        case 'linkUpdate':
          report = m.recovery_link_update({ from: pending.from, to: pending.to });
          break;
        case 'linkUndo':
          report = m.recovery_link_undo({ count: pending.count });
          break;
        case 'import':
          report = m.recovery_import({ vault: pending.vault });
          break;
      }
      reports.push(report);
    }
    try {
      await appStorage.flush();
    } catch (error) {
      // Keep the records available for retry if their durable removal failed.
      if (legacyRaw !== null) appStorage.setItem(PENDING_EXTRACTION_KEY, legacyRaw);
      if (pendingRaw !== null) appStorage.setItem('jotter.pendingOps', pendingRaw);
      throw error;
    }
    this.addRecoveryReports(reports);
  }

  private addRecoveryReports(reports: string[]) {
    if (!reports.length) return;
    this.recoveryReports = [...this.recoveryReports, ...reports];
    clipboardStore.setStatus(this.recoveryReports.join(' '));
  }

  /** Reports a rename-with-links the CLI or a crashed desktop migration left for this vault. */
  private async reportPendingAgentRename() {
    try {
      const pending = await takePendingAgentRename();
      if (pending) {
        this.addRecoveryReports([m.recovery_link_update({ from: pending.from, to: pending.to })]);
      }
    } catch {
      // No vault open, or no backend. The record stays for the next launch.
    }
  }

  /**
   * Captures an entry with one of the user's capture profiles and returns the note's path. The
   * clipboard is read once, and only when the profile uses it. A profile that no longer exists
   * falls back to the inbox note, so an entry is never lost to a stale setting.
   */
  async captureWithProfile(profileId: string, text: string): Promise<string> {
    const profile = settingsStore.captureProfiles.find((p) => p.id === profileId);
    if (!profile) return this.captureEntry(settingsStore.quickCaptureNote, text);

    const usesClipboard = [profile.template, profile.target, profile.fileName].some(templateUsesClipboard);
    const clipboard = usesClipboard ? await pastePlainFromClipboard().catch(() => '') : undefined;
    const now = new Date();
    const plan = () =>
      planCapture(profile, {
        text,
        clipboard,
        now,
        noteExists: (path) => this.allFiles.some((f) => sameNotePath(f.relPath, path)),
      });

    if (profile.mode === 'append') {
      const { path, content, compact } = plan();
      return this.captureEntry(path, content, compact);
    }
    // A note made elsewhere since the last scan can take the name, so refresh and plan again.
    for (let attempt = 0; ; attempt++) {
      const { path, content } = plan();
      try {
        const [snapshot] = await createNote(path, content, this.vaultGeneration);
        this.vaultSnapshot = snapshot;
        this.bumpIndexVersion();
        return path;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const exists = /already exists/i.test(message);
        if (!exists || attempt >= 2) throw err;
        const fresh = await getVaultSnapshot();
        if (fresh) this.vaultSnapshot = fresh;
      }
    }
  }

  /** Puts the links changed by the last rename back as they were. */
  async undoLinkUpdate() {
    const last = this.lastLinkUpdate;
    if (!last) return;
    const generation = this.vaultGeneration;
    this.lastLinkUpdate = null;
    recordPendingOp({ kind: 'linkUndo', count: last.length });
    try {
      await appStorage.flush();
      if (!this.isVaultCurrent(generation)) return;
      const { changed, skipped } = await this.applyEdits(
        last.map((note) => ({ path: note.path, edits: note.reverse, content: note.content })), generation
      );
      if (!this.isVaultCurrent(generation)) return;
      const done = m.link_update_undone({ count: changed.length });
      clipboardStore.setStatus(skipped > 0 ? `${done} ${m.link_update_skipped({ count: skipped })}` : done);
    } finally {
      removePendingOp('linkUndo');
    }
  }

  /**
   * How many notes and tag occurrences renaming `from` would rewrite. The plan does not depend
   * on the destination, so the dialog can preview before the user picks one.
   */
  async previewTagRename(from: string, to: string): Promise<{ noteCount: number; editCount: number }> {
    const plan = await planTagRenames(from, to);
    return { noteCount: plan.notes.length, editCount: plan.linkCount };
  }

  /**
   * Renames or merges a tag across the vault. A fresh plan is built at apply time, and the
   * same revision-checked path the link rewrites use applies it: a note that changed since the
   * plan is skipped whole, and each applied note's reverse edits are kept so the rename can be
   * undone at once. A recovery record survives a crash until the rename finishes.
   */
  async renameTag(from: string, to: string): Promise<{ changed: number; skipped: number }> {
    const generation = this.vaultGeneration;
    const plan = await planTagRenames(from, to);
    if (!this.isVaultCurrent(generation)) return { changed: 0, skipped: plan.linkCount };
    if (plan.linkCount === 0) {
      clipboardStore.setStatus(m.tag_rename_unused({ tag: from }));
      return { changed: 0, skipped: 0 };
    }
    recordPendingOp({ kind: 'tagRename', from, to });
    try {
      await appStorage.flush();
      if (!this.isVaultCurrent(generation)) return { changed: 0, skipped: plan.linkCount };
      const { changed, skipped } = await this.applyEdits(plan.notes, generation);
      if (!this.isVaultCurrent(generation)) return { changed: 0, skipped: plan.linkCount };
      if (changed.length > 0) this.lastTagRename = changed;
      const done = m.tag_rename_done({ from, to, count: changed.length });
      clipboardStore.setStatus(
        skipped > 0 ? `${done} ${m.tag_rename_skipped({ count: skipped })}` : done
      );
      return { changed: changed.length, skipped };
    } finally {
      removePendingOp('tagRename');
    }
  }

  /** Puts the tags changed by the last rename back as they were. */
  async undoTagRename() {
    const last = this.lastTagRename;
    if (!last) return;
    const generation = this.vaultGeneration;
    this.lastTagRename = null;
    recordPendingOp({ kind: 'tagUndo', count: last.length });
    try {
      await appStorage.flush();
      if (!this.isVaultCurrent(generation)) return;
      const { changed, skipped } = await this.applyEdits(
        last.map((note) => ({ path: note.path, edits: note.reverse, content: note.content })), generation
      );
      if (!this.isVaultCurrent(generation)) return;
      const done = m.tag_rename_undone({ count: changed.length });
      clipboardStore.setStatus(
        skipped > 0 ? `${done} ${m.tag_rename_skipped({ count: skipped })}` : done
      );
    } finally {
      removePendingOp('tagUndo');
    }
  }

  /**
   * The note's current text: the open tab's buffer, or the disk copy when no tab holds it.
   * Returns null when the note cannot be read.
   */
  private async noteText(relPath: string): Promise<string | null> {
    const tab = tabsStore.openTabs.find((t) => sameNotePath(t.relPath, relPath));
    if (tab) return tab.content;
    try {
      return (await readNote(relPath)).content;
    } catch {
      return null;
    }
  }

  /**
   * Undoes the last extraction across both files. The new note goes to the trash — only while
   * its text is still what Jotter wrote — and the source gets its original text back without
   * touching anything else. A source whose link is already gone, for example after the user
   * undid the replacement with `Ctrl+Z`, only gets the note removed. Any surprise stops the
   * undo before it writes, so the extraction stays recoverable by hand.
   */
  async undoLastExtraction() {
    if (this.extractionUndoInFlight) return;
    this.extractionUndoInFlight = true;
    try {
      await this.undoExtraction();
    } finally {
      this.extractionUndoInFlight = false;
    }
  }

  private async undoExtraction() {
    const last = this.lastExtraction;
    if (!last || !this.vaultSnapshot) return;
    const generation = this.vaultGeneration;
    const isCurrent = () => this.isVaultCurrent(generation) && this.lastExtraction === last;
    if (!(await tabsStore.flushAllAutosaves())) {
      clipboardStore.setStatus(m.extract_undo_save_failed());
      return;
    }
    if (!isCurrent()) return;

    // The new note must be exactly as Jotter wrote it, or the undo stops before any write.
    const destText = await this.noteText(last.dest);
    if (!isCurrent()) return;
    if (destText === null || editorText(destText) !== editorText(last.createdContent)) {
      clipboardStore.setStatus(m.extract_undo_note_changed({ path: last.dest }));
      return;
    }
    const destExists = this.allFiles.some((f) => sameNotePath(f.relPath, last.dest));

    // The restore is planned against the text the user has now, so later edits stay in place.
    const sourceText = await this.noteText(last.source);
    if (!isCurrent()) return;
    if (sourceText === null) {
      clipboardStore.setStatus(m.extract_undo_source_gone({ path: last.source }));
      return;
    }
    const plan = planExtractionUndo(editorText(sourceText), last.link, last.restoreText);
    if (plan.kind === 'ambiguous') {
      clipboardStore.setStatus(m.extract_undo_ambiguous({ source: last.source, dest: last.dest }));
      return;
    }

    // The record has to reach the disk before either file changes.
    recordPendingOp({ kind: 'extractUndo', source: last.source, dest: last.dest });
    let keepRecovery = false;
    try {
      await appStorage.flush();
      if (!isCurrent()) return;
      let restored = false;
      if (plan.kind === 'restore') {
        // A disk copy keeps its raw text as the whole-note baseline; a tab's buffer is already
        // normalized, so the exact-span check does the refusing.
        const fromTab = tabsStore.openTabs.some((t) => sameNotePath(t.relPath, last.source));
        // A CRLF disk file gets its line endings back in the restored text.
        const insert =
          fromTab || !/\r\n/.test(sourceText)
            ? plan.edit.insert
            : plan.edit.insert.replace(/\r?\n/g, '\r\n');
        const { changed, skipped } = await this.applyEdits([
          { path: last.source, edits: [{ ...plan.edit, insert }], content: fromTab ? null : sourceText },
        ], generation);
        keepRecovery = changed.length > 0;
        if (!isCurrent()) return;
        restored = changed.length > 0 && skipped === 0;
        if (!restored) {
          clipboardStore.setStatus(m.extract_undo_apply_failed({ path: last.source }));
          return;
        }
        // An editor dispatch only changes memory. Keep recovery until its restore reaches disk.
        keepRecovery = true;
        if (!(await tabsStore.flushAutosaveFor(last.source))) {
          clipboardStore.setStatus(m.extract_undo_save_failed());
          return;
        }
        keepRecovery = false;
        if (!isCurrent()) return;
      }
      if (!destExists) {
        this.lastExtraction = null;
        clipboardStore.setStatus(
          restored
            ? m.extract_undo_note_absent({ dest: last.dest, source: last.source })
            : m.extract_undo_nothing({ dest: last.dest, source: last.source })
        );
        return;
      }
      const trashed = await this.trashEntry(last.dest, last.createdContent, generation);
      if (!isCurrent()) return;
      if (trashed) {
        this.lastExtraction = null;
        clipboardStore.setStatus(
          m.extract_undo_done({ dest: last.dest, source: last.source, trash: trashName() })
        );
      }
    } finally {
      if (!keepRecovery) removePendingOp('extractUndo');
    }
  }

  async moveNoteIntoFolder(source: string, folder: string, vaultRoot: string): Promise<boolean> {
    const snapshot = this.vaultSnapshot;
    if (!snapshot || snapshot.rootPath !== vaultRoot) return false;
    try {
      const destination = noteMoveDestination(snapshot.tree, source, folder);
      if (!destination) return false;
      return await this.renameEntryInVault(source, destination, 'move');
    } catch (err) {
      clipboardStore.setStatus(m.status_move_failed({ error: err instanceof Error ? err.message : String(err) }));
      return false;
    }
  }

  /**
   * Moves a note or folder to the trash, drops its tabs, and reports failure. Returns false
   * when the trash write failed, so callers can keep the state they had.
   */
  private async trashEntry(relPath: string, expectedContent?: string, generation = this.vaultGeneration): Promise<boolean> {
    try {
      const snapshot = await tabsStore.withNoteAccess(relPath, () => {
        if (!this.isVaultCurrent(generation)) throw new Error(m.capture_unsaved());
        const tab = tabsStore.openTabs.find((tab) => sameNotePath(tab.relPath, relPath));
        if (expectedContent !== undefined && tab && editorText(tab.content) !== editorText(expectedContent)) {
          throw new Error(m.extract_undo_note_changed({ path: relPath }));
        }
        return deleteEntry(relPath, generation, expectedContent);
      });
      if (!this.isVaultCurrent(generation)) return false;
      this.vaultSnapshot = snapshot;
      this.deletedVersion++;
      invalidateImagePreviews();
      this.bumpIndexVersion();
      const tab = tabsStore.openTabs.find((tab) => sameNotePath(tab.relPath, relPath));
      const typedDuringDelete = expectedContent !== undefined && tab && editorText(tab.content) !== editorText(expectedContent);
      if (typedDuringDelete) {
        // The trash holds the unchanged disk copy. Preserve and save typing made during IPC.
        tabsStore.openTabs = tabsStore.openTabs.map((tab) => sameNotePath(tab.relPath, relPath)
          ? { ...tab, diskCopyMissing: true, dirty: true, locallyEdited: true }
          : tab);
        tabsStore.scheduleAutosave(relPath);
      } else {
        tabsStore.removeTabsUnderPath(relPath);
      }
      await this.refreshPins();
      if (!this.isVaultCurrent(generation)) return false;
      if (typedDuringDelete) {
        clipboardStore.setStatus(m.extract_undo_note_changed({ path: relPath }));
        return false;
      }
      return true;
    } catch (err) {
      clipboardStore.setStatus(
        m.status_delete_failed({ error: err instanceof Error ? err.message : String(err) })
      );
      return false;
    }
  }

  async deleteEntryInVault(relPath: string) {
    const generation = this.vaultGeneration;
    if (!(await tabsStore.flushAllAutosaves())) return;
    if (!this.isVaultCurrent(generation)) return;
    if (await this.trashEntry(relPath, undefined, generation)) {
      clipboardStore.setStatus(m.status_moved_to_trash({ path: relPath, trash: trashName() }));
    }
  }

  /** Re-reads the pins for the open vault. Pins live in app data, not in the vault. */
  async refreshPins() {
    if (!this.vaultSnapshot) {
      this.pinnedPaths = [];
      return;
    }
    const root = this.vaultSnapshot.rootPath;
    try {
      const pins = await listPinnedNotes();
      // A vault switch while the call was in flight must not show the old vault's pins.
      if (this.vaultSnapshot?.rootPath === root) this.pinnedPaths = pins;
    } catch {
      this.pinnedPaths = [];
    }
  }

  async togglePin(relPath: string) {
    const root = this.vaultSnapshot?.rootPath;
    if (!root) return;
    const pinned = !this.isPinned(relPath);
    try {
      const pins = await setNotePinned(relPath, pinned);
      if (this.vaultSnapshot?.rootPath === root) this.pinnedPaths = pins;
    } catch (err) {
      clipboardStore.setStatus(
        m.status_pin_failed({ error: err instanceof Error ? err.message : String(err) })
      );
    }
  }

  isPinned(relPath: string): boolean {
    return this.pinnedPaths.some((pin) => pinPathKey(pin) === pinPathKey(relPath));
  }

  /** Restores a note or folder from the OS trash and opens it if it is a note. */
  async restoreDeletedEntry(id: string): Promise<boolean> {
    try {
      const [relPath, snap] = await restoreDeletedEntry(id);
      this.deletedVersion++;
      invalidateImagePreviews();
      this.vaultSnapshot = snap;
      this.bumpIndexVersion();
      await this.refreshPins();
      if (relPath.toLowerCase().endsWith('.md')) {
        await tabsStore.openNoteInTab(relPath);
      }
      clipboardStore.setStatus(m.status_restored({ path: relPath }));
      return true;
    } catch (err) {
      clipboardStore.setStatus(err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  /**
   * Opens today's note in the daily folder, creating it from the template when missing.
   * The template is any vault note; `{{date}}`, `{{time}}` and `{{title}}` are filled in.
   */
  async openDailyNote(now = new Date()) {
    if (!this.vaultSnapshot) {
      clipboardStore.setStatus(m.status_daily_no_vault());
      return;
    }
    const title = formatIsoDate(now);
    const folder = settingsStore.dailyFolder;
    const relPath = folder ? `${folder}/${title}.md` : `${title}.md`;

    const existing = this.allFiles.find(
      (f) => sameNotePath(f.relPath, relPath)
    );
    if (existing) {
      await tabsStore.openNoteInTab(existing.relPath);
      return;
    }

    let template = DEFAULT_DAILY_TEMPLATE;
    const templatePath = settingsStore.dailyTemplatePath;
    if (templatePath) {
      try {
        template = (await readNote(templatePath)).content;
      } catch {
        // No template note: use the built-in one.
      }
    }
    try {
      const [snap, doc] = await createNote(relPath, fillDailyTemplate(template, now), this.vaultGeneration);
      this.vaultSnapshot = snap;
      this.bumpIndexVersion();
      tabsStore.addOrActivateCreatedDoc(doc.relPath, doc.title, doc.content);
      clipboardStore.setStatus(m.status_created({ path: doc.relPath }));
    } catch (err) {
      clipboardStore.setStatus(
        m.status_daily_failed({ error: err instanceof Error ? err.message : String(err) })
      );
    }
  }

  async handleExternalFsEvent(
    changedPaths: string[],
    onReplaceEditor?: (relPath: string, newContent: string) => void
  ) {
    if (!this.vaultSnapshot) return;
    const generation = tabsStore.activeVaultGeneration;
    invalidateImagePreviews();
    try {
      const snap = await getVaultSnapshot();
      if (generation !== tabsStore.activeVaultGeneration) return;
      if (snap) this.vaultSnapshot = snap;
    } catch {
      // ignore
    }
    if (generation !== tabsStore.activeVaultGeneration) return;
    this.bumpIndexVersion();
    await tabsStore.handleExternalPathsChanged(changedPaths, onReplaceEditor);
  }
  async rebuildIndex(): Promise<number | null> {
    if (!this.vaultSnapshot) return null;
    try {
      const count = await rebuildVaultIndex();
      const snap = await getVaultSnapshot();
      if (snap) this.vaultSnapshot = snap;
      this.bumpIndexVersion();
      clipboardStore.setStatus(m.status_rebuilt({ count }));
      return count;
    } catch (err) {
      clipboardStore.setStatus(
        m.status_rebuild_failed({ error: err instanceof Error ? err.message : String(err) })
      );
      return null;
    }
  }
}

export const vaultStore = new VaultStore();

