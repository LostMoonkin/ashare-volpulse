import { resolve } from 'node:path';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import react from '@vitejs/plugin-react';

const rawMirrorEnv = process.env.VOLPULSE_UPDATE_MIRROR_BASE_URL?.trim();
const injectedMirrorBaseUrl =
  rawMirrorEnv === undefined || rawMirrorEnv === ''
    ? undefined
    : /^(none|off|disabled)$/i.test(rawMirrorEnv)
      ? ''
      : rawMirrorEnv;

const updateMirrorDefine =
  injectedMirrorBaseUrl !== undefined
    ? { __VOLPULSE_UPDATE_MIRROR_BASE_URL__: JSON.stringify(injectedMirrorBaseUrl) }
    : {};

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    define: updateMirrorDefine,
    resolve: {
      alias: {
        '@shared': resolve('src/shared'),
        '@core': resolve('src/core'),
        '@main': resolve('src/main'),
      },
    },
    build: {
      minify: true,
      rollupOptions: {
        input: {
          index: resolve('src/main/index.ts'),
          pluginWorker: resolve('src/main/plugins/workerEntry.ts'),
        },
        external: ['node:sqlite', 'original-fs'],
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: {
        '@shared': resolve('src/shared'),
      },
    },
    build: {
      minify: true,
    },
  },
  renderer: {
    root: resolve('src/renderer'),
    resolve: {
      alias: {
        '@shared': resolve('src/shared'),
        '@core': resolve('src/core'),
        '@renderer': resolve('src/renderer/src'),
      },
    },
    plugins: [react()],
    build: {
      minify: true,
      rollupOptions: {
        input: resolve('src/renderer/index.html'),
      },
    },
  },
});
