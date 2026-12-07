<script lang="ts">
  import { settingsStore } from './stores/settings.svelte';
  import { tabsStore } from './stores/tabs.svelte';
  import type { OpenTab } from './stores/tabs.svelte';
  import { vaultStore } from './stores/vault.svelte';
  import Icon from './ui/Icon.svelte';
  import { tagColor } from './tagColor';
  import PropertiesPanel from './PropertiesPanel.svelte';
  import type { TextChange } from './frontmatter';
  import { hasMatchingTitleHeading } from './outline';
  import { i18n, m } from './i18n.svelte';

  interface Props {
    /** The pane's own note, or `null` for the scratchpad. */
    tab: OpenTab | null;
    /** Applies a frontmatter edit through the editor, so it joins the undo history. */
    onEdit?: (change: TextChange) => void;
  }

  let { tab, onEdit }: Props = $props();
  let addingProperty = $state(false);
  let actions: HTMLDetailsElement | undefined = $state();

  // Same rule as the indexer (links.rs): '#' at line start or after whitespace,
  // then letters, digits, '_', '-' or '/', with at least one non-digit.
  const INLINE_TAG_RE = /(?<=^|\s)#([\p{L}\p{N}_/-]+)/gu;

  let title = $derived(tab ? tab.title.replace(/\.md$/i, '') : m.scratchpad_title());
  let folder = $derived(
    tab ? tab.relPath.replace(/\\/g, '/').split('/').slice(0, -1).join(' / ') : ''
  );

  let modifiedMs = $derived(
    tab
      ? vaultStore.allFiles.find((f) => f.relPath.toLowerCase() === tab.relPath.toLowerCase())
          ?.modifiedMs
      : undefined
  );

  let edited = $derived.by(() => {
    if (!modifiedMs) return '';
    const date = new Date(modifiedMs);
    const today = new Date();
    const yesterday = new Date(today);
    yesterday.setDate(today.getDate() - 1);
    if (date.toDateString() === today.toDateString()) {
      return m.note_edited_at({ time: date.toLocaleTimeString(i18n.locale, { hour: '2-digit', minute: '2-digit' }) });
    }
    if (date.toDateString() === yesterday.toDateString()) return m.note_edited_yesterday();
    return m.home_edited_on({ date: date.toLocaleDateString(i18n.locale, { month: 'short', day: 'numeric' }) });
  });

  let content = $derived(tab?.content ?? tabsStore.scratchpadContent);
  let compactTitle = $derived(hasMatchingTitleHeading(content, title));

  $effect(() => {
    void tab?.relPath;
    addingProperty = false;
    if (actions) actions.open = false;
  });

  function closeActions(restoreFocus = false) {
    if (!actions) return;
    actions.open = false;
    if (restoreFocus) actions.querySelector('summary')?.focus();
  }

  function handleActionKey(event: KeyboardEvent) {
    if (event.key === 'Escape' && actions?.open) {
      event.preventDefault();
      event.stopPropagation();
      closeActions(true);
    }
  }

  let tagText = $state('');
  $effect(() => {
    const text = tab?.content ?? tabsStore.scratchpadContent;
    const timer = setTimeout(() => { tagText = text; }, 150);
    return () => clearTimeout(timer);
  });
  let tags = $derived.by(() => {
    const text = tagText;
    const found = new Set<string>();
    let inFence = false;
    for (const line of text.split('\n')) {
      if (/^\s*(```|~~~)/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const withoutCode = line.replace(/`[^`]*`/g, '');
      for (const match of withoutCode.matchAll(INLINE_TAG_RE)) {
        if (!/^\d+$/.test(match[1])) found.add(match[1].toLowerCase());
      }
    }
    return [...found];
  });

  function showTag(tag: string) {
    settingsStore.selectedTag = tag;
    // Picking the view reveals the sidebar, widening a narrow window if it has to.
    settingsStore.setLeftSidebarView('tags');
  }
</script>

<svelte:window onpointerdown={(event) => {
  if (event.target instanceof Node && !actions?.contains(event.target)) closeActions();
}} />

<div class="heading">
  {#if compactTitle}
    <div class="file-name"><Icon name="file-text" size={14} />{title}</div>
  {:else}
    <h1 class="title">{title}</h1>
  {/if}
  {#if (tab && !tab.standalonePath && settingsStore.versionHistory) || onEdit}
    <details class="note-actions" bind:this={actions}>
      <summary onkeydown={handleActionKey}><Icon name="dots-three" size={16} />{m.note_actions()}</summary>
      <div class="action-list">
        {#if tab && !tab.standalonePath && settingsStore.versionHistory}
          <button type="button" onkeydown={handleActionKey} onclick={() => {
            closeActions();
            settingsStore.openVersionHistory(tab.relPath);
          }}><Icon name="clock-counter-clockwise" size={14} />{m.version_open()}</button>
        {/if}
        {#if onEdit}
          <button type="button" onkeydown={handleActionKey} disabled={addingProperty} onclick={() => {
            closeActions();
            addingProperty = true;
          }}><Icon name="plus" size={14} />{m.prop_add_property()}</button>
        {/if}
      </div>
    </details>
  {/if}
</div>
<div class="meta">
  {#if tab?.standalonePath}<span class="meta-item">{m.standalone_file()}</span>{/if}
  {#if folder}
    <span class="meta-item"><Icon name="folder-simple" size={13} />{folder}</span>
  {/if}
  {#if edited}
    <span class="meta-item">{edited}</span>
  {/if}
  {#each tags as tag (tag)}
    <button type="button" class="chip" title={m.note_show_tagged({ tag })} onclick={() => showTag(tag)}>
      <span class="dot" style:background={tagColor(tag)}></span>{tag}
    </button>
  {/each}
</div>
{#if onEdit}
  <PropertiesPanel {content} {onEdit} bind:adding={addingProperty} />
{/if}

<style>
  .title {
    margin: 0;
    font: 600 var(--fs-32) / 1.2 var(--font-display);
    letter-spacing: -0.01em;
    text-wrap: balance;
    min-width: 0;
    overflow-wrap: anywhere;
    color: var(--text-primary);
  }

  .meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 14px;
    color: var(--text-muted);
    font-size: var(--fs-12);
  }

  .meta-item {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }

  .chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 22px;
    padding: 0 var(--space-2);
    border: 1px solid var(--line-subtle);
    border-radius: 11px;
    background: var(--surface-app);
    color: var(--text-secondary);
    font: inherit;
    cursor: pointer;
  }

  .chip:hover {
    border-color: var(--line-control);
    color: var(--text-primary);
  }

  .heading {
    display: flex;
    align-items: start;
    justify-content: space-between;
    gap: var(--space-3);
    margin-bottom: var(--space-3);
  }

  .file-name {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    padding-top: 6px;
    overflow-wrap: anywhere;
    color: var(--text-muted);
    font-size: var(--fs-13);
  }

  .note-actions {
    position: relative;
    flex: none;
    font: var(--fs-12) var(--font-ui);
  }

  summary,
  .action-list button {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    min-height: 28px;
    padding: var(--space-1) var(--space-2);
    border: 0;
    border-radius: var(--radius-control);
    background: transparent;
    color: var(--text-secondary);
    font: inherit;
    cursor: pointer;
  }

  summary { list-style: none; }
  summary::-webkit-details-marker { display: none; }

  summary:hover,
  .action-list button:hover {
    background: var(--surface-hover);
    color: var(--text-primary);
  }

  .action-list {
    position: absolute;
    top: 100%;
    right: 0;
    z-index: 10;
    width: max-content;
    padding: var(--space-1);
    border: 1px solid var(--line-control);
    border-radius: var(--radius-card);
    background: var(--surface-raised);
    box-shadow: var(--shadow-popover);
  }

  .action-list button { width: 100%; }

  .dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
  }
</style>
