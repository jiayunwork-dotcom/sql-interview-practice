/**
 * Build-time regression tests for source-map handling.
 *
 * Run directly with Node's built-in test runner (no new dependency, no new
 * app entry):  node --test src/build-tests/sourcemaps.test.mjs
 *
 * Covers both build modes:
 *   1. No Sentry upload configured  -> `vite build` still succeeds and dist
 *      contains no standalone maps, no inline maps and no sourceMappingURL.
 *   2. Sentry upload configured, with a local mock receiving service -> the
 *      map the service receives symbolicates minified positions of the
 *      shipped homepage entry script back to real repo source files/lines,
 *      and dist still contains no maps or mapping comments afterwards.
 *   3. The dist-guard plugin itself fails loudly when a .map file or a
 *      sourceMappingURL comment would otherwise ship.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SourceMapConsumer } from 'source-map-js';

import viteConfig from '../../vite.config.js';
import { startMockSentryServer } from '../../scripts/sentry-mock/server.mjs';
import { readZipEntries } from './zip.mjs';

const FRONTEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIST_DIR = path.join(FRONTEND_ROOT, 'dist');
const ASSETS_DIR = path.join(DIST_DIR, 'assets');
const BUILD_TIMEOUT_MS = 60_000;
// Hard product requirement: one cold-ish production build on this repo's
// sources stays well under 40s even when source maps are disabled.
const NO_UPLOAD_BUILD_BUDGET_MS = 40_000;

// Environment without any Sentry upload parameters, regardless of the shell.
const SENTRY_ENV_KEYS = [
  'SENTRY_AUTH_TOKEN',
  'SENTRY_ORG',
  'SENTRY_PROJECT',
  'SENTRY_RELEASE',
  'SENTRY_URL',
  'RAILWAY_GIT_COMMIT_SHA',
];

function buildEnv(overrides = {}) {
  const env = { ...process.env };
  for (const key of SENTRY_ENV_KEYS) delete env[key];
  return { ...env, ...overrides };
}

function runBuild(env) {
  return new Promise((resolve, reject) => {
    const child = spawn('npm', ['run', 'build'], { cwd: FRONTEND_ROOT, env });
    let output = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`vite build timed out after ${BUILD_TIMEOUT_MS}ms\n${output}`));
    }, BUILD_TIMEOUT_MS);
    child.stdout.on('data', (chunk) => {
      output += chunk;
    });
    child.stderr.on('data', (chunk) => {
      output += chunk;
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(output);
      else reject(new Error(`vite build exited ${code}\n${output}`));
    });
  });
}

function listFiles(dir) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...listFiles(fullPath));
    else found.push(fullPath);
  }
  return found;
}

// The invariant both build modes must satisfy.
function assertDistHasNoSourceMaps() {
  const files = listFiles(DIST_DIR);
  const mapFiles = files.filter((file) => file.endsWith('.map'));
  assert.deepEqual(mapFiles, [], 'dist must contain no standalone .map files');

  for (const file of files) {
    if (!/\.(js|mjs|cjs|css)$/.test(file)) continue;
    const content = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(
      content,
      /\/\/[#@]\s*sourceMappingURL=|\/\*#\s*sourceMappingURL=/,
      `${path.relative(FRONTEND_ROOT, file)} must not reference a source map`
    );
    // Inline maps embed the whole VLQ payload in a data: URL.
    assert.ok(
      !content.includes('sourceMappingURL=data:'),
      `${path.relative(FRONTEND_ROOT, file)} must not contain an inline source map`
    );
  }
}

async function resetDist() {
  await fsp.rm(DIST_DIR, { recursive: true, force: true });
}

let mockServer;
let mockUploadDir;

before(async () => {
  mockUploadDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sentry-mock-upload-'));
  mockServer = await startMockSentryServer({ uploadDir: mockUploadDir });
});

after(async () => {
  await mockServer?.close();
  await fsp.rm(mockUploadDir, { recursive: true, force: true });
});

test('build without Sentry upload params succeeds and emits no source maps', async () => {
  await resetDist();
  const startedAt = Date.now();
  await runBuild(buildEnv());
  const elapsedMs = Date.now() - startedAt;
  assert.ok(
    elapsedMs < NO_UPLOAD_BUILD_BUDGET_MS,
    `no-upload production build took ${elapsedMs}ms, budget is ${NO_UPLOAD_BUILD_BUDGET_MS}ms`
  );

  assert.ok(fs.existsSync(path.join(DIST_DIR, 'index.html')), 'build must produce index.html');
  assertDistHasNoSourceMaps();

  // The homepage must still reference a fetchable entry script and stylesheet.
  const indexHtml = fs.readFileSync(path.join(DIST_DIR, 'index.html'), 'utf8');
  const scriptMatch = indexHtml.match(/<script[^>]+src="(\/assets\/[^"]+\.js)"/);
  const styleMatch = indexHtml.match(/<link[^>]+href="(\/assets\/[^"]+\.css)"/);
  assert.ok(scriptMatch, 'index.html must reference an /assets/*.js entry script');
  assert.ok(styleMatch, 'index.html must reference an /assets/*.css stylesheet');
  assert.ok(fs.existsSync(path.join(DIST_DIR, scriptMatch[1])), 'referenced entry script must exist');
  assert.ok(fs.existsSync(path.join(DIST_DIR, styleMatch[1])), 'referenced stylesheet must exist');
});

test('build with Sentry upload sends a map that symbolicates the shipped bundle, then strips maps', async () => {
  await resetDist();
  await fsp.rm(mockUploadDir, { recursive: true, force: true });
  await fsp.mkdir(mockUploadDir, { recursive: true });

  const env = buildEnv({
    SENTRY_AUTH_TOKEN: 'mock-token',
    SENTRY_ORG: 'mock-org',
    SENTRY_PROJECT: 'mock-project',
    SENTRY_RELEASE: 'test-release-sourcemaps',
    SENTRY_URL: mockServer.url,
  });
  await runBuild(env);

  // Upload actually happened, and nothing map-related remains in dist.
  assert.ok(mockServer.artifactCount > 0, 'mock Sentry service must receive artifact chunks');
  assertDistHasNoSourceMaps();

  // Recover the source map from the chunk(s) the service received.
  const chunkFiles = fs.readdirSync(mockUploadDir);
  assert.ok(chunkFiles.length > 0, 'service must persist at least one uploaded chunk');
  let mapJson = null;
  for (const chunkFile of chunkFiles) {
    const entries = readZipEntries(fs.readFileSync(path.join(mockUploadDir, chunkFile)));
    for (const [name, data] of Object.entries(entries)) {
      if (name.endsWith('.map')) mapJson = JSON.parse(data.toString('utf8'));
    }
  }
  assert.ok(mapJson, 'received chunks must contain a .map source map');

  // Resolve real minified positions from the SHIPPED homepage entry script.
  const entryScript = fs
    .readdirSync(ASSETS_DIR)
    .find((name) => name.endsWith('.js'));
  assert.ok(entryScript, 'dist/assets must contain the entry script');
  const bundle = fs.readFileSync(path.join(ASSETS_DIR, entryScript), 'utf8');
  const bundleLines = bundle.split('\n');

  const consumer = await new SourceMapConsumer(mapJson);
  const minifiedPositions = [];
  consumer.eachMapping((mapping) => {
    if (minifiedPositions.length >= 8) return;
    if (!mapping.source || !mapping.source.includes('/src/')) return;
    if (mapping.generatedLine > bundleLines.length) return;
    const lineText = bundleLines[mapping.generatedLine - 1] || '';
    if (mapping.generatedColumn >= lineText.length) return;
    minifiedPositions.push({ line: mapping.generatedLine, column: mapping.generatedColumn });
  });
  assert.ok(minifiedPositions.length >= 8, 'map must cover positions in repo source files');

  for (const position of minifiedPositions) {
    const resolved = consumer.originalPositionFor(position);
    assert.ok(resolved.source, 'minified position must resolve to a source file');
    const repoSource = path.resolve(FRONTEND_ROOT, resolved.source.replace(/^(\.\.\/)+/, ''));
    assert.ok(
      repoSource.startsWith(FRONTEND_ROOT) && fs.existsSync(repoSource),
      `resolved source must exist in the repo: ${resolved.source}`
    );
    const sourceContent = consumer.sourceContentFor(resolved.source, true);
    assert.ok(sourceContent, 'map must carry sourcesContent for the resolved file');
    assert.ok(
      resolved.line >= 1 && resolved.line <= sourceContent.split('\n').length,
      `resolved line ${resolved.line} must exist in ${resolved.source}`
    );
  }
});

test('dist guard fails the build if a map file or mapping comment would ship', async () => {
  const guard = viteConfig.plugins.flat().find((plugin) => plugin?.name === 'assert-no-sourcemaps-in-dist');
  assert.ok(guard, 'vite config must register the assert-no-sourcemaps-in-dist plugin');

  const fakeDist = await fsp.mkdtemp(path.join(os.tmpdir(), 'dist-guard-'));
  const fakeAssets = path.join(fakeDist, 'assets');
  await fsp.mkdir(fakeAssets, { recursive: true });
  await guard.configResolved({ root: FRONTEND_ROOT, build: { outDir: fakeDist } });

  // A physical .map and both JS- and CSS-form mapping comments must be rejected.
  fs.writeFileSync(path.join(fakeAssets, 'leak.js'), 'var x = 1;\n//# sourceMappingURL=leak.js.map\n');
  fs.writeFileSync(path.join(fakeAssets, 'leak.js.map'), '{"version":3,"mappings":""}');
  fs.writeFileSync(
    path.join(fakeAssets, 'leak.css'),
    'body{}\n/*# sourceMappingURL=leak.css.map */\n'
  );
  await assert.rejects(
    async () => {
      await guard.closeBundle();
    },
    /Source maps must never ship in dist/,
    'guard must throw when dist contains a map or mapping comment'
  );

  // The same plugin passes a clean tree.
  await fsp.rm(fakeDist, { recursive: true, force: true });
  await fsp.mkdir(fakeAssets, { recursive: true });
  fs.writeFileSync(path.join(fakeAssets, 'clean.js'), 'var x = 1;\n');
  fs.writeFileSync(path.join(fakeAssets, 'clean.css'), 'body{}\n');
  await assert.doesNotReject(async () => {
    await guard.closeBundle();
  });

  await fsp.rm(fakeDist, { recursive: true, force: true });
});
