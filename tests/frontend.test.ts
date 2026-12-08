import { systemStore } from '../src/lib/stores/system.svelte';
import { settingsStore } from '../src/lib/stores/settings.svelte';
import { systemControl } from './ipc.mock';
import { isMac, isWindows, isMacPlatform, isLinuxPlatform, shortcutLabel } from '../src/lib/platform';
import { designTokens } from '../src/lib/designTokens';
import { clampSplitRatio, maxSidebarWidth, rightPanelFitsWindow, sidebarFitsWindow, splitFitsWindow, titleBarIsCompact, widthForSidebar } from '../src/lib/layout';
import { openInActivePane, openInSplit, paneShowing, toggleSplitNote } from '../src/lib/panes';
import { collapseUnchanged, diffLines, diffSummary } from '../src/lib/diff';
import { sameNotePath } from '../src/lib/notePaths';
import { validateEntryName } from '../src/lib/validation';
import { mock, test } from 'node:test';
import { i18n, m, matchSystemLocale, SLOT, splitSlots } from '../src/lib/i18n.svelte';
import enMessages from '../messages/en.json';
import esMessages from '../messages/es.json';
import assert from 'node:assert/strict';
import { EditorState } from '@codemirror/state';
import { tabsStore } from '../src/lib/stores/tabs.svelte';
import { vaultStore, fillDailyTemplate } from '../src/lib/stores/vault.svelte';
import { clipboardStore } from '../src/lib/stores/clipboard.svelte';
import { control, createControl, captureControl, agentRenameControl, deleteControl, linkControl, tagControl } from './ipc.mock';
import { appStorage } from '../src/lib/appStorage';
import { PENDING_EXTRACTION_KEY, buildExtractedNote, extractionChange, hasLinkUnsafeChars, linkTargetFor, parsePendingExtraction, planExtractionUndo, splitPadding, suggestExtractName } from '../src/lib/extractNote';
import { listPendingOps, parsePendingOps, recordPendingOp, removePendingOp } from '../src/lib/pendingOps';
import { pinControl } from './ipc.mock';
import { activeHeadingIndex, hasMatchingTitleHeading, outlineDepths, parseOutline } from '../src/lib/outline';
import { captureEditorOperation } from '../src/lib/editorOperations';
import { findRichBlocks } from '../src/lib/livePreviewBlocks';
import { CalcError, evaluate, evaluateCalcBlock, formatNumber, inlineCalculation } from '../src/lib/calc';
import { parseFrontmatter, removeProperty, renameProperty, serializeProperty, setProperty } from '../src/lib/frontmatter';
import {
  createOutlinerExtension,
  foldCaretAttributes,
  FoldCaretWidget,
  insertZoomChild,
  itemAt,
  itemOnLine,
  moveItem,
  outlinerKeymap,
  shiftItem,
  zoomedRange,
  zoomIntoItem,
  frontmatterEndLine,
} from '../src/lib/outliner';
import { createFrontmatterHideExtension, frontmatterNeedsReparse, positionAfterFrontmatter } from '../src/lib/frontmatterPreview';
import { ChangeSet } from '@codemirror/state';
import { foldable, foldEffect, unfoldEffect } from '@codemirror/language';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { readFileSync } from 'node:fs';
import { calendarControl } from './ipc.mock';
import { taskCalendarStore } from '../src/lib/stores/taskCalendar.svelte';
import { noteCardsStore } from '../src/lib/stores/noteCards.svelte';
import { detectSyncProvider, findConflictCopies } from '../src/lib/syncConflicts';
import { describeDueDate, findDueDate } from '../src/lib/dueDates';
import { buildHomeSections, buildTagTree, type HomeSection } from '../src/lib/noteGraph';
import type { NoteCard, VaultNode } from '../src/lib/types';
import { createTableExtension, displayWidth, parseTableAt, splitRow, tableCommand, tableEnter, tableStep, type TableCommandId } from '../src/lib/tables';
import { fillTemplate, findTemplatePrompts, listTemplates, noteStamp, templateUsesClipboard } from '../src/lib/templates';
import { CapturePlanError, INBOX_PROFILE_ID, MAX_PROFILES, isProfilesValue, planCapture, presetProfile, readProfiles, type CapturePresetKind, type CaptureProfile } from '../src/lib/captureProfiles';
import { captureEdit, normalizeCaptureNote } from '../src/lib/quickCapture';
import { FORMAT_RULE_IDS, formatNote, readFormatRules } from '../src/lib/mdFormat';
import { isValidTagName, sameTagName } from '../src/lib/tagRename';
import { editsMatch, reverseEdits, setOpenNoteEditApplier } from '../src/lib/linkUpdates';
import { linkControl } from './ipc.mock';
import { collectCheckableWords, findCheckableWords, matchDictionaries, resolveNoteLanguages } from '../src/lib/spellcheck';
import { invalidateImagePreviews, cachedImage, rememberImage, imagePreviewEpoch } from '../src/lib/imagePreviewCache';
import { buildAccessTree } from '../src/lib/aiAccessTree';
import { citeAnswer } from '../src/lib/askCitations';
import { aiResultChange, aiTargetRange } from '../src/lib/aiText';
import { aiPopoverPosition, clampAiPopoverPosition } from '../src/lib/aiPopover';
import { noteMoveDestination } from '../src/lib/noteMove';
import { aiStore, normalizeRewriteStyle } from '../src/lib/stores/ai.svelte';
import { aiControl } from './ipc.mock';
import { history, undo, undoDepth } from '@codemirror/commands';
import { EditorView, ViewPlugin } from '@codemirror/view';
import { refreshEditorLocale } from '../src/lib/editorLocale';
import { searchPhrases } from '../src/lib/editorSearch';
import { createLivePreviewExtension, indexFootnotes } from '../src/lib/livePreview';
import { createCalcExtension } from '../src/lib/calcPreview';
import { cachedDiagram, renderDiagram } from '../src/lib/richBlocks';
import { calloutTitle, parseCalloutMarker } from '../src/lib/callouts';
import { calloutFoldRange } from '../src/lib/calloutPreview';
import { findFootnoteRefs, parseFootnoteDefinition } from '../src/lib/footnotes';
import { foldedRanges } from '@codemirror/language';
import type { AiConfig, AiResult, AiStatus, VaultNode, VaultSnapshot } from '../src/lib/types';

function dirtyTab(vaultGeneration?: number) {
  tabsStore.resetTabs(vaultGeneration);
  tabsStore.openTabs = [{relPath:'A.md',title:'A',content:'unsaved',savedContent:'',dirty:true,externalChangePending:false}];
  tabsStore.activeTabPath = 'A.md';
}

test('failed save retains dirty tab and prevents vault switch', async () => {
  dirtyTab();
  control.save = async () => {throw Error('disk full');};
  assert.equal(await tabsStore.flushAllAutosaves(), false);
  await tabsStore.closeTab('A.md');
  assert.equal(tabsStore.openTabs.length, 1);
  assert.equal(tabsStore.openTabs[0].dirty, true);
  vaultStore.vaultSnapshot = {rootPath:'A',name:'A',tree:[],noteCount:1};
  await vaultStore.openVaultByPath('B');
  await vaultStore.switchVault();
  assert.equal(vaultStore.vaultSnapshot.rootPath, 'A');
  assert.equal(control.openCalls, 0);
  assert.equal(control.closeCalls, 0);
});

test('closing waits for in-flight save and saves edits made during it', async () => {
  dirtyTab();
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const writes: string[] = [];
  control.save = async (path, content) => {
    writes.push(content);
    if (writes.length === 1) await wait;
    return {relPath:path,title:path,content};
  };
  const saving = tabsStore.flushAutosaveFor('A.md');
  const closing = tabsStore.closeTab('A.md');
  tabsStore.handleEditorDocChange('A.md', 'latest');
  assert.equal(tabsStore.openTabs.length, 1);
  release();
  await Promise.all([saving, closing]);
  assert.deepEqual(writes, ['unsaved', 'latest']);
  assert.equal(tabsStore.openTabs.length, 0);
  tabsStore.clearAllTimers();
});

test('a late save reply cannot update the same note path in a new vault', async () => {
  dirtyTab(7);
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const generations: Array<number | undefined> = [];
  control.save = async (path, content, generation) => {
    generations.push(generation);
    if (generation === 7) await wait;
    return { relPath: path, title: `Vault ${generation}`, content };
  };
  const previousSave = tabsStore.flushAutosaveFor('A.md');
  dirtyTab(8);
  assert.equal(await tabsStore.flushAutosaveFor('A.md'), true);
  release();
  assert.equal(await previousSave, false);
  assert.deepEqual(generations, [7, 8]);
  assert.equal(tabsStore.openTabs[0].title, 'Vault 8');
  tabsStore.resetTabs();
});

test('autosave keeps local edits when the disk baseline has changed', async () => {
  dirtyTab(7);
  const {save} = control;
  const writes: string[] = [];
  control.save = async (path, content) => { writes.push(content); return {relPath: path, title: path, content}; };
  try {
    assert.equal(await tabsStore.flushAutosaveFor('A.md'), true);
    assert.equal(tabsStore.openTabs[0].externalChangePending, false);
    assert.equal(tabsStore.openTabs[0].content, 'unsaved');
    assert.deepEqual(writes, ['unsaved']);
  } finally { control.save = save; tabsStore.resetTabs(); }
});

test('clipboard mutations reject edits and document replacement, including A to B to A', () => {
  const state = EditorState.create({doc:'original',selection:{anchor:0,head:4}});
  const view = {state} as any;
  const operation = captureEditorOperation(view, 1);
  assert.equal(operation.isCurrent(view, 1), true);
  view.state = state.update({changes:{from:0,insert:'x'}}).state;
  assert.equal(operation.isCurrent(view, 1), false);
  view.state = state;
  assert.equal(operation.isCurrent(view, 3), false);
});

test('image cache is bounded, invalidates across vaults, and rejects stale responses', () => {
  invalidateImagePreviews('A');
  const epoch = imagePreviewEpoch;
  rememberImage('photo.png', 'A-image', epoch);
  assert.equal(cachedImage('photo.png'), 'A-image');
  invalidateImagePreviews('B');
  assert.equal(cachedImage('photo.png'), undefined);
  rememberImage('photo.png', 'stale-A-image', epoch);
  assert.equal(cachedImage('photo.png'), undefined);
  for(let i=0;i<101;i++) rememberImage(`image${i}`, 'data', imagePreviewEpoch);
  assert.equal(cachedImage('image0'), undefined);
  assert.equal(cachedImage('image100'), 'data');
});

test('rich blocks respect indented code and render quote/list Mermaid and math', () => {
  const parse = (doc: string) => findRichBlocks(EditorState.create({doc}));
  assert.deepEqual(parse('    $$ x $$'), []);
  assert.deepEqual(parse('```text\n$$ x $$\n```'), []);
  const quote = parse('> ```mermaid\n> graph TD\n> A-->B\n> ```');
  assert.equal(quote.length, 1);
  assert.equal(quote[0].source, 'graph TD\nA-->B');
  const list = parse('- ```mermaid\n  graph TD; A-->B\n  ```');
  assert.equal(list.length, 1);
  assert.equal(list[0].kind, 'diagram');
  assert.equal(parse('> $$\n> x^2\n> $$')[0].source, 'x^2');
  assert.deepEqual(parse('```mermaid\ngraph TD'), []);
});

test('daily template uses the local date and fills placeholders', () => {
  const result = fillDailyTemplate('{{date}} {{title}} {{time}} {{prompt:Mood}}', new Date(2026, 9, 19, 23, 7));
  // The daily note has no form to ask, so prompts stay as written.
  assert.equal(result, '2026-10-19 2026-10-19 23:07 {{prompt:Mood}}');
});

test('default note names use a local-time stamp', () => {
  assert.equal(noteStamp(new Date(2026, 9, 19, 23, 7, 5)), '2026-10-19-23-07-05');
});

test('quick capture appends after one blank line, like the backend', () => {
  assert.deepEqual(captureEdit('# Inbox\n\nfirst  \n\n', '  second \n'), {
    from: 14,
    to: 18,
    expected: '  \n\n',
    insert: '\n\nsecond\n',
  });
  assert.deepEqual(captureEdit('', 'idea'), { from: 0, to: 0, expected: '', insert: 'idea\n' });
  assert.equal(captureEdit('x', ' \n '), null);
  assert.equal(normalizeCaptureNote(' \\Capture\\Quick '), 'Capture/Quick.md');
  assert.equal(normalizeCaptureNote(''), 'Inbox.md');
});

test('calculator evaluates expressions, percentages, and functions', () => {
  assert.equal(evaluate('12*4'), 48);
  assert.equal(evaluate('2 + 3 * 4 ^ 2'), 50);
  assert.equal(evaluate('-(2 + 3) * 2'), -10);
  assert.equal(evaluate('100 + 10%'), 110);
  assert.equal(evaluate('200 - 25%'), 150);
  assert.equal(evaluate('15% of 80'), 12);
  assert.equal(evaluate('50%'), 0.5);
  assert.equal(evaluate('sqrt(16) + max(1, 7)'), 11);
  assert.equal(evaluate('2pi'), 2 * Math.PI);
  assert.equal(formatNumber(0.1 + 0.2), '0.3');
  assert.equal(formatNumber(1 / 3), '0.3333333333');
  assert.throws(() => evaluate('1/0'), CalcError);
  assert.throws(() => evaluate('3 4'), CalcError);
  assert.throws(() => evaluate('alert(1)'), CalcError);
});

test('inline calculation finds the expression before a trailing equals sign', () => {
  assert.deepEqual(inlineCalculation('12*4 ='), {from:0,result:'48'});
  assert.deepEqual(inlineCalculation('Total: 12*4 ='), {from:7,result:'48'});
  assert.equal(inlineCalculation('- 3*4 =')?.result, '12');
  assert.equal(inlineCalculation('I have 3 apples and 2*4 =')?.result, '8');
  assert.equal(inlineCalculation('the price 2*4=')?.result, '8');
  assert.equal(inlineCalculation('x = 5'), null);
  assert.equal(inlineCalculation('Version 2 ='), null);
  assert.equal(inlineCalculation('a == b'), null);
  assert.equal(inlineCalculation('if a >= 2*3 =='), null);
  assert.equal(inlineCalculation('no math here ='), null);
});

test('calc blocks assign variables and keep running sums', () => {
  const results = evaluateCalcBlock([
    'price = 12.5',
    'qty = 4 # boxes',
    'price * qty',
    'shipping = 7',
    '',
    'a = 1',
    'b = 2',
    'sum',
    'nope + 1',
  ]);
  assert.deepEqual(results.map((r) => r.result ?? 'err'), ['12.5', '4', '50', '7', '1', '2', '3', 'err']);
  assert.equal(results[2].line, 2);
});

test('frontmatter parses scalars, lists, and read-only values', () => {
  const doc = '---\ntitle: "Plan: v2"\ncount: 3\ndone: false\ndue: 2026-10-19\ntags: [a, "b c"]\naliases:\n  - One\n  - Two\n# note\nmeta:\n  nested: 1\n---\nBody';
  const fm = parseFrontmatter(doc)!;
  const byKey = Object.fromEntries(fm.properties.map((p) => [p.key, p]));
  assert.equal(byKey.title.value, 'Plan: v2');
  assert.equal(byKey.count.value, 3);
  assert.equal(byKey.done.type, 'checkbox');
  assert.equal(byKey.due.type, 'date');
  assert.deepEqual(byKey.tags.value, ['a', 'b c']);
  assert.deepEqual(byKey.aliases.value, ['One', 'Two']);
  assert.equal(byKey.meta.editable, false);
  assert.equal(doc.slice(fm.end), 'Body');
  assert.equal(parseFrontmatter('No frontmatter'), null);
  assert.equal(parseFrontmatter('---\nunclosed: 1\n'), null);
});

test('frontmatter edits rewrite only the changed property', () => {
  const apply = (doc: string, c: {from:number;to:number;insert:string} | null) =>
    c ? doc.slice(0, c.from) + c.insert + doc.slice(c.to) : doc;
  const doc = '---\n# keep me\ntitle: Old\nmeta:\n  nested: 1\n---\nBody';
  assert.equal(apply(doc, setProperty(doc, 'title', 'text', 'New: yes')),
    '---\n# keep me\ntitle: "New: yes"\nmeta:\n  nested: 1\n---\nBody');
  assert.equal(apply(doc, setProperty(doc, 'tags', 'list', ['x', 'y'])),
    '---\n# keep me\ntitle: Old\nmeta:\n  nested: 1\ntags:\n  - x\n  - y\n---\nBody');
  assert.equal(apply(doc, renameProperty(doc, 'title', 'name')),
    '---\n# keep me\nname: Old\nmeta:\n  nested: 1\n---\nBody');
  assert.equal(renameProperty(doc, 'title', 'meta'), null);
  assert.equal(apply('Body', setProperty('Body', 'done', 'checkbox', true)), '---\ndone: true\n---\nBody');
  assert.equal(apply('---\ndone: true\n---\nBody', removeProperty('---\ndone: true\n---\nBody', 'done')), 'Body');
  assert.equal(serializeProperty('n', 'text', '42'), 'n: "42"');
  assert.equal(serializeProperty('d', 'date', '2026-10-19'), 'd: 2026-10-19');
});

test('outliner moves items with their children and stops at the parent', () => {
  const run = (doc: string, cursor: number, dir: -1 | 1) => {
    const state = EditorState.create({doc, selection:{anchor:cursor}});
    const spec = moveItem(state, dir);
    return spec ? state.update(spec).state : state;
  };
  const doc = '- a\n  - a1\n- b\n  - b1\n- c';
  const up = run(doc, doc.indexOf('b'), -1);
  assert.equal(up.doc.toString(), '- b\n  - b1\n- a\n  - a1\n- c');
  assert.equal(up.doc.sliceString(up.selection.main.head, up.selection.main.head + 1), 'b');
  assert.equal(run(doc, doc.indexOf('b'), 1).doc.toString(), '- a\n  - a1\n- c\n- b\n  - b1');
  assert.equal(run(doc, doc.indexOf('a1'), -1).doc.toString(), doc);
  assert.equal(moveItem(EditorState.create({doc:'plain'}), -1), null);
});

test('outliner indents under the previous sibling and outdents to the parent', () => {
  const run = (doc: string, cursor: number, dir: -1 | 1) => {
    const state = EditorState.create({doc, selection:{anchor:cursor}});
    const spec = shiftItem(state, dir);
    return spec ? state.update(spec).state.doc.toString() : doc;
  };
  assert.equal(run('- a\n- b\n  - b1', 5, 1), '- a\n  - b\n    - b1');
  assert.equal(run('1. a\n2. b', 7, 1), '1. a\n   1. b');
  assert.equal(run('- a\n- b', 1, 1), '- a\n- b');
  assert.equal(run('- a\n  - b\n    - c', 9, -1), '- a\n- b\n  - c');
  assert.equal(run('- a\n\t- b', 6, -1), '- a\n- b');
  assert.equal(run('- a\n\t- b', 0, 1), '- a\n\t- b');
});

test('outliner finds item blocks across blank lines', () => {
  const doc = EditorState.create({doc:'- a\n\n  more\n- b'}).doc;
  assert.deepEqual([itemOnLine(doc, 1)?.line, itemOnLine(doc, 1)?.end], [1, 3]);
  assert.equal(itemAt(doc, 3)?.line, 1);
  assert.equal(itemOnLine(doc, 3), null);
});

test('sync provider comes from the vault path', () => {
  assert.equal(detectSyncProvider('C:/Users/a/Dropbox/Notes'), 'dropbox');
  assert.equal(detectSyncProvider('C:/Users/a/OneDrive - Contoso/Vault'), 'onedrive');
  assert.equal(detectSyncProvider('G:/My Drive/Vault'), 'googledrive');
  assert.equal(detectSyncProvider('C:/Users/a/Box/Vault'), 'box');
  assert.equal(detectSyncProvider('C:/Users/a/iCloudDrive/Vault'), 'icloud');
  assert.equal(detectSyncProvider('C:/Users/a/Documents/Vault'), null);
});

test('conflict copies match each provider and skip ambiguous names elsewhere', () => {
  const paths = [
    'Plan.md',
    "Plan (Alex's conflicted copy 2026-10-19).md",
    'Ideas.sync-conflict-20261019-101500-ABCDEFG.md',
    'Notes/Todo.md',
    'Notes/Todo-DESKTOP-4F2K9.md',
    'Plan-V2.md',
    'Plan (1).md',
    'Plan 2.md',
  ];
  const local = findConflictCopies(paths, null);
  assert.deepEqual(local.map((c) => [c.copyPath, c.originalPath, c.provider]), [
    ['Ideas.sync-conflict-20261019-101500-ABCDEFG.md', null, 'syncthing'],
    ["Plan (Alex's conflicted copy 2026-10-19).md", 'Plan.md', 'dropbox'],
  ]);
  const onedrive = findConflictCopies(paths, 'onedrive').map((c) => c.copyPath);
  assert.ok(onedrive.includes('Notes/Todo-DESKTOP-4F2K9.md'));
  assert.ok(!onedrive.includes('Plan-V2.md'));
  assert.ok(findConflictCopies(paths, 'googledrive').some((c) => c.copyPath === 'Plan (1).md'));
  assert.ok(findConflictCopies(paths, 'icloud').some((c) => c.copyPath === 'Plan 2.md'));
  assert.ok(!findConflictCopies(['Chapter 2.md'], 'icloud').length);
});

test('due dates match the three task syntaxes and describe relative days', () => {
  assert.equal(findDueDate('- [ ] Pay rent 📅 2026-11-01')?.date, '2026-11-01');
  assert.equal(findDueDate('* [x] Call due:2026-10-20 09:30')?.time, '09:30');
  assert.equal(findDueDate('* [x] Call due:2026-10-20 09:30')?.done, true);
  assert.equal(findDueDate('1. [ ] Review [due:: 2026-10-31] notes')?.date, '2026-10-31');
  assert.equal(findDueDate('- Plain due:2026-10-20'), null);
  assert.equal(findDueDate('- [ ] overdue:2026-10-04'), null);
  assert.equal(findDueDate('- [ ] Bad 📅 2026-02-30'), null);
  const now = new Date(2026, 9, 19, 12);
  assert.deepEqual(describeDueDate('2026-10-19', now), {label:'Today', overdue:false});
  assert.deepEqual(describeDueDate('2026-10-20', now), {label:'Tomorrow', overdue:false});
  assert.equal(describeDueDate('2026-10-01', now).overdue, true);
});

function card(path: string, extra: Partial<NoteCard> = {}): NoteCard {
  return {path, title:path.replace(/\.md$/, '').split('/').pop()!, modifiedMs:0, createdMs:0, preview:'', tags:[], linksTo:[], linkedFrom:0, ...extra};
}

test('tag tree nests tags and counts each note once', () => {
  const cards = [
    card('A.md', {tags:['project', 'project/alpha']}),
    card('B.md', {tags:['project/beta']}),
    card('C.md'),
  ];
  const {roots, untagged} = buildTagTree(cards);
  assert.deepEqual(roots.map((r) => r.tag), ['project']);
  assert.equal(roots[0].total, 2);
  assert.deepEqual(roots[0].children.map((c) => c.name), ['alpha', 'beta']);
  assert.deepEqual(untagged.map((c) => c.path), ['C.md']);
});

test('home sections skip notes already shown and honor filters', () => {
  const day = 24 * 60 * 60 * 1000;
  const now = new Date(2026, 9, 19);
  const cards = [
    card('Work/A.md', {modifiedMs:now.getTime() - day, createdMs:1, linkedFrom:5, tags:['work']}),
    card('Work/B.md', {modifiedMs:now.getTime() - 2 * day, createdMs:3, linkedFrom:1}),
    card('Home/C.md', {modifiedMs:now.getTime() - 200 * day, createdMs:2}),
  ];
  const sections = [
    {id:'o', kind:'recent-opened', title:'', limit:1, sort:'default', folder:'', tag:''},
    {id:'m', kind:'recent-modified', title:'', limit:5, sort:'default', folder:'Work', tag:''},
    {id:'l', kind:'most-linked', title:'', limit:5, sort:'default', folder:'', tag:''},
    {id:'r', kind:'rediscover', title:'', limit:1, sort:'default', folder:'', tag:''},
  ] as HomeSection[];
  const result = buildHomeSections(sections, cards, {openedPaths:['Work/B.md', 'Work/A.md'], now});
  assert.deepEqual(result.map((r) => r.cards.map((c) => c.path)), [['Work/B.md'], ['Work/A.md'], [], ['Home/C.md']]);
  const tagged = buildHomeSections([{...sections[1], folder:'', tag:'#work'}], cards, {openedPaths:[], now});
  assert.deepEqual(tagged[0].cards.map((c) => c.path), ['Work/A.md']);
});

// Regression tests for earlier review findings.

test('fold keys leave Ctrl+Alt free, since Windows reports AltGr as Ctrl+Alt', () => {
  assert.ok(outlinerKeymap.some((b) => b.key === 'Ctrl-Shift-['));
  assert.ok(!outlinerKeymap.some((b) => b.key?.startsWith('Ctrl-Alt-')));
});

test('Enter on the zoomed item adds a child and keeps the children visible', () => {
  let state = EditorState.create({doc:'intro\n- a\n  - child\n- b\n', selection:{anchor:7}, extensions:createOutlinerExtension()});
  state = state.update(zoomIntoItem(state)!).state;
  assert.deepEqual(zoomedRange(state), {from:6, to:19});
  state = state.update({selection:{anchor:9}}).state;
  state = state.update(insertZoomChild(state)!).state;
  assert.equal(state.doc.toString(), 'intro\n- a\n  - \n  - child\n- b\n');
  assert.equal(state.selection.main.head, 14);
  assert.deepEqual(zoomedRange(state), {from:6, to:24});
  // A sibling typed by the Markdown keymap stays inside the zoom, with the child after it.
  state = state.update({changes:{from:9, insert:'\n- '}}).state;
  assert.equal(state.doc.lineAt(zoomedRange(state)!.to).text, '  - child');
});

test('inline calculation reads thousands separators instead of starting mid-number', () => {
  assert.equal(inlineCalculation('1,000 + 1 =')?.result, '1001');
  assert.equal(inlineCalculation('Budget: 1,250.50 * 2 =')?.result, '2501');
  assert.equal(evaluate('max(1,2)'), 2);
  assert.equal(inlineCalculation('1,25 + 1 ='), null);
});

test('calc block variables named total, sum, or prev keep the assigned value', () => {
  assert.deepEqual(evaluateCalcBlock(['tax = 3', 'total = 100', 'total + tax']).map((r) => r.result), ['3', '100', '103']);
  assert.deepEqual(evaluateCalcBlock(['prev = 7', '1 + 1', 'prev']).map((r) => r.result), ['7', '2', '7']);
  assert.deepEqual(evaluateCalcBlock(['2', '3', 'sum']).map((r) => r.result), ['2', '3', '5']);
});

test('typing in a frontmatter-only note without a final newline starts a new line', () => {
  const doc = '---\ntitle: x\n---';
  let state = EditorState.create({doc, selection:{anchor:positionAfterFrontmatter(doc)}, extensions:createFrontmatterHideExtension()});
  state = state.update({changes:{from:doc.length, insert:'H'}, selection:{anchor:doc.length + 1}, userEvent:'input.type'}).state;
  assert.equal(state.doc.toString(), '---\ntitle: x\n---\nH');
  assert.equal(state.selection.main.head, state.doc.length);
});

test('a note that opens with a thematic break and prose has no frontmatter', () => {
  const doc = '---\nSome intro paragraph\n---\nBody';
  assert.equal(parseFrontmatter(doc), null);
  assert.equal(positionAfterFrontmatter(doc), 0);
  assert.equal(setProperty(doc, 'k', 'text', 'v').insert, '---\nk: v\n---\n');
  assert.ok(parseFrontmatter('---\n# comment\ntags:\n  - a\n\n- b\n---\n'));
});

test('home tag filters ignore the case the tag was written in', () => {
  const cards = [card('A.md', {tags:['Project/Alpha']}), card('B.md', {tags:['other']})];
  const section = {id:'t', kind:'tag', title:'', limit:5, sort:'default', folder:'', tag:'project'} as HomeSection;
  const [result] = buildHomeSections([section], cards, {openedPaths:[], now:new Date()});
  assert.deepEqual(result.cards.map((c) => c.path), ['A.md']);
});

test('OneDrive suffixes people write are not device names, and ambiguous copies can be dismissed', () => {
  const paths = ['Project.md', 'Project-TODO.md', 'Spec.md', 'Spec-FINAL.md', 'Budget.md', 'Budget-2026Q1.md',
    'Plan.md', 'Plan-DESKTOP-4F2K9.md', 'Draft.md', 'Draft-ALEX-PC.md'];
  assert.deepEqual(findConflictCopies(paths, 'onedrive').map((c) => c.copyPath), ['Draft-ALEX-PC.md', 'Plan-DESKTOP-4F2K9.md']);
  const icloud = ['Lecture.md', 'Lecture 2.md', 'Plan.md', "Plan (Alex's conflicted copy 2026-10-19).md"];
  assert.deepEqual(findConflictCopies(icloud, 'icloud').map((c) => [c.copyPath, c.ambiguous]),
    [['Lecture 2.md', true], ["Plan (Alex's conflicted copy 2026-10-19).md", false]]);
  const dismissed = new Set(['Lecture 2.md', "Plan (Alex's conflicted copy 2026-10-19).md"]);
  assert.deepEqual(findConflictCopies(icloud, 'icloud', dismissed).map((c) => c.copyPath), ["Plan (Alex's conflicted copy 2026-10-19).md"]);
});

test('note cards load a new vault at once and coalesce reloads while editing', async () => {
  mock.timers.enable({apis:['setTimeout']});
  try {
    vaultStore.vaultSnapshot = {rootPath:'Cards',name:'Cards',tree:[],noteCount:0};
    control.noteCardCalls = 0;
    await noteCardsStore.refresh(1);
    assert.equal(control.noteCardCalls, 1);
    for (let v = 2; v <= 5; v++) await noteCardsStore.refresh(v);
    assert.equal(control.noteCardCalls, 1);
    mock.timers.tick(1500);
    await Promise.resolve();
    assert.equal(control.noteCardCalls, 2);
    vaultStore.vaultSnapshot = {rootPath:'Other',name:'Other',tree:[],noteCount:0};
    await noteCardsStore.refresh(6);
    assert.equal(control.noteCardCalls, 3);
  } finally {
    mock.timers.reset();
  }
});

// Regression tests for low-severity review findings.

test('inline calculation subtracts whenever the line ends with =', () => {
  assert.equal(inlineCalculation('4-7=')?.result, '-3');
  assert.equal(inlineCalculation('100-25 =')?.result, '75');
  assert.equal(inlineCalculation('see 10-5 =')?.result, '5');
  assert.equal(inlineCalculation('2*3 - 1 =')?.result, '5');
  assert.equal(inlineCalculation('555 - 1234 =')?.result, '-679');
  assert.equal(inlineCalculation('call 555-1234'), null);
  assert.equal(inlineCalculation('Meeting 2026-10-19'), null);
});

test('frontmatter reads comment-only values, comments after quotes, and leading zeros', () => {
  const doc = '---\ntags: # topics\n  - a\n  - b\ntitle: "Hello" # c\nnick: \'it\'\'s\' # d\nzip: 02134\nzero: 0\nhalf: -0.5\n---\n';
  const byKey = Object.fromEntries(parseFrontmatter(doc)!.properties.map((p) => [p.key, p]));
  assert.equal(byKey.tags.editable, true);
  assert.deepEqual(byKey.tags.value, ['a', 'b']);
  assert.equal(byKey.title.value, 'Hello');
  assert.equal(byKey.nick.value, "it's");
  assert.deepEqual([byKey.zip.type, byKey.zip.value], ['text', '02134']);
  assert.equal(byKey.zero.value, 0);
  assert.equal(byKey.half.value, -0.5);
});

test('outliner commands ignore list syntax in code blocks and frontmatter', () => {
  const at = (doc: string, text: string) =>
    EditorState.create({doc, selection:{anchor:doc.indexOf(text)}, extensions:[markdown({base:markdownLanguage}), createOutlinerExtension()]});
  const code = at('```\n- a\n  - b\n- c\n```\n', '- c');
  assert.equal(moveItem(code, -1), null);
  assert.equal(shiftItem(code, 1), null);
  assert.equal(foldable(code, code.doc.line(2).from, code.doc.line(2).to), null);
  const indented = at('Text\n\n    - a\n    - b\n', '- b');
  assert.equal(moveItem(indented, -1), null);
  const yaml = at('---\ntags:\n- a\n- b\n---\n- x\n- y\n', '- b');
  assert.equal(moveItem(yaml, -1), null);
  assert.equal(shiftItem(yaml, 1), null);
  const body = at('---\ntags:\n- a\n---\n- x\n- y\n', '- y');
  assert.equal(body.update(moveItem(body, -1)!).state.doc.toString(), '---\ntags:\n- a\n---\n- y\n- x\n');
});

test('outliner renumbers ordered lists after moves and indents', () => {
  const run = (doc: string, text: string, fn: (s: EditorState) => any) => {
    const state = EditorState.create({doc, selection:{anchor:doc.indexOf(text)}});
    const next = state.update(fn(state)).state;
    return {doc:next.doc.toString(), at:next.doc.sliceString(next.selection.main.head, next.selection.main.head + 1)};
  };
  assert.deepEqual(run('1. a\n2. b\n3. c', 'c', (s) => moveItem(s, -1)), {doc:'1. a\n2. c\n3. b', at:'c'});
  assert.equal(run('5) a\n6) b', 'b', (s) => moveItem(s, -1)).doc, '5) b\n6) a');
  assert.equal(run('1. a\n2. b\n3. c', 'b', (s) => shiftItem(s, 1)).doc, '1. a\n   1. b\n2. c');
  assert.equal(run('1. a\n   1. x\n2. b\n3. c', 'b', (s) => shiftItem(s, 1)).doc, '1. a\n   1. x\n   2. b\n2. c');
  assert.equal(run('1. a\n   1. x\n   2. y\n2. b', 'x', (s) => shiftItem(s, -1)).doc, '1. a\n2. x\n   1. y\n3. b');
  assert.equal(run('- a\n- b', 'b', (s) => moveItem(s, -1)).doc, '- b\n- a');
});

test('due date times use the same 24-hour range as the indexer', () => {
  assert.deepEqual([findDueDate('- [ ] Late due:2026-10-20 25:00')?.date, findDueDate('- [ ] Late due:2026-10-20 25:00')?.time], ['2026-10-20', null]);
  assert.equal(findDueDate('- [ ] Odd 📅 2026-10-20 12:60')?.time, null);
  assert.equal(findDueDate('- [ ] Bracket [due:: 2026-10-20 24:00]'), null);
  assert.equal(findDueDate('- [ ] Night 📅 2026-10-20 23:59')?.time, '23:59');
});

test('fold carets expose their action and state, and views drop tree roles', () => {
  assert.equal(foldCaretAttributes(false)['aria-label'], 'Fold list item');
  assert.equal(foldCaretAttributes(true)['aria-expanded'], 'false');
  assert.equal(foldCaretAttributes(false)['aria-hidden'], undefined);
  const source = (name: string) => readFileSync(`src/lib/${name}`, 'utf8');
  assert.ok(!/role="(tree|treeitem|group)"/.test(source('TagsLinksView.svelte')));
  for (const name of ['TagsLinksView.svelte', 'HomePage.svelte', 'SyncConflictsPanel.svelte']) {
    for (const tag of source(name).match(/<div\b[^>]*\baria-label=[^>]*>/g) ?? []) {
      assert.match(tag, /\brole="/, `${name}: ${tag}`);
    }
  }
});

test('the task calendar shows why the file picker did not open', async () => {
  vaultStore.vaultSnapshot = {rootPath:'Cal',name:'Cal',tree:[],noteCount:0};
  calendarControl.pick = async () => { throw new Error('Cannot open the file picker.'); };
  await taskCalendarStore.choosePath();
  assert.equal(taskCalendarStore.lastError, 'Cannot open the file picker.');
  assert.equal(taskCalendarStore.path, '');
  assert.deepEqual(calendarControl.writes, []);
});

test('hidden frontmatter reparses only for edits near it or on the first line', () => {
  const check = (doc: string, at: number, hiddenTo: number | null) =>
    frontmatterNeedsReparse(EditorState.create({doc}).doc, ChangeSet.of({from:at, insert:'x'}, doc.length), hiddenTo);
  const fm = '---\na: 1\n---\nbody\nmore\n';
  const closingEnd = fm.indexOf('\nbody');
  assert.equal(check(fm, fm.indexOf('a:'), closingEnd), true);
  assert.equal(check(fm, fm.indexOf('body') + 2, closingEnd), true);
  assert.equal(check(fm, fm.indexOf('more') + 2, closingEnd), false);
  const plain = 'Title\nbody\n';
  assert.equal(check(plain, 2, null), true);
  assert.equal(check(plain, plain.indexOf('body'), null), false);
  const open = '---\nintro\n\nlater\n';
  assert.equal(check(open, open.indexOf('later'), null), true);
});

// Regression tests for the review leftovers. The frontmatter and due-date cases repeat the Rust
// tests in src-tauri/src/links.rs and src-tauri/src/tasks.rs, so both parsers stay in step.

test('frontmatter detection matches the Rust indexer', () => {
  assert.equal(parseFrontmatter('---\nSome intro paragraph #idea\n---\nBody'), null);
  const yaml = parseFrontmatter('---\n# comment\ntags:\n  - a\n\n- b\n"a:b": 1\nempty:\n---\nBody');
  assert.deepEqual(yaml?.properties.map((p) => p.key), ['tags', 'a:b', 'empty']);
  assert.ok(parseFrontmatter('---\r\ntitle: x\r\n---\r\nBody'));
  for (const notYaml of ['---\nurl:http://x\n---\n', '---\n  indented\n---\n', '---\ntitle: x\n# c\n  stray\n---\n']) {
    assert.equal(parseFrontmatter(notYaml), null, notYaml);
  }
});

test('due dates inside code spans are ignored, as the Rust indexer ignores them', () => {
  for (const syntax of ['due:2026-01-01', '📅 2026-01-01', '[due:: 2026-01-01]']) {
    assert.equal(findDueDate(`- [ ] Example \`\`x \` ${syntax} \` y\`\``), null);
    assert.equal(findDueDate(`- [ ] Example \`\`\`${syntax}\`\`\``), null);
  }
  const multi = '- [ ] Example ``é ` due:2026-01-01`` then due:2026-11-06';
  const actual = findDueDate(multi)!;
  assert.equal(actual.date, '2026-11-06');
  assert.equal(multi.slice(actual.from, actual.to), 'due:2026-11-06');
  assert.equal(findDueDate('- [ ] Read `due:2026-01-01` docs'), null);
  assert.equal(findDueDate('- [ ] Run `📅 2026-01-02` then ship 📅 2026-11-03')?.date, '2026-11-03');
  assert.equal(findDueDate('- [ ] Odd `é` text due:2026-11-04')?.date, '2026-11-04');
  assert.equal(findDueDate('- [ ] Unclosed ` tick due:2026-11-05')?.date, '2026-11-05');
  const line = '- [ ] Run `x` then ship 📅 2026-11-03';
  const found = findDueDate(line)!;
  assert.equal(line.slice(found.from, found.to), '📅 2026-11-03');
});

test('inline integer subtraction works with or without spaces', () => {
  assert.equal(inlineCalculation('100-250 =')?.result, '-150');
  assert.equal(inlineCalculation('100 -250 =')?.result, '-150');
  assert.equal(inlineCalculation('100- 250 =')?.result, '-150');
  assert.equal(inlineCalculation('100 - 250 =')?.result, '-150');
  assert.equal(evaluate('100-250'), -150);
  assert.equal(evaluateCalcBlock(['100-250'])[0].result, '-150');
});

test('ordered list edits preserve the original first number even when later numbers are lower', () => {
  const edit = (doc: string, text: string, operation: (s: EditorState) => any) => {
    const state = EditorState.create({doc, selection:{anchor:doc.indexOf(text)}});
    return state.update(operation(state)).state.doc.toString();
  };
  assert.equal(edit('5) a\n1) b\n2) c', 'b', (s) => moveItem(s, -1)), '5) b\n6) a\n7) c');
  assert.equal(edit('5. a\n1. b\n2. c', 'a', (s) => moveItem(s, 1)), '5. b\n6. a\n7. c');
  assert.equal(edit('5. a\n1. b\n2. c', 'b', (s) => shiftItem(s, 1)), '5. a\n   1. b\n6. c');
  assert.equal(edit('5. a\n   8. x\n   1. y\n2. b', 'x', (s) => shiftItem(s, -1)), '5. a\n6. x\n   8. y\n7. b');
});

test('fold caret uses native button activation and leaves keyboard defaults available', () => {
  class Element {
    attributes: Record<string, string> = {};
    listeners: Record<string, (e: any) => void> = {};
    children: Element[] = [];
    constructor(readonly tagName: string) {}
    setAttribute(name: string, value: string) { this.attributes[name] = value; }
    addEventListener(name: string, listener: (e: any) => void) { this.listeners[name] = listener; }
    append(child: Element) { this.children.push(child); }
  }
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {configurable:true, value:{createElement:(name: string) => new Element(name)}});
  try {
    for (const folded of [false, true]) {
      const effects: any[] = [];
      const anchor = new FoldCaretWidget(3, 12, folded).toDOM({dispatch:(spec: any) => effects.push(spec.effects)} as any) as unknown as Element;
      const button = anchor.children[0];
      assert.equal(button.tagName, 'button');
      assert.equal(button.attributes.type, 'button');
      assert.equal(button.attributes['aria-label'], folded ? 'Unfold list item' : 'Fold list item');
      for (const key of ['Enter', ' ', 'Tab']) {
        let stopped = false;
        button.listeners.keydown({key, stopPropagation() { stopped = true; }, preventDefault() { assert.fail('native keyboard defaults must remain enabled'); }});
        assert.equal(stopped, true);
      }
      button.listeners.click({stopPropagation() {}});
      assert.equal(effects.length, 1);
      assert.equal(effects[0].is(folded ? unfoldEffect : foldEffect), true);
      assert.deepEqual(effects[0].value, {from:3, to:12});
    }
  } finally {
    if (previous) Object.defineProperty(globalThis, 'document', previous);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

test('the outliner caches the frontmatter end and updates it when the top changes', () => {
  const doc = '---\nitems:\n  - a\n    - b\n---\n- x\n  - y\n';
  let state = EditorState.create({doc, extensions:[markdown(), createOutlinerExtension()]});
  const outdentAt = (s: EditorState, lineNo: number) =>
    shiftItem(s.update({selection:{anchor:s.doc.line(lineNo).from}}).state, -1);
  assert.equal(frontmatterEndLine(state), 5);
  assert.equal(outdentAt(state, 4), null);
  assert.ok(outdentAt(state, 7));
  // An edit below the frontmatter keeps the cached line; breaking the opening fence clears it.
  state = state.update({changes:{from:state.doc.length, insert:'- z\n'}}).state;
  assert.equal(frontmatterEndLine(state), 5);
  state = state.update({changes:{from:0, to:3, insert:'+++'}}).state;
  assert.equal(frontmatterEndLine(state), 0);
  assert.ok(outdentAt(state, 4));
  // Typing the closing fence in a note that opens with one finds the new end.
  let open = EditorState.create({doc:'---\ntitle: x\nbody\n', extensions:createOutlinerExtension()});
  assert.equal(frontmatterEndLine(open), 0);
  open = open.update({changes:{from:'---\ntitle: x\n'.length, to:'---\ntitle: x\nbody'.length, insert:'---'}}).state;
  assert.equal(frontmatterEndLine(open), 3);
});

test('spell check finds prose words and skips identifiers', () => {
  const words = (text: string) => findCheckableWords(text).map((w) => w.word);
  assert.deepEqual(words('The quick brwn fox'), ['The', 'quick', 'brwn', 'fox']);
  // Apostrophes stay inside words but not at their edges.
  assert.deepEqual(words("don't ’quoted’ John’s"), ["don't", 'quoted', 'John’s']);
  // Hyphenated words are checked part by part.
  assert.deepEqual(words('well-known'), ['well', 'known']);
  // Acronyms, camelCase, digits, file names, addresses, LaTeX commands, and entities are skipped.
  assert.deepEqual(words('NASA camelCase v2 2nd index.ts me@x.org e.g. \\frac &nbsp; a ok'), ['ok']);
  const [first] = findCheckableWords("  'hello", 10);
  assert.deepEqual(first, {from:13, to:18, word:'hello'});
});

test('spell check skips code, links, tags, math, and frontmatter', () => {
  const doc = [
    '---',
    'title: Notte',
    '---',
    'Prose wrods with `codde` and [labbel](https://exmple.com/pathh).',
    '[[Wikki Page]] and #tagg and $x + yy$ cost $5 and $10.',
    '```',
    'fencedd text',
    '```',
    '<span class="hidn">shown</span> https://barre.example.org done',
    '<!-- commnt -->',
  ].join('\n');
  const state = EditorState.create({doc, extensions:markdown({base:markdownLanguage})});
  const words = collectCheckableWords(state, [{from:0, to:doc.length}]).map((w) => w.word);
  assert.deepEqual(words, [
    'Prose', 'wrods', 'with', 'and', 'labbel',
    'and', 'and', 'cost', 'and',
    // Text between inline HTML tags is prose; the tags and their attributes are not.
    'shown', 'done',
  ]);
  // The word under the cursor is left alone while it is being typed.
  const at = doc.indexOf('wrods') + 5;
  assert.ok(!collectCheckableWords(state, [{from:0, to:doc.length}], at).some((w) => w.word === 'wrods'));
});

test('spell check languages come from the note, then the vault', () => {
  const config = {vaultLanguages:['en-US'], available:['en-US', 'en-GB', 'es', 'pt-BR'], check:async () => []};
  const langs = (doc: string) => resolveNoteLanguages(EditorState.create({doc}), config);
  assert.deepEqual(langs('Plain note'), ['en-US']);
  assert.deepEqual(langs('---\nlang: es-MX\n---\nHola'), ['es']);
  assert.deepEqual(langs('---\nlang: [en-GB, pt]\n---\n'), ['en-GB', 'pt-BR']);
  assert.deepEqual(langs('---\nlang: en_gb\n---\n'), ['en-GB']);
  // A language without a dictionary checks nothing rather than flagging every word.
  assert.deepEqual(langs('---\nlang: ja\n---\n'), []);
  assert.deepEqual(langs('---\nspellcheck: false\nlang: es\n---\n'), []);
  assert.deepEqual(langs('---\ntitle: x\n---\n'), ['en-US']);
  assert.deepEqual(matchDictionaries(['en', 'EN-us', 'fr'], config.available), ['en-US']);
});


test('shortcut hints follow the desktop platform', () => {
  assert.equal(isMacPlatform('MacIntel'), true);
  assert.equal(isMacPlatform('Win32'), false);
  // Linux draws its own title bar; Android, which also reports Linux, gets its own interface.
  assert.equal(isLinuxPlatform('Linux x86_64'), true);
  assert.equal(isLinuxPlatform('Linux aarch64'), true);
  assert.equal(isLinuxPlatform('Linux armv8l; Android 14'), false);
  assert.equal(isLinuxPlatform('Win32'), false);
  assert.equal(isLinuxPlatform('MacIntel'), false);
  assert.equal(shortcutLabel('Copy (Ctrl+Shift+C)', true), 'Copy (Cmd+Shift+C)');
  assert.equal(shortcutLabel('Ctrl+Alt+J', true), 'Cmd+Option+J');
  assert.equal(shortcutLabel('Ctrl+O', false), 'Ctrl+O');
});

test('shared vault names reject nonportable entries on every desktop', () => {
  for (const name of ['CON', 'note.', 'a/b', 'a:b', 'note ', '.hidden']) {
    assert.notEqual(validateEntryName(name), null, name);
  }
  assert.equal(validateEntryName('Reunión.md'), null);
});


test('failed summon changes restore the last working setting and keep the error', async () => {
  const calls: string[] = [];
  systemControl.configure = async (enabled, shortcut) => {
    calls.push(`${enabled}:${shortcut}`);
    if (shortcut === 'occupied') throw new Error('Shortcut is occupied');
  };
  settingsStore.setSummon(true, 'Ctrl+Alt+J');
  await systemStore.syncSummon();
  settingsStore.setSummon(true, 'occupied');
  await systemStore.syncSummon();
  assert.equal(settingsStore.summonEnabled, true);
  assert.equal(settingsStore.summonShortcut, 'Ctrl+Alt+J');
  await systemStore.syncSummon();
  assert.equal(systemStore.summonError, 'Shortcut is occupied');
  assert.equal(calls.length, 2);
  settingsStore.setSummon(false);
  await systemStore.syncSummon();
  assert.equal(systemStore.summonError, '');
});

test('the outline reads ATX headings and ignores frontmatter and fenced code', () => {
  const note = [
    '---',
    'title: Notes',
    'tags: [a]',
    '---',
    '# Top',
    'text',
    '## Second',
    '```bash',
    '# not a heading',
    '```',
    '    # indented code, not a heading',
    '### Third ###',
    '#no-space-is-a-tag',
    '   ## Three spaces still counts',
  ].join('\n');
  assert.deepEqual(parseOutline(note), [
    { level: 1, text: 'Top', line: 5 },
    { level: 2, text: 'Second', line: 7 },
    { level: 3, text: 'Third', line: 12 },
    { level: 2, text: 'Three spaces still counts', line: 14 },
  ]);
  // A tilde fence does not close a backtick fence.
  assert.deepEqual(parseOutline('```\n~~~\n# hidden\n```\n# shown'), [
    { level: 1, text: 'shown', line: 5 },
  ]);
});

test('the outline highlights the heading the cursor sits in', () => {
  const headings = parseOutline('intro\n# One\na\n## Two\nb');
  assert.equal(activeHeadingIndex(headings, 1), -1);
  assert.equal(activeHeadingIndex(headings, 2), 0);
  assert.equal(activeHeadingIndex(headings, 3), 0);
  assert.equal(activeHeadingIndex(headings, 4), 1);
  assert.equal(activeHeadingIndex(headings, 99), 1);
  assert.equal(activeHeadingIndex([], 5), -1);
});

test('outline fences follow Markdown marker length, trailing text, and container rules', () => {
  for (const note of [
    '~~~~\n~~~\n# hidden\n~~~~\n# shown',
    '~~~\n~~~ trailing text\n# hidden\n~~~\n# shown',
    '````\n```\n# hidden\n````\n# shown',
    '> ~~~\n> # hidden\n> ~~~\n# shown',
    '    ~~~\n    # hidden\n    ~~~\n# shown',
  ]) assert.deepEqual(parseOutline(note).map((heading) => heading.text), ['shown']);
});

test('outline distinguishes thematic breaks from YAML and preserves CRLF line numbers', () => {
  assert.deepEqual(parseOutline('---\n# Visible\n---\n# End').map((heading) => heading.text), ['Visible', 'End']);
  assert.deepEqual(parseOutline('---\r\ntitle: Note\r\n# YAML comment\r\n...\r\n## Shown ###\r\n'), [
    { level: 2, text: 'Shown', line: 5 },
  ]);
});

test('outline jumps cancel on a tab switch and do not consume a newer request', () => {
  tabsStore.resetTabs();
  tabsStore.activeTabPath = 'A.md';
  tabsStore.requestScrollToLine(10);
  const old = tabsStore.pendingScrollTarget!;
  tabsStore.activeTabPath = 'B.md';
  tabsStore.activeTabPath = 'A.md';
  assert.equal(tabsStore.consumeScrollTarget(old), false);
  assert.equal(tabsStore.pendingScrollTarget, null);
  tabsStore.activeTabPath = 'B.md';
  tabsStore.requestScrollToLine(10);
  const first = tabsStore.pendingScrollTarget!;
  tabsStore.requestScrollToLine(10);
  const second = tabsStore.pendingScrollTarget!;
  assert.notEqual(first.seq, second.seq);
  assert.equal(tabsStore.consumeScrollTarget(first), false);
  assert.equal(tabsStore.pendingScrollTarget?.seq, second.seq);
  assert.equal(tabsStore.consumeScrollTarget(second), true);
});

test('external tree updates hide missing pins and restore them without losing saved order', () => {
  const file = (relPath: string): VaultNode => ({ kind: 'file', name: relPath, relPath, modifiedMs: 0, createdMs: 0, children: [] });
  vaultStore.vaultSnapshot = { rootPath: 'B', name: 'B', tree: [file('Keep.md'), file('Gone.md')], noteCount: 2 };
  vaultStore.pinnedPaths = ['Gone.md', 'Keep.md'];
  assert.deepEqual(vaultStore.visiblePinnedPaths, ['Gone.md', 'Keep.md']);
  vaultStore.vaultSnapshot = { ...vaultStore.vaultSnapshot, tree: [file('Keep.md')], noteCount: 1 };
  assert.deepEqual(vaultStore.visiblePinnedPaths, ['Keep.md']);
  assert.deepEqual(vaultStore.pinnedPaths, ['Gone.md', 'Keep.md']);
  vaultStore.vaultSnapshot = { ...vaultStore.vaultSnapshot, tree: [file('Keep.md'), file('Gone.md')], noteCount: 2 };
  assert.deepEqual(vaultStore.visiblePinnedPaths, ['Gone.md', 'Keep.md']);
  vaultStore.vaultSnapshot = { ...vaultStore.vaultSnapshot, tree: [file('keep.md'), file('Gone.md')], noteCount: 2 };
  assert.deepEqual(vaultStore.visiblePinnedPaths, isMac || isWindows ? ['Gone.md', 'keep.md'] : ['Gone.md']);
  assert.equal(vaultStore.isPinned('keep.md'), isMac || isWindows);
});

test('outline indents are relative to the shallowest heading in the note', () => {
  assert.deepEqual(outlineDepths(parseOutline('## A\n### B\n## C')), [0, 1, 0]);
  assert.deepEqual(outlineDepths(parseOutline('# A\n## B')), [0, 1]);
  assert.deepEqual(outlineDepths([]), []);
});

test('pinning a note keeps the backend order and unpinning removes it', async () => {
  pinControl.pinned = [];
  await vaultStore.openVaultByPath('B');
  assert.deepEqual(vaultStore.pinnedPaths, []);

  await vaultStore.togglePin('a.md');
  await vaultStore.togglePin('Work/b.md');
  assert.deepEqual(vaultStore.pinnedPaths, ['a.md', 'Work/b.md']);
  assert.equal(vaultStore.isPinned('Work/b.md'), true);
  assert.equal(vaultStore.isPinned('missing.md'), false);

  await vaultStore.togglePin('a.md');
  assert.deepEqual(vaultStore.pinnedPaths, ['Work/b.md']);
});

test('closing a vault drops its pins so the next vault starts clean', async () => {
  pinControl.pinned = ['a.md'];
  await vaultStore.openVaultByPath('B');
  assert.deepEqual(vaultStore.pinnedPaths, ['a.md']);
  await vaultStore.switchVault();
  assert.deepEqual(vaultStore.pinnedPaths, []);
});

test('a narrow window drops the sidebar, and showing it asks for exactly the width it needs', () => {
  const sidebar = designTokens.layout.sidebarDefaultWidth;
  const needed = widthForSidebar(sidebar);
  assert.equal(needed, sidebar + designTokens.layout.editorMinWidth);
  assert.equal(sidebarFitsWindow(needed, sidebar), true);
  assert.equal(sidebarFitsWindow(needed - 1, sidebar), false);
  // The window minimum must leave room for the text column once the sidebar steps aside.
  assert.ok(designTokens.layout.windowMinWidth >= designTokens.layout.editorMinWidth);
  assert.ok(designTokens.layout.windowMinWidth < needed);
  // A wider sidebar needs a wider window, so dragging it out hides it sooner.
  assert.ok(widthForSidebar(designTokens.layout.sidebarMaxWidth) > needed);
});

test('the sidebar cannot be dragged wider than the window can hold', () => {
  const { sidebarMinWidth, sidebarMaxWidth, editorMinWidth, windowMinWidth } = designTokens.layout;
  // A roomy window allows the full range.
  assert.equal(maxSidebarWidth(2000), sidebarMaxWidth);
  // A narrow window stops the drag where the text column would start losing space.
  assert.equal(maxSidebarWidth(800), 800 - editorMinWidth);
  // Dragging to the ceiling never hides the sidebar it is dragging.
  for (const width of [windowMinWidth, 700, 900, 1400]) {
    assert.ok(sidebarFitsWindow(width, maxSidebarWidth(width)) || width < widthForSidebar(sidebarMinWidth));
  }
  // The floor wins in a window too narrow for any sidebar at all.
  assert.equal(maxSidebarWidth(windowMinWidth), sidebarMinWidth);
});

test('the right panel yields its width before the sidebar does', () => {
  const { sidebarDefaultWidth, editorMinWidth, rightPanelWidth } = designTokens.layout;
  const bothFit = sidebarDefaultWidth + rightPanelWidth + editorMinWidth;
  assert.equal(rightPanelFitsWindow(bothFit, sidebarDefaultWidth, true), true);
  assert.equal(rightPanelFitsWindow(bothFit - 1, sidebarDefaultWidth, true), false);

  // A user-collapsed sidebar lets the panel use its space.
  assert.equal(rightPanelFitsWindow(rightPanelWidth + editorMinWidth, sidebarDefaultWidth, false), true);

  // At every width, the panel goes no later than the sidebar does.
  for (const width of [480, 560, 608, 700, 856, 1120]) {
    const sidebarFits = sidebarFitsWindow(width, sidebarDefaultWidth);
    const panelFits = rightPanelFitsWindow(width, sidebarDefaultWidth, true);
    if (panelFits) assert.ok(sidebarFits, `panel outlived the sidebar at ${width}`);
  }
});

test('the second pane yields after the right panel and before the sidebar', () => {
  const { sidebarDefaultWidth, editorMinWidth, rightPanelWidth } = designTokens.layout;
  const twoColumns = sidebarDefaultWidth + editorMinWidth * 2;
  assert.equal(splitFitsWindow(twoColumns, sidebarDefaultWidth, true), true);
  assert.equal(splitFitsWindow(twoColumns - 1, sidebarDefaultWidth, true), false);
  // A collapsed sidebar gives its width to the second column.
  assert.equal(splitFitsWindow(editorMinWidth * 2, sidebarDefaultWidth, false), true);

  // An open split asks the right panel for its space first.
  const all = sidebarDefaultWidth + rightPanelWidth + editorMinWidth * 2;
  assert.equal(rightPanelFitsWindow(all, sidebarDefaultWidth, true, true), true);
  assert.equal(rightPanelFitsWindow(all - 1, sidebarDefaultWidth, true, true), false);
  for (const width of [480, 700, 856, 1120, 1400]) {
    if (rightPanelFitsWindow(width, sidebarDefaultWidth, true, true)) {
      assert.ok(splitFitsWindow(width, sidebarDefaultWidth, true), `panel outlived the split at ${width}`);
    }
    if (splitFitsWindow(width, sidebarDefaultWidth, true)) {
      assert.ok(sidebarFitsWindow(width, sidebarDefaultWidth), `split outlived the sidebar at ${width}`);
    }
  }
});

test('the sash keeps both panes at a readable width', () => {
  const { editorMinWidth } = designTokens.layout;
  const wide = editorMinWidth * 4;
  assert.equal(clampSplitRatio(0.5, wide), 0.5);
  assert.equal(clampSplitRatio(0.4, wide), 0.4);
  // Neither pane may fall below one text column.
  assert.equal(clampSplitRatio(0, wide), 0.25);
  assert.equal(clampSplitRatio(1, wide), 0.75);
  // A row with room for exactly two columns pins the sash to the middle.
  assert.equal(clampSplitRatio(0.2, editorMinWidth * 2), 0.5);
  assert.equal(clampSplitRatio(0.5, 0), 0.5);
});

test('notes open in the pane the user last worked in, and never twice at once', async () => {
  settingsStore.setWindowWidth(1600);
  settingsStore.sidebarCollapsed = true;
  tabsStore.resetTabs();
  await tabsStore.openNoteInTab('A.md');
  await tabsStore.openNoteInTab('B.md');
  assert.equal(tabsStore.activeTabPath, 'B.md');

  // Opening a note on the right makes the second pane the one that takes the next note.
  await openInSplit('A.md');
  assert.equal(settingsStore.splitMode, 'note');
  assert.equal(settingsStore.splitNotePath, 'A.md');
  assert.equal(settingsStore.activePane, 'secondary');
  assert.equal(paneShowing('A.md'), 'secondary');
  assert.equal(paneShowing('B.md'), 'primary');

  // A third note replaces what the second pane shows, leaving the first pane alone.
  await openInActivePane('C.md');
  assert.equal(settingsStore.splitNotePath, 'C.md');
  assert.equal(tabsStore.activeTabPath, 'B.md');

  // Asking the second pane for the note the first pane shows swaps the two panes.
  await openInActivePane('B.md');
  assert.equal(settingsStore.splitNotePath, 'B.md');
  assert.equal(tabsStore.activeTabPath, 'C.md');

  // The same from the other side: the first pane takes the note and hands back its own.
  settingsStore.setActivePane('primary');
  await openInActivePane('B.md');
  assert.equal(tabsStore.activeTabPath, 'B.md');
  assert.equal(settingsStore.splitNotePath, 'C.md');

  settingsStore.closeSplit();
  assert.equal(settingsStore.splitVisible, false);
  assert.equal(settingsStore.activePane, 'primary');
  assert.equal(paneShowing('C.md'), null);
});

test('the split pane follows renames and empties when its note closes', async () => {
  settingsStore.setWindowWidth(1600);
  settingsStore.sidebarCollapsed = true;
  tabsStore.resetTabs();
  await tabsStore.openNoteInTab('Work/Report.md');
  await tabsStore.openNoteInTab('Journal.md');
  await openInSplit('Work/Report.md');
  assert.equal(settingsStore.splitNotePath, 'Work/Report.md');

  // A renamed note, and a renamed folder, carry the second pane with them.
  tabsStore.updatePathsAfterRename('Work/Report.md', 'Work/Summary.md');
  assert.equal(settingsStore.splitNotePath, 'Work/Summary.md');
  tabsStore.updatePathsAfterRename('Work', 'Archive');
  assert.equal(settingsStore.splitNotePath, 'Archive/Summary.md');

  // Closing the note leaves the pane open and empty, so the sash stays put.
  await tabsStore.closeTab('Archive/Summary.md');
  assert.equal(settingsStore.splitMode, 'note');
  assert.equal(settingsStore.splitNotePath, null);

  // Deleting a note clears a pane showing it.
  await openInSplit('Journal.md');
  tabsStore.removeTabsUnderPath('Journal.md');
  assert.equal(settingsStore.splitNotePath, null);

  // Switching vaults closes the split with the tabs.
  await tabsStore.openNoteInTab('Other.md');
  await openInSplit('Second.md');
  tabsStore.resetTabs();
  assert.equal(settingsStore.splitMode, 'off');
});

test('toggling the split picks the note worked in before this one', async () => {
  settingsStore.setWindowWidth(1600);
  settingsStore.sidebarCollapsed = true;
  tabsStore.resetTabs();
  toggleSplitNote();
  // With nothing open the pane opens empty rather than refusing.
  assert.equal(settingsStore.splitMode, 'note');
  assert.equal(settingsStore.splitNotePath, null);
  settingsStore.closeSplit();

  await tabsStore.openNoteInTab('A.md');
  await tabsStore.openNoteInTab('B.md');
  toggleSplitNote();
  assert.equal(settingsStore.splitNotePath, 'A.md');
  toggleSplitNote();
  assert.equal(settingsStore.splitMode, 'off');

  // The preview mode takes no note of its own and replaces an open split.
  settingsStore.openSplitPreview();
  assert.equal(settingsStore.splitMode, 'preview');
  assert.equal(settingsStore.splitNotePath, null);
  assert.equal(settingsStore.activePane, 'primary');
  settingsStore.closeSplit();
});

test('a window too narrow for two columns hides the split without forgetting it', async () => {
  settingsStore.setWindowWidth(1600);
  settingsStore.sidebarCollapsed = true;
  tabsStore.resetTabs();
  await tabsStore.openNoteInTab('A.md');
  await openInSplit('B.md');
  assert.equal(settingsStore.splitVisible, true);

  settingsStore.setWindowWidth(designTokens.layout.editorMinWidth * 2 - 1);
  assert.equal(settingsStore.splitAutoHidden, true);
  assert.equal(settingsStore.splitVisible, false);
  assert.equal(settingsStore.splitMode, 'note');
  // The pane that is off screen never takes a note.
  assert.equal(paneShowing('B.md'), null);

  settingsStore.setWindowWidth(1600);
  assert.equal(settingsStore.splitVisible, true);

  // Focus modes show one note at a time.
  settingsStore.setFocusMode('minimal');
  assert.equal(settingsStore.splitVisible, false);
  settingsStore.exitFocusMode();
  assert.equal(settingsStore.splitVisible, true);
  settingsStore.closeSplit();
});

test('the diff pairs unchanged lines and marks what a version would change', () => {
  const older = 'title\nalpha\nbeta\ngamma\n';
  const newer = 'title\nalpha\nbeta two\ngamma\ndelta\n';
  const lines = diffLines(older, newer);
  assert.deepEqual(
    lines.map((l) => `${l.kind}:${l.text}`),
    ['same:title', 'same:alpha', 'del:beta', 'add:beta two', 'same:gamma', 'add:delta']
  );
  assert.deepEqual(diffSummary(lines), { added: 2, removed: 1 });

  // Line numbers point into the text each side came from.
  const removed = lines.find((l) => l.kind === 'del');
  const added = lines.filter((l) => l.kind === 'add');
  assert.equal(removed?.oldLine, 3);
  assert.equal(added[0].newLine, 3);
  assert.equal(added[1].newLine, 5);

  // Identical text has nothing to show, and a trailing newline is not a line of its own.
  assert.deepEqual(diffSummary(diffLines(older, older)), { added: 0, removed: 0 });
  assert.deepEqual(diffSummary(diffLines('one\ntwo', 'one\ntwo\n')), { added: 0, removed: 0 });
  // Windows line endings compare equal to Unix ones.
  assert.deepEqual(diffSummary(diffLines('a\r\nb\r\n', 'a\nb\n')), { added: 0, removed: 0 });
  // An empty note on either side is all additions or all removals.
  assert.deepEqual(diffSummary(diffLines('', 'a\nb')), { added: 2, removed: 0 });
  assert.deepEqual(diffSummary(diffLines('a\nb', '')), { added: 0, removed: 2 });
});

test('the diff hides long runs of unchanged lines around each change', () => {
  const older = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n');
  const newer = older.replace('line 15', 'line fifteen');
  const rows = collapseUnchanged(diffLines(older, newer), 2);

  // Two gaps: before the change and after it, with the context lines kept between them.
  const gaps = rows.filter((r) => r.kind === 'gap');
  assert.equal(gaps.length, 2);
  assert.deepEqual(
    rows.filter((r) => r.kind !== 'gap').map((r) => `${r.kind}:${r.text}`),
    [
      'same:line 13',
      'same:line 14',
      'del:line 15',
      'add:line fifteen',
      'same:line 16',
      'same:line 17',
    ]
  );
  // Every line is accounted for, hidden or shown.
  const shown = rows.filter((r) => r.kind !== 'gap').length;
  const hidden = gaps.reduce((sum, gap) => sum + (gap.kind === 'gap' ? gap.count : 0), 0);
  assert.equal(shown + hidden, diffLines(older, newer).length);

  // Nothing to hide in a short note.
  assert.equal(collapseUnchanged(diffLines('a', 'b'), 2).some((r) => r.kind === 'gap'), false);
});

test('the title bar gives up its labels below the compact width', () => {
  const compactAt = designTokens.layout.titleBarCompactWidth;
  assert.equal(titleBarIsCompact(compactAt), false);
  assert.equal(titleBarIsCompact(compactAt - 1), true);
  // The narrowest window the user can drag to must still be a compact one.
  assert.equal(titleBarIsCompact(designTokens.layout.windowMinWidth), true);
});

test('tray and close-button settings reach the backend once per change', async () => {
  const calls: string[] = [];
  systemControl.configureWindow = async (tray, hide) => {
    calls.push(`${tray}:${hide}`);
    if (tray && hide) throw new Error('Cannot change the tray icon');
  };
  settingsStore.trayEnabled = true;
  settingsStore.closeAction = 'quit';
  await systemStore.syncWindowBehavior();
  await systemStore.syncWindowBehavior();
  assert.deepEqual(calls, ['true:false']);
  assert.equal(systemStore.trayError, '');

  settingsStore.closeAction = 'tray';
  await systemStore.syncWindowBehavior();
  assert.deepEqual(calls, ['true:false', 'true:true']);
  assert.equal(systemStore.trayError, 'Cannot change the tray icon');
  assert.equal(settingsStore.trayEnabled, true);
  assert.equal(settingsStore.closeAction, 'quit');

  // A failed change is not recorded as applied, so the next sync retries it.
  settingsStore.trayEnabled = false;
  settingsStore.closeAction = 'quit';
  await systemStore.syncWindowBehavior();
  assert.deepEqual(calls, ['true:false', 'true:true', 'false:false']);
  assert.equal(systemStore.trayError, '');
});

test('the AI note tree marks mixed folders and ignores blocked notes', () => {
  const folder = (shared: boolean, notes: [string, boolean, boolean][]) => buildAccessTree({
    vaultShared: false,
    folders: [{path: 'Work', shared}],
    notes: notes.map(([path, noteShared, blocked]) => ({path, shared: noteShared, blocked})),
  });
  const full = folder(true, [['Work/A.md', true, false], ['Work/B.md', false, true]]);
  assert.equal(full.children[0].state, 'all');
  assert.equal(full.state, 'some');
  // Every note selected one by one still leaves out notes added later.
  assert.equal(folder(false, [['Work/A.md', true, false]]).children[0].state, 'some');
  assert.equal(folder(false, [['Work/A.md', false, false]]).state, 'none');
  assert.equal(folder(true, [['Work/A.md', false, false]]).children[0].state, 'some');
  const counted = folder(false, [['Work/A.md', true, false], ['Work/B.md', false, false], ['Work/C.md', false, true]]);
  assert.deepEqual([counted.children[0].shared, counted.children[0].total], [1, 2]);
  const ordered = folder(false, [['Alpha.md', false, false], ['Work/A.md', false, false]]);
  assert.deepEqual(ordered.children.map((row) => row.name), ['Work', 'Alpha.md']);
});

test('answers number their citations in the order cited and keep other brackets as text', () => {
  const source = (path: string, line: number) => ({chunk: {path, line, heading: '', text: ''}, score: 1});
  const sources = [source('A.md', 1), source('A.md', 12), source('R&D [old].md', 2), source('A.md', 1)];
  const {parts, sources: cited} = citeAnswer(
    'First [A.md:12]. Both [A.md:12, R&amp;D [old].md:2] [[A.md:1]] not [x] or [A.md:99] [A.md:1 draft]', sources);
  assert.deepEqual(parts.map((part) => typeof part === 'string' ? part : part.number), [
    'First ', 1, '. Both ', 1, 2, ' [', 3, '] not [x] or [A.md:99] [A.md:1 draft]',
  ]);
  assert.deepEqual(cited.map((c) => c.location), ['A.md:12', 'R&D [old].md:2', 'A.md:1']);
  const uncited = citeAnswer('No citations', sources);
  assert.deepEqual([uncited.parts, uncited.sources.map((c) => c.number)], [['No citations'], [1, 2, 3]]);
});

test('AI targets skip frontmatter and results apply as one undoable step', () => {
  const doc = '---\ntags: [a]\n---\nFirst line\nSecond line';
  let state = EditorState.create({doc, extensions:[history()], selection:{anchor:20, head:30}});
  const note = aiTargetRange(state, 'note')!;
  assert.equal(note.text, 'First line\nSecond line');
  assert.equal(aiTargetRange(state, 'selection')!.text, doc.slice(20, 30));
  assert.equal(aiTargetRange(EditorState.create({doc:'  \n'}), 'note'), null);

  state = state.update(aiResultChange(state, note, 'Primera\nSegunda', 'replace')).state;
  assert.equal(state.doc.toString(), '---\ntags: [a]\n---\nPrimera\nSegunda');
  let undone: EditorState | null = null;
  undo({state, dispatch: (tr) => {undone = tr.state;}});
  assert.equal(undone!.doc.toString(), doc);
});

test('AI results insert below as their own paragraph', () => {
  const below = (doc: string, from: number, to: number) => {
    const state = EditorState.create({doc});
    return state.update(aiResultChange(state, {from, to}, ' Summary ', 'below')).state.doc.toString();
  };
  assert.equal(below('Alpha', 0, 5), 'Alpha\n\nSummary');
  assert.equal(below('Alpha\nBeta', 0, 5), 'Alpha\n\nSummary\n\nBeta');
  assert.equal(below('Alpha\n\nBeta', 0, 6), 'Alpha\n\nSummary\n\nBeta');
  assert.equal(below('Alpha\n', 0, 6), 'Alpha\n\nSummary\n');
});

test('AI menu opens centered and stays within the viewport', () => {
  const menu = {width: 440, height: 380};
  const viewport = {width: 1200, height: 800};
  assert.deepEqual(aiPopoverPosition(menu, viewport), {left:380,top:210});
  assert.deepEqual(aiPopoverPosition({width:440,height:560}, viewport), {left:380,top:120});
  // A long preview must not push controls out of reach on a small window.
  const small = {width:320,height:480};
  const bounded = {width:296,height:456};
  assert.deepEqual(aiPopoverPosition(bounded, small), {left:12,top:12});
});

test('a moved AI menu stays within bounds after dragging or resizing', () => {
  const menu = {width:440,height:380};
  const viewport = {width:1200,height:800};
  assert.deepEqual(clampAiPopoverPosition({left:250,top:120},menu,viewport), {left:250,top:120});
  assert.deepEqual(clampAiPopoverPosition({left:-200,top:-300},menu,viewport), {left:12,top:12});
  assert.deepEqual(clampAiPopoverPosition({left:5000,top:5000},menu,viewport), {left:748,top:408});
  assert.deepEqual(clampAiPopoverPosition({left:748,top:408},menu,{width:640,height:460}), {left:188,top:68});
});

function moveTestSnapshot(): VaultSnapshot {
  const node = (relPath: string, kind: 'file' | 'folder', children: VaultNode[] = []): VaultNode => ({
    relPath, name:relPath.split('/').pop()!, kind, children, modifiedMs:0, createdMs:0,
  });
  return {rootPath:'move-test-vault',name:'Move test',noteCount:3,tree:[
    node('A.md','file'), node('Taken.md','file'),
    node('Folder','folder',[
      node('Folder/Taken.md','file'), node('Folder/Nested','folder'),
    ]),
  ]};
}

test('note moves retain filenames and reject collisions and missing destinations', () => {
  const {tree} = moveTestSnapshot();
  assert.equal(noteMoveDestination(tree,'A.md','Folder'), 'Folder/A.md');
  assert.equal(noteMoveDestination(tree,'A.md','Folder/Nested'), 'Folder/Nested/A.md');
  assert.equal(noteMoveDestination(tree,'Folder/Taken.md','Folder/Nested'), 'Folder/Nested/Taken.md');
  assert.equal(noteMoveDestination(tree,'A.md',''), null);
  assert.equal(noteMoveDestination(tree,'Folder/Taken.md','Folder'), null);
  assert.throws(()=>noteMoveDestination(tree,'Taken.md','Folder'), /already exists/);
  assert.throws(()=>noteMoveDestination(tree,'Folder/Taken.md',''), /already exists/);
  assert.throws(()=>noteMoveDestination(tree,'A.md','missing'), /destination folder/);
  assert.throws(()=>noteMoveDestination(tree,'missing.md','Folder'), /dragged note/);
  assert.throws(()=>noteMoveDestination(tree,'Folder',''), /dragged note/);
});

test('dropping an open note saves its edits before moving and follows its new path', async () => {
  const oldSnapshot = vaultStore.vaultSnapshot;
  const oldSave = control.save;
  const oldRename = control.rename;
  const snapshot = moveTestSnapshot();
  dirtyTab();
  vaultStore.vaultSnapshot = snapshot;
  const calls: string[] = [];
  control.save = async (path,content) => {calls.push(`save:${path}:${content}`);return {relPath:path,title:path,content};};
  control.rename = async (oldRelPath,newRelPath) => {
    calls.push(`move:${oldRelPath}:${newRelPath}`);
    return {oldRelPath,newRelPath,snapshot};
  };
  try {
    assert.equal(await vaultStore.moveNoteIntoFolder('A.md','Folder',snapshot.rootPath), true);
    assert.deepEqual(calls,['save:A.md:unsaved','move:A.md:Folder/A.md']);
    assert.equal(tabsStore.activeTabPath,'Folder/A.md');
    assert.equal(tabsStore.openTabs[0].content,'unsaved');
    assert.equal(tabsStore.openTabs[0].dirty,false);
    assert.equal(await vaultStore.moveNoteIntoFolder('A.md','',snapshot.rootPath),false);
    assert.equal(await vaultStore.moveNoteIntoFolder('A.md','Folder','another-vault'),false);
    assert.equal(calls.length,2);
  } finally {
    control.save = oldSave;
    control.rename = oldRename;
    vaultStore.vaultSnapshot = oldSnapshot;
    tabsStore.resetTabs();
  }
});

test('note drops preserve the original path when saving or moving fails or the vault switches', async () => {
  const oldSnapshot = vaultStore.vaultSnapshot;
  const oldSave = control.save;
  const oldRename = control.rename;
  const snapshot = moveTestSnapshot();
  let renames = 0;
  control.rename = async () => {renames++;throw Error('destination already exists');};
  try {
    dirtyTab();
    vaultStore.vaultSnapshot = snapshot;
    control.save = async () => {throw Error('disk full');};
    assert.equal(await vaultStore.moveNoteIntoFolder('A.md','Folder',snapshot.rootPath),false);
    assert.equal(renames,0);
    assert.equal(tabsStore.openTabs[0].dirty,true);
    control.save = async (path,content) => ({relPath:path,title:path,content});
    assert.equal(await vaultStore.moveNoteIntoFolder('A.md','Folder',snapshot.rootPath),false);
    assert.equal(renames,1);
    assert.equal(tabsStore.activeTabPath,'A.md');

    dirtyTab();
    let finish!: () => void;
    const waiting = new Promise<void>((resolve) => {finish=resolve;});
    control.save = async (path,content) => {await waiting;return {relPath:path,title:path,content};};
    const moving = vaultStore.moveNoteIntoFolder('A.md','Folder',snapshot.rootPath);
    vaultStore.vaultSnapshot = {...snapshot,rootPath:'different-vault'};
    finish();
    assert.equal(await moving,false);
    assert.equal(renames,1);
    assert.equal(tabsStore.activeTabPath,'A.md');
  } finally {
    control.save = oldSave;
    control.rename = oldRename;
    vaultStore.vaultSnapshot = oldSnapshot;
    tabsStore.resetTabs();
  }
});

test('AI selections retain full-document protection context', () => {
  const selection = (doc: string, text: string) => aiTargetRange(EditorState.create({
    doc, selection: {anchor: doc.indexOf(text), head: doc.indexOf(text) + text.length},
  }), 'selection');
  for (const doc of [
    '```sh\nsecret_command\n```',
    '> ```sh\n> secret_command\n> ```',
    'Intro\n\n    secret_command\n',
    'Run `secret_command` now.',
    'Run `first\nsecret_command` now.',
    'See [[secret_command]].',
    'See [guide](secret_command).',
    '[guide]: /secret_command.md',
    'Math $secret_command$ here.',
    '$$\nsecret_command\n$$',
    'Tagged #secret_command today.',
  ]) {
    assert.throws(() => selection(doc, 'secret_command'), /protected Markdown/, doc);
  }
  assert.throws(() => selection('---\ntitle: secret\n---\nBody', 'secret'), /note properties/);
  assert.equal(selection('Read `code` today.', 'Read `code`')?.text, 'Read `code`');
  assert.equal(selection('```sh\ncode\n```', '```sh\ncode\n```')?.text, '```sh\ncode\n```');
  assert.equal(selection('Read `code` today.', 'today')?.text, 'today');
});

test('AI settings serialize overlapping edits and recover after a failed save', async () => {
  const originalStatus = aiStore.status;
  const originalSave = aiControl.saveConfig;
  const config: AiConfig = {
    enabled: true, provider: 'openai-compatible', styleInstructions: '',
    askVaultEnabled: false, embeddingProvider: 'openai-compatible', embeddingModel: '', embeddingBaseUrl: null,
    openaiCompatible: {baseUrl:'https://old.example',model:'old'},
    anthropic: {baseUrl:'https://anthropic.example',model:'a'},
    ollama: {baseUrl:'http://localhost:11434',model:'o'},
  };
  const status: AiStatus = {config,keys:[],credentialStore:'mock',defaultStyleInstructions:''};
  aiStore.status = status;
  const pending: Array<{config: AiConfig; resolve: (status: AiStatus) => void}> = [];
  aiControl.saveConfig = (config) => new Promise((resolve) => pending.push({config,resolve}));
  try {
    const url = aiStore.setEndpointField('openai-compatible', 'baseUrl', 'https://new.example');
    const model = aiStore.setEndpointField('openai-compatible', 'model', 'new-model');
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(pending.length, 1);
    pending[0].resolve({...status,config:pending[0].config});
    await url;
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(pending.length, 2);
    assert.equal(pending[1].config.openaiCompatible.baseUrl, 'https://new.example');
    pending[1].resolve({...status,config:pending[1].config});
    await model;
    assert.deepEqual(aiStore.status!.config.openaiCompatible, {baseUrl:'https://new.example',model:'new-model'});

    let calls = 0;
    aiControl.saveConfig = async (config) => {
      if (++calls === 1) throw new Error('disk full');
      return {...status,config};
    };
    const failed = aiStore.setEndpointField('openai-compatible', 'model', 'rejected');
    const next = aiStore.updateConfig((c) => {c.styleInstructions = 'Be direct.';});
    await assert.rejects(failed, /disk full/);
    await next;
    assert.equal(aiStore.status!.config.openaiCompatible.model, 'new-model');
    assert.equal(aiStore.status!.config.styleInstructions, 'Be direct.');
  } finally {
    aiControl.saveConfig = originalSave;
    aiStore.status = originalStatus;
  }
});

test('AI store ignores late results after cancel and reports errors', async () => {
  let release: (r: AiResult) => void = () => {};
  aiControl.run = (req) => new Promise((resolve) => {
    release = (r) => resolve({...r, operationId: req.operationId});
  });
  const pending = aiStore.start({kind:'summarize'}, 'text');
  assert.equal(aiStore.run.phase, 'running');
  aiStore.cancel();
  assert.equal(aiStore.run.phase, 'idle');
  assert.equal(aiControl.cancels.length, 1);
  release({operationId:'', text:'late', provider:'ollama', model:'m', usage:{inputTokens:null, outputTokens:null}});
  await pending;
  assert.equal(aiStore.run.phase, 'idle');

  aiControl.run = async () => {throw 'The provider rejected the API key. (HTTP 401)';};
  await aiStore.start({kind:'rewrite', style:'polish'}, 'text');
  assert.deepEqual(aiStore.run, {phase:'error', message:'The provider rejected the API key. (HTTP 401)'});
  aiStore.panelOperation = 'translate';
  aiStore.targetLanguage = ' German ';
  assert.deepEqual(aiStore.operation(), {kind:'translate', targetLanguage:'German'});
});

test('saved AI rewrite choices migrate Clearer to Polish and retain distinct actions', () => {
  const previous = aiStore.rewriteStyle;
  const operation = aiStore.panelOperation;
  try {
    aiStore.panelOperation = 'rewrite';
    for (const [saved, expected] of [
      ['clearer', 'polish'], ['polish', 'polish'], ['shorter', 'shorter'],
      ['grammar', 'grammar'], ['formal', 'formal'], ['casual', 'casual'],
      [null, 'polish'], ['unknown', 'polish'], ['toString', 'polish'],
    ] as const) {
      aiStore.setRewriteStyle(normalizeRewriteStyle(saved));
      assert.deepEqual(aiStore.operation(), {kind:'rewrite',style:expected});
    }
  } finally {
    aiStore.setRewriteStyle(previous);
    aiStore.panelOperation = operation;
  }
});

test('AI command tabs retain independent results and errors when switching screens', async () => {
  const originalRun = aiControl.run;
  const originalStatus = aiStore.status;
  aiStore.status = {
    config: {
      enabled: true, provider: 'ollama', styleInstructions: '', askVaultEnabled: false,
      embeddingProvider: 'ollama', embeddingModel: '', embeddingBaseUrl: null,
      openaiCompatible: {baseUrl: 'http://localhost', model: 'm'},
      anthropic: {baseUrl: 'http://localhost', model: 'm'},
      ollama: {baseUrl: 'http://localhost', model: 'm'},
    }, keys: [], credentialStore: 'mock', defaultStyleInstructions: '',
  };
  aiStore.closePanel();
  const cancelledBefore = aiControl.cancels.length;
  aiControl.run = async (request) => {
    if (request.operation.kind === 'summarize') throw Error('Summary failed');
    return {operationId:request.operationId,text:`${request.operation.kind} result`,provider:'ollama',model:'m',usage:{inputTokens:null,outputTokens:null}};
  };
  try {
    await aiStore.start({kind:'rewrite',style:'polish'}, 'first selection');
    await aiStore.start({kind:'translate',targetLanguage:'French'}, 'whole note');
    await aiStore.start({kind:'summarize'}, 'whole note');
    assert.deepEqual(aiStore.run,{phase:'error',message:'Error: Summary failed'});
    aiStore.openPanel('rewrite');
    assert.equal(aiStore.run.phase,'done');
    assert.equal(aiStore.run.phase === 'done' && aiStore.run.result.text,'rewrite result');
    aiStore.openPanel('translate');
    assert.equal(aiStore.run.phase === 'done' && aiStore.run.result.text,'translate result');
    aiStore.run = {phase:'idle'};
    aiStore.panelOperation = 'rewrite';
    assert.equal(aiStore.run.phase,'done');
    aiStore.panelOperation = 'summarize';
    assert.equal(aiStore.run.phase,'error');
    assert.equal(aiControl.cancels.length,cancelledBefore);
  } finally {
    aiStore.closePanel();
    aiControl.run = originalRun;
    aiStore.status = originalStatus;
  }
});

test('AI requests finish in their own tabs and closing cancels all hidden requests', async () => {
  const originalRun = aiControl.run;
  aiStore.closePanel();
  const requests: Array<{id:string;resolve:()=>void}> = [];
  aiControl.run = (req) => new Promise((resolve) => requests.push({id:req.operationId,resolve:()=>resolve({
    operationId:req.operationId,text:req.operation.kind,provider:'ollama',model:'m',usage:{inputTokens:null,outputTokens:null},
  })}));
  try {
    const rewrite = aiStore.start({kind:'rewrite',style:'polish'},'text');
    const translate = aiStore.start({kind:'translate',targetLanguage:'French'},'text');
    requests[0].resolve();
    await rewrite;
    assert.equal(aiStore.panelOperation,'translate');
    assert.equal(aiStore.run.phase,'running');
    aiStore.panelOperation = 'rewrite';
    assert.equal(aiStore.run.phase === 'done' && aiStore.run.result.text,'rewrite');
    const summary = aiStore.start({kind:'summarize'},'text');
    aiStore.panelOperation = 'rewrite';
    aiStore.closePanel();
    assert.ok(aiControl.cancels.includes(requests[1].id));
    assert.ok(aiControl.cancels.includes(requests[2].id));
    requests[1].resolve();
    requests[2].resolve();
    await Promise.all([translate,summary]);
    for (const kind of ['rewrite','translate','summarize'] as const) {
      aiStore.panelOperation = kind;
      assert.equal(aiStore.run.phase,'idle');
    }
  } finally {
    aiStore.closePanel();
    aiControl.run = originalRun;
  }
});

test('UI language follows the first supported OS language and falls back to English', () => {
  assert.equal(matchSystemLocale(['es-MX', 'en-US']), 'es');
  assert.equal(matchSystemLocale(['fr-FR', 'en-GB']), 'en');
  assert.equal(matchSystemLocale(['pt-BR']), 'en');
  assert.equal(matchSystemLocale([]), 'en');
});

test('changing the UI language switches messages without a reload', () => {
  try {
    i18n.setPreference('es');
    assert.equal(m.common_cancel(), 'Cancelar');
    assert.equal(m.word_count({ count: 1 }), '1 palabra');
    assert.equal(m.word_count({ count: 3 }), '3 palabras');
    i18n.setPreference('en');
    assert.equal(m.common_cancel(), 'Cancel');
    assert.equal(m.word_count({ count: 1 }), '1 word');
  } finally {
    i18n.setPreference('system');
  }
});

test('markup slots split messages around their placeholders', () => {
  assert.deepEqual(splitSlots(m.search_no_match({ query: SLOT }, { locale: 'en' })), ['No notes matched ', '.']);
  assert.deepEqual(
    splitSlots(m.settings_vault_languages_desc({ lang: SLOT, skip: SLOT }, { locale: 'es' })),
    ['Cámbialos por nota con ', ' u omite una nota con ', '.']
  );
});

test('every English message has a Spanish translation with the same placeholders in the same order', () => {
  const placeholders = (value: unknown) => [...JSON.stringify(value).matchAll(/\{(\w+)\}/g)].map((match) => match[1]);
  const { $schema: _en, ...english } = enMessages as Record<string, unknown>;
  const { $schema: _es, ...spanish } = esMessages as Record<string, unknown>;
  assert.deepEqual(Object.keys(spanish).sort(), Object.keys(english).sort());
  for (const [key, value] of Object.entries(english)) {
    // Templates place markup slots in English order, so the order must match too.
    assert.deepEqual(placeholders(spanish[key]), placeholders(value), key);
  }
});

test('locale refresh rebuilds existing preview widgets without an edit or cursor move', () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
  const constructors: any[] = [];
  const original = ViewPlugin.fromClass;
  const capture = mock.method(ViewPlugin, 'fromClass', (cls: any, spec: any) => {
    if (spec?.decorations) constructors.push(cls);
    return original.call(ViewPlugin, cls, spec);
  });
  const plugins: any[] = [];
  const widgets = (set: any) => {
    const result: any[] = [];
    set.between(0, 10000, (_from: number, _to: number, value: any) => {
      if (value.spec.widget?.locale) result.push(value.spec.widget);
    });
    return result;
  };
  try {
    i18n.setPreference('en');
    const extensions = [
      markdown({ base: markdownLanguage }),
      createLivePreviewExtension({ editingMode: 'live', dimInactiveParagraphs: false, typewriterScrolling: false }),
      createCalcExtension(),
    ];
    const state = EditorState.create({
      doc: 'Cursor\n\n- [ ] Task 📅 2026-12-25\n\n[[Target]]\n\n![Image](test.png)\n\n2+2=\n\n```calc\n1/0\n```\n\n$$\nx^2\n$$',
      extensions,
    });
    const view = { state, visibleRanges: [{ from: 0, to: state.doc.length }] };
    plugins.push(...constructors.map((cls) => new cls(view)));
    const before = plugins.flatMap((plugin) => widgets(plugin.decorations));
    const blockWidgets = (s: EditorState) => s.facet(EditorView.decorations)
      .filter((value) => typeof value !== 'function').flatMap(widgets);
    const blocksBefore = blockWidgets(state);
    for (const name of ['TaskCheckboxWidget', 'WikiLinkWidget', 'ImageEmbedWidget', 'DueChipWidget', 'InlineResultWidget', 'BlockResultWidget']) {
      assert.ok(before.some((widget) => widget.constructor.name === name), name);
    }
    assert.ok(blocksBefore.some((widget) => widget.constructor.name === 'RichBlockWidget'));
    i18n.setPreference('es');
    const transaction = state.update({ effects: refreshEditorLocale.of() });
    view.state = transaction.state;
    for (const plugin of plugins) plugin.update({
      view, state: transaction.state, startState: state, transactions: [transaction],
      docChanged: false, selectionSet: false, viewportChanged: false,
    });
    const after = plugins.flatMap((plugin) => widgets(plugin.decorations));
    assert.equal(after.length, before.length);
    for (let index = 0; index < after.length; index++) {
      assert.equal(after[index].locale, 'es');
      assert.equal(before[index].eq(after[index]), false, before[index].constructor.name);
    }
    const blocksAfter = blockWidgets(transaction.state);
    assert.equal(blocksAfter.length, blocksBefore.length);
    assert.equal(blocksBefore[0].eq(blocksAfter[0]), false);
    assert.strictEqual(transaction.state.doc, state.doc);
    assert.strictEqual(transaction.state.selection, state.selection);
  } finally {
    for (const plugin of plugins) plugin.destroy?.();
    capture.mock.restore();
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else Reflect.deleteProperty(globalThis, 'window');
    i18n.setPreference('system');
  }
});

test('locale refresh preserves unsaved text, undo history, folds, and outline zoom', () => {
  try {
    i18n.setPreference('en');
    let state = EditorState.create({ doc: '- Parent\n  - Child\n\nEnd', extensions: [markdown(), history(), createOutlinerExtension()] });
    state = state.update({ changes: { from: state.doc.length, insert: ' unsaved' } }).state;
    state = state.update(zoomIntoItem(state)!).state;
    const range = foldable(state, 0, state.doc.line(1).to)!;
    state = state.update({ effects: foldEffect.of(range) }).state;
    const before = state;
    i18n.setPreference('es');
    state = state.update({ effects: refreshEditorLocale.of() }).state;
    assert.strictEqual(state.doc, before.doc);
    assert.deepEqual(zoomedRange(state), zoomedRange(before));
    assert.equal(foldedRanges(state).size, 1);
    assert.equal(undoDepth(state), 1);
    const zoomWidgets = state.facet(EditorView.decorations).filter((value) => typeof value !== 'function');
    let translated = false;
    for (const decorations of zoomWidgets) decorations.between(0, state.doc.length, (_from, _to, value) => {
      if (value.spec.widget?.constructor.name === 'ZoomBarWidget') translated = value.spec.widget.locale === 'es';
    });
    assert.equal(translated, true);
  } finally { i18n.setPreference('system'); }
});

test('fold tooltips translate their action and retain the keyboard shortcut', () => {
  try {
    i18n.setPreference('es');
    assert.equal(foldCaretAttributes(false).title, `Plegar el elemento (${isMac ? 'Cmd+Option+[' : 'Ctrl+Shift+['})`);
    assert.equal(foldCaretAttributes(true).title, `Desplegar el elemento (${isMac ? 'Cmd+Option+]' : 'Ctrl+Shift+]'})`);
    const spanish = new FoldCaretWidget(0, 10, false);
    i18n.setPreference('en');
    assert.equal(spanish.eq(new FoldCaretWidget(0, 10, false)), false);
  } finally { i18n.setPreference('system'); }
});

test('Spanish clipboard and selection messages handle one line and one character', () => {
  const locale = { locale: 'es' as const };
  const details = { lines: m.line_count({ count: 1 }, locale), chars: m.character_count({ count: 1 }, locale), mode: 'sin formato' };
  assert.equal(m.status_copied(details, locale), 'Texto copiado: 1 línea (1 carácter) en modo sin formato');
  assert.equal(m.status_cut(details, locale), 'Texto cortado: 1 línea (1 carácter) en modo sin formato');
  assert.equal(m.status_pasted_plain({ ...details, shortcut: 'Ctrl+Shift+V' }, locale), 'Texto pegado: 1 línea (1 carácter) como texto sin formato (Ctrl+Shift+V)');
  assert.equal(m.status_selected({ count: 1 }, locale), '1 seleccionado');
  assert.equal(m.status_selected({ count: 2 }, locale), '2 seleccionados');
  assert.equal(m.character_count({ count: 2 }, locale), '2 caracteres');
  assert.equal(m.line_count({ count: 2 }, locale), '2 líneas');
});

test('diagram error caches keep the language they were rendered in', async () => {
  const source = 'invalid diagram for locale cache regression';
  try {
    i18n.setPreference('en');
    const english = await renderDiagram(source);
    assert.match(english, /Diagram error/);
    i18n.setPreference('es');
    assert.equal(cachedDiagram(source), undefined);
    const spanish = await renderDiagram(source);
    assert.match(spanish, /Error en el diagrama/);
    assert.equal(cachedDiagram(source), spanish);
    i18n.setPreference('en');
    assert.equal(cachedDiagram(source), english);
  } finally { i18n.setPreference('system'); }
});

test('find and replace labels translate and keep the $ placeholders', () => {
  try {
    const phrases = searchPhrases();
    assert.equal(phrases.Find, 'Find');
    assert.equal(phrases['replaced $ matches'], 'Replaced $ matches');
    i18n.setPreference('es');
    const spanish = searchPhrases();
    assert.deepEqual(Object.keys(spanish), Object.keys(phrases));
    assert.equal(spanish.Find, 'Buscar');
    assert.ok(spanish['replaced $ matches'].includes('$'));
    assert.ok(spanish['replaced match on line $'].includes('$'));
  } finally { i18n.setPreference('system'); }
});

test('callout markers parse type, fold sign, and title', () => {
  assert.deepEqual(
    { ...parseCalloutMarker('> [!warning]- Careful here')!, markerEnd: 0 },
    { type: 'warning', kind: 'warning', fold: '-', title: 'Careful here', markerEnd: 0 }
  );
  assert.equal(parseCalloutMarker('> [!NOTE]')?.kind, 'note');
  assert.equal(parseCalloutMarker('> [!summary]+')?.kind, 'abstract');
  assert.equal(parseCalloutMarker('> [!custom] Mine')?.kind, 'note');
  assert.equal(parseCalloutMarker('> [!note]no space'), null);
  assert.equal(parseCalloutMarker('> plain quote'), null);
  assert.equal(parseCalloutMarker('[!note] not quoted'), null);
});

test('callout titles use the localized default and fall back to the written type', () => {
  try {
    assert.equal(calloutTitle(parseCalloutMarker('> [!tip]')!), 'Tip');
    assert.equal(calloutTitle(parseCalloutMarker('> [!hint]')!), 'Tip');
    assert.equal(calloutTitle(parseCalloutMarker('> [!custom]')!), 'Custom');
    assert.equal(calloutTitle(parseCalloutMarker('> [!tip] Mine')!), 'Mine');
    i18n.setPreference('es');
    assert.equal(calloutTitle(parseCalloutMarker('> [!tip]')!), 'Consejo');
  } finally { i18n.setPreference('system'); }
});

test('callout fold range spans the quote lines after the title', () => {
  const state = EditorState.create({ doc: '> [!note]- Title\n> body\n> more\n\nafter' });
  assert.deepEqual(calloutFoldRange(state, 1), { from: 16, to: 30 });
  assert.equal(calloutFoldRange(EditorState.create({ doc: '> [!note]\n\nx' }), 1), null);
  assert.equal(calloutFoldRange(EditorState.create({ doc: '> a\n> [!note]\n> b' }), 2), null);
});

test('footnote references and definitions are told apart', () => {
  assert.deepEqual(findFootnoteRefs('Text[^1] and[^note].'), [
    { from: 4, to: 8, id: '1' },
    { from: 12, to: 19, id: 'note' },
  ]);
  assert.deepEqual(findFootnoteRefs('[^1]: the definition'), []);
  assert.deepEqual(findFootnoteRefs('escaped \\[^1]'), []);
  assert.deepEqual(findFootnoteRefs('slash \\\\[^1]'), [{ from: 8, to: 12, id: '1' }]);
  assert.deepEqual(findFootnoteRefs('see [^1]: later'), [{ from: 4, to: 8, id: '1' }]);
  assert.deepEqual(parseFootnoteDefinition('[^1]: the definition'), { id: '1', labelEnd: 5 });
  assert.equal(parseFootnoteDefinition('see [^1]: later'), null);
});

test('footnotes are numbered by first reference and skip code', () => {
  const doc = 'b[^B] a[^a] `[^z]` [^none] b[^b]\n\n```\n[^a]: fake\n```\n\n[^z]: z\n[^a]: A\n[^b]: B';
  const state = EditorState.create({ doc, extensions: markdown({ base: markdownLanguage }) });
  const { numbers, definitions } = indexFootnotes(state);
  assert.deepEqual([...numbers], [['b', 1], ['a', 2]]);
  assert.equal(definitions.get('a'), doc.indexOf('[^a]: A'));
  assert.equal(indexFootnotes(state), indexFootnotes(state));
});

test('templates fill date, time, title, and prompts in one pass', () => {
  const now = new Date(2026, 9, 19, 8, 5);
  const template = '{{title}} {{ date }} {{time}} {{prompt:Client}} {{prompt: Client }} {{prompt:Missing}}';
  assert.equal(
    fillTemplate(template, { now, title: 'Plan', prompts: { Client: 'Acme {{date}}' } }),
    'Plan 2026-10-19 08:05 Acme {{date}} Acme {{date}} '
  );
});

test('template prompts list each label once, in order of first use', () => {
  assert.deepEqual(
    findTemplatePrompts('{{prompt:Client}} {{date}} {{prompt:Topic}} {{prompt: Client}} {{prompt:}}'),
    ['Client', 'Topic']
  );
});

test('templates come from the templates folder and its subfolders only', () => {
  const file = (relPath: string) => ({
    name: relPath.split('/').pop()!, relPath, kind: 'file', modifiedMs: 0, createdMs: 0, children: [],
  }) as VaultNode;
  const files = [
    file('Templates/Meeting.md'), file('templates/Sub/Idea.md'), file('Templates/pic.png'),
    file('Templates.md'), file('Notes/Templates/Other.md'),
  ];
  assert.deepEqual(listTemplates(files, ' /Templates/ ').map((f) => f.relPath), [
    'Templates/Meeting.md', 'templates/Sub/Idea.md',
  ]);
  assert.deepEqual(listTemplates(files, ''), []);
});

test('reversing link edits restores the text and numbers positions in the new text', () => {
  const original = 'a [[Old]] b [[Old|x]]';
  const edits = [
    { from: 4, to: 7, expected: 'Old', insert: 'Newer name' },
    { from: 14, to: 17, expected: 'Old', insert: 'Newer name' },
  ];
  const apply = (text: string, list: typeof edits) => [...list].sort((a, b) => b.from - a.from)
    .reduce((out, e) => out.slice(0, e.from) + e.insert + out.slice(e.to), text);
  const updated = apply(original, edits);
  assert.equal(updated, 'a [[Newer name]] b [[Newer name|x]]');
  const reverse = reverseEdits(edits);
  assert.deepEqual(reverse.map((e) => [e.from, e.to]), [[4, 14], [21, 31]]);
  assert.equal(apply(updated, reverse), original);
});

test('link edits apply only while the text still matches', () => {
  const doc = EditorState.create({ doc: 'x [[Old]] y' }).doc;
  assert.equal(editsMatch(doc, [{ from: 4, to: 7, expected: 'Old', insert: 'New' }]), true);
  assert.equal(editsMatch(doc, [{ from: 4, to: 7, expected: 'Odd', insert: 'New' }]), false);
  assert.equal(editsMatch(doc, [{ from: 4, to: 50, expected: 'Old', insert: 'New' }]), false);
  assert.equal(editsMatch(doc, [
    { from: 4, to: 7, expected: 'Old', insert: 'a' },
    { from: 5, to: 6, expected: 'l', insert: 'b' },
  ]), false);
});


test('opening the only note on the right and closing the primary never duplicate a document', async () => {
  tabsStore.resetTabs(); settingsStore.setWindowWidth(1600); settingsStore.sidebarCollapsed = true;
  await tabsStore.openNoteInTab('Only.md');
  await openInSplit('Only.md');
  assert.equal(settingsStore.splitNotePath, 'Only.md');
  assert.equal(tabsStore.activeTabPath, null);
  settingsStore.closeSplit();
  await tabsStore.openNoteInTab('A.md'); await tabsStore.openNoteInTab('B.md');
  await openInSplit('A.md');
  await tabsStore.closeTab('B.md');
  assert.notEqual(tabsStore.activeTabPath, settingsStore.splitNotePath);
  assert.equal(tabsStore.activeTabPath, 'A.md');
  tabsStore.resetTabs();
});

test('all note open entry points use the focused pane and retain heading targets through swaps', async () => {
  tabsStore.resetTabs(); settingsStore.setWindowWidth(1600); settingsStore.sidebarCollapsed = true;
  await tabsStore.openNoteInTab('A.md'); await openInSplit('B.md');
  await tabsStore.openNoteInTab('C.md', {heading:'Target'});
  assert.equal(tabsStore.activeTabPath, 'A.md');
  assert.equal(settingsStore.splitNotePath, 'C.md');
  assert.equal(tabsStore.pendingScrollTarget?.pane, 'secondary');
  assert.equal(tabsStore.pendingScrollTarget?.heading, 'Target');
  await tabsStore.openNoteInTab('A.md', {lineNumber:12});
  assert.equal(tabsStore.activeTabPath, 'C.md');
  assert.equal(settingsStore.splitNotePath, 'A.md');
  assert.equal(tabsStore.pendingScrollTarget?.lineNumber, 12);
  assert.equal(tabsStore.consumeScrollTarget(tabsStore.pendingScrollTarget!), true);
  tabsStore.resetTabs();
});

test('focused note commands fall back to the visible primary in narrow and preview layouts', async () => {
  tabsStore.resetTabs(); settingsStore.setWindowWidth(1600); settingsStore.sidebarCollapsed = true;
  await tabsStore.openNoteInTab('A.md'); await openInSplit('B.md');
  assert.equal(tabsStore.focusedTabPath, 'B.md');
  settingsStore.setWindowWidth(650);
  assert.equal(tabsStore.focusedTabPath, 'A.md');
  settingsStore.setWindowWidth(1600);settingsStore.openSplitPreview();settingsStore.setActivePane('secondary');
  assert.equal(tabsStore.focusedTabPath, 'A.md');
  tabsStore.resetTabs();
});

test('note identity respects Linux case and normalizes path separators', () => {
  assert.equal(sameNotePath('Work/Note.md', 'work/note.md', true), false);
  assert.equal(sameNotePath('Work/Note.md', 'work/note.md', false), true);
  assert.equal(sameNotePath('Work\\Note.md', 'Work/Note.md', true), true);
});

test('restored content updates an existing tab through its platform spelling', async () => {
  tabsStore.resetTabs(); await tabsStore.openNoteInTab('Note.md');
  tabsStore.applyRestoredContent(isLinuxPlatform(typeof navigator === 'undefined' ? '' : navigator.platform) ? 'Note.md' : 'note.MD', 'restored');
  assert.equal(tabsStore.activeTab?.content, 'restored');
  assert.equal(tabsStore.activeTab?.dirty, false);
  tabsStore.resetTabs();
});


test('sync replays preserve local edits after autosave and do not block closing', async () => {
  dirtyTab();
  const writes: string[] = [];
  const {save} = control;
  control.save = async (path, content) => { writes.push(content); return {relPath: path, title: path, content}; };
  try {
    await tabsStore.handleExternalPathsChanged(['A.md']);
    assert.deepEqual(writes, ['unsaved']);
    assert.equal(tabsStore.openTabs[0].externalChangePending, false);
    assert.equal(tabsStore.openTabs[0].dirty, false);
    await tabsStore.handleExternalPathsChanged(['A.md']);
    assert.deepEqual(writes, ['unsaved', 'unsaved']);
    tabsStore.handleEditorDocChange('A.md', 'more local edits');
    await tabsStore.handleExternalPathsChanged(['A.md']);
    assert.deepEqual(writes, ['unsaved', 'unsaved', 'more local edits']);
    assert.equal(await tabsStore.flushAllAutosaves(), true);
    await tabsStore.closeTab('A.md');
    assert.equal(tabsStore.openTabs.length, 0);
  } finally { control.save = save; tabsStore.resetTabs(); }
});

test('a watcher read cannot replace edits typed while the read was pending', async () => {
  dirtyTab();
  tabsStore.openTabs[0].dirty = false;
  const {read, save} = control;
  let finish!: (doc: any) => void;
  control.read = () => new Promise(resolve => finish = resolve);
  const writes: string[] = [];
  control.save = async (path, content) => { writes.push(content); return {relPath:path,title:path,content}; };
  try {
    const refresh = tabsStore.handleExternalPathsChanged(['A.md']);
    tabsStore.handleEditorDocChange('A.md', 'typed during read');
    finish({relPath:'A.md',title:'A',content:'stale disk copy'});
    await refresh;
    assert.equal(tabsStore.openTabs[0].content, 'typed during read');
    assert.deepEqual(writes, ['typed during read']);
  } finally { control.read = read; control.save = save; tabsStore.resetTabs(); }
});

// Extract selection to a linked note --------------------------------------------------

test('the suggested note name comes from the first line, without Markdown or unsafe characters', () => {
  assert.equal(suggestExtractName('## Plan: Q3 / budget?\nmore'), 'Plan Q3 budget');
  assert.equal(suggestExtractName('- [ ] Call **the** bank'), 'Call the bank');
  assert.equal(suggestExtractName('\n\n> See [[Notes/Alpha|the alpha]] and [site](https://x.y)'), 'See the alpha and site');
  assert.equal(suggestExtractName('???'), '?'.replace('?', '').trim());
  assert.equal(suggestExtractName('...hidden.'), 'hidden');
  const long = suggestExtractName('word '.repeat(40));
  assert.ok(long.length <= 60 && !long.endsWith(' '), long);
  assert.equal(hasLinkUnsafeChars('a [b]'), true);
  assert.equal(hasLinkUnsafeChars('Plain name'), false);
});

test('the extracted note keeps the selection under a title with a link back', () => {
  assert.equal(
    buildExtractedNote({ title: 'Idea', body: '  first\r\nsecond  \n', backLinkLine: 'Extracted from [[Src]].' }),
    '# Idea\n\nfirst\nsecond\n\nExtracted from [[Src]].\n'
  );
  assert.equal(buildExtractedNote({ title: 'Idea', body: 'text', backLinkLine: null }), '# Idea\n\ntext\n');
  // A selection that already starts with a level-one heading is not given a second title.
  assert.equal(
    buildExtractedNote({ title: 'X', body: '\n# Own title\nbody', backLinkLine: 'Back.' }),
    '# Own title\nbody\n\nBack.\n'
  );
  assert.deepEqual(splitPadding('\n\n  text here \n'), { lead: '\n\n  ', core: 'text here', trail: ' \n' });
});

test('links use the bare name unless another note with that name would win', () => {
  const found = (relPath: string) => () => ({ relPath });
  assert.equal(linkTargetFor('Notes/Idea.md', found('Notes/Idea.md')), 'Idea');
  assert.equal(linkTargetFor('Notes/Idea.md', found('Other/Idea.md')), 'Notes/Idea');
  assert.equal(linkTargetFor('Notes/Idea.md', () => null), 'Notes/Idea');
  assert.equal(linkTargetFor('Idea.md', found('idea.md')), 'Idea');
});

test('extraction replaces only the selected text, keeps its padding, and undoes in one step', () => {
  const doc = 'before\n\nthe moved text\n\nafter';
  const from = doc.indexOf('\n\nthe moved');
  const to = doc.indexOf('text\n\nafter') + 4;
  const text = doc.slice(from, to);
  let state = EditorState.create({ doc, extensions: [history()], selection: { anchor: from, head: to } });
  state = state.update(extractionChange({ from, to, text }, '[[Moved]]')).state;
  assert.equal(state.doc.toString(), 'before\n\n[[Moved]]\n\nafter');
  assert.equal(state.selection.main.head, 'before\n\n[[Moved]]'.length);
  assert.equal(undoDepth(state), 1);
  let restored = state;
  undo({ state, dispatch: (tr) => (restored = tr.state) });
  assert.equal(restored.doc.toString(), doc);
});

const extractArgs = (apply: (link: string) => boolean) => ({
  sourceRel: 'Notes/Source.md',
  text: '\nmoved text\n',
  name: 'Moved',
  folder: 'Notes',
  backLink: true,
  apply,
});

/** Runs `body` with a throwaway `localStorage`, which app storage uses before settings load. */
async function withMemoryStorage(body: () => void | Promise<void>) {
  const memory = new Map<string, string>();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (k: string) => memory.get(k) ?? null,
    setItem: (k: string, v: string) => void memory.set(k, v),
    removeItem: (k: string) => void memory.delete(k),
    key: () => null,
    length: 0,
  } });
  try {
    await body();
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
}

function resetExtractionState() {
  createControl.calls.length = 0;
  createControl.create = async (path, content) => [
    { rootPath: 'V', name: 'V', tree: [{ name: 'Moved.md', relPath: path, kind: 'file', modifiedMs: 0, createdMs: 0, children: [] }], noteCount: 1 },
    { relPath: path, title: path, content: content ?? '' },
  ];
  appStorage.removeItem(PENDING_EXTRACTION_KEY);
  vaultStore.vaultSnapshot = { rootPath: 'V', name: 'V', tree: [], noteCount: 0 };
}

test('extraction writes the note first and replaces the selection only after that', async () => withMemoryStorage(async () => {
  resetExtractionState();
  const order: string[] = [];
  createControl.create = async (path, content) => {
    order.push('create');
    // The recovery record is already stored while the note is being written.
    assert.deepEqual(listPendingOps().map((op) => op.kind), ['extract']);
    return [
      { rootPath: 'V', name: 'V', tree: [{ name: 'Moved.md', relPath: path, kind: 'file', modifiedMs: 0, createdMs: 0, children: [] }], noteCount: 1 },
      { relPath: path, title: path, content: content ?? '' },
    ];
  };
  const result = await vaultStore.extractToNote(extractArgs((link) => { order.push(`apply ${link}`); return true; }));
  assert.deepEqual(order, ['create', 'apply [[Moved]]']);
  assert.deepEqual(result, { path: 'Notes/Moved.md', replaced: true });
  assert.equal(listPendingOps().length, 0);
}));

test('a note that cannot be created leaves the source untouched', async () => withMemoryStorage(async () => {
  resetExtractionState();
  createControl.create = async () => { throw new Error('disk full'); };
  let applied = false;
  await assert.rejects(
    vaultStore.extractToNote(extractArgs(() => { applied = true; return true; })),
    /disk full/
  );
  assert.equal(applied, false);
  assert.equal(listPendingOps().length, 0);
}));

test('a note whose text cannot be confirmed leaves the source untouched', async () => withMemoryStorage(async () => {
  resetExtractionState();
  createControl.create = async (path) => [
    { rootPath: 'V', name: 'V', tree: [], noteCount: 0 },
    { relPath: path, title: path, content: 'truncated' },
  ];
  let applied = false;
  await assert.rejects(vaultStore.extractToNote(extractArgs(() => { applied = true; return true; })));
  assert.equal(applied, false);
}));

test('a source that changed meanwhile keeps its text and reports it', async () => withMemoryStorage(async () => {
  resetExtractionState();
  const result = await vaultStore.extractToNote(extractArgs(() => false));
  assert.deepEqual(result, { path: 'Notes/Moved.md', replaced: false });
}));

test('extraction refuses a name that already exists before writing anything', async () => withMemoryStorage(async () => {
  resetExtractionState();
  vaultStore.vaultSnapshot = {
    rootPath: 'V', name: 'V', noteCount: 1,
    tree: [{ name: 'Moved.md', relPath: 'Notes/Moved.md', kind: 'file', modifiedMs: 0, createdMs: 0, children: [] }],
  };
  await assert.rejects(vaultStore.extractToNote(extractArgs(() => true)));
  assert.equal(createControl.calls.length, 0);
}));

test('an extraction cut short by a crash is reported once and forgotten', async () => withMemoryStorage(async () => {
  resetExtractionState();
  // The legacy single-operation record from earlier versions is still reported.
  appStorage.setItem(PENDING_EXTRACTION_KEY, JSON.stringify({ source: 'A.md', dest: 'B.md', startedMs: 1 }));
  await vaultStore.reportInterruptedOperations();
  assert.equal(appStorage.getItem(PENDING_EXTRACTION_KEY), null);
  assert.equal(parsePendingExtraction('{"source":1}'), null);
  assert.equal(parsePendingExtraction('nope'), null);
}));

test('a journal record from a cut-short operation is reported once and forgotten', async () => withMemoryStorage(async () => {
  resetExtractionState();
  recordPendingOp({ kind: 'linkUpdate', from: 'Old.md', to: 'New.md' });
  await vaultStore.reportInterruptedOperations();
  assert.equal(listPendingOps().length, 0);
  // An unknown kind or a malformed record is ignored, not reported.
  appStorage.setItem('jotter.pendingOps', JSON.stringify({ nope: { startedMs: 1 } }));
  appStorage.setItem('jotter.pendingOps', JSON.stringify({ linkUndo: { startedMs: 'no' } }));
  await vaultStore.reportInterruptedOperations();
  assert.equal(listPendingOps().length, 0);
  // A record older than a day does not report.
  recordPendingOp({ kind: 'import', vault: 'V' });
  appStorage.setItem('jotter.pendingOps', JSON.stringify({ import: { kind: 'import', vault: 'V', startedMs: Date.now() - 25 * 60 * 60 * 1000 } }));
  await vaultStore.reportInterruptedOperations();
  assert.equal(listPendingOps().length, 0);
  assert.equal(parsePendingOps('nope').length, 0);
}));

test('a rename the CLI left unfinished is reported once when its vault opens', async () => {
  const previousPending = agentRenameControl.pending;
  try {
    tabsStore.resetTabs();
    agentRenameControl.pending = { from: 'Old.md', to: 'New.md' };
    await vaultStore.openVaultByPath('B');
    assert.match(clipboardStore.statuses.at(-1) ?? '', /Old\.md/);
    assert.match(clipboardStore.statuses.at(-1) ?? '', /New\.md/);
    assert.equal(agentRenameControl.pending, null);
    // The record is gone, so reopening does not report again.
    await vaultStore.openVaultByPath('B');
    assert.doesNotMatch(clipboardStore.statuses.at(-1) ?? '', /New\.md/);
  } finally {
    agentRenameControl.pending = previousPending;
    tabsStore.resetTabs();
  }
});

test('recording and removing an operation keeps one slot per kind', () => withMemoryStorage(() => {
  recordPendingOp({ kind: 'import', vault: 'V' });
  recordPendingOp({ kind: 'linkUndo', count: 4 });
  recordPendingOp({ kind: 'import', vault: 'V2' });
  const ops = listPendingOps();
  assert.deepEqual(ops.map((op) => op.kind).sort(), ['import', 'linkUndo']);
  removePendingOp('import');
  assert.deepEqual(listPendingOps().map((op) => op.kind), ['linkUndo']);
  removePendingOp('import');
  removePendingOp('linkUndo');
  assert.equal(listPendingOps().length, 0);
  appStorage.setItem('jotter.pendingOps', '[]');
  recordPendingOp({ kind: 'import', vault: 'After malformed data' });
  assert.equal(listPendingOps().length, 1);
  removePendingOp('import');
}));


test('extraction rejects unsafe destination folders before creating a note or replacing text', async () => withMemoryStorage(async () => {
  for (const char of ['[', ']', '#', '^', '|']) {
    resetExtractionState();
    let applied = false;
    await assert.rejects(vaultStore.extractToNote({ ...extractArgs(() => { applied = true; return true; }), folder: `Projects${char}2026` }));
    assert.equal(createControl.calls.length, 0);
    assert.equal(applied, false);
    assert.equal(listPendingOps().length, 0);
  }
}));

test('extraction rejects an unsafe backlink before writing and permits disabling that backlink', async () => withMemoryStorage(async () => {
  resetExtractionState();
  const args = { ...extractArgs(() => true), sourceRel: 'Notes/Source#2026.md' };
  await assert.rejects(vaultStore.extractToNote(args));
  assert.equal(createControl.calls.length, 0);
  assert.equal(listPendingOps().length, 0);
  assert.equal((await vaultStore.extractToNote({ ...args, backLink: false })).replaced, true);
}));

// Undo the extraction across both files --------------------------------------------------

const noEdits = { applied: 0, skipped: 0, reverse: [], updated: null };

function resetUndoState() {
  resetExtractionState();
  tabsStore.resetTabs(vaultStore.vaultGeneration);
  setOpenNoteEditApplier(null);
  deleteControl.calls.length = 0;
  deleteControl.run = async () => ({ rootPath: 'V', name: 'V', tree: [], noteCount: 0 });
  linkControl.apply = async () => ({ ...noEdits });
  control.read = async (path: string) => ({ relPath: path, title: path, content: 'disk' });
  vaultStore.lastExtraction = null;
}

test('the extraction undo plan finds the single link, or refuses when it is gone or ambiguous', () => {
  const doc = 'before\n\n[[Notes/Moved]]\n\nafter';
  const from = doc.indexOf('[[Notes/Moved]]');
  assert.deepEqual(planExtractionUndo(doc, '[[Notes/Moved]]', 'moved text'), {
    kind: 'restore',
    edit: { from, to: from + '[[Notes/Moved]]'.length, expected: '[[Notes/Moved]]', insert: 'moved text' },
  });
  assert.equal(planExtractionUndo('before\n\nafter', '[[Notes/Moved]]', 'x').kind, 'absent');
  assert.equal(planExtractionUndo('[[Notes/Moved]] and [[Notes/Moved]]', '[[Notes/Moved]]', 'x').kind, 'ambiguous');
});

test('undoing an extraction puts the text back and trashes the new note', async () => withMemoryStorage(async () => {
  resetUndoState();
  let link = '';
  const applied: { path: string; edits: unknown[]; planned: unknown }[] = [];
  linkControl.apply = async (path, edits, planned) => {
    applied.push({ path, edits, planned });
    return { applied: 1, skipped: 0, reverse: [], updated: 'updated' };
  };
  await vaultStore.extractToNote({ ...extractArgs((chosen) => { link = chosen; return true; }) });
  control.read = async (path: string) => ({
    relPath: path,
    title: path,
    content: path === 'Notes/Moved.md'
      ? '# Moved\n\nmoved text\n\nExtracted from [[Notes/Source]].\n'
      : `before\n\n${link}\n\nafter`,
  });
  await vaultStore.undoLastExtraction();
  const from = `before\n\n`.length;
  assert.deepEqual(applied, [{
    path: 'Notes/Source.md',
    edits: [{ from, to: from + link.length, expected: link, insert: 'moved text' }],
    planned: `before\n\n${link}\n\nafter`,
  }]);
  assert.deepEqual(deleteControl.calls, ['Notes/Moved.md']);
  assert.equal(vaultStore.lastExtraction, null);
  assert.equal(listPendingOps().length, 0);
}));

test('the undo record is on disk before either file changes', async () => withMemoryStorage(async () => {
  resetUndoState();
  let link = '';
  await vaultStore.extractToNote({ ...extractArgs((chosen) => { link = chosen; return true; }) });
  control.read = async (path: string) => ({
    relPath: path, title: path,
    content: path === 'Notes/Moved.md' ? '# Moved\n\nmoved text\n\nExtracted from [[Notes/Source]].\n' : `before\n\n${link}\n\nafter`,
  });
  linkControl.apply = async () => {
    assert.deepEqual(listPendingOps().map((op) => op.kind), ['extractUndo']);
    return { applied: 1, skipped: 0, reverse: [], updated: 'updated' };
  };
  await vaultStore.undoLastExtraction();
  assert.equal(listPendingOps().length, 0);
}));

test('a source the user already undid only gets the note removed', async () => withMemoryStorage(async () => {
  resetUndoState();
  await vaultStore.extractToNote(extractArgs(() => true));
  control.read = async (path: string) => ({
    relPath: path, title: path,
    content: path === 'Notes/Moved.md' ? '# Moved\n\nmoved text\n\nExtracted from [[Notes/Source]].\n' : 'before\n\nmoved text\n\nafter',
  });
  await vaultStore.undoLastExtraction();
  assert.deepEqual(deleteControl.calls, ['Notes/Moved.md']);
  assert.equal(vaultStore.lastExtraction, null);
  assert.equal(listPendingOps().length, 0);
}));

test('an extracted note that changed since creation stops the undo before any write', async () => withMemoryStorage(async () => {
  resetUndoState();
  await vaultStore.extractToNote(extractArgs(() => true));
  control.read = async (path: string) => ({
    relPath: path, title: path,
    content: path === 'Notes/Moved.md' ? '# Moved\n\nedited later\n' : 'before\n\n[[Notes/Moved]]\n\nafter',
  });
  await vaultStore.undoLastExtraction();
  assert.deepEqual(deleteControl.calls, []);
  assert.equal(listPendingOps().length, 0);
  assert.ok(vaultStore.lastExtraction);
}));

test('an ambiguous link stops the undo before any write', async () => withMemoryStorage(async () => {
  resetUndoState();
  let link = '';
  await vaultStore.extractToNote({ ...extractArgs((chosen) => { link = chosen; return true; }) });
  control.read = async (path: string) => ({
    relPath: path, title: path,
    content: path === 'Notes/Moved.md' ? '# Moved\n\nmoved text\n\nExtracted from [[Notes/Source]].\n' : `x ${link} y ${link} z`,
  });
  await vaultStore.undoLastExtraction();
  assert.deepEqual(deleteControl.calls, []);
  assert.equal(listPendingOps().length, 0);
  assert.ok(vaultStore.lastExtraction);
}));

test('a source that refuses the restore keeps the note for a retry', async () => withMemoryStorage(async () => {
  resetUndoState();
  let link = '';
  await vaultStore.extractToNote({ ...extractArgs((chosen) => { link = chosen; return true; }) });
  control.read = async (path: string) => ({
    relPath: path, title: path,
    content: path === 'Notes/Moved.md' ? '# Moved\n\nmoved text\n\nExtracted from [[Notes/Source]].\n' : `before\n\n${link}\n\nafter`,
  });
  linkControl.apply = async () => ({ applied: 0, skipped: 1, reverse: [], updated: null });
  await vaultStore.undoLastExtraction();
  assert.deepEqual(deleteControl.calls, []);
  assert.ok(vaultStore.lastExtraction);
  // The record goes away when the undo stops on its own.
  assert.equal(listPendingOps().length, 0);
}));

test('an extraction whose replacement was refused is not recorded for undo', async () => withMemoryStorage(async () => {
  resetUndoState();
  await vaultStore.extractToNote(extractArgs(() => false));
  assert.equal(vaultStore.lastExtraction, null);
  await vaultStore.undoLastExtraction();
  assert.deepEqual(deleteControl.calls, []);
}));

test('an extraction record never undoes against another vault', async () => withMemoryStorage(async () => {
  resetUndoState();
  try {
    tabsStore.resetTabs();
    await vaultStore.extractToNote(extractArgs(() => true));
    assert.ok(vaultStore.lastExtraction);
    await vaultStore.openVaultByPath('B');
    assert.equal(vaultStore.lastExtraction, null);
    await vaultStore.undoLastExtraction();
    assert.deepEqual(deleteControl.calls, []);
  } finally {
    tabsStore.resetTabs();
  }
}));

test('a late extraction creation cannot restore the previous vault or its undo record', async () => withMemoryStorage(async () => {
  resetUndoState();
  vaultStore.vaultGeneration = 10;
  tabsStore.resetTabs(10);
  const originalCreate = createControl.create;
  let finish!: (result: [VaultSnapshot, import('../src/lib/types').NoteDocument]) => void;
  let started!: () => void;
  const creating = new Promise<void>(resolve => { started = resolve; });
  let replaced = false;
  try {
    createControl.create = () => {
      started();
      return new Promise(resolve => { finish = resolve; });
    };
    const extraction = vaultStore.extractToNote(extractArgs(() => { replaced = true; return true; }));
    const rejected = assert.rejects(extraction);
    await creating;
    await vaultStore.openVaultByPath('B');
    finish([{ rootPath: 'V', name: 'V', tree: [], noteCount: 1 }, { relPath: 'Notes/Moved.md', title: 'Moved', content: 'text' }]);
    await rejected;
    assert.equal(vaultStore.vaultSnapshot?.rootPath, 'B');
    assert.equal(vaultStore.lastExtraction, null);
    assert.equal(replaced, false);
  } finally {
    createControl.create = originalCreate;
  }
}));

test('an interrupted extraction undo is reported once and forgotten', async () => withMemoryStorage(async () => {
  resetUndoState();
  recordPendingOp({ kind: 'extractUndo', source: 'Notes/Source.md', dest: 'Notes/Moved.md' });
  await vaultStore.reportInterruptedOperations();
  assert.equal(listPendingOps().length, 0);
  assert.match(clipboardStore.statuses.at(-1) ?? '', /Notes\/Moved\.md/);
  // A malformed record is ignored, not reported.
  appStorage.setItem('jotter.pendingOps', JSON.stringify({ extractUndo: { startedMs: 1 } }));
  await vaultStore.reportInterruptedOperations();
  assert.equal(listPendingOps().length, 0);
}));

// Format note ----------------------------------------------------------------------------

test('the journal rejects fresh records with missing or cross-kind fields', () => {
  const startedMs = Date.now();
  for (const [kind, fields] of [
    ['extract', { source: 'S.md' }],
    ['extractUndo', { source: 'S.md' }],
    ['extractUndo', { from: 'S.md', to: 'D.md' }],
    ['tagRename', { source: 'S.md' }],
    ['tagRename', { from: 'old' }],
  ]) {
    assert.deepEqual(parsePendingOps(JSON.stringify({ [kind as string]: { ...fields, startedMs } })), []);
  }
  assert.equal(parsePendingOps(JSON.stringify({
    extractUndo: { source: 'S.md', dest: 'D.md', startedMs },
    tagRename: { from: 'old', to: 'new', startedMs },
  })).length, 2);
});

test('formatting preserves code at the start of the body and literal mask characters', () => {
  for (const code of ['    *   literal code\n', '\t*   literal code\n']) {
    assert.equal(formatNote(code, FORMAT_RULE_IDS), code);
    const withProperties = `---\ntitle: Test\n---\n${code}`;
    assert.equal(formatNote(withProperties, FORMAT_RULE_IDS), withProperties);
  }
  for (const doc of ['text\uE000 `code`', '\uE000\uE000 `😀\uE000` tail', '<!-- \uE000 --> \uE000']) {
    assert.equal(formatNote(doc, ['trailing-whitespace']), doc);
    assert.equal(formatNote(formatNote(doc, FORMAT_RULE_IDS), FORMAT_RULE_IDS), doc);
  }
  assert.equal(formatNote('---\nIntro\n##   Heading\n---\n', ['heading-space']), '---\nIntro\n## Heading\n---\n');
});

test('extraction undo saves the restored editor text before trashing the destination', async () => withMemoryStorage(async () => {
  resetUndoState();
  const originalSave = control.save;
  let disk = '[[Moved]]';
  try {
    await vaultStore.extractToNote(extractArgs(() => true));
    const last = vaultStore.lastExtraction!;
    disk = last.link;
    tabsStore.openTabs = [{ relPath: last.source, title: 'Source', content: last.link, savedContent: last.link, dirty: false, externalChangePending: false }];
    control.read = async (path) => ({ relPath: path, title: path, content: last.createdContent });
    control.save = async (path, content) => { disk = content; return { relPath: path, title: path, content }; };
    setOpenNoteEditApplier((path, edits) => {
      tabsStore.openTabs = tabsStore.openTabs.map(tab => ({ ...tab, content: edits[0].insert, dirty: true }));
      tabsStore.scheduleAutosave(path);
      return true;
    }, path => path === last.source);
    deleteControl.run = async (_path, generation, expected) => {
      assert.equal(disk, last.restoreText);
      assert.equal(generation, vaultStore.vaultGeneration);
      assert.equal(expected, last.createdContent);
      return { rootPath: 'V', name: 'V', tree: [], noteCount: 1 };
    };
    await vaultStore.undoLastExtraction();
    assert.deepEqual(deleteControl.calls, [last.dest]);
    assert.equal(vaultStore.lastExtraction, null);
  } finally {
    control.save = originalSave;
    setOpenNoteEditApplier(null);
    tabsStore.resetTabs();
  }
}));

test('a failed source save keeps extraction recovery and never trashes the destination', async () => withMemoryStorage(async () => {
  resetUndoState();
  const originalSave = control.save;
  try {
    await vaultStore.extractToNote(extractArgs(() => true));
    const last = vaultStore.lastExtraction!;
    tabsStore.openTabs = [{ relPath: last.source, title: 'Source', content: last.link, savedContent: last.link, dirty: false, externalChangePending: false }];
    control.read = async (path) => ({ relPath: path, title: path, content: last.createdContent });
    control.save = async () => { throw Error('disk full'); };
    setOpenNoteEditApplier((_path, edits) => {
      tabsStore.openTabs = tabsStore.openTabs.map(tab => ({ ...tab, content: edits[0].insert, dirty: true }));
      return true;
    }, path => path === last.source);
    await vaultStore.undoLastExtraction();
    assert.deepEqual(deleteControl.calls, []);
    assert.ok(vaultStore.lastExtraction);
    assert.equal(tabsStore.openTabs[0].dirty, true);
    assert.deepEqual(listPendingOps().map(op => op.kind), ['extractUndo']);
  } finally {
    control.save = originalSave;
    setOpenNoteEditApplier(null);
    tabsStore.resetTabs();
  }
}));

test('extraction undo keeps a destination changed after its initial read', async () => withMemoryStorage(async () => {
  resetUndoState();
  await vaultStore.extractToNote(extractArgs(() => true));
  const last = vaultStore.lastExtraction!;
  let dest = last.createdContent;
  control.read = async (path) => {
    if (path === last.dest) return { relPath: path, title: path, content: dest };
    dest = 'later CLI edit';
    return { relPath: path, title: path, content: last.link };
  };
  linkControl.apply = async () => ({ applied: 1, skipped: 0, reverse: [], updated: last.restoreText });
  let trashed = false;
  deleteControl.run = async (_path, _generation, expected) => {
    assert.equal(expected, last.createdContent);
    if (dest !== expected) throw Error('note changed');
    trashed = true;
    return { rootPath: 'V', name: 'V', tree: [], noteCount: 0 };
  };
  await vaultStore.undoLastExtraction();
  assert.equal(trashed, false);
  assert.equal(dest, 'later CLI edit');
  assert.ok(vaultStore.lastExtraction);
}));

test('typing into the destination during trash IPC keeps the tab and recreates its edited copy', async () => withMemoryStorage(async () => {
  resetUndoState();
  const originalSave = control.save;
  try {
    await vaultStore.extractToNote(extractArgs(() => true));
    const last = vaultStore.lastExtraction!;
    tabsStore.openTabs = [{ relPath: last.dest, title: 'Moved', content: last.createdContent, savedContent: last.createdContent, dirty: false, externalChangePending: false }];
    control.read = async path => ({ relPath: path, title: path, content: last.restoreText });
    let finish!: (snapshot: VaultSnapshot) => void;
    let started!: () => void;
    const deleting = new Promise<void>(resolve => { started = resolve; });
    deleteControl.run = () => {
      started();
      return new Promise(resolve => { finish = resolve; });
    };
    const undo = vaultStore.undoLastExtraction();
    await deleting;
    const edited = `${last.createdContent}new typing`;
    tabsStore.openTabs = tabsStore.openTabs.map(tab => ({ ...tab, content: edited, dirty: true }));
    finish({ rootPath: 'V', name: 'V', tree: [], noteCount: 0 });
    await undo;
    assert.equal(tabsStore.openTabs[0].content, edited);
    assert.equal(tabsStore.openTabs[0].diskCopyMissing, true);
    assert.ok(vaultStore.lastExtraction);
    let saved = false;
    control.save = async (path, content, _generation, expected) => {
      assert.equal(expected, null);
      assert.equal(content, edited);
      saved = true;
      return { relPath: path, title: path, content };
    };
    assert.equal(await tabsStore.flushAllAutosaves(), true);
    assert.equal(saved, true);
  } finally {
    control.save = originalSave;
    tabsStore.resetTabs();
  }
}));

test('an extraction undo cannot delete from a vault opened while its source read waits', async () => withMemoryStorage(async () => {
  resetUndoState();
  await vaultStore.extractToNote(extractArgs(() => true));
  const last = vaultStore.lastExtraction!;
  let finish!: (doc: import('../src/lib/types').NoteDocument) => void;
  let started!: () => void;
  const reading = new Promise<void>(resolve => { started = resolve; });
  control.read = path => {
    if (path === last.dest) return Promise.resolve({ relPath: path, title: path, content: last.createdContent });
    started();
    return new Promise(resolve => { finish = resolve; });
  };
  const undo = vaultStore.undoLastExtraction();
  await reading;
  await vaultStore.openVaultByPath('B');
  finish({ relPath: last.source, title: 'Source', content: last.link });
  await undo;
  assert.deepEqual(deleteControl.calls, []);
  assert.equal(vaultStore.lastExtraction, null);
}));

test('each formatting rule does its one job', () => {
  assert.equal(formatNote('text  \nmore\t\nempty   line\n', ['trailing-whitespace']), 'text  \nmore\nempty   line\n');
  assert.equal(formatNote('break  \nnext    \n', ['trailing-whitespace']), 'break  \nnext  \n');
  assert.equal(formatNote('   \n\t\n', ['trailing-whitespace']), '\n\n');
  assert.equal(formatNote('a\n\n\n\nb\n\n\n', ['blank-lines']), 'a\n\nb\n\n');
  assert.equal(formatNote('\n\n\nstart\n\nend', ['blank-lines']), 'start\n\nend');
  assert.equal(formatNote('##   Spaced\n#  Two\n#\tTabbed\n#tag\n', ['heading-space']), '## Spaced\n# Two\n# Tabbed\n#tag\n');
  assert.equal(formatNote('## Done ##\n## Keep# kept\n## C# #\n', ['closed-atx']), '## Done\n## Keep# kept\n## C#\n');
  assert.equal(formatNote('* one\n+ two\n* * *\n***\n*star text\n', ['list-marker']), '- one\n- two\n* * *\n***\n*star text\n');
  assert.equal(formatNote('-   three\n1.   four\n- one\n10)   five\n', ['list-marker-space']), '- three\n1. four\n- one\n10) five\n');
  assert.equal(formatNote('>tight\n>  spaced\n> one\n>\n', ['quote-space']), '> tight\n> spaced\n> one\n>\n');
});

test('formatting never rewrites code, comments, or frontmatter', () => {
  const doc = [
    '---',
    'title:  spaced   ',
    '---',
    '#  Head  ',
    'Text with `code  ` span.',
    '<!-- a comment',
    '   spanning  lines -->',
    '```',
    'code   here',
    '',
    '   still code',
    '```',
    '    indented code',
    '',
    '* item',
    '',
  ].join('\n');
  const out = formatNote(doc, FORMAT_RULE_IDS);
  assert.equal(out.includes('title:  spaced   '), true);
  assert.equal(out.includes('# Head'), true);
  assert.equal(out.includes('`code  `'), true);
  assert.equal(out.includes('spanning  lines -->'), true);
  assert.equal(out.includes('code   here'), true);
  assert.equal(out.includes('   still code'), true);
  assert.equal(out.includes('    indented code'), true);
  assert.equal(out.includes('- item'), true);
  // Formatting again changes nothing.
  assert.equal(formatNote(out, FORMAT_RULE_IDS), out);
});

test('a blank line a code block covers stays, and the one after it collapses', () => {
  const doc = 'para\n\n\n```\none\n\n\ntwo\n```\n\n\n\nafter';
  const out = formatNote(doc, ['blank-lines']);
  assert.equal(out, 'para\n\n```\none\n\n\ntwo\n```\n\nafter');
});

test('no rules or an empty note means no change, and stored rules are validated', () => {
  const doc = '#  Head  \n';
  assert.equal(formatNote(doc, []), doc);
  assert.equal(formatNote('', FORMAT_RULE_IDS), '');
  assert.deepEqual(readFormatRules(['quote-space', 'nope', 'quote-space']), ['quote-space']);
  assert.deepEqual(readFormatRules('nope'), []);
  assert.deepEqual(readFormatRules(null), []);
});

test('rules format around inline code without touching it', () => {
  assert.equal(formatNote('## Head `x` ##  ', ['closed-atx']), '## Head `x`');
  assert.equal(formatNote('*  item `code` tail', ['list-marker']), '- item `code` tail');
  assert.equal(formatNote('>  quote `code`  ', ['quote-space', 'trailing-whitespace']), '> quote `code`  ');
  assert.equal(formatNote('-   item `a<b` tail', ['list-marker-space']), '- item `a<b` tail');
});

// Rename and merge tags -------------------------------------------------------------------

function resetTagRenameState() {
  linkControl.apply = async () => ({ ...noEdits });
  tagControl.plan = async () => ({ notes: [], linkCount: 0 });
  vaultStore.lastTagRename = null;
  vaultStore.vaultSnapshot = { rootPath: 'V', name: 'V', tree: [], noteCount: 0 };
}

test('a tag name is letters, numbers, _ - and /, and not a bare number', () => {
  assert.equal(isValidTagName('work'), true);
  assert.equal(isValidTagName('work/sub'), true);
  assert.equal(isValidTagName('#work'), true);
  assert.equal(isValidTagName(''), false);
  assert.equal(isValidTagName('2024'), false);
  assert.equal(isValidTagName('a b'), false);
  assert.equal(isValidTagName('a]b'), false);
  assert.equal(sameTagName('#Work', 'work'), true);
  assert.equal(sameTagName('work', 'other'), false);
});

test('renaming a tag plans, journals, applies, and keeps the undo', async () => withMemoryStorage(async () => {
  resetTagRenameState();
  const applied: { path: string; edits: unknown; planned: unknown }[] = [];
  tagControl.plan = async (from, to) => {
    assert.equal(from, 'old');
    assert.equal(to, 'new');
    return {
      linkCount: 1,
      notes: [{ path: 'A.md', content: 'disk text', edits: [{ from: 0, to: 4, expected: '#old', insert: '#new' }] }],
    };
  };
  linkControl.apply = async (path, edits, planned) => {
    applied.push({ path, edits, planned });
    // The recovery record is already on disk while the edits apply.
    assert.deepEqual(listPendingOps().map((op) => op.kind), ['tagRename']);
    return { applied: 1, skipped: 0, reverse: [{ from: 0, to: 4, expected: '#new', insert: '#old' }], updated: 'new text' };
  };
  const { changed, skipped } = await vaultStore.renameTag('old', 'new');
  assert.deepEqual({ changed, skipped }, { changed: 1, skipped: 0 });
  assert.deepEqual(applied, [{
    path: 'A.md',
    edits: [{ from: 0, to: 4, expected: '#old', insert: '#new' }],
    planned: 'disk text',
  }]);
  assert.equal(listPendingOps().length, 0);
  assert.ok(vaultStore.lastTagRename);
  assert.match(clipboardStore.statuses.at(-1) ?? '', /new/);
}));

test('undoing a tag rename puts the old tags back', async () => withMemoryStorage(async () => {
  resetTagRenameState();
  vaultStore.lastTagRename = [
    { path: 'A.md', reverse: [{ from: 0, to: 4, expected: '#new', insert: '#old' }], content: 'new text' },
  ];
  linkControl.apply = async (_path, edits) => {
    assert.deepEqual(listPendingOps().map((op) => op.kind), ['tagUndo']);
    assert.deepEqual(edits, [{ from: 0, to: 4, expected: '#new', insert: '#old' }]);
    return { applied: 1, skipped: 0, reverse: [], updated: 'old text' };
  };
  await vaultStore.undoTagRename();
  assert.equal(vaultStore.lastTagRename, null);
  assert.equal(listPendingOps().length, 0);
}));

test('a tag no note uses is reported without touching anything', async () => withMemoryStorage(async () => {
  resetTagRenameState();
  const { changed, skipped } = await vaultStore.renameTag('gone', 'x');
  assert.deepEqual({ changed, skipped }, { changed: 0, skipped: 0 });
  assert.equal(listPendingOps().length, 0);
  assert.match(clipboardStore.statuses.at(-1) ?? '', /gone/);
}));

test('an interrupted tag rename and its undo are reported once and forgotten', async () => withMemoryStorage(async () => {
  resetTagRenameState();
  recordPendingOp({ kind: 'tagRename', from: 'old', to: 'new' });
  recordPendingOp({ kind: 'tagUndo', count: 3 });
  await vaultStore.reportInterruptedOperations();
  assert.equal(listPendingOps().length, 0);
  const last = clipboardStore.statuses.at(-1) ?? '';
  assert.match(last, /old/);
  assert.match(last, /new/);
  assert.match(last, /3/);
}));

test('a tag rename record never undoes against another vault', async () => withMemoryStorage(async () => {
  resetTagRenameState();
  try {
    tabsStore.resetTabs();
    vaultStore.lastTagRename = [{ path: 'A.md', reverse: [], content: '' }];
    await vaultStore.openVaultByPath('B');
    assert.equal(vaultStore.lastTagRename, null);
    await vaultStore.undoTagRename();
    assert.equal(listPendingOps().length, 0);
  } finally {
    tabsStore.resetTabs();
  }
}));

// Template conditionals, clipboard, and capture profiles ---------------------------------

test('every vault transition clears all mutation undo records', async () => withMemoryStorage(async () => {
  tabsStore.resetTabs();
  for (const transition of [
    () => vaultStore.openVaultByPath('B'),
    () => vaultStore.createVault('/parent', 'B'),
    () => vaultStore.switchVault(),
  ]) {
    vaultStore.lastLinkUpdate = [{ path: 'A.md', reverse: [], content: 'old vault' }];
    vaultStore.lastTagRename = [{ path: 'A.md', reverse: [], content: 'old vault' }];
    vaultStore.lastExtraction = { source: 'S.md', dest: 'D.md', link: '[[D]]', restoreText: 'text', createdContent: 'text' };
    await transition();
    assert.equal(vaultStore.lastLinkUpdate, null);
    assert.equal(vaultStore.lastTagRename, null);
    assert.equal(vaultStore.lastExtraction, null);
  }
}));

test('a tag plan cannot write after switching vaults while planning', async () => withMemoryStorage(async () => {
  resetTagRenameState();
  tabsStore.resetTabs(10);
  vaultStore.vaultGeneration = 10;
  const originalPlan = tagControl.plan;
  const originalApply = linkControl.apply;
  let finish!: (plan: import('../src/lib/types').LinkUpdatePlan) => void;
  let writes = 0;
  try {
    tagControl.plan = () => new Promise(resolve => { finish = resolve; });
    linkControl.apply = async () => { writes++; return { ...noEdits }; };
    const rename = vaultStore.renameTag('old', 'new');
    await vaultStore.openVaultByPath('B');
    finish({ linkCount: 1, notes: [{ path: 'A.md', content: '#old', edits: [{ from: 0, to: 4, expected: '#old', insert: '#new' }] }] });
    await rename;
    assert.equal(writes, 0);
    assert.equal(vaultStore.lastTagRename, null);
    assert.equal(listPendingOps().length, 0);
  } finally {
    tagControl.plan = originalPlan;
    linkControl.apply = originalApply;
    tabsStore.resetTabs();
  }
}));

test('a vault switch during a bulk write stops later notes and discards the old undo', async () => withMemoryStorage(async () => {
  resetTagRenameState();
  tabsStore.resetTabs(10);
  vaultStore.vaultGeneration = 10;
  const originalApply = linkControl.apply;
  const paths: string[] = [];
  let finish!: (result: import('../src/lib/types').AppliedEdits) => void;
  let started!: () => void;
  const writing = new Promise<void>(resolve => { started = resolve; });
  try {
    vaultStore.lastTagRename = ['A.md', 'B.md'].map(path => ({ path, content: '#new', reverse: [{ from: 0, to: 4, expected: '#new', insert: '#old' }] }));
    linkControl.apply = (path, _edits, _content, generation) => {
      paths.push(path);
      assert.equal(generation, 10);
      started();
      return new Promise(resolve => { finish = resolve; });
    };
    const undo = vaultStore.undoTagRename();
    await writing;
    await vaultStore.openVaultByPath('B');
    finish({ applied: 1, skipped: 0, reverse: [], updated: '#old' });
    await undo;
    assert.deepEqual(paths, ['A.md']);
    assert.equal(vaultStore.lastTagRename, null);
  } finally {
    linkControl.apply = originalApply;
    tabsStore.resetTabs();
  }
}));

const NOW = new Date(2026, 10, 13, 14, 5, 9);

test('templates read the clipboard and the capture text', () => {
  const out = fillTemplate('{{date}} {{time}} {{title}}\n{{text}}\n> {{clipboard}}', {
    now: NOW,
    title: 'T',
    text: 'typed',
    clipboard: 'copied',
  });
  assert.equal(out, '2026-11-13 14:05 T\ntyped\n> copied');
});

test('clipboard and text stay as written when a fill has no value for them', () => {
  assert.equal(fillTemplate('{{clipboard}}|{{text}}', { now: NOW, title: 'T' }), '{{clipboard}}|{{text}}');
  assert.equal(fillTemplate('{{#if clipboard}}yes{{else}}no{{/if}}', { now: NOW, title: 'T' }), 'no');
});

test('if blocks keep one branch by whether the variable has text', () => {
  const t = 'a{{#if clipboard}}[{{clipboard}}]{{else}}none{{/if}}b';
  assert.equal(fillTemplate(t, { now: NOW, title: 'T', clipboard: 'x' }), 'a[x]b');
  assert.equal(fillTemplate(t, { now: NOW, title: 'T', clipboard: '  \n' }), 'anoneb');
  assert.equal(fillTemplate('{{#if !text}}empty{{/if}}|{{#if text}}full{{/if}}', { now: NOW, title: 'T', text: '' }), 'empty|');
  assert.equal(
    fillTemplate('{{#if prompt:Who}}Hi {{prompt:Who}}{{/if}}', { now: NOW, title: 'T', prompts: { Who: 'Ana' } }),
    'Hi Ana'
  );
  assert.equal(fillTemplate('{{#if prompt:Who}}Hi{{/if}}', { now: NOW, title: 'T', prompts: {} }), '');
});

test('if blocks nest and the same inputs always give the same text', () => {
  const t = '{{#if text}}{{#if clipboard}}both{{else}}text only{{/if}}{{else}}nothing{{/if}}';
  assert.equal(fillTemplate(t, { now: NOW, title: 'T', text: 'a', clipboard: 'b' }), 'both');
  assert.equal(fillTemplate(t, { now: NOW, title: 'T', text: 'a', clipboard: '' }), 'text only');
  assert.equal(fillTemplate(t, { now: NOW, title: 'T', text: '', clipboard: 'b' }), 'nothing');
  const values = { now: NOW, title: 'T', text: 'a', clipboard: 'b' };
  assert.equal(fillTemplate(t, values), fillTemplate(t, values));
});

test('typed answers that look like template syntax stay as typed', () => {
  const out = fillTemplate('{{prompt:A}}|{{clipboard}}', {
    now: NOW,
    title: 'T',
    prompts: { A: '{{#if text}}x{{/if}}{{date}}' },
    clipboard: '{{else}}{{/if}}',
  });
  assert.equal(out, '{{#if text}}x{{/if}}{{date}}|{{else}}{{/if}}');
});

test('an unclosed block and stray else or end tags stay as written', () => {
  assert.equal(fillTemplate('a{{#if text}}b{{text}}', { now: NOW, title: 'T', text: 'X' }), 'a{{#if text}}bX');
  assert.equal(fillTemplate('{{else}}|{{/if}}', { now: NOW, title: 'T' }), '{{else}}|{{/if}}');
  assert.equal(
    fillTemplate('{{#if text}}a{{else}}b{{else}}c', { now: NOW, title: 'T', text: '' }),
    '{{#if text}}a{{else}}b{{else}}c'
  );
});

test('templateUsesClipboard sees plain and conditional uses', () => {
  assert.equal(templateUsesClipboard('x {{clipboard}}'), true);
  assert.equal(templateUsesClipboard('{{#if !clipboard}}none{{/if}}'), true);
  assert.equal(templateUsesClipboard('{{date}} {{text}}'), false);
});

const noNotes = () => false;
const preset = (kind: CapturePresetKind) => presetProfile(kind, kind, kind);

test('the journal profile appends a timestamped line to today\'s note', () => {
  const plan = planCapture(preset('journal'), { text: ' called the bank \n', now: NOW, noteExists: noNotes });
  assert.deepEqual(plan, {
    mode: 'append',
    path: 'Journal/2026-11-13.md',
    content: '- 14:05 called the bank',
    compact: true,
  });
});

test('the task profile appends a checkbox and keeps the entry compact', () => {
  const plan = planCapture(preset('task'), { text: 'Pay rent', now: NOW, noteExists: noNotes });
  assert.deepEqual([plan.path, plan.content, plan.compact], ['Tasks.md', '- [ ] Pay rent', true]);
});

test('create profiles name the note from the first line and number collisions', () => {
  const taken = new Set(['ideas/2026-11-13 buy milk.md', 'Ideas/2026-11-13 Buy milk 2.md'].map((p) => p.toLowerCase()));
  const plan = planCapture(preset('idea'), {
    text: '- [ ] Buy milk\nand eggs',
    now: NOW,
    noteExists: (p) => taken.has(p.toLowerCase()),
  });
  assert.equal(plan.mode, 'create');
  assert.equal(plan.path, 'Ideas/2026-11-13 Buy milk 3.md');
  assert.equal(plan.content, '# Buy milk\n\nCaptured 2026-11-13 14:05\n\n- [ ] Buy milk\nand eggs\n');
  assert.equal(plan.compact, false);
});

test('typed text cannot add folders or leave the vault through a file name', () => {
  const plan = planCapture(preset('idea'), { text: '../../etc/passwd: x?', now: NOW, noteExists: noNotes });
  assert.equal(plan.path, 'Ideas/2026-11-13 etc passwd x.md');
  const empty = planCapture(preset('idea'), { text: '???', now: NOW, noteExists: noNotes });
  assert.equal(empty.path, 'Ideas/2026-11-13 Untitled.md');
});

test('profile paths that could leave the vault or break a filesystem are refused', () => {
  const base = { ...preset('task') };
  // A leading slash is dropped, as for the inbox note, so the path stays inside the vault.
  assert.equal(planCapture({ ...base, target: '/etc/x.md' }, { text: 'x', now: NOW, noteExists: noNotes }).path, 'etc/x.md');
  for (const target of ['../Outside.md', 'C:/x.md','CON.md', '.hidden/x.md', 'a//../b.md', '']) {
    assert.throws(
      () => planCapture({ ...base, target }, { text: 'x', now: NOW, noteExists: noNotes }),
      (e: unknown) => e instanceof CapturePlanError && e.code === 'path',
      target
    );
  }
  assert.throws(
    () => planCapture({ ...preset('idea'), target: '..' }, { text: 'x', now: NOW, noteExists: noNotes }),
    (e: unknown) => e instanceof CapturePlanError && e.code === 'path'
  );
});

test('an empty entry is refused and a full set of names gives a collision error', () => {
  assert.throws(
    () => planCapture(preset('task'), { text: '  \n', now: NOW, noteExists: noNotes }),
    (e: unknown) => e instanceof CapturePlanError && e.code === 'empty'
  );
  assert.throws(
    () => planCapture(preset('idea'), { text: 'x', now: NOW, noteExists: () => true }),
    (e: unknown) => e instanceof CapturePlanError && e.code === 'collision'
  );
});

test('the clipboard fills the body in full and a path as one clean line', () => {
  const profile: CaptureProfile = {
    ...preset('idea'),
    fileName: '{{clipboard}}',
    template: '{{#if clipboard}}> {{clipboard}}\n\n{{/if}}{{text}}',
  };
  const plan = planCapture(profile, {
    text: 'note',
    clipboard: 'line one/two\nline two',
    now: NOW,
    noteExists: noNotes,
  });
  assert.equal(plan.path, 'Ideas/line one two.md');
  assert.equal(plan.content, '> line one/two\nline two\n\nnote\n');
  const without = planCapture(profile, { text: 'note', clipboard: '', now: NOW, noteExists: noNotes });
  assert.equal(without.content, 'note\n');
  assert.match(without.path, /^Ideas\/Capture 2026-11-13-14-05-09\.md$/);
});

test('stored capture profiles are validated, deduplicated, and capped', () => {
  const good = preset('task');
  assert.deepEqual(readProfiles([good, { ...good }, { ...good, id: INBOX_PROFILE_ID }, { ...good, id: 'x', mode: 'zip' }, 5, null]), [good]);
  assert.deepEqual(readProfiles('nope'), []);
  const many = Array.from({ length: 30 }, (_, i) => ({ ...good, id: `p${i}` }));
  assert.equal(readProfiles(many).length, MAX_PROFILES);
  assert.equal(isProfilesValue(JSON.stringify([good])), true);
  assert.equal(isProfilesValue(JSON.stringify([good, { ...good, mode: 'x' }])), false);
  assert.equal(isProfilesValue(JSON.stringify(many)), false);
  assert.equal(isProfilesValue('not json'), false);
});

test('a compact capture edit adds one line break and a normal one a blank line', () => {
  assert.equal(captureEdit('# Tasks\n\n- [ ] a\n', '- [ ] b', true)?.insert, '\n- [ ] b\n');
  assert.equal(captureEdit('# Tasks\n\n- [ ] a\n', '- [ ] b')?.insert, '\n\n- [ ] b\n');
  assert.equal(captureEdit('', '- [ ] b', true)?.insert, '- [ ] b\n');
});


test('capture retries string IPC collisions using a refreshed snapshot and stops after three attempts', async () => {
  const previousProfiles = settingsStore.captureProfiles;
  const previousSnapshot = vaultStore.vaultSnapshot;
  const create = captureControl.create;
  const snapshot = captureControl.snapshot;
  const empty: import('../src/lib/types').VaultSnapshot = { rootPath: 'V', name: 'V', tree: [], noteCount: 0 };
  const occupied = { ...empty, noteCount: 1, tree: [{ name: 'Entry.md', relPath: 'Ideas/Entry.md', kind: 'file' as const, modifiedMs: 0, createdMs: 0, children: [] }] };
  try {
    settingsStore.captureProfiles = [{ ...preset('idea'), fileName: 'Entry' }];
    vaultStore.vaultSnapshot = empty;
    const paths: string[] = [];
    captureControl.snapshot = async () => occupied;
    captureControl.create = async (path, content) => {
      paths.push(path);
      if (paths.length === 1) throw "A note or folder already exists at 'Ideas/Entry.md'";
      return [occupied, { relPath: path, title: path, content: content ?? '' }];
    };
    assert.equal(await vaultStore.captureWithProfile('idea', 'text'), 'Ideas/Entry 2.md');
    assert.deepEqual(paths, ['Ideas/Entry.md', 'Ideas/Entry 2.md']);
    let attempts = 0;
    captureControl.create = async () => { attempts++; throw 'already exists'; };
    await assert.rejects(vaultStore.captureWithProfile('idea', 'text'), (err) => err === 'already exists');
    assert.equal(attempts, 3);
    attempts = 0;
    captureControl.create = async () => { attempts++; throw 'disk full'; };
    await assert.rejects(vaultStore.captureWithProfile('idea', 'text'), (err) => err === 'disk full');
    assert.equal(attempts, 1);
  } finally {
    settingsStore.captureProfiles = previousProfiles;
    vaultStore.vaultSnapshot = previousSnapshot;
    captureControl.create = create;
    captureControl.snapshot = snapshot;
  }
});

test('capture forwards compact appends through the IPC mock', async () => {
  const previousTabs = tabsStore.openTabs;
  const previousCompact = [...captureControl.compact];
  try {
    tabsStore.openTabs = [];
    captureControl.compact.length = 0;
    await vaultStore.captureEntry('Tasks.md', '- [ ] task', true);
    await vaultStore.captureEntry('Inbox.md', 'idea');
    assert.deepEqual(captureControl.compact, [true, false]);
  } finally {
    tabsStore.openTabs = previousTabs;
    captureControl.compact = previousCompact;
  }
});

test('a capture entry reaches a background tab through autosave, not a racing disk append', async () => {
  const previousTabs = tabsStore.openTabs;
  const previousCompact = [...captureControl.compact];
  const writes: string[] = [];
  const { save } = control;
  control.save = async (path, content) => { writes.push(content); return { relPath: path, title: path, content }; };
  try {
    tabsStore.resetTabs(1);
    // The inbox note is open in a background tab: clean, already saved once.
    tabsStore.openTabs = [{ relPath: 'Inbox.md', title: 'Inbox', content: '# Inbox\n\nsaved text', savedContent: '# Inbox\n\nsaved text', dirty: false, externalChangePending: false }];
    tabsStore.activeTabPath = null;
    await vaultStore.captureEntry('Inbox.md', 'new entry');
    await tabsStore.flushAutosaveFor('Inbox.md');
    assert.deepEqual(writes, ['# Inbox\n\nsaved text\n\nnew entry\n']);
    assert.equal(tabsStore.openTabs[0].dirty, false);
    assert.equal(tabsStore.openTabs[0].content, '# Inbox\n\nsaved text\n\nnew entry\n');
    assert.deepEqual(captureControl.compact, []);
  } finally {
    control.save = save;
    tabsStore.openTabs = previousTabs;
    captureControl.compact = previousCompact;
  }
});

test('a capture entry still reaches its open tab when no editor is registered', async () => {
  const previousTabs = tabsStore.openTabs;
  const previousCompact = [...captureControl.compact];
  const writes: string[] = [];
  const { save } = control;
  control.save = async (path, content) => { writes.push(content); return { relPath: path, title: path, content }; };
  try {
    tabsStore.resetTabs(1);
    // The note is the active tab, but no editor component is mounted in this test, so the
    // in-editor apply refuses and the entry goes through the tab store instead of disk.
    tabsStore.openTabs = [{ relPath: 'Inbox.md', title: 'Inbox', content: '# Inbox\n\nsaved text', savedContent: '# Inbox\n\nsaved text', dirty: false, externalChangePending: false }];
    tabsStore.activeTabPath = 'Inbox.md';
    await vaultStore.captureEntry('Inbox.md', 'new entry');
    await tabsStore.flushAutosaveFor('Inbox.md');
    assert.deepEqual(writes, ['# Inbox\n\nsaved text\n\nnew entry\n']);
    assert.equal(tabsStore.openTabs[0].content, '# Inbox\n\nsaved text\n\nnew entry\n');
    assert.deepEqual(captureControl.compact, []);
  } finally {
    control.save = save;
    tabsStore.openTabs = previousTabs;
    captureControl.compact = previousCompact;
  }
});

// Mutation audit regressions -------------------------------------------------------------

test('audit: capture preserves dirty text and two back-to-back entries during an in-flight save', async () => {
  const previousSave = control.save;
  const previousCompact = [...captureControl.compact];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const writes: string[] = [];
  try {
    tabsStore.resetTabs(1);
    tabsStore.openTabs = [{ relPath: 'Inbox.md', title: 'Inbox', content: 'unsaved typing', savedContent: 'old', dirty: true, externalChangePending: false }];
    control.save = async (path, content) => {
      writes.push(content);
      if (writes.length === 1) await gate;
      return { relPath: path, title: path, content };
    };
    const saving = tabsStore.flushAutosaveFor('Inbox.md');
    await Promise.all([
      vaultStore.captureEntry('Inbox.md', 'first'),
      vaultStore.captureEntry('Inbox.md', 'second'),
    ]);
    release();
    await saving;
    await tabsStore.flushAllAutosaves();
    assert.deepEqual(writes, ['unsaved typing', 'unsaved typing\n\nfirst\n\nsecond\n']);
    assert.equal(tabsStore.openTabs[0].dirty, false);
    assert.deepEqual(captureControl.compact, previousCompact);
  } finally {
    release();
    tabsStore.resetTabs();
    control.save = previousSave;
    captureControl.compact = previousCompact;
  }
});

test('audit: capture uses the registered editor for either pane and preserves synchronous typing', async () => {
  try {
    tabsStore.resetTabs(1);
    tabsStore.activeTabPath = 'Other.md';
    tabsStore.openTabs = [{ relPath: 'Inbox.md', title: 'Inbox', content: 'typing', savedContent: 'old', dirty: true, externalChangePending: false }];
    let editorText = 'typing';
    setOpenNoteEditApplier((path, edits) => {
      assert.equal(path, 'Inbox.md');
      assert.equal(editsMatch({ length: editorText.length, sliceString: (from, to) => editorText.slice(from, to) }, edits), true);
      editorText = editorText.slice(0, edits[0].from) + edits[0].insert;
      tabsStore.handleEditorDocChange(path, editorText);
      return true;
    });
    await vaultStore.captureEntry('Inbox.md', 'capture');
    assert.equal(editorText, 'typing\n\ncapture\n');
    await tabsStore.flushAllAutosaves();
  } finally {
    setOpenNoteEditApplier(null);
    tabsStore.resetTabs();
  }
});

test('audit: a target opened during the pre-append flush must not receive a disk append', async () => {
  const previousSave = control.save;
  const previousCompact = [...captureControl.compact];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    tabsStore.resetTabs(1);
    captureControl.compact.length = 0;
    tabsStore.openTabs = [{ relPath: 'Other.md', title: 'Other', content: 'dirty', savedContent: '', dirty: true, externalChangePending: false }];
    control.save = async (path, content) => {
      if (path === 'Other.md') await gate;
      return { relPath: path, title: path, content };
    };
    const capture = vaultStore.captureEntry('Inbox.md', 'entry');
    tabsStore.openTabs = [...tabsStore.openTabs, { relPath: 'Inbox.md', title: 'Inbox', content: 'local', savedContent: 'local', dirty: false, locallyEdited: true, externalChangePending: false }];
    release();
    await capture;
    await tabsStore.flushAllAutosaves();
    assert.deepEqual(captureControl.compact, [], 'the target now has an open tab');
    assert.equal(tabsStore.openTabs[1].content, 'local\n\nentry\n');
  } finally {
    release();
    tabsStore.resetTabs();
    control.save = previousSave;
    captureControl.compact = previousCompact;
  }
});

test('capture serializes a closed-note append with a tab opened while IPC is pending', async () => {
  const previousRead = control.read;
  const previousAppend = captureControl.append;
  const previousCompact = [...captureControl.compact];
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const writing = new Promise<void>(resolve => { started = resolve; });
  let disk = 'before';
  let reads = 0;
  try {
    tabsStore.resetTabs(1);
    captureControl.append = async (path, text) => {
      started();
      await gate;
      disk += `\n\n${text}\n`;
      return path;
    };
    control.read = async path => { reads++; return { relPath: path, title: path, content: disk }; };
    const capture = vaultStore.captureEntry('Inbox.md', 'entry');
    await writing;
    const opening = tabsStore.loadTab('Inbox.md');
    assert.equal(reads, 0);
    release();
    await Promise.all([capture, opening]);
    assert.equal(reads, 1);
    assert.equal(tabsStore.openTabs[0].content, 'before\n\nentry\n');
  } finally {
    release();
    control.read = previousRead;
    captureControl.append = previousAppend;
    captureControl.compact = previousCompact;
    tabsStore.resetTabs();
  }
});

test('capture waits for an in-flight tab read and then edits that tab instead of disk', async () => {
  const previousRead = control.read;
  const previousCompact = [...captureControl.compact];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    tabsStore.resetTabs(1);
    captureControl.compact.length = 0;
    control.read = async path => {
      await gate;
      return { relPath: path, title: path, content: 'loaded' };
    };
    const opening = tabsStore.loadTab('Inbox.md');
    const capture = vaultStore.captureEntry('Inbox.md', 'entry');
    release();
    await Promise.all([opening, capture]);
    await tabsStore.flushAllAutosaves();
    assert.equal(tabsStore.openTabs[0].content, 'loaded\n\nentry\n');
    assert.deepEqual(captureControl.compact, []);
  } finally {
    release();
    control.read = previousRead;
    captureControl.compact = previousCompact;
    tabsStore.resetTabs();
  }
});

test('capture refuses a mounted editor rejection without mutating its tab or disk', async () => {
  const previousCompact = [...captureControl.compact];
  try {
    tabsStore.resetTabs(1);
    tabsStore.openTabs = [{ relPath: 'Inbox.md', title: 'Inbox', content: 'unchanged', savedContent: 'unchanged', dirty: false, externalChangePending: false }];
    setOpenNoteEditApplier(() => false, () => true);
    await assert.rejects(vaultStore.captureEntry('Inbox.md', 'entry'));
    assert.equal(tabsStore.openTabs[0].content, 'unchanged');
    assert.equal(tabsStore.addCaptureToTab('Inbox.md', captureEdit('unchanged', 'entry')!), false);
    assert.deepEqual(captureControl.compact, previousCompact);
  } finally {
    setOpenNoteEditApplier(null);
    tabsStore.resetTabs();
  }
});

test('recovery retains all messages until dismissed and prunes stale journal entries', async () => withMemoryStorage(async () => {
  const previousReports = [...vaultStore.recoveryReports];
  try {
    vaultStore.recoveryReports = [];
    recordPendingOp({ kind: 'linkUpdate', from: 'Old.md', to: 'New.md' });
    recordPendingOp({ kind: 'import', vault: 'Vault' });
    await vaultStore.reportInterruptedOperations();
    assert.equal(vaultStore.recoveryReports.length, 2);
    assert.ok(vaultStore.recoveryReports.some(report => report.includes('Old.md')));
    assert.ok(vaultStore.recoveryReports.some(report => report.includes('Vault')));
    assert.equal(appStorage.getItem('jotter.pendingOps'), null);
    clipboardStore.setStatus('ordinary status');
    assert.equal(vaultStore.recoveryReports.length, 2);
    await vaultStore.reportInterruptedOperations();
    assert.equal(vaultStore.recoveryReports.length, 2);
    appStorage.setItem('jotter.pendingOps', JSON.stringify({
      import: { vault: 'Old', startedMs: Date.now() - 24 * 60 * 60 * 1000 },
      unknown: { startedMs: Date.now() },
    }));
    assert.deepEqual(listPendingOps(), []);
    assert.equal(appStorage.getItem('jotter.pendingOps'), null);
  } finally {
    vaultStore.recoveryReports = previousReports;
  }
}));

test('failed durable recovery consumption restores the records instead of reporting them', async () => withMemoryStorage(async () => {
  const previousReports = [...vaultStore.recoveryReports];
  recordPendingOp({ kind: 'linkUndo', count: 2 });
  const raw = appStorage.getItem('jotter.pendingOps');
  const flush = mock.method(appStorage, 'flush', async () => { throw new Error('settings unavailable'); });
  try {
    await assert.rejects(vaultStore.reportInterruptedOperations(), /settings unavailable/);
    assert.equal(appStorage.getItem('jotter.pendingOps'), raw);
    assert.deepEqual(vaultStore.recoveryReports, previousReports);
  } finally {
    flush.mock.restore();
  }
}));

test('audit: undo survives a background tab that already autosaved the forward update', async () => withMemoryStorage(async () => {
  const previousApply = linkControl.apply;
  const previousSave = control.save;
  let disk = '[[New]]';
  try {
    tabsStore.resetTabs(1);
    tabsStore.openTabs = [{ relPath: 'Ref.md', title: 'Ref', content: disk, savedContent: disk, dirty: false, locallyEdited: true, externalChangePending: false }];
    const reverse = [{ from: 2, to: 5, expected: 'New', insert: 'Old' }];
    (vaultStore as any).lastLinkUpdate = [{ path: 'Ref.md', reverse, content: disk }];
    linkControl.apply = async (_path, _edits, baseline) => {
      assert.equal(baseline, disk);
      disk = '[[Old]]';
      return { applied: 1, skipped: 0, reverse: [], updated: disk };
    };
    control.save = async (path, content) => {
      disk = content;
      return { relPath: path, title: path, content };
    };
    await vaultStore.undoLinkUpdate();
    assert.equal(disk, '[[Old]]', 'refresh must not reassert the forward update');
    assert.equal(tabsStore.openTabs[0].content, disk);
  } finally {
    tabsStore.resetTabs();
    (vaultStore as any).lastLinkUpdate = null;
    linkControl.apply = previousApply;
    control.save = previousSave;
  }
}));

test('audit: journal records expire at exactly 24 hours', () => {
  const now = Date.now();
  const clock = mock.method(Date, 'now', () => now);
  try {
    assert.deepEqual(parsePendingOps(JSON.stringify({
      import: { vault: 'V', startedMs: now - 24 * 60 * 60 * 1000 },
    })), []);
  } finally {
    clock.mock.restore();
  }
});

test('audit: undo reports a note skipped because the disk changed', async () => withMemoryStorage(async () => {
  const previousApply = linkControl.apply;
  try {
    tabsStore.resetTabs(1);
    (vaultStore as any).lastLinkUpdate = [{
      path: 'Ref.md', reverse: [{ from: 2, to: 5, expected: 'New', insert: 'Old' }], content: '[[New]]',
    }];
    linkControl.apply = async () => ({ applied: 0, skipped: 1, reverse: [], updated: null });
    await vaultStore.undoLinkUpdate();
    assert.ok((clipboardStore.statuses.at(-1) ?? '').includes(m.link_update_skipped({ count: 1 })));
  } finally {
    (vaultStore as any).lastLinkUpdate = null;
    linkControl.apply = previousApply;
    tabsStore.resetTabs();
  }
}));

test('background-tab undo checks the disk baseline and reports a concurrent CLI write', async () => withMemoryStorage(async () => {
  const previousApply = linkControl.apply;
  let disk = '[[New]]\nCLI edit';
  try {
    tabsStore.resetTabs(1);
    tabsStore.openTabs = [{ relPath: 'Ref.md', title: 'Ref', content: '[[New]]', savedContent: '[[New]]', dirty: false, locallyEdited: true, externalChangePending: false }];
    vaultStore.lastLinkUpdate = [{
      path: 'Ref.md', reverse: [{ from: 2, to: 5, expected: 'New', insert: 'Old' }], content: '[[New]]',
    }];
    linkControl.apply = async (_path, _edits, baseline) => {
      assert.equal(baseline, '[[New]]');
      assert.notEqual(disk, baseline);
      return { applied: 0, skipped: 1, reverse: [], updated: null };
    };
    await vaultStore.undoLinkUpdate();
    assert.equal(disk, '[[New]]\nCLI edit');
    assert.equal(tabsStore.openTabs[0].content, '[[New]]');
    assert.ok((clipboardStore.statuses.at(-1) ?? '').includes(m.link_update_skipped({ count: 1 })));
  } finally {
    linkControl.apply = previousApply;
    vaultStore.lastLinkUpdate = null;
    tabsStore.resetTabs();
  }
}));

test('a background link update adopts its disk write without losing capture during IPC', async () => {
  const previousApply = linkControl.apply;
  const previousSave = control.save;
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const writing = new Promise<void>(resolve => { started = resolve; });
  let disk = '[[Old]]';
  try {
    tabsStore.resetTabs(1);
    tabsStore.openTabs = [{ relPath: 'Ref.md', title: 'Ref', content: disk, savedContent: disk, dirty: false, locallyEdited: true, externalChangePending: false }];
    linkControl.apply = async (_path, edits, baseline) => {
      assert.equal(baseline, disk);
      started();
      await gate;
      disk = '[[New]]';
      return { applied: 1, skipped: 0, reverse: reverseEdits(edits), updated: disk };
    };
    control.save = async (path, content) => {
      disk = content;
      return { relPath: path, title: path, content };
    };
    const updating = (vaultStore as any).updateLinks({
      linkCount: 1, notes: [{ path: 'Ref.md', content: disk, edits: [{ from: 2, to: 5, expected: 'Old', insert: 'New' }] }],
    });
    await writing;
    await vaultStore.captureEntry('Ref.md', 'captured during IPC');
    release();
    await updating;
    assert.equal(disk, '[[New]]\n\ncaptured during IPC\n');
    assert.equal(tabsStore.openTabs[0].content, disk);
    assert.equal(tabsStore.openTabs[0].dirty, false);
    assert.equal(vaultStore.lastLinkUpdate?.[0].content, disk);
  } finally {
    release();
    linkControl.apply = previousApply;
    control.save = previousSave;
    vaultStore.lastLinkUpdate = null;
    tabsStore.resetTabs();
  }
});

test('audit: immediate disk-only undo uses the post-apply baseline', async () => withMemoryStorage(async () => {
  const previousApply = linkControl.apply;
  let disk = '[[Old]]';
  const baselines: Array<string | null | undefined> = [];
  try {
    tabsStore.resetTabs(1);
    linkControl.apply = async (_path, edits, baseline) => {
      baselines.push(baseline);
      assert.equal(disk, baseline);
      disk = disk.slice(0, edits[0].from) + edits[0].insert + disk.slice(edits[0].to);
      return { applied: 1, skipped: 0, reverse: reverseEdits(edits), updated: disk };
    };
    await (vaultStore as any).updateLinks({
      linkCount: 1, notes: [{ path: 'Ref.md', content: disk, edits: [{ from: 2, to: 5, expected: 'Old', insert: 'New' }] }],
    });
    await vaultStore.undoLinkUpdate();
    assert.equal(disk, '[[Old]]');
    assert.deepEqual(baselines, ['[[Old]]', '[[New]]']);
  } finally {
    linkControl.apply = previousApply;
    (vaultStore as any).lastLinkUpdate = null;
    tabsStore.resetTabs();
  }
}));

test('audit: failure after rename but before link updates retains its recovery record', async () => withMemoryStorage(async () => {
  const previousPlan = linkControl.plan;
  const previousRename = control.rename;
  const store = vaultStore as any;
  const previousUpdate = store.updateLinks;
  const previousSnapshot = vaultStore.vaultSnapshot;
  try {
    tabsStore.resetTabs(1);
    const snapshot = { rootPath: 'V', name: 'V', tree: [], noteCount: 0 };
    vaultStore.vaultSnapshot = snapshot;
    linkControl.plan = async () => ({
      linkCount: 1, notes: [{ path: 'Ref.md', content: '[[Old]]', edits: [{ from: 2, to: 5, expected: 'Old', insert: 'New' }] }],
    });
    control.rename = async () => ({ oldRelPath: 'Old.md', newRelPath: 'New.md', snapshot });
    store.updateLinks = async () => { throw new Error('failed after rename'); };
    const renaming = vaultStore.renameEntryInVault('Old.md', 'New.md');
    // Both the initial flush and the planner resolve before the prompt appears.
    for (let i = 0; i < 10 && !vaultStore.linkUpdatePrompt; i++) await Promise.resolve();
    assert.ok(vaultStore.linkUpdatePrompt);
    vaultStore.answerLinkUpdate('update');
    assert.equal(await renaming, false);
    assert.equal(listPendingOps().some(op => op.kind === 'linkUpdate'), true);
  } finally {
    linkControl.plan = previousPlan;
    control.rename = previousRename;
    store.updateLinks = previousUpdate;
    vaultStore.vaultSnapshot = previousSnapshot;
    removePendingOp('linkUpdate');
    tabsStore.resetTabs();
  }
}));

// Markdown table editing ----------------------------------------------------------------

/** Builds a state with the cursor at `|CURSOR|`, which is removed from the document. */
function tableState(doc: string) {
  const anchor = doc.indexOf('|CURSOR|');
  const text = doc.replace('|CURSOR|', '');
  return EditorState.create({
    doc: text,
    selection: { anchor: anchor === -1 ? 0 : anchor },
    extensions: [markdown({ base: markdownLanguage }), createTableExtension()],
  });
}

function applyTable(state: EditorState, spec: ReturnType<typeof tableStep>) {
  assert.ok(spec, 'expected the command to apply');
  return state.update(spec!).state;
}

/** The document with the cursor shown as `|CURSOR|`. */
function shown(state: EditorState): string {
  const doc = state.doc.toString();
  const head = state.selection.main.head;
  return doc.slice(0, head) + '|CURSOR|' + doc.slice(head);
}

const UNEVEN = '|CURSOR|| Name | Qty |\n|---|---|\n| Apple | 3 |\n| Fig | 12 |\n';

test('Tab formats the table and moves to the next cell', () => {
  const state = tableState(UNEVEN);
  const next = applyTable(state, tableStep(state, 1));
  assert.equal(
    shown(next),
    '| Name  | |CURSOR|Qty |\n| ----- | --- |\n| Apple | 3   |\n| Fig   | 12  |\n'
  );
});

test('Tab in the last cell of the last row adds a row and enters it', () => {
  const state = tableState('| a | b |\n| - | - |\n| c | |CURSOR|d |\n');
  const next = applyTable(state, tableStep(state, 1));
  assert.equal(shown(next), '| a   | b   |\n| --- | --- |\n| c   | d   |\n| |CURSOR|    |     |\n');
});

test('Tab wraps to the first cell of the next row and Shift+Tab to the previous row', () => {
  const state = tableState('| a | |CURSOR|b |\n| - | - |\n| c | d |\n');
  const down = applyTable(state, tableStep(state, 1));
  assert.equal(shown(down), '| a   | b   |\n| --- | --- |\n| |CURSOR|c   | d   |\n');
  const up = applyTable(down, tableStep(down, -1));
  assert.equal(shown(up), '| a   | |CURSOR|b   |\n| --- | --- |\n| c   | d   |\n');
});

test('Shift+Tab in the first cell stays put but still formats', () => {
  const state = tableState('| |CURSOR|a | b |\n|-|-|\n');
  const next = applyTable(state, tableStep(state, -1));
  assert.equal(shown(next), '| |CURSOR|a   | b   |\n| --- | --- |\n');
});

test('Enter moves to the same column one row down and adds a row at the end', () => {
  const state = tableState('| a | b |\n| - | - |\n| c | |CURSOR|d |\n');
  const next = applyTable(state, tableEnter(state));
  assert.equal(shown(next), '| a   | b   |\n| --- | --- |\n| c   | d   |\n|     | |CURSOR|    |\n');
  const header = tableState('| a | |CURSOR|b |\n| - | - |\n| c | d |\n');
  assert.equal(shown(applyTable(header, tableEnter(header))), '| a   | b   |\n| --- | --- |\n| c   | |CURSOR|d   |\n');
});

test('Enter with a selection and Tab outside a table fall through', () => {
  const sel = EditorState.create({
    doc: '| a | b |\n| - | - |\n',
    selection: { anchor: 2, head: 3 },
    extensions: markdown({ base: markdownLanguage }),
  });
  assert.equal(tableEnter(sel), null);
  const plain = tableState('just |CURSOR|text\n');
  assert.equal(tableStep(plain, 1), null);
  assert.equal(tableEnter(plain), null);
});

test('a pipe table inside a fenced code block is not edited', () => {
  const state = tableState('```\n| a | |CURSOR|b |\n| - | - |\n```\n');
  assert.equal(tableStep(state, 1), null);
});

test('escaped pipes stay in their cell, including inside inline code', () => {
  assert.deepEqual(splitRow('| a \\| b | `x\\|y` |').map((c) => c.text), ['a \\| b', '`x\\|y`']);
  const state = tableState('|CURSOR|| a \\| b | `x\\|y` |\n|-|-|\n| 1 | 2 |\n');
  const next = applyTable(state, tableCommand(state, 'format'));
  assert.equal(next.doc.toString(), '| a \\| b | `x\\|y` |\n| ------ | ------ |\n| 1      | 2      |\n');
});

test('rows without outer pipes, and short rows, are padded to the header', () => {
  const state = tableState('|CURSOR|a | b | c\n--|--|--\nx | y\n');
  const next = applyTable(state, tableCommand(state, 'format'));
  assert.equal(next.doc.toString(), '| a   | b   | c   |\n| --- | --- | --- |\n| x   | y   |     |\n');
});

test('a row wider than the header leaves the table untouched', () => {
  const state = tableState('|CURSOR|| a | b |\n|---|---|\n| 1 | 2 | 3 |\n');
  assert.equal(parseTableAt(state), null);
  // An unescaped pipe in inline code splits the cell, as it does on GitHub.
  assert.equal(parseTableAt(tableState('|CURSOR|| a | b |\n|---|---|\n| `x|y` | 2 |\n')), null);
  assert.equal(tableCommand(state, 'format'), null);
  assert.equal(tableStep(state, 1), null);
});

test('alignment markers set the delimiter row and pad cells', () => {
  const state = tableState('|CURSOR|| a | b | c |\n|:--|:-:|--:|\n| 1 | 2 | 3 |\n');
  const next = applyTable(state, tableCommand(state, 'format'));
  assert.equal(next.doc.toString(), '| a   |  b  |   c |\n| :-- | :-: | --: |\n| 1   |  2  |   3 |\n');
  const right = applyTable(next, tableCommand(next, 'align_right'));
  assert.match(right.doc.toString(), /\| --: \| :-: \| --: \|/);
  const none = applyTable(right, tableCommand(right, 'align_none'));
  assert.match(none.doc.toString(), /\| --- \| :-: \| --: \|/);
  const center = applyTable(none, tableCommand(none, 'align_center'));
  assert.match(center.doc.toString(), /\| :-: \| :-: \| --: \|/);
  const left = applyTable(center, tableCommand(center, 'align_left'));
  assert.match(left.doc.toString(), /\| :-- \|/);
});

test('row commands insert, delete, and reorder body rows', () => {
  const base = '| a | b |\n| --- | --- |\n| 1 | 2 |\n| |CURSOR|3 | 4 |\n| 5 | 6 |\n';
  const run = (id: TableCommandId) => {
    const state = tableState(base);
    return shown(applyTable(state, tableCommand(state, id)));
  };
  assert.equal(
    run('row_above'),
    '| a   | b   |\n| --- | --- |\n| 1   | 2   |\n| |CURSOR|    |     |\n| 3   | 4   |\n| 5   | 6   |\n'
  );
  assert.equal(
    run('row_below'),
    '| a   | b   |\n| --- | --- |\n| 1   | 2   |\n| 3   | 4   |\n| |CURSOR|    |     |\n| 5   | 6   |\n'
  );
  assert.equal(run('row_delete'), '| a   | b   |\n| --- | --- |\n| 1   | 2   |\n| |CURSOR|5   | 6   |\n');
  assert.equal(
    run('row_up'),
    '| a   | b   |\n| --- | --- |\n| |CURSOR|3   | 4   |\n| 1   | 2   |\n| 5   | 6   |\n'
  );
  assert.equal(
    run('row_down'),
    '| a   | b   |\n| --- | --- |\n| 1   | 2   |\n| 5   | 6   |\n| |CURSOR|3   | 4   |\n'
  );
});

test('row commands refuse the header and the ends of the table', () => {
  const header = tableState('| |CURSOR|a | b |\n| - | - |\n| 1 | 2 |\n');
  for (const id of ['row_above', 'row_delete', 'row_up', 'row_down'] as const) {
    assert.equal(tableCommand(header, id), null, id);
  }
  const first = tableState('| a | b |\n| - | - |\n| |CURSOR|1 | 2 |\n');
  assert.equal(tableCommand(first, 'row_up'), null);
  assert.equal(tableCommand(first, 'row_down'), null);
});

test('deleting the last body row leaves the cursor in the header', () => {
  const state = tableState('| a | b |\n| - | - |\n| |CURSOR|1 | 2 |\n');
  const next = applyTable(state, tableCommand(state, 'row_delete'));
  assert.equal(shown(next), '| |CURSOR|a   | b   |\n| --- | --- |\n');
});

test('column commands insert, delete, and reorder columns', () => {
  const base = '| a | b | c |\n| - | - | - |\n| 1 | |CURSOR|2 | 3 |\n';
  const run = (id: TableCommandId) => {
    const state = tableState(base);
    return shown(applyTable(state, tableCommand(state, id)));
  };
  assert.equal(run('col_left'), '| a   |     | b   | c   |\n| --- | --- | --- | --- |\n| 1   | |CURSOR|    | 2   | 3   |\n');
  assert.equal(run('col_right'), '| a   | b   |     | c   |\n| --- | --- | --- | --- |\n| 1   | 2   | |CURSOR|    | 3   |\n');
  assert.equal(run('col_delete'), '| a   | c   |\n| --- | --- |\n| 1   | |CURSOR|3   |\n');
  assert.equal(run('col_move_left'), '| b   | a   | c   |\n| --- | --- | --- |\n| |CURSOR|2   | 1   | 3   |\n');
  assert.equal(run('col_move_right'), '| a   | c   | b   |\n| --- | --- | --- |\n| 1   | 3   | |CURSOR|2   |\n');
  const edge = tableState('| |CURSOR|a | b |\n| - | - |\n');
  assert.equal(tableCommand(edge, 'col_move_left'), null);
  const only = tableState('| |CURSOR|a |\n| - |\n');
  assert.equal(tableCommand(only, 'col_delete'), null);
});

test('moving a column keeps its alignment', () => {
  const state = tableState('| |CURSOR|a | b |\n| :-- | --: |\n');
  const next = applyTable(state, tableCommand(state, 'col_move_right'));
  assert.equal(next.doc.toString(), '|   b | a   |\n| --: | :-- |\n');
});

test('each operation is one transaction that changes only the lines that differ', () => {
  const state = tableState('intro\n\n| a   | b   |\n| --- | --- |\n| 1   | |CURSOR|2   |\n\noutro\n');
  const tr = state.update(tableCommand(state, 'row_below')!);
  assert.equal(
    tr.newDoc.toString(),
    'intro\n\n| a   | b   |\n| --- | --- |\n| 1   | 2   |\n|     |     |\n\noutro\n'
  );
  // Formatting an already-formatted table changes nothing.
  assert.equal(state.update(tableCommand(state, 'format')!).changes.empty, true);
});

test('tables inside a blockquote keep their marker', () => {
  const state = tableState('> |CURSOR|| a | b |\n> |-|-|\n> | 1 | 2 |\n');
  const next = applyTable(state, tableCommand(state, 'format'));
  assert.equal(next.doc.toString(), '> | a   | b   |\n> | --- | --- |\n> | 1   | 2   |\n');
});

test('formatting keeps the cursor at the same offset inside its cell', () => {
  const state = tableState('| name | q |\n|-|-|\n| ab|CURSOR|cd | 1 |\n');
  const next = applyTable(state, tableCommand(state, 'format'));
  assert.equal(shown(next), '| name | q   |\n| ---- | --- |\n| ab|CURSOR|cd | 1   |\n');
});

test('East Asian wide characters count as two columns', () => {
  assert.equal(displayWidth('abc'), 3);
  assert.equal(displayWidth('日本'), 4);
  const state = tableState('|CURSOR|| 名前 | n |\n|-|-|\n| ab | 1 |\n');
  const next = applyTable(state, tableCommand(state, 'format'));
  assert.equal(next.doc.toString(), '| 名前 | n   |\n| ---- | --- |\n| ab   | 1   |\n');
});


test('matching title detection only compacts an opening H1 outside frontmatter and code', () => {
  for (const content of ['# Audit\n', '\n# Audit ###\nText', '---\ntags: [work]\n---\n\n# Audit\n']) {
    assert.equal(hasMatchingTitleHeading(content, 'Audit'), true, content);
  }
  for (const content of ['# Different', '## Audit', 'Paragraph\n\n# Audit', '    # Audit', '```md\n# Audit\n```', '# Audit#', '#Audit']) {
    assert.equal(hasMatchingTitleHeading(content, 'Audit'), false, content);
  }
});
