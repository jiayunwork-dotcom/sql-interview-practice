import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { sentryVitePlugin } from '@sentry/vite-plugin';
import fs from 'node:fs';
import path from 'node:path';

const backendTarget = process.env.VITE_BACKEND_URL || 'http://localhost:8000';
const sentryAuthToken = process.env.SENTRY_AUTH_TOKEN;
const sentryOrg = process.env.SENTRY_ORG;
const sentryProject = process.env.SENTRY_PROJECT;
const sentryRelease = process.env.SENTRY_RELEASE || process.env.RAILWAY_GIT_COMMIT_SHA;

// Source maps exist ONLY when the Sentry plugin is configured to upload them.
// With no upload configured the build emits no maps at all (and therefore no
// sourceMappingURL comments); with upload configured the plugin uploads the
// maps and then deletes them via filesToDeleteAfterUpload. This replaces the
// old unconditional `sourcemap: 'hidden'`, which left physical .map files in
// dist on every no-Sentry build.
const sentryUploadEnabled = Boolean(sentryAuthToken && sentryOrg && sentryProject);

const plugins = [react()];

if (sentryUploadEnabled) {
  plugins.push(
    sentryVitePlugin({
      authToken: sentryAuthToken,
      org: sentryOrg,
      project: sentryProject,
      telemetry: false,
      release: sentryRelease ? { name: sentryRelease } : undefined,
      sourcemaps: {
        assets: './dist/**',
        // Upload maps to Sentry then strip them from dist so the static server
        // never exposes source at /assets/*.js.map. ('hidden' only omits the
        // sourceMappingURL comment — the files are still physically present.)
        filesToDeleteAfterUpload: ['./dist/**/*.map'],
      },
    })
  );
}

// Defense in depth: the plugin's buildEnd deletion is the primary cleanup path,
// but this runs in closeBundle (after every plugin's writeBundle/buildEnd) and
// fails the build loudly if any map artifact or mapping comment would ship.
function assertNoSourceMapsInDist() {
  let outDir;
  return {
    name: 'assert-no-sourcemaps-in-dist',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      const offendingFiles = [];
      const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const fullPath = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(fullPath);
          } else if (entry.name.endsWith('.map')) {
            offendingFiles.push(fullPath);
          } else if (/\.(js|mjs|cjs|css)$/.test(entry.name)) {
            const content = fs.readFileSync(fullPath, 'utf8');
            if (/\/\/[#@]\s*sourceMappingURL=|\/\*#\s*sourceMappingURL=/.test(content)) {
              offendingFiles.push(`${fullPath} (contains sourceMappingURL comment)`);
            }
          }
        }
      };
      if (fs.existsSync(outDir)) {
        walk(outDir);
      }
      if (offendingFiles.length > 0) {
        throw new Error(
          'Source maps must never ship in dist (they are uploaded to Sentry and deleted). ' +
            `Offending artifacts:\n${offendingFiles.join('\n')}`
        );
      }
    },
  };
}

plugins.push(assertNoSourceMapsInDist());

export default defineConfig({
  plugins,
  build: {
    sourcemap: sentryUploadEnabled ? 'hidden' : false,
  },
  esbuild: {
    loader: 'jsx',
    include: /src\/.*\.js$/,
    exclude: [],
  },
  optimizeDeps: {
    esbuildOptions: {
      loader: {
        '.js': 'jsx',
      },
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': backendTarget,
      // /guides is a server-rendered backend route (not a React route); proxy it
      // so the footer link works in local dev the way it does in production.
      '/guides': backendTarget,
    },
  },

  test: {
    environment: 'jsdom',
    setupFiles: './src/setupTests.js',
    // build-tests/ uses Node's built-in test runner (npm run test:build), not
    // vitest — its files spawn real `vite build` processes and would fail
    // collection under vitest.
    exclude: ['**/node_modules/**', '**/e2e/**', '**/build-tests/**'],
  },
});
