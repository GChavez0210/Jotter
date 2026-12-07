<script lang="ts">
  import { clipboardStore } from './stores/clipboard.svelte';
  import { COPY_MODE_LABELS, settingsStore } from './stores/settings.svelte';
  import type { CopyMode } from './types';
  import { tabsStore } from './stores/tabs.svelte';
  import { vaultStore } from './stores/vault.svelte';
  import { updateStore } from './stores/updates.svelte';
  import Icon from './ui/Icon.svelte';
  import { m } from './i18n.svelte';

  // Vault › folders › note, built from the active tab's vault-relative path.
  let crumbs = $derived.by(() => {
    const parts: string[] = [];
    if (vaultStore.vaultSnapshot) parts.push(vaultStore.vaultSnapshot.name);
    if (tabsStore.focusedTab) {
      const folders = tabsStore.focusedTab.relPath.replace(/\\/g, '/').split('/').slice(0, -1);
      parts.push(...folders, tabsStore.focusedTab.title.replace(/\.md$/i, ''));
    } else if (tabsStore.scratchpadMode) {
      parts.push(m.scratchpad_title());
    }
    return parts;
  });

  function showConflicts() {
    // Picking the view reveals the sidebar, widening a narrow window if it has to.
    settingsStore.setLeftSidebarView('conflicts');
  }
</script>

{#if settingsStore.focusMode === 'off'}
  <footer class="status-bar" aria-label={m.status_bar()}>
    <nav class="crumbs" aria-label={m.status_location()}>
      {#each crumbs as crumb, i}
        {#if i > 0}<Icon name="caret-right" size={10} />{/if}
        <span class:current={i === crumbs.length - 1}>{crumb}</span>
      {/each}
    </nav>

    {#if vaultStore.syncConflicts.length > 0}
      <button type="button" class="conflicts" onclick={showConflicts}>
        <Icon name="warning" size={12} />
        {m.status_sync_conflicts({ count: vaultStore.syncConflicts.length })}
      </button>
    {/if}

    {#if updateStore.info}
      <button
        type="button"
        class="conflicts update"
        title={m.update_status_title({ version: updateStore.info.version })}
        onclick={() => updateStore.openDialog()}
      >
        <Icon name="arrow-clockwise" size={12} />
        {m.update_status({ version: updateStore.info.version })}
      </button>
    {/if}

    <span class="message" role="status" title={clipboardStore.statusBanner || m.status_ready()}>
      {clipboardStore.statusBanner || m.status_ready()}
    </span>

    {#if tabsStore.focusedTab || tabsStore.scratchpadMode}
      <label class="copy-mode">
        <span>{m.copy_mode_selector()}</span>
        <select
          aria-label={m.settings_copy_mode()}
          value={settingsStore.copyMode}
          onchange={(event) => settingsStore.setCopyMode(event.currentTarget.value as CopyMode)}
        >
          {#each ['markdown_source', 'plain', 'rich'] as const as mode}
            <option value={mode}>{COPY_MODE_LABELS[mode].label}</option>
          {/each}
        </select>
      </label>
      <span class="item">
        {#if tabsStore.docStats.selectedChars > 0}
          {m.status_selected({ count: tabsStore.docStats.selectedChars })} ·
        {/if}
        {m.word_count({ count: tabsStore.docStats.words })}
      </span>
    {/if}
  </footer>
{/if}

<style>
  .conflicts {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 0 6px;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: var(--status-warn);
    font: inherit;
    cursor: pointer;
  }

  .conflicts:hover {
    background: var(--surface-hover);
  }

  .conflicts.update {
    min-height: 24px;
    min-width: 24px;
    color: var(--accent);
  }

  .status-bar {
    display: flex;
    align-items: center;
    gap: var(--space-4);
    height: 26px;
    flex-shrink: 0;
    padding: 0 var(--space-3);
    border-top: 1px solid var(--line-subtle);
    color: var(--text-muted);
    font-size: var(--fs-12);
    font-variant-numeric: tabular-nums;
    user-select: none;
  }

  .crumbs {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    min-width: 0;
    flex-shrink: 1;
    overflow: hidden;
    white-space: nowrap;
  }

  .crumbs span {
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .crumbs .current {
    color: var(--text-secondary);
    font-weight: 500;
  }

  .message {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    text-align: right;
  }

  .item {
    flex: none;
    white-space: nowrap;
  }

  .copy-mode {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    flex: none;
  }

  select {
    max-width: 150px;
    min-height: 24px;
    border: 1px solid var(--line-control);
    border-radius: var(--radius-control);
    background: var(--surface-editor);
    color: var(--text-primary);
    font: inherit;
  }

  @media (max-width: 640px) {
    .status-bar { gap: var(--space-2); }
    .crumbs { display: none; }
  }
</style>
