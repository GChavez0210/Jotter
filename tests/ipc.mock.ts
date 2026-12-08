export const control = {
  read: async (path: string) => ({relPath:path,title:path,content:'disk'}),
  save: async (path: string, content: string, _vaultGeneration?: number, _expectedContent?: string | null): Promise<import('../src/lib/types').NoteDocument | null> => ({relPath:path,title:path,content}),
  openCalls: 0,
  closeCalls: 0,
  noteCardCalls: 0,
  rename: async (_oldPath: string, _newPath: string): Promise<import('../src/lib/types').RenameEntryResult> => { throw Error('rename not configured'); },
};
export const getNoteCards = async () => {control.noteCardCalls++; return [];};
export const calendarControl = {pick: async (_name: string): Promise<string | null> => null, writes: [] as string[]};
export const pickTaskCalendarPath = (name: string) => calendarControl.pick(name);
export const forgetExportDestination = async (_kind: string) => {};
export const writeTaskCalendar = async (path: string) => {calendarControl.writes.push(path); return true;};
export const configureBackups = async (_config: unknown) => {};
export const backupControl = {
  pick: async (_title?: string): Promise<string | null> => null,
  status: async (): Promise<import('../src/lib/types').BackupStatus> => ({ lastBackupMs: null, lastError: null }),
};
export const getBackupStatus = () => backupControl.status();
export const runBackupNow = async () => '';
export const pickBackupFolder = (title?: string) => backupControl.pick(title);
export const caldavSetPassword = async (_password: string) => {};
export const caldavHasPassword = async () => false;
export const caldavForget = async () => {};
export const caldavSync = async (_url: string, _username: string) => ({createdOrUpdated: 0, deleted: 0, failed: 0, firstError: null});
export const saveNote = (path: string, content: string, vaultGeneration?: number, expectedContent?: string | null) =>
  control.save(path, content, vaultGeneration, expectedContent);
export const readNote = (path: string) => control.read(path);
export const openVault = async () => {control.openCalls++; return {generation: 2, rootPath:'B',name:'B',tree:[],noteCount:0};};
export const closeVault = async () => {control.closeCalls++;};
export const standaloneControl = {
  picked: [] as import('../src/lib/ipc').OpenedMarkdown[],
  pending: [] as import('../src/lib/ipc').OpenedMarkdown[],
  saves: [] as { path: string; content: string; expected: string | null }[],
};
export const pickMarkdownFiles = async () => standaloneControl.picked;
export const takeOpenedMarkdownFiles = async () => standaloneControl.pending.splice(0);
export const listenMarkdownOpenRequested = async (_handler: () => void) => () => {};
export const saveStandaloneMarkdown = async (path: string, content: string, expected: string | null) => { standaloneControl.saves.push({ path, content, expected }); };
export const importControl = {
  calls: [] as { name: string; content: string; generation: number }[],
  run: async (name: string, content: string, generation: number) => {
    const [snapshot, doc] = await createControl.create(name, content);
    return [{ ...snapshot, rootPath: '/vault', generation }, doc] as [import('../src/lib/types').VaultSnapshot, import('../src/lib/types').NoteDocument];
  },
};
export const importMarkdownNote = (name: string, content: string, generation: number) => {
  importControl.calls.push({ name, content, generation });
  return importControl.run(name, content, generation);
};
export const createFolder = async (_relPath?: string, _vaultGeneration?: number) => {};
export const createNewVault = openVault;
export const createControl = {
  calls: [] as string[],
  create: async (path: string, content?: string): Promise<[import('../src/lib/types').VaultSnapshot, import('../src/lib/types').NoteDocument]> => [
    {
      rootPath: 'V',
      name: 'V',
      tree: [{ name: path.split('/').pop() ?? path, relPath: path, kind: 'file', modifiedMs: 0, createdMs: 0, children: [] }],
      noteCount: 1,
    },
    { relPath: path, title: path, content: content ?? '' },
  ],
};
export const captureControl = {
  create: (path: string, content?: string) => createControl.create(path, content),
  snapshot: async (): Promise<import('../src/lib/types').VaultSnapshot | null> => null,
  selected: [] as string[],
  compact: [] as boolean[],
  append: async (path: string, _text: string, _compact: boolean): Promise<string> => path,
};
export const createNote = (path: string, content?: string, _vaultGeneration?: number) => {
  createControl.calls.push(path);
  return captureControl.create(path, content);
};
export const deleteControl = {
  calls: [] as string[],
  run: async (_relPath: string, _vaultGeneration?: number, _expectedContent?: string): Promise<import('../src/lib/types').VaultSnapshot> => ({
    rootPath: 'V', name: 'V', tree: [], noteCount: 0,
  }),
};
export const deleteEntry = async (relPath: string, vaultGeneration?: number, expectedContent?: string) => {
  deleteControl.calls.push(relPath);
  return deleteControl.run(relPath, vaultGeneration, expectedContent);
};
export const getRecentVaults = async () => [];
export const getVaultSnapshot = () => captureControl.snapshot();
export const rebuildVaultIndex = async () => 0;
export const restoreDeletedEntry = async () => {};
export const removeRecentVaultEntry = async () => [];
export const renameEntry = (oldPath: string, newPath: string) => control.rename(oldPath, newPath);
export const linkControl = {
  plan: async (_oldPath: string, _newPath: string): Promise<import('../src/lib/types').LinkUpdatePlan> => ({ notes: [], linkCount: 0 }),
  apply: async (_path: string, _edits: import('../src/lib/types').TextEdit[], _plannedContent?: string | null, _vaultGeneration?: number): Promise<import('../src/lib/types').AppliedEdits> => ({ applied: 0, skipped: 0, reverse: [], updated: null }),
};
export const planLinkUpdates = (oldPath: string, newPath: string) => linkControl.plan(oldPath, newPath);
export const tagControl = {
  plan: async (_from: string, _to: string): Promise<import('../src/lib/types').LinkUpdatePlan> => ({
    notes: [], linkCount: 0,
  }),
};
export const planTagRenames = (from: string, to: string) => tagControl.plan(from, to);
export const applyLinkEdits = (path: string, edits: import('../src/lib/types').TextEdit[], plannedContent?: string | null, vaultGeneration?: number) => linkControl.apply(path, edits, plannedContent, vaultGeneration);
export const agentRenameControl = { pending: null as { from: string; to: string } | null };
export const takePendingAgentRename = async () => {
  const pending = agentRenameControl.pending;
  agentRenameControl.pending = null;
  return pending;
};
export const quickCaptureAppend = async (relPath: string, text: string, compact = false) => {
  captureControl.compact.push(compact);
  return captureControl.append(relPath, text, compact);
};
export const selectCaptureProfile = async (id: string) => { captureControl.selected.push(id); };
export const listenCaptureProfileSelections = async (_handler: (id: string) => void) => () => {};
export const listenQuickCaptureOpen = async (_handler: () => void) => () => {};
export const hideCaptureWindow = async () => {};
export const requestCapture = async () => '';
export const CAPTURE_TIMEOUT_ERROR = 'capture-timeout';

export const pinControl = { pinned: [] as string[] };
export const listPinnedNotes = async () => pinControl.pinned;
export const setNotePinned = async (relPath: string, pinned: boolean) => {
  pinControl.pinned = pinControl.pinned.filter((p) => p !== relPath);
  if (pinned) pinControl.pinned.push(relPath);
  return pinControl.pinned;
};

export const systemControl = {
  configure: async (_enabled: boolean, _shortcut: string): Promise<void> => {},
  configureWindow: async (_trayResident: boolean, _hideOnClose: boolean): Promise<void> => {},
};
export const configureSummon = (enabled: boolean, shortcut: string) => systemControl.configure(enabled, shortcut);
export const configureQuickCapture = async (_enabled: boolean, _shortcut: string): Promise<void> => {};
export const configureWindowBehavior = (trayResident: boolean, hideOnClose: boolean) =>
  systemControl.configureWindow(trayResident, hideOnClose);
export const listCssSnippets = async () => [];

// The editor component reaches for these; the UI harness mounts it with the backend absent.
export const copyToClipboard = async (req: import('../src/lib/types').CopyRequest) => ({
  plain: req.text, html: req.text, mode: req.mode,
  lineCount: req.text.split(String.fromCharCode(10)).length, charCount: req.text.length,
});
export const previewClipboardPayload = copyToClipboard;
export const pastePlainFromClipboard = async () => '';
export const savePastedImage = async (): Promise<[string, string]> => ['pasted.png', 'attachments/pasted.png'];
export const listSpellDictionaries = async () => [];
export const spellCheckWords = async () => [] as string[];
export const spellSuggest = async () => [] as string[];
export const spellAddWord = async () => {};
export const openSnippetsFolder = async () => {};

import type { AiAccessOverview, AiFolderSetup, AiFolderStatus, AiConfig, AiRequest, AiResult, AiStatus, AskAnswer, AskIndexReport, AskIndexStatus } from '../src/lib/types';
export const askControl = {
  status: async (): Promise<AskIndexStatus> => ({ notesToEmbed: 0, notesToRemove: 0, notesTotal: 2 }),
  index: async (): Promise<AskIndexReport> => ({ embeddedNotes: 0, removedNotes: 0, passages: 0 }),
  ask: async (_question: string): Promise<AskAnswer> => ({ answer: 'An answer', sources: [] }),
  deleteIndex: async (): Promise<void> => {},
};
export const accessControl = {
  overview: {
    vaultShared: false,
    folders: [{ path: 'Work', shared: false }],
    notes: [
      { path: 'Work/Plan.md', shared: false, blocked: false },
      { path: 'Diary.md', shared: false, blocked: true },
    ],
  } as AiAccessOverview,
  sets: [] as [string, boolean][],
};
export const aiAccessOverview = async () => accessControl.overview;
export const aiAccessSet = async (path: string, shared: boolean) => {
  accessControl.sets.push([path, shared]);
  const includes = (candidate: string) => !path || candidate === path || candidate.startsWith(`${path}/`);
  accessControl.overview = {
    vaultShared: path ? accessControl.overview.vaultShared : shared,
    folders: accessControl.overview.folders.map(folder => includes(folder.path) ? {...folder, shared} : folder),
    notes: accessControl.overview.notes.map(note => includes(note.path) && !note.blocked ? {...note, shared} : note),
  };
  return accessControl.overview;
};
export const folderControl = {
  status: { setUp: false, editInstructions: false, existingNotes: 2, legacyNotes: 1 } as AiFolderStatus,
  setUps: 0,
};
export const aiFolderStatus = async () => ({ ...folderControl.status });
export const aiFolderSetUp = async (): Promise<AiFolderSetup> => {
  folderControl.setUps++;
  folderControl.status = { ...folderControl.status, setUp: true, legacyNotes: 0 };
  return { created: ['AI/AGENTS.md'], moved: [{ from: '_context/Context.md', to: 'AI/Context.md' }], kept: [] };
};
export const aiFolderEditInstructions = async (editInstructions: boolean) => {
  folderControl.status = { ...folderControl.status, editInstructions };
  return { ...folderControl.status };
};
export const askIndexStatus = () => askControl.status();
export const askIndexVault = () => askControl.index();
export const askVault = (question: string) => askControl.ask(question);
export const askDeleteIndex = () => askControl.deleteIndex();
export const aiControl = {
  getStatus: async (): Promise<AiStatus> => {throw Error('no AI in tests');},
  run: async (req: AiRequest): Promise<AiResult> => ({
    operationId: req.operationId, text: req.text, provider: 'ollama', model: 'm',
    usage: {inputTokens: null, outputTokens: null},
  }),
  cancels: [] as string[],
  saveConfig: async (_config: AiConfig): Promise<AiStatus> => {throw Error('no AI in tests');},
};
export const aiRun = (req: AiRequest) => aiControl.run(req);
export const aiCancel = async (id: string) => {aiControl.cancels.push(id); return true;};
export const aiGetStatus = () => aiControl.getStatus();
export const aiSaveConfig = (config: AiConfig) => aiControl.saveConfig(config);
export const aiSaveKey = aiGetStatus;
export const aiDeleteKey = aiGetStatus;
export async function readVaultImageDataUrl(_target: string): Promise<string> {
  throw new Error('Image loading is unavailable in store tests.');
}
export const settingsControl = {stored: null as string | null, saves: [] as string[], saveError: null as Error | null};
export const loadAppSettings = async () => settingsControl.stored;
export const saveAppSettings = async (json: string) => {
  if (settingsControl.saveError) throw settingsControl.saveError;
  settingsControl.stored = json; settingsControl.saves.push(json);
};
export const exportSettingsFile = async () => null;
export const importSettingsFile = async () => null;
export const configureTaskReminders = async () => {};

// The accessibility harness mounts the whole app, which reaches for these on startup.
export const listenQuitRequested = async (_handler: (quit: boolean) => void) => () => {};
export const listenVaultFsEvents = async (_handler: (payload: unknown) => void) => () => {};
export const listenCaptureRequests = async (_handler: (request: unknown) => Promise<string>) => () => {};
export const setTrayLabels = async (_show: string, _quit: string) => {};
export const configureVersionHistory = async (_enabled: boolean) => {};
export const quitApp = async (_quit?: boolean) => {};
export const keepAppOpen = async () => {};
export const renderNoteHtmlPreview = async (title: string, markdown: string) =>
  `<!DOCTYPE html><html><body><main><h1>${title}</h1><p>${markdown}</p></main></body></html>`;
export const exportActiveNoteHtml = async () => null;
export const getBacklinks = async () => [];
export const getAllTags = async () => [];
export const getNotesByTag = async () => [];
export const queryCalendarDays = async () => [];
export const queryCalendarDateNotes = async () => [];
export const queryDueTasks = async () => [];
export const listDeletedEntries = async () => [];
export const searchControl = {
  search: async (_query: string, _limit?: number): Promise<import('../src/lib/types').SearchHit[]> => [],
};
export const searchVault = (query: string, limit?: number) => searchControl.search(query, limit);
export const getVaultHealth = async () => ({
  brokenLinks: {items: [], total: 0}, unusedAttachments: {items: [], total: 0},
  emptyNotes: {items: [], total: 0}, duplicateTitles: {items: [], total: 0},
});
export const versionControl = {
  text: '# Earlier version\n',
  restores: [] as string[],
};
export const listNoteVersions = async () => [{id:'1700000000000', savedAtMs:1700000000000, bytes:versionControl.text.length}];
export const readNoteVersion = async () => versionControl.text;
export const restoreNoteVersion = async (relPath: string) => {
  versionControl.restores.push(relPath);
  return {relPath, title:relPath, content:versionControl.text};
};
export const pickVaultFolder = async () => null;
export const openDictionariesFolder = async () => {};

export const updateControl = {
  check: async (): Promise<import('../src/lib/types').UpdateInfo | null> => null,
  install: async (_expectedVersion: string): Promise<void> => {},
  progress: null as null | ((event: import('../src/lib/types').UpdateProgress) => void),
};
export const getCliPath = async (): Promise<string | null> => String.raw`C:\Users\me\AppData\Local\Jotter\jotter.exe`;
export const checkForUpdate = () => updateControl.check();
export const installUpdate = (expectedVersion: string) => updateControl.install(expectedVersion);
export const listenUpdateProgress = async (handler: (event: import('../src/lib/types').UpdateProgress) => void) => {
  updateControl.progress = handler;
  return () => { updateControl.progress = null; };
};
