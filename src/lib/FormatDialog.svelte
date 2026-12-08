<script lang="ts">
  import { untrack } from 'svelte';
  import Dialog from './ui/Dialog.svelte';
  import Button from './ui/Button.svelte';
  import { settingsStore } from './stores/settings.svelte';
  import { clipboardStore } from './stores/clipboard.svelte';
  import { formatNote, type FormatRuleId } from './mdFormat';
  import { collapseUnchanged, diffLines, diffSummary, type DiffRow } from './diff';
  import { m } from './i18n.svelte';

  interface Props {
    /** The note's text, captured when the command ran. */
    note: string;
    /** Replaces the note's text with the formatted text. Returns false when it changed since. */
    apply: (formatted: string) => boolean;
    onClose: () => void;
  }

  let { note, apply, onClose }: Props = $props();

  /** Each rule's name and what it does, in the interface language. */
  const RULES: Array<{ id: FormatRuleId; label: string; description: string }> = [
    { id: 'trailing-whitespace', label: m.format_rule_trailing(), description: m.format_rule_trailing_desc() },
    { id: 'blank-lines', label: m.format_rule_blank(), description: m.format_rule_blank_desc() },
    { id: 'heading-space', label: m.format_rule_heading(), description: m.format_rule_heading_desc() },
    { id: 'closed-atx', label: m.format_rule_closed(), description: m.format_rule_closed_desc() },
    { id: 'list-marker', label: m.format_rule_list_marker(), description: m.format_rule_list_marker_desc() },
    { id: 'list-marker-space', label: m.format_rule_list_spacing(), description: m.format_rule_list_spacing_desc() },
    { id: 'quote-space', label: m.format_rule_quote(), description: m.format_rule_quote_desc() },
  ];

  // The dialog is made for one note, so the rules start from the settings once.
  let enabled = $state<FormatRuleId[]>(untrack(() => [...settingsStore.formatRules]));
  let failure = $state('');

  const formatted = $derived(formatNote(note, enabled));
  const changed = $derived(formatted !== note);
  const rows = $derived<DiffRow[]>(collapseUnchanged(diffLines(note, formatted), 2));
  const summary = $derived(diffSummary(diffLines(note, formatted)));

  function toggle(id: FormatRuleId, on: boolean) {
    enabled = on ? [...enabled, id] : enabled.filter((rule) => rule !== id);
    // The choice lasts beyond the dialog, and the preview follows it.
    settingsStore.setFormatRule(id, on);
  }

  function submit() {
    if (!changed || failure) return;
    if (apply(formatted)) {
      clipboardStore.setStatus(m.format_done());
      onClose();
    } else {
      failure = m.format_stale();
    }
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  }
</script>

<Dialog label={m.format_title()} {onClose} onkeydown={onKeydown}>
  <div class="form">
    <h2 class="heading">{m.format_title()}</h2>
    <p class="subtitle">{m.format_subtitle()}</p>

    <fieldset class="rules">
      <legend>{m.format_rules()}</legend>
      {#each RULES as rule (rule.id)}
        <label class="rule" for="fmt-{rule.id}">
          <input
            id="fmt-{rule.id}"
            type="checkbox"
            checked={enabled.includes(rule.id)}
            onchange={(e) => toggle(rule.id, (e.currentTarget as HTMLInputElement).checked)}
          />
          <span class="rule-text">
            <span class="rule-label">{rule.label}</span>
            <span class="rule-desc">{rule.description}</span>
          </span>
        </label>
      {/each}
    </fieldset>

    <div class="preview" aria-label={m.format_preview()}>
      {#if !changed}
        <p class="empty">{m.format_no_changes()}</p>
      {:else}
        <div class="diff" role="list">
          {#each rows as row, index (index)}
            {#if row.kind === 'gap'}
              <div class="gap" role="listitem">{m.version_unchanged({ count: row.count })}</div>
            {:else}
              <div class="row {row.kind}" role="listitem">
                <span class="sr-only"
                  >{row.kind === 'add' ? m.version_line_added() : row.kind === 'del' ? m.version_line_removed() : m.version_line_unchanged()}</span
                >
                <span class="marker" aria-hidden="true"
                  >{row.kind === 'add' ? '+' : row.kind === 'del' ? '−' : ' '}</span
                >
                <span class="line">{row.text || ' '}</span>
              </div>
            {/if}
          {/each}
        </div>
        <p class="summary">{m.format_summary({ added: summary.added, removed: summary.removed })}</p>
      {/if}
    </div>

    {#if failure}
      <div class="error" role="alert">{failure}</div>
    {/if}

    <div class="actions">
      <Button onclick={onClose}>{m.common_cancel()}</Button>
      <Button variant="primary" onclick={submit} disabled={!changed}>{m.format_apply()}</Button>
    </div>
  </div>
</Dialog>

<style>
  .form {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
    padding: var(--space-4);
    width: 640px;
    max-width: 90vw;
  }

  .heading {
    margin: 0;
    color: var(--text-primary);
    font-size: var(--fs-15);
    font-weight: 600;
  }

  .subtitle {
    margin: 0;
    color: var(--text-secondary);
    font-size: var(--fs-13);
  }

  .rules {
    margin: 0;
    padding: 0;
    border: none;
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }

  .rules legend {
    padding: 0;
    color: var(--text-secondary);
    font-size: var(--fs-13);
  }

  .rule {
    display: flex;
    align-items: flex-start;
    gap: var(--space-2);
    cursor: pointer;
  }

  .rule input {
    margin-top: 2px;
  }

  .rule-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .rule-label {
    color: var(--text-primary);
    font-size: var(--fs-13);
  }

  .rule-desc {
    color: var(--text-muted);
    font-size: var(--fs-12);
  }

  .preview {
    max-height: 260px;
    overflow: auto;
    border: 1px solid var(--line-subtle);
    border-radius: var(--radius-control);
    background: var(--surface-editor);
  }

  .empty {
    margin: 0;
    padding: var(--space-3);
    color: var(--text-muted);
    font-size: var(--fs-13);
  }

  .diff {
    font-family: var(--font-mono);
    font-size: var(--fs-12);
  }

  .gap {
    padding: 2px var(--space-3);
    color: var(--text-muted);
  }

  .row {
    display: flex;
    gap: var(--space-2);
    padding: 0 var(--space-3);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .row.add {
    background: color-mix(in srgb, var(--accent) 12%, transparent);
  }

  .row.del {
    background: color-mix(in srgb, var(--text-danger) 12%, transparent);
  }

  .marker {
    flex: none;
    width: 1ch;
    color: var(--text-muted);
  }

  .summary {
    margin: 0;
    padding: var(--space-2) var(--space-3);
    color: var(--text-muted);
    font-size: var(--fs-12);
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

  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
</style>
