<script lang="ts">
  import Dialog from './ui/Dialog.svelte';
  import Button from './ui/Button.svelte';
  import { vaultStore } from './stores/vault.svelte';
  import { isValidTagName, sameTagName } from './tagRename';
  import { m } from './i18n.svelte';

  interface Props {
    /** The tag the user is renaming, without its `#`. */
    tag: string;
    /** Every tag path in the vault, so the dialog can say when the rename is a merge. */
    tags: string[];
    onClose: () => void;
  }

  let { tag, tags, onClose }: Props = $props();

  // The dialog is made for one tag, so the fields start from the props once.
  let destination = $state('');
  let busy = $state(false);
  let failure = $state('');
  let preview = $state<{ noteCount: number; editCount: number } | null>(null);
  let inputEl: HTMLInputElement | undefined = $state();

  const cleanDestination = $derived(destination.trim());
  const valid = $derived(isValidTagName(cleanDestination));
  const isMerge = $derived(
    valid && tags.some((existing) => sameTagName(existing, cleanDestination))
  );
  /** A destination that only differs in case still rewrites the spelling. */
  const unchanged = $derived(cleanDestination.replace(/^#+/, '') === tag);
  const problem = $derived.by(() => {
    if (!cleanDestination) return m.tag_rename_dest_required();
    if (!valid) return m.tag_rename_invalid();
    if (unchanged) return m.tag_rename_same();
    return null;
  });

  // The plan behind the preview does not depend on the destination, so one preview covers it.
  $effect(() => {
    vaultStore
      .previewTagRename(tag, `${tag}x`)
      .then((result) => {
        preview = result;
      })
      .catch((err) => {
        failure = m.tag_rename_failed({ error: err instanceof Error ? err.message : String(err) });
      });
  });

  $effect(() => {
    inputEl?.focus();
  });

  async function rename() {
    if (problem !== null || busy) return;
    busy = true;
    failure = '';
    try {
      // The status bar reports what applied and what was skipped, so the dialog always closes.
      await vaultStore.renameTag(tag, cleanDestination);
      onClose();
    } catch (err) {
      failure = m.tag_rename_failed({ error: err instanceof Error ? err.message : String(err) });
      busy = false;
    }
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (!busy) onClose();
    } else if (e.key === 'Enter' && !e.isComposing && !(e.target instanceof HTMLButtonElement)) {
      e.preventDefault();
      void rename();
    }
  }
</script>

<Dialog label={m.tag_rename_title({ tag })} {onClose} onkeydown={onKeydown}>
  <div class="form">
    <h2 class="heading">{m.tag_rename_title({ tag })}</h2>

    <label class="field">
      <span>{m.tag_rename_dest()}</span>
      <input
        type="text"
        bind:this={inputEl}
        bind:value={destination}
        placeholder={tag}
        aria-invalid={problem !== null}
      />
    </label>

    {#if preview}
      <div class="preview">
        {preview.noteCount === 0
          ? m.tag_rename_unused({ tag })
          : m.tag_rename_preview({ notes: preview.noteCount, edits: preview.editCount })}
      </div>
    {/if}
    {#if isMerge && !sameTagName(cleanDestination, tag)}
      <div class="hint">{m.tag_rename_merge_hint({ tag: cleanDestination })}</div>
    {/if}

    {#if problem}
      <div class="error" role="alert">{problem}</div>
    {:else if failure}
      <div class="error" role="alert">{failure}</div>
    {/if}

    <div class="actions">
      <Button onclick={onClose} disabled={busy}>{m.common_cancel()}</Button>
      <Button variant="primary" onclick={() => void rename()} disabled={busy || problem !== null}>
        {m.tag_rename_confirm()}
      </Button>
    </div>
  </div>
</Dialog>

<style>
  .form {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
    padding: var(--space-4);
  }

  .heading {
    margin: 0;
    color: var(--text-primary);
    font-size: var(--fs-15);
    font-weight: 600;
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    color: var(--text-secondary);
    font-size: var(--fs-13);
  }

  .field input[type='text'] {
    padding: var(--space-2) var(--space-3);
    border: 1px solid var(--line-control);
    border-radius: var(--radius-control);
    background: var(--surface-editor);
    color: var(--text-primary);
    font: inherit;
  }

  .field input:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  .preview,
  .hint {
    color: var(--text-muted);
    font-size: var(--fs-12);
    overflow-wrap: anywhere;
  }

  .error {
    color: var(--danger, #c42b1c);
    font-size: var(--fs-13);
  }

  .actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--space-2);
  }
</style>
