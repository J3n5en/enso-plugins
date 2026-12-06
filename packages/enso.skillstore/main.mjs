import os from 'node:os';
import { createStore } from './logic.mjs';

export function activate(enso) {
  const store = createStore({
    fetch: (url, init) => enso.net.fetch(url, init),
    homeDir: os.homedir(),
    dataDir: enso.dataDir,
    projectRoot: () => {
      try {
        return enso.project?.root || null;
      } catch {
        return null;
      }
    },
  });
  enso.renderer.handle('list', (args) => store.list(args ?? {}));
  enso.renderer.handle('detail', (args, ctx) => store.detail(args ?? {}, ctx));
  enso.renderer.handle('install', (args, ctx) => store.install(args ?? {}, ctx));
  enso.renderer.handle('uninstall', (args) => store.uninstall(args ?? {}));
  enso.renderer.handle('installed', () => store.installed());
}
