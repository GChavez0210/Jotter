import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build, transform } from 'esbuild';
import { compile, compileModule } from 'svelte/compiler';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { createRequire } from 'node:module';

/** Edge is the WebView2 engine these checks ship on; other platforms use bundled Chromium. */
function launchBrowser() {
  return chromium.launch({ headless: true, channel: process.platform === 'win32' ? 'msedge' : undefined });
}

/** Bundles a harness component with the backend mocked, as the review tests run it. */
async function bundleHarness(fixture) {
  return build({
    stdin: {
      contents: `import { mount } from 'svelte'; import Harness from './tests/fixtures/${fixture}.svelte'; mount(Harness, {target: document.body});`,
      resolveDir: resolve('.'),
    },
    bundle: true, write: false, platform: 'browser', conditions: ['browser'], format: 'iife',
    // Styles ride along in the compiled components; library CSS and its fonts are not under test.
    loader: { '.css': 'empty', '.woff': 'empty', '.woff2': 'empty', '.ttf': 'empty', '.png': 'dataurl' },
    plugins: [{ name: 'review-ui', setup(b) {
      b.onResolve({ filter: /\/ipc$/ }, () => ({ path: resolve('tests/ipc.mock.ts') }));
      b.onResolve({ filter: /clipboard\.svelte$/ }, () => ({ path: 'clipboard', namespace: 'review' }));
      b.onResolve({ filter: /^@tauri-apps\/api\/window$/ }, () => ({ path: resolve('tests/window.mock.ts') }));
      b.onLoad({ filter: /.*/, namespace: 'review' }, () => ({ contents: 'export const clipboardStore = {setStatus() {}};' }));
      b.onLoad({ filter: /\.svelte$/ }, async ({path}) => ({
        contents: compile(await readFile(path, 'utf8'), {filename: path, generate: 'client', css: 'injected'}).js.code,
        resolveDir: dirname(path), loader: 'js',
      }));
      b.onLoad({ filter: /\.svelte\.ts$/ }, async ({path}) => ({
        contents: compileModule((await transform(await readFile(path, 'utf8'), {loader:'ts'})).code, {filename:path, generate:'client'}).js.code,
        resolveDir: dirname(path), loader: 'js',
      }));
    }}],
  });
}

/** Opens a page with the bundle on an origin, so the browser-preview storage fallback works. */
async function openHarness(browser, bundle) {
  const page = await browser.newPage();
  // The real page has a title and a language; the harness serves the same shell.
  await page.route('https://review.test/', route => route.fulfill({contentType:'text/html', body:'<!doctype html><html lang="en"><head><title>Jotter</title></head><body></body></html>'}));
  await page.goto('https://review.test/');
  // Component styles are compiled in, but the tokens and base rules come from real stylesheets.
  for (const sheet of ['src/styles/design-tokens.css', 'src/styles/picker.css', 'src/app.css']) {
    const css = await readFile(resolve(sheet), 'utf8');
    await page.addStyleTag({content: css.replace(/^@import[^;]+;$/gm, '')});
  }
  await page.addScriptTag({content: bundle.outputFiles[0].text});
  await page.addStyleTag({content: '*,*::before,*::after { transition:none !important; animation:none !important; }'});
  return page;
}


/** Runs axe over the page and returns its violations, worst first. */
async function auditPage(page, context) {
  const require = createRequire(import.meta.url);
  const axeSource = await readFile(require.resolve('axe-core'), 'utf8');
  await page.evaluate(axeSource);
  const result = await page.evaluate(async () => {
    // While a dialog is open the page behind it is inert and dimmed by the scrim, so the
    // scan follows the user and looks at the dialog only.
    const target = document.querySelector('[role="dialog"]') ?? document;
    // WCAG 2.2 AA, plus the best-practice rules for names and roles.
    const run = await window.axe.run(target, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
      resultTypes: ['violations'],
    });
    return run.violations.map((violation) => ({
      id: violation.id,
      impact: violation.impact,
      help: violation.help,
      nodes: violation.nodes.slice(0, 4).map((node) => node.html.slice(0, 160)),
      // The checks' own summary says what failed, such as the contrast ratio it measured.
      why: violation.nodes.slice(0, 4).map((node) => node.failureSummary?.replace(/\s+/g, ' ').slice(0, 200)),
    }));
  });
  return result.map((violation) => ({ ...violation, context }));
}

async function configureAsk(page) {
  await page.evaluate(async () => {
    const {aiStore, aiControl, accessControl} = window.__review;
    accessControl.overview = {
      ...accessControl.overview,
      notes: accessControl.overview.notes.map(note => ({...note, shared: !note.blocked})),
    };
    const endpoint = {baseUrl: 'http://localhost:11434', model: 'chat-model'};
    const status = {
      config: {
        enabled: true, provider: 'ollama', openaiCompatible: {...endpoint}, anthropic: {...endpoint}, ollama: {...endpoint},
        styleInstructions: '', askVaultEnabled: true, embeddingProvider: 'ollama', embeddingModel: 'embed-model',
      },
      keys: [], credentialStore: 'Test credentials', defaultStyleInstructions: '',
    };
    aiControl.getStatus = async () => status;
    aiControl.saveConfig = async config => ({...status, config});
    await aiStore.reload();
  });
}

test('audit: capture preserves typing in the active editor and reaches the second pane', async () => {
  const bundle = await bundleHarness('AppHarness');
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, bundle);
    await page.evaluate(() => {
      const { settingsStore } = window.__review;
      settingsStore.splitVisible = true;
      settingsStore.splitMode = 'note';
      settingsStore.splitNotePath = 'Journal.md';
    });
    const panes = page.locator('.cm-content');
    await expect(panes).toHaveCount(2);
    await panes.first().click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('unsaved typing');
    await page.evaluate(() => window.__review.vaultStore.captureEntry('Work/Audit.md', 'primary capture'));
    await expect(panes.first()).toContainText('unsaved typing');
    await expect(panes.first()).toContainText('primary capture');
    await page.evaluate(() => window.__review.vaultStore.captureEntry('Journal.md', 'secondary capture'));
    await expect(panes.nth(1)).toContainText('secondary capture');
    assert.equal(await page.evaluate(() => window.__review.tabsStore.activeTabPath), 'Work/Audit.md');
    await page.evaluate(() => window.__review.tabsStore.flushAllAutosaves());
  } finally {
    await browser.close();
  }
});

test('audit: capture into a mounted CRLF note must update the editor, not only its tab', async () => {
  const bundle = await bundleHarness('AppHarness');
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, bundle);
    await page.locator('.cm-editor').first().waitFor();
    await page.evaluate(() => {
      const { tabsStore } = window.__review;
      const text = '# CRLF\r\n\r\nbody\r\n';
      tabsStore.openTabs = [...tabsStore.openTabs, {
        relPath: 'CRLF.md', title: 'CRLF', content: text, savedContent: text,
        dirty: false, externalChangePending: false,
      }];
      tabsStore.activeTabPath = 'CRLF.md';
    });
    await expect(page.locator('.cm-content').first()).toContainText('body');
    await page.evaluate(() => window.__review.vaultStore.captureEntry('CRLF.md', 'captured entry'));
    await expect(page.locator('.cm-content').first()).toContainText('captured entry');
    await page.locator('.cm-content').first().click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('later typing');
    await expect(page.locator('.cm-content').first()).toContainText('captured entry');
    await page.keyboard.press('Control+z');
    await expect(page.locator('.cm-content').first()).not.toContainText('later typing');
    await expect(page.locator('.cm-content').first()).toContainText('captured entry');
    await page.keyboard.press('Control+z');
    await expect(page.locator('.cm-content').first()).not.toContainText('captured entry');
  } finally {
    await browser.close();
  }
});

test('file-association startup reports every interrupted operation until dismissed', async () => {
  const bundle = await bundleHarness('StartupRecoveryHarness');
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, bundle);
    const banner = page.locator('.external-reload-banner[role="status"]');
    await expect(page.locator('.cm-content').first()).toContainText('Stray');
    await expect(banner.locator('li')).toHaveCount(2);
    await expect(banner).toContainText('3');
    await expect(banner).toContainText('Interrupted vault');
    assert.equal(await page.evaluate(() => localStorage.getItem('jotter.pendingOps')), null);
    await banner.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(banner).toHaveCount(0);
  } finally {
    await browser.close();
  }
});

test('Ask cleans deleted-only indexes, prevents duplicate submits, and discards closed-panel replies', async () => {
  const bundle = await bundleHarness('AppHarness');
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, bundle);
    await configureAsk(page);
    await page.evaluate(() => {
      const {askControl, askStore} = window.__review;
      askControl.status = async () => ({notesToEmbed: 0, notesToRemove: 1, notesTotal: 1});
      askControl.index = async () => {
        askControl.status = async () => ({notesToEmbed: 0, notesToRemove: 0, notesTotal: 1});
        return {embeddedNotes: 0, removedNotes: 1, passages: 0};
      };
      window.__askCalls = 0;
      askControl.ask = async () => {
        window.__askCalls++;
        return new Promise(resolve => {window.__finishAsk = resolve;});
      };
      askStore.open();
    });
    await page.getByRole('button', {name: 'Remove deleted notes', exact: true}).click();
    await expect(page.getByText('Removed index entries: 1.', {exact: true})).toBeVisible();
    const question = page.locator('#ask-question');
    await question.fill('Question');
    await question.press('End');
    await question.press('Shift+Enter');
    await expect(question).toHaveValue('Question\n');
    assert.equal(await page.evaluate(() => window.__askCalls), 0);
    await question.press('Enter');
    await expect(page.getByRole('button', {name: 'Ask', exact: true})).toBeDisabled();
    await question.press('Enter');
    assert.equal(await page.evaluate(() => window.__askCalls), 1);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.evaluate(() => window.__review.askStore.open());
    await expect(page.locator('#ask-question')).toHaveValue('');
    await page.evaluate(() => window.__finishAsk({answer: 'Old reply', sources: []}));
    await expect(page.locator('.answer')).toHaveCount(0);
    await page.evaluate(() => {window.__review.askControl.ask = async () => {throw Error('Provider unavailable');};});
    await page.locator('#ask-question').fill('Retry');
    await page.getByRole('button', {name: 'Ask', exact: true}).click();
    await expect(page.getByRole('alert')).toHaveText(/Provider unavailable/);
    await expect(page.getByRole('button', {name: 'Ask', exact: true})).toBeEnabled();
  } finally { await browser.close(); }
});

test('Settings keeps unsaved drafts when Ask replaces the dialog', async () => {
  const bundle = await bundleHarness('AppHarness');
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, bundle);
    await configureAsk(page);
    await page.evaluate(async () => {
      const {aiStore, aiControl} = window.__review;
      await aiStore.updateConfig(c => {c.provider = 'openai-compatible';});
      aiControl.getStatus = async () => aiStore.status;
    });
    await page.keyboard.press('Control+,');
    await page.getByRole('button', {name: 'AI', exact: true}).click();
    await page.locator('input[type="password"]').fill('synthetic-unsaved-key');
    await page.locator('#ai-style').fill('Synthetic unsaved writing style');
    await page.keyboard.press('Control+j');
    await expect(page.locator('#ask-question')).toBeVisible();
    await page.keyboard.press('Control+,');
    await page.getByRole('button', {name: 'AI', exact: true}).click();
    await expect(page.locator('input[type="password"]')).toHaveValue('synthetic-unsaved-key');
    await expect(page.locator('#ai-style')).toHaveValue('Synthetic unsaved writing style');
  } finally { await browser.close(); }
});

test('Ask suppresses downloads during a vault transition and preserves active dialogs', async () => {
  const bundle = await bundleHarness('AppHarness');
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, bundle);
    await configureAsk(page);
    const prevented = await page.evaluate(() => {
      const {tabsStore} = window.__review;
      tabsStore.vaultTransition = true;
      const event = new KeyboardEvent('keydown', {key: 'j', ctrlKey: true, bubbles: true, cancelable: true});
      window.dispatchEvent(event);
      tabsStore.vaultTransition = false;
      return event.defaultPrevented;
    });
    assert.equal(prevented, true);
    await page.evaluate(() => {
      window.__review.updateStore.info = {version: '0.9.0', currentVersion: '0.8.0', notes: '', date: '2026-11-26', canInstall: true};
      window.__review.updateStore.dialogOpen = true;
      window.__review.askStore.open();
    });
    await expect(page.getByRole('dialog')).toHaveCount(1);
    await expect(page.getByRole('dialog', {name: 'Ask your vault', exact: true})).toHaveCount(0);
  } finally { await browser.close(); }
});

test('Ask clears visible and pending answers when access changes', async () => {
  const bundle = await bundleHarness('AppHarness');
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, bundle);
    await configureAsk(page);
    await page.evaluate(() => window.__review.askStore.open());
    const picker = page.locator('summary', {hasText: 'Notes AI can read'});
    if (await picker.count()) await picker.click();
    await page.locator('#ask-question').fill('Question');
    await page.getByRole('button', {name: 'Ask', exact: true}).click();
    await expect(page.locator('.answer')).toBeVisible();
    await page.getByRole('checkbox', {name: 'Whole vault', exact: true}).click();
    await expect(page.locator('.answer')).toHaveCount(0);
    await page.evaluate(() => {
      window.__review.askControl.ask = () => new Promise(resolve => { window.__finishAsk = resolve; });
    });
    await page.locator('#ask-question').fill('Pending question');
    await page.getByRole('button', {name: 'Ask', exact: true}).click();
    await page.getByRole('checkbox', {name: 'Whole vault', exact: true}).click();
    await page.evaluate(() => window.__finishAsk({answer: 'Revoked reply', sources: []}));
    await expect(page.locator('.answer')).toHaveCount(0);
    await expect(page.getByRole('button', {name: 'Ask', exact: true})).toBeDisabled();
  } finally { await browser.close(); }
});

test('Ask selects the notes AI can read from the keyboard', async () => {
  const bundle = await bundleHarness('AppHarness');
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, bundle);
    await configureAsk(page);
    await page.evaluate(() => {
      window.__review.accessControl.overview.notes.forEach(note => {note.shared = false;});
      window.__review.askControl.status = async () => ({notesToEmbed: 0, notesToRemove: 0, notesTotal: 0});
      window.__review.askStore.open();
    });
    await expect(page.getByText('No notes are selected.', {exact: false})).toBeVisible();
    await expect(page.getByRole('checkbox', {name: 'Diary.md ai: false'})).toBeDisabled();
    const toggle = page.getByRole('button', {name: 'Show or hide Work', exact: true});
    await toggle.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByRole('checkbox', {name: 'Work/', exact: true})).toHaveAccessibleDescription(/^0 of \d+$/);
    await page.getByRole('checkbox', {name: 'Plan.md', exact: true}).press('Space');
    await page.getByRole('checkbox', {name: 'Whole vault', exact: true}).press('Space');
    assert.deepEqual(await page.evaluate(() => window.__review.accessControl.sets), [['Work/Plan.md', true], ['', true]]);
    const violations = [];
    for (const theme of ['light', 'dark', 'high-contrast']) {
      await page.evaluate(t => document.documentElement.setAttribute('data-theme', t), theme);
      violations.push(...await auditPage(page, `${theme}: Ask note selection`));
    }
    assert.deepEqual(violations, [], JSON.stringify(violations, null, 2));
  } finally { await browser.close(); }
});

test('turning AI on offers the AI folder and waits for confirmation', async () => {
  const bundle = await bundleHarness('AppHarness');
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, bundle);
    await configureAsk(page);
    await page.evaluate(async () => {
      const {aiControl} = window.__review;
      const status = await aiControl.getStatus();
      aiControl.getStatus = async () => ({...status, config: {...status.config, enabled: false}});
    });
    await page.keyboard.press('Control+,');
    await page.getByRole('button', {name: 'AI', exact: true}).click();
    await page.getByRole('checkbox', {name: 'Use AI', exact: true}).click();
    const create = page.getByRole('button', {name: 'Create the folder', exact: true});
    await expect(create).toBeFocused();
    await expect(page.getByText('Notes already in it that assistants will be able to read and change: 2.', {exact: false})).toBeVisible();
    assert.equal(await page.evaluate(() => window.__review.folderControl.setUps), 0);
    const violations = [];
    for (const theme of ['light', 'dark', 'high-contrast']) {
      await page.evaluate(t => document.documentElement.setAttribute('data-theme', t), theme);
      violations.push(...await auditPage(page, `${theme}: AI folder confirmation`));
    }
    await create.press('Enter');
    const instructions = page.getByRole('checkbox', {name: 'Let assistants edit instructions', exact: true});
    await expect(instructions).not.toBeChecked();
    await instructions.press('Space');
    await expect(instructions).toBeChecked();
    assert.equal(await page.evaluate(() => window.__review.folderControl.status.editInstructions), true);
    for (const theme of ['light', 'dark', 'high-contrast']) {
      await page.evaluate(t => document.documentElement.setAttribute('data-theme', t), theme);
      violations.push(...await auditPage(page, `${theme}: AI folder ready`));
    }
    assert.deepEqual(violations, [], JSON.stringify(violations, null, 2));
  } finally { await browser.close(); }
});

test('Ask replaces Settings, keeps modal focus, and passes accessibility in its main states', async () => {
  const bundle = await bundleHarness('AppHarness');
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, bundle);
    await configureAsk(page);
    await page.keyboard.press('Control+,');
    await page.getByRole('button', {name: 'AI', exact: true}).click();
    const providers = page.getByRole('radiogroup', {name: 'Embedding provider', exact: true});
    await expect(providers.getByRole('radio')).toHaveCount(2);
    await expect(providers.getByRole('radio', {name: 'Anthropic', exact: true})).toHaveCount(0);
    await page.keyboard.press('Control+p');
    await page.getByPlaceholder('Type a command').fill('Ask Your Vault');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog')).toHaveCount(1);
    await expect(page.getByRole('dialog')).toHaveAttribute('aria-label', 'Ask your vault');
    await expect(page.locator('#ask-question')).toBeFocused();
    for (const shortcut of ['Control+,', 'Control+p', 'Control+o']) {
      await page.keyboard.press(shortcut);
      await expect(page.getByRole('dialog')).toHaveCount(1);
      await expect(page.getByRole('dialog', {name: 'Ask your vault', exact: true})).toHaveCount(0);
      await page.keyboard.press('Escape');
      await page.evaluate(() => window.__review.askStore.open());
      await expect(page.locator('#ask-question')).toBeFocused();
    }
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press('Tab');
      assert.equal(await page.getByRole('dialog').evaluate(el => el.contains(document.activeElement)), true);
    }
    const violations = [];
    for (const theme of ['light', 'dark', 'high-contrast']) {
      await page.evaluate(t => document.documentElement.setAttribute('data-theme', t), theme);
      violations.push(...await auditPage(page, `${theme}: Ask ready`));
    }
    await page.evaluate(() => {
      const source = {path: 'Work/Audit.md', heading: 'Audit', line: 3, text: 'One passage'};
      window.__review.askControl.ask = async () => ({
        answer: 'Two passages share one line [Work/Audit.md:3]. Another follows [Work/Plan.md:7].',
        sources: [
          {chunk: {...source, path: 'Work/Plan.md', line: 7}, score: 1}, {chunk: source, score: 0.9},
          {chunk: {...source, text: 'Another passage'}, score: 0.8},
        ],
      });
    });
    await page.locator('#ask-question').fill('Question');
    await page.getByRole('button', {name: 'Ask', exact: true}).click();
    await expect(page.locator('.answer')).toBeVisible();
    await expect(page.locator('.asked')).toHaveText('Question');
    await expect(page.locator('#ask-question')).toHaveValue('');
    await expect(page.locator('.answer')).toHaveText('Two passages share one line 1. Another follows 2.');
    await expect(page.locator('.source')).toHaveText(['1 · Work/Audit.md:3', '2 · Work/Plan.md:7']);
    await expect(page.getByRole('button', {name: 'Source 2: Work/Plan.md:7', exact: true})).toBeVisible();
    for (const box of await page.locator('.source, .cite').evaluateAll(els => els.map(el => {
      const {width, height} = el.getBoundingClientRect();
      return {width, height};
    }))) {
      assert.ok(box.width >= 24 && box.height >= 24, JSON.stringify(box));
    }
    for (const theme of ['light', 'dark', 'high-contrast']) {
      await page.evaluate(t => document.documentElement.setAttribute('data-theme', t), theme);
      violations.push(...await auditPage(page, `${theme}: Ask answer`));
    }
    // Narrow windows stack the answer above the note selection.
    await page.setViewportSize({width: 520, height: 700});
    violations.push(...await auditPage(page, 'narrow: Ask answer'));
    const [composer, notes] = await Promise.all(
      [page.locator('#ask-question'), page.getByRole('heading', {name: 'Notes AI can read'})].map(el => el.boundingBox()));
    assert.ok(composer.y < notes.y, JSON.stringify({composer, notes}));
    await page.setViewportSize({width: 1280, height: 720});
    await page.keyboard.press('Control+j');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.keyboard.press('Control+j');
    await expect(page.locator('#ask-question')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const askButton = page.getByRole('button', {name: 'Ask your vault', exact: true});
    const [askBox, newNoteBox] = await Promise.all([askButton.boundingBox(), page.locator('.new-note').boundingBox()]);
    assert.ok(askBox && newNoteBox && askBox.y + askBox.height <= newNoteBox.y);
    await askButton.click();
    await expect(page.locator('#ask-question')).toBeFocused();
    await page.getByRole('dialog').getByRole('button', {name: 'Close', exact: true}).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.evaluate(async () => {
      await window.__review.aiStore.updateConfig(c => {c.askVaultEnabled = false;});
      window.__review.askStore.open();
    });
    await expect(page.getByRole('button', {name: 'Open AI settings', exact: true})).toBeVisible();
    await expect(page.locator('#ask-question')).toHaveCount(0);
    for (const theme of ['light', 'dark', 'high-contrast']) {
      await page.evaluate(t => document.documentElement.setAttribute('data-theme', t), theme);
      violations.push(...await auditPage(page, `${theme}: Ask off`));
    }
    assert.deepEqual(violations, [], JSON.stringify(violations, null, 2));
  } finally { await browser.close(); }
});

test('backup settings fit after choosing a folder, including long paths and narrow windows', async () => {
  const bundle = await bundleHarness('AppHarness');
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, bundle);
    await page.evaluate(() => {
      window.__review.backupControl.pick = async () => 'C:\\Backups\\' + 'LongFolderName'.repeat(30);
    });
    await page.keyboard.press('Control+,');
    await page.getByRole('button', {name: 'Vault', exact: true}).click();
    const card = page.locator('.setting-card').filter({has: page.getByText('Vault backups', {exact: true})});
    await card.getByRole('button', {name: 'Choose folder', exact: true}).click();
    await expect(card.getByRole('button', {name: 'Back up now', exact: true})).toBeVisible();
    for (const width of [1160, 760]) {
      await page.setViewportSize({width, height: 900});
      const layout = await card.evaluate(el => {
        const info = el.querySelector('.setting-info').getBoundingClientRect();
        const fields = el.querySelector('.field-row').getBoundingClientRect();
        const buttons = el.querySelector('.button-row').getBoundingClientRect();
        const content = el.closest('.settings-content');
        return {
          infoWidth: info.width, cardWidth: el.clientWidth,
          fieldsBelowInfo: fields.top >= info.bottom,
          buttonsBelowFields: buttons.top >= fields.bottom,
          overflow: content.scrollWidth - content.clientWidth,
        };
      });
      assert.ok(layout.infoWidth >= layout.cardWidth - 1, JSON.stringify(layout));
      assert.ok(layout.fieldsBelowInfo && layout.buttonsBelowFields, JSON.stringify(layout));
      assert.ok(layout.overflow <= 1, JSON.stringify(layout));
    }
  } finally { await browser.close(); }
});

test('updates keep keyboard focus, close with Escape, and block other dialogs during installation', async () => {
  const bundle = await bundleHarness('AppHarness');
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, bundle);
    await expect(page.locator('.cm-content')).toHaveCount(1);
    const found = [];
    for (const theme of ['light', 'dark', 'high-contrast']) {
      await page.evaluate((value) => document.documentElement.setAttribute('data-theme', value), theme);
      await page.keyboard.press('Control+,');
      await page.getByRole('button', {name: 'About', exact: true}).click();
      found.push(...await auditPage(page, `${theme}: about`));
      await page.keyboard.press('Escape');
      await page.evaluate(() => {
        window.__review.updateStore.info = {
          version: '0.6.0', currentVersion: '0.5.1', notes: '### Added\n- Updates',
          date: '2026-11-01', canInstall: true,
        };
      });
      const updateButton = page.getByRole('button', {name: 'Update 0.6.0', exact: true});
      assert.ok((await updateButton.boundingBox()).height >= 24);
      found.push(...await auditPage(page, `${theme}: update status`));
      await updateButton.click();
      await expect(page.getByRole('button', {name: 'Later', exact: true})).toBeFocused();
      found.push(...await auditPage(page, `${theme}: update dialog`));
      for (let i = 0; i < 6; i++) {
        await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(() => document.querySelector('[role="dialog"]').contains(document.activeElement)), true);
      }
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
    }
    await page.getByRole('button', {name: 'Update 0.6.0', exact: true}).click();
    await page.evaluate(() => {
      window.__review.updateControl.install = () => new Promise((resolve) => { window.__finishUpdate = resolve; });
      void window.__review.updateStore.install(async () => true);
    });
    await expect(page.getByRole('button', {name: 'Install and restart', exact: true})).toBeDisabled();
    for (const shortcut of ['Escape', 'Control+,', 'Control+p', 'Control+o', 'F11']) {
      await page.keyboard.press(shortcut);
      await expect(page.getByRole('dialog')).toHaveCount(1);
      assert.equal(await page.evaluate(() => window.__review.updateStore.dialogOpen), true);
    }
    await page.evaluate(() => window.__finishUpdate());
    await expect(page.getByRole('button', {name: 'Install and restart', exact: true})).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    assert.deepEqual(found, [], JSON.stringify(found, null, 2));
  } finally { await browser.close(); }
});

test('find stays below dialogs and failed panels can close without discarding dirty notes', async () => {
  const bundle = await bundleHarness('ReviewHarness');
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, bundle);
    await expect(page.locator('.cm-search')).toBeVisible();
    await page.getByRole('button', {name:'Open dialog', exact:true}).click();
    const above = await page.getByRole('button', {name:'Dialog action', exact:true}).evaluate(button => {
      const box = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(box.x + box.width/2, box.y + box.height/2));
    });
    assert.equal(above, true, 'editor search must not intercept dialog input');
    const layers = await page.evaluate(() => ({ search: +getComputedStyle(document.querySelector('.cm-panels')).zIndex, dialog: +getComputedStyle(document.querySelector('.scrim')).zIndex }));
    assert.ok(layers.search < layers.dialog);
    await page.getByRole('button', {name:'Dialog action', exact:true}).click();
    await page.getByRole('button', {name:'Fail optional panel', exact:true}).click();
    await expect(page.getByRole('alert')).toContainText('This panel could not load');
    let navigated = false;
    page.on('framenavigated', () => { navigated = true; });
    await page.getByRole('button', {name:'Reload Jotter', exact:true}).click();
    await expect(page.getByRole('alert')).toContainText('could not save your changes');
    assert.equal(navigated, false);
    await page.getByRole('dialog', {name:'Panel failed'}).getByRole('button', {name:'Close', exact:true}).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
  } finally { await browser.close(); }
});

test('split view gives each pane its own text, cursor and scroll position', async () => {
  const bundle = await bundleHarness('SplitHarness');
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, bundle);
    const panes = page.locator('.cm-content');
    await expect(panes).toHaveCount(2);

    // Each pane shows its own note, titled by its own header.
    await expect(page.getByRole('heading', {name: 'Left', exact: true})).toBeVisible();
    await expect(page.getByRole('heading', {name: 'Right', exact: true})).toBeVisible();

    // Typing in the second pane edits that note only, and makes it the active pane.
    await panes.nth(1).click();
    await page.keyboard.press('Control+Home');
    await page.keyboard.type('typed ');
    await expect(page.locator('#state')).toHaveText(/^secondary\|Left line 1\|/);
    await expect(page.locator('#state')).toHaveText(/\|typed Right line 1$/);

    // Clicking back into the first pane hands it the commands again.
    await panes.nth(0).click();
    await expect(page.locator('#state')).toHaveText(/^primary\|/);

    // The panes scroll on their own.
    const scrollers = page.locator('[data-editor-scroll]');
    const before = await scrollers.evaluateAll((els) => els.map((el) => el.scrollTop));
    await scrollers.nth(0).evaluate((el) => { el.scrollTop = 200; });
    const after = await scrollers.evaluateAll((els) => els.map((el) => el.scrollTop));
    assert.equal(after[0], 200, 'the first pane should have scrolled where it was told');
    assert.notEqual(before[0], after[0], 'the first pane should have moved');
    assert.equal(after[1], before[1], 'the second pane must not follow the first');
  } finally { await browser.close(); }
});


test('the app has no accessibility violations in its main states', async () => {
  const bundle = await bundleHarness('AppHarness');
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, bundle);
    await expect(page.locator('.cm-content')).toHaveCount(1);
    const found = [];

    for (const theme of ['light', 'dark', 'high-contrast']) {
      await page.evaluate((value) => {
        window.__review.settingsStore.closeSplit();
        document.documentElement.setAttribute('data-theme', value);
      }, theme);
      found.push(...await auditPage(page, `${theme}: editor`));
    await page.keyboard.press('Control+p');
    await expect(page.getByPlaceholder('Type a command')).toBeVisible();
    found.push(...await auditPage(page, `${theme}: command palette`));
    await page.keyboard.press('Escape');

    await page.keyboard.press('Control+,');
    await expect(page.getByRole('dialog', {name: 'Settings'})).toBeVisible();
    for (const section of ['Editor', 'Appearance', 'Vault', 'AI', 'System']) {
      await page.getByRole('dialog', {name: 'Settings'}).getByRole('button', {name: section, exact: true}).click();
      found.push(...await auditPage(page, `${theme}: settings: ${section}`));
    }
    await page.keyboard.press('Escape');

    await page.getByRole('button', {name: 'Split view', exact: true}).click();
    await expect(page.getByRole('region', {name: 'Second pane'})).toBeVisible();
    found.push(...await auditPage(page, `${theme}: split view`));

    await page.locator('.note-actions summary').first().click();
    await page.getByRole('button', {name: 'Version history', exact: true}).first().click();
    await expect(page.getByRole('dialog', {name: /Version history/})).toBeVisible();
    found.push(...await auditPage(page, `${theme}: version history`));
    await page.keyboard.press('Escape');

    }

    // The list is the audit's own output; keep it for reading when it is not empty.
    await writeFile(resolve('src-tauri/target/a11y-violations.json'), JSON.stringify(found, null, 2));
    assert.deepEqual(found, [], `accessibility violations:\n${JSON.stringify(found, null, 2)}`);
  } finally { await browser.close(); }
});

test('the keyboard reaches every control and stays inside an open dialog', async () => {
  const bundle = await bundleHarness('AppHarness');
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, bundle);
    await expect(page.locator('.cm-content')).toHaveCount(1);

    // Tab stays inside a dialog, so focus never lands on the page the scrim covers.
    await page.keyboard.press('Control+p');
    await expect(page.getByPlaceholder('Type a command')).toBeFocused();
    const insideDialog = async () =>
      page.evaluate(() => Boolean(document.querySelector('[role="dialog"]')?.contains(document.activeElement)));
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press('Tab');
      assert.equal(await insideDialog(), true, `Tab ${i + 1} left the dialog`);
    }
    for (let i = 0; i < 4; i++) {
      await page.keyboard.press('Shift+Tab');
      assert.equal(await insideDialog(), true, `Shift+Tab ${i + 1} left the dialog`);
    }
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);

    // Settings is a panel dialog with its own navigation, and it holds focus the same way.
    await page.keyboard.press('Control+,');
    await expect(page.getByRole('dialog', {name: 'Settings'})).toBeVisible();
    assert.equal(await insideDialog(), true, 'the dialog did not take focus when it opened');
    for (let i = 0; i < 25; i++) {
      await page.keyboard.press('Tab');
      assert.equal(await insideDialog(), true, `Tab ${i + 1} left Settings`);
    }
    await page.keyboard.press('Escape');

    // Both window splitters move from the keyboard, which WCAG 2.2 asks of a drag target.
    const sidebarWidth = () => page.locator('.sidebar, aside').first().evaluate(el => el.getBoundingClientRect().width);
    const sidebarHandle = page.getByRole('separator', {name: 'Resize sidebar'});
    await sidebarHandle.focus();
    const beforeSidebar = await sidebarWidth();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await expect.poll(sidebarWidth).toBeGreaterThan(beforeSidebar);
    await page.keyboard.press('Home');
    await expect.poll(sidebarWidth).toBe(beforeSidebar);

    await page.getByRole('button', {name: 'Split view', exact: true}).click();
    const paneWidth = () => page.locator('.editor-column').first().evaluate(el => el.getBoundingClientRect().width);
    const sash = page.getByRole('separator', {name: 'Resize the panes'});
    await sash.focus();
    const beforePane = await paneWidth();
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await expect.poll(paneWidth).toBeLessThan(beforePane);
  } finally { await browser.close(); }
});


test('split commands, close, history, and keyboard targets follow the focused note', async () => {
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, await bundleHarness('AppHarness'));
    await expect(page.locator('.cm-content')).toHaveCount(1);
    await page.keyboard.press('Control+Shift+Backslash');
    await expect(page.locator('.cm-content')).toHaveCount(2);
    const right = page.getByRole('region', {name:'Second pane'});
    await right.locator('.cm-content').click();
    await page.keyboard.press('Control+p');
    await page.getByPlaceholder('Type a command').fill('Version History');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog')).toHaveAccessibleName('Version history of Journal');
    await page.keyboard.press('Escape');
    await right.locator('.cm-content').click();
    await page.keyboard.press('Control+w');
    await expect(page.getByRole('tab', {name:'Audit', exact:true})).toBeVisible();
    await expect(page.getByRole('tab', {name: /^Journal(?: Unsaved changes)?$/})).toHaveCount(0);
    // Delete closes the named tab even when it is not the selected note.
    await page.getByRole('tab', {name:'Audit', exact:true}).focus();
    await page.keyboard.press('Delete');
    await expect(page.getByRole('tab')).toHaveCount(0);
  } finally { await browser.close(); }
});

test('a failed flush preserves edits and never invokes restore; successful restore diff points forward', async () => {
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, await bundleHarness('AppHarness'));
    await expect(page.locator('.cm-content')).toHaveCount(1);
    await page.evaluate(() => {
      const {tabsStore, control} = window.__review;
      tabsStore.handleEditorDocChange('Work/Audit.md', '# Pending unsaved edit\n');
      control.save = async () => {throw Error('disk full');};
    });
    await page.locator('.note-actions summary').click();
    await page.getByRole('button', {name:'Version history',exact:true}).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.locator('.row.del')).toContainText('Pending unsaved edit');
    await expect(dialog.locator('.row.add')).toContainText('Earlier version');
    await dialog.getByRole('button',{name:'Restore this version'}).click();
    await expect(dialog.getByRole('alert')).toContainText('current edits could not be saved');
    assert.deepEqual(await page.evaluate(()=>window.__review.versionControl.restores), []);
    assert.equal(await page.evaluate(()=>window.__review.tabsStore.activeTab.content), '# Pending unsaved edit\n');
    assert.equal(await page.evaluate(()=>window.__review.tabsStore.activeTab.dirty), true);
    await page.evaluate(()=>{window.__review.control.save=async(path,content)=>({relPath:path,title:path,content});});
    await dialog.getByRole('button',{name:'Restore this version'}).click();
    await expect(page.locator('.cm-content')).toContainText('Earlier version');
    assert.deepEqual(await page.evaluate(()=>window.__review.versionControl.restores), ['Work/Audit.md']);
  } finally { await browser.close(); }
});

test('hidden and preview panes print the visible note, and stats follow focus without typing', async () => {
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, await bundleHarness('AppHarness'));
    await expect(page.locator('.cm-content')).toHaveCount(1);
    await page.evaluate(()=>{window.__review.settingsStore.setWindowWidth(1600);window.__review.settingsStore.sidebarCollapsed=true;window.print=()=>{};});
    await page.getByRole('button',{name:'Split view',exact:true}).click();
    const editors=page.locator('.cm-content');
    await editors.nth(1).focus();
    await expect(page.getByRole('navigation',{name:'Location'})).toContainText('Journal');
    const rightWords=await page.evaluate(()=>window.__review.tabsStore.docStats.words);
    await editors.nth(0).focus();
    await expect.poll(()=>page.evaluate(()=>window.__review.tabsStore.docStats.words)).not.toBe(rightWords);
    await editors.nth(1).focus();
    await page.evaluate(()=>window.__review.settingsStore.setWindowWidth(650));
    await page.keyboard.press('Control+Shift+p');
    await expect(page.locator('.jotter-print-view')).toContainText('Audit');
    await page.evaluate(()=>{window.__review.settingsStore.setWindowWidth(1600);window.__review.settingsStore.openSplitPreview();});
    await page.getByRole('button',{name:'Close the second pane'}).focus();
    await page.keyboard.press('Control+Shift+p');
    await expect(page.locator('.jotter-print-view')).toContainText('Audit');
    await expect(page.locator('.jotter-print-view')).not.toContainText('Scratchpad');
  } finally { await browser.close(); }
});

test('the right editor keeps local edits through sync changes and receives heading navigation', async () => {
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, await bundleHarness('AppHarness'));
    await expect(page.locator('.cm-content')).toHaveCount(1);
    await page.getByRole('button',{name:'Split view',exact:true}).click();
    await page.evaluate(async()=>{await window.__review.tabsStore.handleExternalPathsChanged(['Journal.md']);});
    await expect(page.locator('.external-reload-banner')).toHaveCount(0);
    await expect(page.getByRole('region',{name:'Second pane'}).locator('.cm-content')).toContainText('Journal');
    await page.evaluate(async()=>{
      const {tabsStore,control,settingsStore}=window.__review;
      settingsStore.setActivePane('secondary');
      control.read=async(path)=>({relPath:path,title:path,content:'# Top\n\nBody\n\n## Destination\nTarget'});
      await tabsStore.openNoteInTab('Target.md',{heading:'Destination'});
    });
    await expect.poll(()=>page.evaluate(()=>window.__review.tabsStore.docStats.cursorLine)).toBe(5);
  } finally { await browser.close(); }
});


test('search ignores cleared replies and Enter never opens stale or invisible results', async () => {
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, await bundleHarness('SearchHarness'));
    const input = page.getByRole('searchbox');
    await input.fill('first');
    await expect.poll(() => page.evaluate(() => window.__review.pending.length)).toBe(1);
    await page.evaluate(() => window.__review.pending[0].resolve([{path:'First.md',title:'First',snippet:'first',snippetHtml:'first',matches:[],lineNumber:1,matchCount:1}]));
    await expect(page.locator('.hit-card')).toHaveCount(1);
    await input.fill('second');
    await expect.poll(() => page.evaluate(() => window.__review.pending.length)).toBe(2);
    await input.press('Enter');
    assert.deepEqual(await page.evaluate(() => window.__review.opened), []);
    await input.fill('');
    await page.evaluate(() => window.__review.pending[1].resolve([{path:'Second.md',title:'Second',snippet:'second',snippetHtml:'second',matches:[],lineNumber:1,matchCount:1}]));
    await expect(page.locator('.hit-card')).toHaveCount(0);
    await input.press('Enter');
    assert.deepEqual(await page.evaluate(() => window.__review.opened), []);
    await input.fill('third');
    await expect.poll(() => page.evaluate(() => window.__review.pending.length)).toBe(3);
    await page.evaluate(() => window.__review.pending[2].resolve([{path:'Third.md',title:'Third',snippet:'third',snippetHtml:'third',matches:[],lineNumber:1,matchCount:1}]));
    await expect(page.locator('.hit-card')).toHaveCount(1);
    await input.press('Enter');
    assert.deepEqual(await page.evaluate(() => window.__review.opened), ['Third.md']);
  } finally { await browser.close(); }
});


test('search reports failure, retries, and ignores a stale rejection after clearing', async () => {
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, await bundleHarness('SearchHarness'));
    const input = page.getByRole('searchbox');
    await input.fill('budget');
    await expect.poll(() => page.evaluate(() => window.__review.pending.length)).toBe(1);
    await page.evaluate(() => window.__review.pending[0].reject(Error('Index unavailable')));
    await expect(page.getByRole('alert')).toHaveText('Could not search your notes. Try again.');
    await expect(page.locator('.search-summary')).not.toContainText('0 results');
    await page.getByRole('button', {name: 'Retry search', exact: true}).click();
    await expect.poll(() => page.evaluate(() => window.__review.pending.length)).toBe(2);
    await expect(page.getByRole('alert')).toHaveCount(0);
    await page.evaluate(() => window.__review.pending[1].resolve([]));
    await expect(page.locator('.empty-hint')).toContainText('budget');
    await input.fill('next');
    await expect.poll(() => page.evaluate(() => window.__review.pending.length)).toBe(3);
    await input.fill('');
    await page.evaluate(() => window.__review.pending[2].reject(Error('Late failure')));
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.getByRole('button', {name: 'Retry search'})).toHaveCount(0);
  } finally { await browser.close(); }
});

test('note tabs use one tab stop, arrow navigation, manual activation, and close focus recovery', async () => {
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, await bundleHarness('AppHarness'));
    const audit = page.getByRole('tab', {name: 'Audit', exact: true});
    const journal = page.getByRole('tab', {name: /^Journal(?: Unsaved changes)?$/});
    await audit.focus();
    await audit.press('ArrowRight');
    await expect(journal).toBeFocused();
    await expect(page.locator('[role="tab"][tabindex="0"]')).toHaveCount(1);
    assert.equal(await page.evaluate(() => window.__review.tabsStore.activeTabPath), 'Work/Audit.md');
    await journal.press('Home');
    await expect(audit).toBeFocused();
    await audit.press('End');
    await expect(journal).toBeFocused();
    await journal.press('Enter');
    assert.equal(await page.evaluate(() => window.__review.tabsStore.activeTabPath), 'Journal.md');
    await journal.focus();
    await journal.press('Delete');
    await expect(journal).toHaveCount(0);
    await expect(audit).toBeFocused();
  } finally { await browser.close(); }
});

test('copy mode stays visible and settings show matching selection and paste examples', async () => {
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, await bundleHarness('AppHarness'));
    const mode = page.getByRole('combobox', {name: 'Default copy mode', exact: true});
    await expect(mode).toBeVisible();
    await mode.selectOption('rich');
    assert.equal(await page.evaluate(() => window.__review.settingsStore.copyMode), 'rich');
    await page.keyboard.press('Control+,');
    await page.getByRole('button', {name: 'Copy', exact: true}).click();
    await expect(page.getByRole('radio', {name: /^Rich/})).toBeChecked();
    await expect(page.locator('.copy-mode-example')).toHaveCount(3);
    await expect(page.locator('.copy-mode-example .source')).toHaveText('**Idea**Next step');
    await page.keyboard.press('Escape');
    await page.evaluate(() => window.__review.i18n.setPreference('es'));
    await expect(page.getByRole('combobox', {name: 'Modo de copia predeterminado', exact: true})).toHaveValue('rich');
    await expect(page.getByRole('button', {name: 'Abrir nota…', exact: false})).toBeVisible();
    await expect(page.getByRole('button', {name: 'Buscar en contenido', exact: true})).toBeVisible();
  } finally { await browser.close(); }
});

test('matching note titles stay compact and note actions work without hover', async () => {
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, await bundleHarness('AppHarness'));
    const original = await page.evaluate(() => window.__review.tabsStore.activeTab.content);
    await expect(page.locator('.note-header .file-name')).toHaveText('Audit');
    await expect(page.locator('.note-header h1')).toHaveCount(0);
    const actions = page.locator('.note-actions summary');
    await actions.focus();
    await actions.press('Enter');
    const history = page.getByRole('button', {name: 'Version history', exact: true});
    await expect(history).toBeVisible();
    await history.focus();
    await history.press('Escape');
    await expect(actions).toBeFocused();
    await expect(history).not.toBeVisible();
    await actions.click();
    await page.getByRole('button', {name: 'Add property', exact: true}).click();
    await expect(page.locator('.properties input:focus')).toHaveCount(1);
    assert.equal(await page.evaluate(() => window.__review.tabsStore.activeTab.content), original);
  } finally { await browser.close(); }
});

test('Ask requires readable notes and examples fill the composer without submitting', async () => {
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, await bundleHarness('AppHarness'));
    await configureAsk(page);
    await page.evaluate(() => {
      window.__review.accessControl.overview.notes.forEach(note => {note.shared = false;});
      window.__askCalls = 0;
      window.__review.askControl.ask = async () => {window.__askCalls++; return {answer: 'Answer', sources: []};};
      window.__review.askStore.open();
    });
    await expect(page.getByRole('heading', {name: 'Select notes AI can read', exact: true})).toBeVisible();
    await page.locator('#ask-question').fill('Question');
    await expect(page.getByRole('button', {name: 'Ask', exact: true})).toBeDisabled();
    await page.locator('#ask-question').press('Enter');
    assert.equal(await page.evaluate(() => window.__askCalls), 0);
    await page.getByRole('checkbox', {name: 'Whole vault', exact: true}).click();
    const example = 'What decisions are recorded in these notes?';
    await page.getByRole('button', {name: example, exact: true}).click();
    await expect(page.locator('#ask-question')).toHaveValue(example);
    await expect(page.locator('#ask-question')).toBeFocused();
    assert.equal(await page.evaluate(() => window.__askCalls), 0);
    await page.getByRole('button', {name: 'Ask', exact: true}).click();
    await expect(page.locator('.answer')).toHaveText('Answer');
    assert.equal(await page.evaluate(() => window.__askCalls), 1);
    await page.getByRole('checkbox', {name: 'Whole vault', exact: true}).click();
    await expect(page.locator('.answer, .asked')).toHaveCount(0);
    await expect(page.getByRole('heading', {name: 'Select notes AI can read', exact: true})).toBeVisible();
  } finally { await browser.close(); }
});

test('welcome explains vaults and keeps creating and opening folders reachable in both languages', async () => {
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, await bundleHarness('AppHarness'));
    await page.evaluate(() => {
      window.__review.tabsStore.openTabs = [];
      window.__review.tabsStore.activeTabPath = null;
      window.__review.vaultStore.vaultSnapshot = null;
    });
    await page.setViewportSize({width: 480, height: 720});
    const violations = [];
    for (const locale of ['en', 'es']) {
      await page.evaluate(l => window.__review.i18n.setPreference(l), locale);
      await expect(page.locator('.vault-explanation')).toBeVisible();
      const create = page.getByRole('button', {name: locale === 'en' ? 'Create my notes' : 'Crear mis primeras notas', exact: true});
      const open = page.getByRole('button', {name: locale === 'en' ? 'Open existing folder' : 'Abrir carpeta existente', exact: true});
      await expect(create).toBeVisible();
      await expect(open).toBeVisible();
      const [createBox, openBox] = await Promise.all([create.boundingBox(), open.boundingBox()]);
      assert.ok(createBox.y < openBox.y);
      await create.click();
      await expect(page.getByRole('textbox', {name: locale === 'en' ? 'Parent folder' : 'Carpeta contenedora', exact: true})).toBeVisible();
      for (const input of await page.locator('.inline-form input').all()) {
        assert.ok((await input.boundingBox()).height >= 32);
      }
      violations.push(...await auditPage(page, `${locale}: create notes`));
      assert.equal(await page.locator('.onboarding-container').evaluate(el => el.scrollWidth <= el.clientWidth), true);
      await create.click();
    }
    assert.deepEqual(violations, [], JSON.stringify(violations, null, 2));
  } finally { await browser.close(); }
});

test('choosing a capture profile sends a selection without writing the secondary settings snapshot', async () => {
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, await bundleHarness('CaptureHarness'));
    const select = page.getByRole('combobox', { name: 'Profile' });
    await expect(select).toBeVisible();
    const saves = await page.evaluate(() => window.__review.settingsControl.saves.length);
    await select.selectOption('task');
    await expect.poll(() => page.evaluate(() => window.__review.captureControl.selected)).toEqual(['task']);
    await page.waitForTimeout(250);
    assert.equal(await page.evaluate(() => window.__review.settingsControl.saves.length), saves);
    await page.evaluate(() => {
      window.__review.settingsControl.stored = JSON.stringify({ 'jotter.themePref': 'light' });
      window.dispatchEvent(new Event('pagehide'));
    });
    assert.equal(await page.evaluate(() => JSON.parse(window.__review.settingsControl.stored)['jotter.themePref']), 'light');
  } finally { await browser.close(); }
});

test('remote image opt-out removes HTML and diagram sources before insertion', async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    const requests = [];
    await page.route('https://images.invalid/**', (route) => {
      requests.push(route.request().url());
      return route.fulfill({ status: 204 });
    });
    const bundle = await build({
      stdin: {
        contents: "export { blockRemoteImages } from './src/lib/remoteImages';",
        resolveDir: resolve('.'),
      },
      bundle: true, write: false, format: 'iife', globalName: 'imagePolicy',
    });
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const { renderAsync } = await import('pele/lazy');
    const { svg } = await renderAsync(
      'flowchart LR\n A@{ img: "https://images.invalid/diagram", label: "Diagram" }'
    );
    assert.match(svg, /<image href="https:\/\/images\.invalid\/diagram"/);
    await page.evaluate((svg) => {
      document.body.innerHTML = window.imagePolicy.blockRemoteImages(
        '<img src="https://images.invalid/image" alt="Photo">' +
        '<img src="//images.invalid/protocol-relative">' +
        '<img src="data:image/png;base64," srcset="https://images.invalid/srcset 1x">' + svg
      );
    }, svg);
    assert.equal(await page.locator('img[src^="data:"]').count(), 1);
    assert.equal(await page.locator('img[srcset], svg image').count(), 0);
    assert.equal(await page.locator('.jotter-remote-image-blocked').count(), 2);
    assert.deepEqual(requests, []);
    const exported = await page.evaluate(() => window.imagePolicy.blockRemoteImages(
      '<!DOCTYPE html><html><head><title>Export</title></head>' +
      '<body><img src="https://images.invalid/export"></body></html>'
    ));
    assert.match(exported, /^<!DOCTYPE html><html><head><title>Export<\/title><\/head><body>/);
    assert.doesNotMatch(exported, /https:\/\/images\.invalid/);
  } finally {
    await browser.close();
  }
});


test('Markdown import accepts picker files and editor drops without inserting text', async () => {
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, await bundleHarness('AppHarness'));
    const before = await page.evaluate(() => window.__review.tabsStore.openTabs.find(t => t.relPath === 'Work/Audit.md').content);
    await expect(page.getByRole('button', {name: 'Import .md files', exact: true})).toBeVisible();
    await page.locator('input[type=file][accept=".md"]').setInputFiles([
      { name: 'External.md', mimeType: 'text/markdown', buffer: Buffer.from('# External\r\n') },
      { name: 'Other.MD', mimeType: 'text/markdown', buffer: Buffer.from('Unicode: 日本語') },
    ]);
    await expect.poll(() => page.evaluate(() => window.__review.importControl.calls.length)).toBe(2);
    await page.evaluate(() => {
      const data = new DataTransfer();
      data.items.add(new File(['# Dropped'], 'Dropped.md', {type: 'text/markdown'}));
      data.items.add(new File(['ignored'], 'Other.txt', {type: 'text/plain'}));
      document.querySelector('.cm-content').dispatchEvent(new DragEvent('drop', {bubbles: true, cancelable: true, dataTransfer: data}));
    });
    const confirmation = page.getByRole('dialog', {name: 'Import dropped files?', exact: true});
    await expect(confirmation).toContainText('vault');
    assert.equal(await page.evaluate(() => window.__review.importControl.calls.length), 2);
    await confirmation.getByRole('button', {name:'Import', exact:true}).click();
    await expect.poll(() => page.evaluate(() => window.__review.importControl.calls.length)).toBe(3);
    assert.deepEqual(await page.evaluate(() => window.__review.importControl.calls), [
      {name: 'External.md', content: '# External\r\n', generation: 1},
      {name: 'Other.MD', content: 'Unicode: 日本語', generation: 1},
      {name: 'Dropped.md', content: '# Dropped', generation: 1},
    ]);
    assert.equal(await page.evaluate(() => window.__review.tabsStore.openTabs.find(t => t.relPath === 'Work/Audit.md').content), before);
    await page.evaluate(async () => {
      const {vaultStore, importControl} = window.__review;
      await vaultStore.importMarkdownFiles([new File([new Uint8Array([0xff])], 'Invalid.md')]);
      await vaultStore.importMarkdownFiles([{
        name: 'Switched.md',
        arrayBuffer: async () => {
          vaultStore.vaultGeneration++;
          return new TextEncoder().encode('previous vault').buffer;
        },
      }]);
      vaultStore.vaultSnapshot = null;
      await vaultStore.importMarkdownFiles([new File(['no vault'], 'NoVault.md')]);
    });
    assert.equal(await page.evaluate(() => window.__review.importControl.calls.length), 3);
  } finally { await browser.close(); }
});

test('disabled AI hides actions and blocks shortcuts while keeping the enable switch', async () => {
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, await bundleHarness('AppHarness'));
    await configureAsk(page);
    await expect(page.getByRole('button', {name: 'Ask your vault', exact: true})).toBeVisible();
    await page.evaluate(async () => {
      const {aiStore, askStore} = window.__review;
      askStore.open();
      await aiStore.updateConfig(c => {c.enabled = false;});
      const savedStatus = aiStore.status;
      window.__review.aiControl.getStatus = async () => savedStatus;
    });
    await expect(page.getByRole('dialog', {name: 'Ask your vault', exact: true})).toHaveCount(0);
    await expect(page.getByRole('button', {name: 'Ask your vault', exact: true})).toHaveCount(0);
    await page.keyboard.press('Control+j');
    assert.equal(await page.evaluate(() => window.__review.askStore.show), false);
    await page.evaluate(() => window.__review.aiStore.openPanel('rewrite'));
    assert.equal(await page.evaluate(() => window.__review.aiStore.showPanel), false);
    await page.keyboard.press('Control+Shift+p');
    await expect(page.getByRole('option').filter({hasText: /Ask your vault|Rewrite|Translate|Summarize|AI settings/})).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Control+,');
    await page.getByRole('button', {name: 'AI', exact: true}).click();
    await expect(page.getByRole('checkbox', {name: 'Use AI', exact: true})).toBeVisible();
    await expect(page.locator('#ai-style')).toHaveCount(0);
  } finally { await browser.close(); }
});


test('cancelling a dropped import writes nothing, including when the vault changes', async () => {
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, await bundleHarness('AppHarness'));
    const drop = async () => page.evaluate(() => {
      const data = new DataTransfer();
      data.items.add(new File(['# External'], 'External.md', {type:'text/markdown'}));
      window.dispatchEvent(new DragEvent('drop', {cancelable:true, dataTransfer:data}));
    });
    await drop();
    const dialog = page.getByRole('dialog', {name:'Import dropped files?',exact:true});
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', {name:'Cancel',exact:true}).click();
    assert.equal(await page.evaluate(() => window.__review.importControl.calls.length), 0);
    await drop();
    await page.evaluate(() => window.__review.vaultStore.vaultGeneration++);
    await expect(dialog).toHaveCount(0);
    assert.equal(await page.evaluate(() => window.__review.importControl.calls.length), 0);
  } finally { await browser.close(); }
});

test('stray Markdown opens without a vault, saves to its original file, and imports only after choosing a vault', async () => {
  const browser = await launchBrowser();
  try {
    const page = await openHarness(browser, await bundleHarness('AppHarness'));
    await page.evaluate(() => {
      window.__review.standaloneControl.picked = [{path:'/outside/Stray.md', name:'Stray.md', content:'# Stray\n', vaultRoot:null, relPath:null}];
    });
    await expect(page.getByRole('button', {name:'Open .md file',exact:true})).toBeVisible();
    await page.keyboard.press('Control+Shift+o');
    await expect.poll(() => page.evaluate(() => window.__review.vaultStore.vaultSnapshot)).toBe(null);
    await expect(page.locator('.cm-content')).toContainText('Stray');
    assert.equal(await page.evaluate(() => window.__review.importControl.calls.length), 0);
    await page.evaluate(async () => {
      const {tabsStore} = window.__review;
      tabsStore.handleEditorDocChange('/outside/Stray.md', '# Edited stray\n');
      await tabsStore.flushAllAutosaves();
    });
    assert.deepEqual(await page.evaluate(() => window.__review.standaloneControl.saves), [{path:'/outside/Stray.md', content:'# Edited stray\n', expected:'# Stray\n'}]);
    await page.evaluate(() => {
      window.__review.vaultStore.recentVaults = [{path:'/destination',name:'Destination',lastOpenedMs:0}];
    });
    await page.getByRole('button', {name:'Import to vault',exact:true}).click();
    const chooser = page.getByRole('dialog', {name:'Import to vault',exact:true});
    await expect(chooser).toContainText('Stray.md');
    assert.equal(await page.evaluate(() => window.__review.importControl.calls.length), 0);
    await chooser.getByRole('button', {name:'Destination (/destination)',exact:true}).click();
    await expect.poll(() => page.evaluate(() => window.__review.importControl.calls.length)).toBe(1);
    assert.equal(await page.evaluate(() => window.__review.importControl.calls[0].content), '# Edited stray\n');
  } finally { await browser.close(); }
});
