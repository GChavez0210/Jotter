import { invoke } from '@tauri-apps/api/core';
import type { UpdateInfo, UpdateProgress } from './types';
import { emitTo, listen, type UnlistenFn } from '@tauri-apps/api/event';
import {
  CAPTURE_REQUEST_EVENT,
  CAPTURE_RESULT_EVENT,
  type CaptureRequest,
  type CaptureResult,
} from './quickCapture';
import type {
  AiAccessOverview,
  AiFolderSetup,
  AiFolderStatus,
  AiConfig,
  AiProvider,
  AiRequest,
  AiResult,
  AiStatus,
  AskAnswer,
  AskIndexReport,
  AskIndexStatus,
  BacklinkEntry,
  VaultHealthReport,
  LinkUpdatePlan,
  TextEdit,
  AppliedEdits,
  BackupConfig,
  BackupStatus,
  CaldavReport,
  CalendarDateField,
  CalendarDaySummary,
  CalendarNoteEntry,
  ClipboardPayload,
  CopyRequest,
  CssSnippet,
  DeletedEntry,
  NoteCard,
  NoteDocument,
  NoteVersion,
  RecentVault,
  RenameEntryResult,
  SearchHit,
  SpellDictionary,
  TagSummary,
  TaskEntry,
  VaultFsEvent,
  VaultSnapshot,
} from './types';

/** Native save-dialog title and file-type filter name, in the UI language. */
export interface DialogLabels {
  title: string;
  filter: string;
}

export async function copyToClipboard(req: CopyRequest): Promise<ClipboardPayload> {
  return invoke<ClipboardPayload>('copy_to_clipboard', { req });
}

export async function previewClipboardPayload(req: CopyRequest): Promise<ClipboardPayload> {
  return invoke<ClipboardPayload>('preview_clipboard_payload', { req });
}

export async function pastePlainFromClipboard(): Promise<string> {
  return invoke<string>('paste_plain_from_clipboard');
}

export async function pickVaultFolder(title: string, purpose: 'open' | 'create'): Promise<string | null> {
  return invoke<string | null>('pick_vault_folder', { title, purpose });
}

export async function openVault(path: string): Promise<VaultSnapshot> {
  return invoke<VaultSnapshot>('open_vault', { path });
}

export async function createNewVault(
  parentPath: string,
  vaultName: string
): Promise<VaultSnapshot> {
  return invoke<VaultSnapshot>('create_new_vault', { parentPath, vaultName });
}

export async function getVaultSnapshot(): Promise<VaultSnapshot | null> {
  return invoke<VaultSnapshot | null>('get_vault_snapshot');
}

export async function closeVault(): Promise<void> {
  return invoke<void>('close_vault');
}

export async function getRecentVaults(): Promise<RecentVault[]> {
  return invoke<RecentVault[]>('get_recent_vaults');
}

export async function removeRecentVaultEntry(path: string): Promise<RecentVault[]> {
  return invoke<RecentVault[]>('remove_recent_vault_entry', { path });
}

export async function readNote(relPath: string): Promise<NoteDocument> {
  return invoke<NoteDocument>('read_note', { relPath });
}

export async function createNote(
  relPath: string,
  initialContent?: string,
  vaultGeneration?: number
): Promise<[VaultSnapshot, NoteDocument]> {
  return invoke<[VaultSnapshot, NoteDocument]>('create_note', {
    relPath,
    initialContent: initialContent ?? null,
    vaultGeneration,
  });
}

export interface OpenedMarkdown {
  path: string;
  name: string;
  content: string;
  vaultRoot: string | null;
  relPath: string | null;
}

export const pickMarkdownFiles = (title: string): Promise<OpenedMarkdown[]> => invoke('pick_markdown_files', { title });
export const takeOpenedMarkdownFiles = (): Promise<OpenedMarkdown[]> => invoke('take_opened_markdown_files');
export const saveStandaloneMarkdown = (path: string, content: string, expectedContent: string | null): Promise<void> =>
  invoke('save_standalone_markdown', { path, content, expected: { content: expectedContent } });
export const listenMarkdownOpenRequested = (handler: () => void): Promise<UnlistenFn> => listen('markdown-open-requested', handler);

export async function importMarkdownNote(fileName: string, content: string, vaultGeneration: number): Promise<[VaultSnapshot, NoteDocument]> {
  return invoke('import_markdown_note', { fileName, content, vaultGeneration });
}

export async function saveNote(
  relPath: string,
  content: string,
  vaultGeneration: number | undefined,
  expectedContent: string | null
): Promise<NoteDocument | null> {
  return invoke<NoteDocument | null>('save_note', {
    relPath, content, vaultGeneration, expected: { content: expectedContent },
  });
}

export async function createFolder(relPath: string, vaultGeneration?: number): Promise<VaultSnapshot> {
  return invoke<VaultSnapshot>('create_folder', { relPath, vaultGeneration });
}

export async function renameEntry(
  oldRelPath: string,
  newRelPath: string
): Promise<RenameEntryResult> {
  return invoke<RenameEntryResult>('rename_entry', { oldRelPath, newRelPath });
}

export async function deleteEntry(relPath: string, vaultGeneration?: number, expectedContent?: string): Promise<VaultSnapshot> {
  return invoke<VaultSnapshot>('delete_entry', { relPath, vaultGeneration, expectedContent });
}

export async function queryCalendarDays(
  yearMonth: string,
  field: CalendarDateField
): Promise<CalendarDaySummary[]> {
  return invoke<CalendarDaySummary[]>('query_calendar_days', { yearMonth, field });
}

export async function queryCalendarDateNotes(
  date: string,
  field: CalendarDateField
): Promise<CalendarNoteEntry[]> {
  return invoke<CalendarNoteEntry[]>('query_calendar_date_notes', { date, field });
}

export async function planLinkUpdates(
  oldRelPath: string,
  newRelPath: string
): Promise<LinkUpdatePlan> {
  return invoke<LinkUpdatePlan>('plan_link_updates', { oldRelPath, newRelPath });
}

/** The text edits that renaming or merging a tag makes in every note that uses it. */
export async function planTagRenames(fromTag: string, toTag: string): Promise<LinkUpdatePlan> {
  return invoke<LinkUpdatePlan>('plan_tag_renames', { fromTag, toTag });
}

export async function applyLinkEdits(relPath: string, edits: TextEdit[], plannedContent: string | null, vaultGeneration?: number): Promise<AppliedEdits> {
  return invoke<AppliedEdits>('apply_link_edits', { relPath, edits, plannedContent, vaultGeneration });
}

/** A rename-with-links the CLI left unfinished, reported once and cleared. */
export const takePendingAgentRename = (): Promise<{ from: string; to: string } | null> =>
  invoke('take_pending_agent_rename');

/** Scans the vault. Notes in `templatesFolder` count only for attachment use. */
export async function getVaultHealth(templatesFolder: string): Promise<VaultHealthReport> {
  return invoke<VaultHealthReport>('get_vault_health', { templatesFolder });
}

export async function getBacklinks(relPath: string): Promise<BacklinkEntry[]> {
  return invoke<BacklinkEntry[]>('get_backlinks', { relPath });
}

export async function getAllTags(): Promise<TagSummary[]> {
  return invoke<TagSummary[]>('get_all_tags');
}

export async function getNotesByTag(tag: string): Promise<CalendarNoteEntry[]> {
  return invoke<CalendarNoteEntry[]>('get_notes_by_tag', { tag });
}

export async function searchVault(
  query: string,
  limit = 40
): Promise<SearchHit[]> {
  return invoke<SearchHit[]>('search_vault', { query, limit });
}

export async function rebuildVaultIndex(): Promise<number> {
  return invoke<number>('rebuild_vault_index');
}

/**
 * Saves an image from the paste event into the vault's attachments folder. Without bytes, Rust
 * reads the image from the system clipboard. The bytes travel as the raw request body, not as a
 * JSON array of numbers.
 */
export async function savePastedImage(
  imageBytes?: Uint8Array | null
): Promise<[string, string]> {
  return invoke<[string, string]>('save_pasted_image', imageBytes ?? new Uint8Array(0));
}

export async function readVaultImageDataUrl(target: string): Promise<string> {
  return invoke<string>('read_vault_image_data_url', { target });
}

/** Asks where to save, then writes `html`. Resolves to `null` when the user cancels. */
export async function exportActiveNoteHtml(
  title: string,
  html: string,
  labels?: DialogLabels
): Promise<string | null> {
  return invoke<string | null>('export_active_note_html', { title, html, labels: labels ?? null });
}

export async function listDeletedEntries(): Promise<DeletedEntry[]> {
  return invoke<DeletedEntry[]>('list_deleted_entries');
}

export async function restoreDeletedEntry(id: string): Promise<[string, VaultSnapshot]> {
  return invoke<[string, VaultSnapshot]>('restore_deleted_entry', { id });
}

export async function listPinnedNotes(): Promise<string[]> {
  return invoke<string[]>('list_pinned_notes');
}

/** Returns the whole pinned list, in the order the sidebar shows it. */
export async function setNotePinned(relPath: string, pinned: boolean): Promise<string[]> {
  return invoke<string[]>('set_note_pinned', { relPath, pinned });
}

/** Stored versions of a note, newest first. */
export async function listNoteVersions(relPath: string): Promise<NoteVersion[]> {
  return invoke<NoteVersion[]>('list_note_versions', { relPath });
}

export async function readNoteVersion(relPath: string, id: string): Promise<string> {
  return invoke<string>('read_note_version', { relPath, id });
}

/** Writes a version back to the note, keeping the text it replaces as a new version. */
export async function restoreNoteVersion(relPath: string, id: string): Promise<NoteDocument> {
  return invoke<NoteDocument>('restore_note_version', { relPath, id });
}

/** Turns snapshots on or off in the backend, which takes them as notes are saved. */
export async function configureVersionHistory(enabled: boolean): Promise<void> {
  return invoke<void>('configure_version_history', { enabled });
}

export async function listCssSnippets(): Promise<CssSnippet[]> {
  return invoke<CssSnippet[]>('list_css_snippets');
}

export async function openSnippetsFolder(): Promise<void> {
  return invoke<void>('open_snippets_folder');
}

export async function listSpellDictionaries(): Promise<SpellDictionary[]> {
  return invoke<SpellDictionary[]>('list_spell_dictionaries');
}

export async function spellCheckWords(languages: string[], words: string[]): Promise<string[]> {
  return invoke<string[]>('spell_check_words', { languages, words });
}

export async function spellSuggest(languages: string[], word: string): Promise<string[]> {
  return invoke<string[]>('spell_suggest', { languages, word });
}

export async function spellAddWord(word: string): Promise<void> {
  return invoke<void>('spell_add_word', { word });
}

export async function openDictionariesFolder(): Promise<void> {
  return invoke<void>('open_dictionaries_folder');
}

export async function configureSummon(enabled: boolean, shortcut: string): Promise<void> {
  return invoke<void>('configure_summon', { enabled, shortcut });
}

export async function configureQuickCapture(enabled: boolean, shortcut: string): Promise<void> {
  return invoke<void>('configure_quick_capture', { enabled, shortcut });
}

/** Appends text to the inbox note and returns the note's path. */
export async function quickCaptureAppend(
  relPath: string,
  text: string,
  compact = false
): Promise<string> {
  return invoke<string>('quick_capture_append', { relPath, text, compact });
}

export async function hideCaptureWindow(): Promise<void> {
  return invoke<void>('hide_capture_window');
}

export async function listenQuickCaptureOpen(handler: () => void): Promise<UnlistenFn> {
  return listen<null>('quick-capture-open', () => handler());
}

const CAPTURE_PROFILE_EVENT = 'capture-profile-selected';

/** The main window owns settings writes; secondary windows only send the changed key. */
export async function selectCaptureProfile(id: string): Promise<void> {
  await emitTo('main', CAPTURE_PROFILE_EVENT, id);
}

export async function listenCaptureProfileSelections(handler: (id: string) => void): Promise<UnlistenFn> {
  return listen<string>(CAPTURE_PROFILE_EVENT, ({ payload }) => handler(payload));
}

/** The main window takes capture entries from the capture window and answers each one. */
export async function listenCaptureRequests(
  handler: (request: CaptureRequest) => Promise<string>
): Promise<UnlistenFn> {
  return listen<CaptureRequest>(CAPTURE_REQUEST_EVENT, async ({ payload }) => {
    let result: CaptureResult;
    try {
      result = { id: payload.id, path: await handler(payload) };
    } catch (err) {
      result = { id: payload.id, error: err instanceof Error ? err.message : String(err) };
    }
    await emitTo('capture', CAPTURE_RESULT_EVENT, result);
  });
}

/** The error text `requestCapture` rejects with when the main window does not answer. */
export const CAPTURE_TIMEOUT_ERROR = 'capture-timeout';

/** How long the capture window waits for the main window before it gives up. */
const CAPTURE_TIMEOUT_MS = 10_000;

/** Sends an entry to the main window and resolves with the note's path once it is saved. */
export async function requestCapture(note: string, text: string, profile?: string): Promise<string> {
  const id = crypto.randomUUID();
  let unlisten: UnlistenFn | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<string>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(CAPTURE_TIMEOUT_ERROR)), CAPTURE_TIMEOUT_MS);
      void listen<CaptureResult>(CAPTURE_RESULT_EVENT, ({ payload }) => {
        if (payload.id !== id) return;
        if ('path' in payload) resolve(payload.path);
        else reject(new Error(payload.error));
      })
        .then((fn) => {
          unlisten = fn;
          return emitTo('main', CAPTURE_REQUEST_EVENT, { id, note, text, profile } satisfies CaptureRequest);
        })
        .catch(reject);
    });
  } finally {
    clearTimeout(timer);
    unlisten?.();
  }
}

export async function configureWindowBehavior(
  trayResident: boolean,
  hideOnClose: boolean
): Promise<void> {
  return invoke<void>('configure_window_behavior', { trayResident, hideOnClose });
}

export async function quitApp(quit = true): Promise<void> {
  return invoke<void>('quit_app', { quit });
}

export async function keepAppOpen(): Promise<void> {
  return invoke<void>('keep_app_open');
}

export async function setTrayLabels(show: string, quit: string): Promise<void> {
  return invoke<void>('set_tray_labels', { show, quit });
}

export async function listenQuitRequested(handler: (quit: boolean) => void): Promise<UnlistenFn> {
  return listen<boolean>('quit-requested', (event) => handler(event.payload));
}

export async function renderNoteHtmlPreview(
  title: string,
  markdown: string,
  darkMode: boolean
): Promise<string> {
  return invoke<string>('render_note_html_preview', {
    title,
    markdown,
    darkMode,
  });
}

export async function listenVaultFsEvents(
  handler: (payload: VaultFsEvent) => void
): Promise<UnlistenFn> {
  return listen<VaultFsEvent>('vault-fs-event', (event) => {
    handler(event.payload);
  });
}



export async function queryDueTasks(): Promise<TaskEntry[]> {
  return invoke<TaskEntry[]>('query_due_tasks');
}

export async function getNoteCards(): Promise<NoteCard[]> {
  return invoke<NoteCard[]>('get_note_cards');
}

export async function pickTaskCalendarPath(
  defaultName: string,
  labels?: DialogLabels
): Promise<string | null> {
  return invoke<string | null>('pick_task_calendar_path', { defaultName, labels: labels ?? null });
}

/** Rewrites the task calendar file. Resolves to whether the file changed. */
export async function forgetExportDestination(kind: 'calendar' | 'backup'): Promise<void> {
  return invoke<void>('forget_export_destination', { kind });
}

export async function writeTaskCalendar(targetPath: string): Promise<boolean> {
  return invoke<boolean>('write_task_calendar', { targetPath });
}

/** Sets the open vault's backup schedule, or turns scheduled backups off with `null`. */
export async function configureBackups(config: BackupConfig | null): Promise<void> {
  return invoke<void>('configure_backups', { config });
}

export async function getBackupStatus(): Promise<BackupStatus> {
  return invoke<BackupStatus>('get_backup_status');
}

/** Backs up the open vault now. Resolves to the path of the new zip. */
export async function runBackupNow(): Promise<string> {
  return invoke<string>('run_backup_now');
}

export async function pickBackupFolder(title?: string): Promise<string | null> {
  return invoke<string | null>('pick_backup_folder', { title: title ?? null });
}

/** Saves the CalDAV password in the system credential store. It never comes back. */
export async function caldavSetPassword(password: string): Promise<void> {
  return invoke<void>('caldav_set_password', { password });
}

export async function caldavHasPassword(): Promise<boolean> {
  return invoke<boolean>('caldav_has_password');
}

/** Removes the password and the record of pushed events. Events on the server stay. */
export async function caldavForget(): Promise<void> {
  return invoke<void>('caldav_forget');
}

export async function caldavSync(calendarUrl: string, username: string): Promise<CaldavReport> {
  return invoke<CaldavReport>('caldav_sync', { calendarUrl, username });
}

export async function aiGetStatus(): Promise<AiStatus> {
  return invoke<AiStatus>('ai_get_status');
}

export async function aiSaveConfig(config: AiConfig): Promise<AiStatus> {
  return invoke<AiStatus>('ai_save_config', { config });
}

/** Sends the key to Rust, which stores it in the OS credential store. The key never comes back. */
export async function aiSaveKey(provider: AiProvider, key: string): Promise<AiStatus> {
  return invoke<AiStatus>('ai_save_key', { provider, key });
}

export async function aiDeleteKey(provider: AiProvider): Promise<AiStatus> {
  return invoke<AiStatus>('ai_delete_key', { provider });
}

export async function aiAccessOverview(): Promise<AiAccessOverview> {
  return invoke<AiAccessOverview>('ai_access_overview');
}

/** Shares or unshares a note or folder with AI. An empty path means the whole vault. */
export async function aiAccessSet(relPath: string, shared: boolean): Promise<AiAccessOverview> {
  return invoke<AiAccessOverview>('ai_access_set', { relPath, shared });
}

export async function aiFolderStatus(): Promise<AiFolderStatus> {
  return invoke<AiFolderStatus>('ai_folder_status');
}

/** Creates the AI folder and its notes, and moves `_context` into it. Overwrites nothing. */
export async function aiFolderSetUp(): Promise<AiFolderSetup> {
  return invoke<AiFolderSetup>('ai_folder_set_up');
}

export async function aiFolderEditInstructions(allowed: boolean): Promise<AiFolderStatus> {
  return invoke<AiFolderStatus>('ai_folder_edit_instructions', { allowed });
}

/** How many notes an index run would send to the embedding provider. Sends nothing. */
export async function askIndexStatus(): Promise<AskIndexStatus> {
  return invoke<AskIndexStatus>('ask_index_status');
}

/** Embeds new and changed notes. Sends their text to the embedding provider. */
export async function askIndexVault(): Promise<AskIndexReport> {
  return invoke<AskIndexReport>('ask_index_vault');
}

export async function askVault(question: string, sessionId: string): Promise<AskAnswer> {
  return invoke<AskAnswer>('ask_vault', { question, sessionId });
}

export async function askDeleteIndex(): Promise<void> {
  return invoke<void>('ask_delete_index');
}

export async function aiRun(request: AiRequest): Promise<AiResult> {
  return invoke<AiResult>('ai_run', { request });
}

/** Resolves to whether a request with that ID was still running. */
export async function aiCancel(operationId: string): Promise<boolean> {
  return invoke<boolean>('ai_cancel', { operationId });
}

/** The installed `jotter` CLI's absolute path, or `null` when this copy of Jotter has none. */
export async function getCliPath(): Promise<string | null> {
  return invoke<string | null>('get_cli_path');
}

/** Asks the release feed for a newer version, or `null` when this one is current. */
export async function checkForUpdate(): Promise<UpdateInfo | null> {
  return invoke<UpdateInfo | null>('check_for_update');
}

/** Downloads and installs the update the last check found, then restarts Jotter. */
export async function installUpdate(expectedVersion: string): Promise<void> {
  return invoke<void>('install_update', { expectedVersion });
}

export async function listenUpdateProgress(handler: (progress: UpdateProgress) => void): Promise<UnlistenFn> {
  return listen<UpdateProgress>('update-progress', (event) => handler(event.payload));
}

/** The saved app settings as JSON text, or `null` before the first save. */
export async function loadAppSettings(): Promise<string | null> {
  return invoke<string | null>('load_app_settings');
}

export async function saveAppSettings(json: string): Promise<void> {
  return invoke<void>('save_app_settings', { json });
}

/** Asks where to save the export. Resolves to the saved path, or `null` when the user cancels. */
export async function exportSettingsFile(json: string, labels?: DialogLabels): Promise<string | null> {
  return invoke<string | null>('export_settings_file', { json, labels: labels ?? null });
}

/** Asks for a settings file. Resolves to its text, or `null` when the user cancels. */
export async function importSettingsFile(labels?: DialogLabels): Promise<string | null> {
  return invoke<string | null>('import_settings_file', { labels: labels ?? null });
}

/** Turns task reminders on or off in the background loop. */
export async function configureTaskReminders(enabled: boolean): Promise<void> {
  return invoke<void>('configure_task_reminders', { enabled });
}
