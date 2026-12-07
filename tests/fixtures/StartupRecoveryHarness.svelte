<script lang="ts">
  import App from '../../src/App.svelte';
  import { appStorage } from '../../src/lib/appStorage';
  import { vaultStore } from '../../src/lib/stores/vault.svelte';
  import { tabsStore } from '../../src/lib/stores/tabs.svelte';
  import { standaloneControl } from '../ipc.mock';

  standaloneControl.pending = [{
    path: 'C:/Stray.md', name: 'Stray.md', content: '# Stray\n', vaultRoot: null, relPath: null,
  }];
  appStorage.setItem('jotter.pendingOps', JSON.stringify({
    linkUndo: { count: 3, startedMs: Date.now() },
    import: { vault: 'Interrupted vault', startedMs: Date.now() },
  }));
  Object.assign(window, { __review: { vaultStore, tabsStore } });
</script>

<App />
