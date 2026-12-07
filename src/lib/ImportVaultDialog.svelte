<script lang="ts">
  import Dialog from './ui/Dialog.svelte';
  import Button from './ui/Button.svelte';
  import { vaultStore } from './stores/vault.svelte';
  import { pickVaultFolder } from './ipc';
  import { m } from './i18n.svelte';
  let busy = $state(false);
  let error = $state('');
  async function choose(path?: string) {
    busy = true;
    error = '';
    try {
      const destination = path ?? await pickVaultFolder(m.first_run_pick_vault(), 'open');
      if (destination) await vaultStore.importStandaloneToVault(destination);
    } catch (err) { error = String(err); }
    finally { busy = false; }
  }
</script>

<Dialog label={m.import_to_vault()} variant="confirm" onClose={() => { if (!busy) vaultStore.importSource = null; }}>
  <div class="import-destination">
    <h2>{m.import_to_vault()}</h2>
    <p>{m.import_choose_vault({ name: vaultStore.importSource?.name ?? '' })}</p>
    <div class="vault-list">
      {#each vaultStore.recentVaults as vault}
        <Button disabled={busy} title={vault.path} onclick={() => void choose(vault.path)}>{vault.name} ({vault.path})</Button>
      {/each}
    </div>
    {#if error}<p role="alert">{error}</p>{/if}
    <div class="actions">
      <Button disabled={busy} onclick={() => vaultStore.importSource = null}>{m.common_cancel()}</Button>
      <Button variant="primary" disabled={busy} onclick={() => void choose()}>{m.common_browse()}</Button>
    </div>
  </div>
</Dialog>

<style>
  .import-destination { padding: var(--space-5); max-width: 540px; }
  .vault-list { display: flex; flex-direction: column; gap: var(--space-2); max-height: 240px; overflow: auto; }
  .vault-list :global(.btn) { white-space: normal; overflow-wrap: anywhere; text-align: left; height: auto; padding-block: var(--space-2); }
  .actions { display: flex; justify-content: flex-end; gap: var(--space-2); margin-top: var(--space-5); }
</style>
