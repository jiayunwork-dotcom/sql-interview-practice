/**
 * Minimal stand-in for a Sentry ingestion server, used ONLY by the build
 * regression tests (never shipped, never wired into an app entry point).
 *
 * @sentry/cli (driven by @sentry/vite-plugin) talks the release/chunk-upload
 * protocol under /api/0/... and uploads source maps as gzip-compressed ZIP
 * chunks (each prefixed by an 8-byte "SYSB" container header). The real
 * endpoint shapes Sentry accepts are documented at
 * https://docs.sentry.io/api/releases/ ; this mock implements just enough
 * of them for the whole `vite build` plugin flow to succeed, and persists
 * every uploaded chunk to disk (decompressed, ZIP intact) so the test can
 * verify that the source map received here really symbolizes the shipped
 * homepage bundle.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const RELEASE_FIELDS = {
  origin: null,
  url: null,
  dateReleased: null,
  dateStarted: null,
  firstEvent: null,
  lastEvent: null,
  lastCommit: null,
  upcomingVersion: false,
  status: 'open',
  authors: [],
  commitCount: 0,
  deployCount: 0,
};

function releaseObject(version) {
  return {
    id: '1',
    version,
    shortVersion: version,
    projects: [{ slug: 'mock-project', name: 'mock-project' }],
    dateCreated: '2026-12-09T00:00:00.000Z',
    ...RELEASE_FIELDS,
  };
}

// Split a multipart/form-data body into its parts without any dependency.
function splitMultipartParts(body, boundary) {
  const marker = Buffer.from(boundary);
  const parts = [];
  let start = 0;
  let idx;
  while ((idx = body.indexOf(marker, start)) !== -1) {
    if (start !== 0) parts.push(body.subarray(start, idx));
    start = idx + marker.length;
    if (body.subarray(start, start + 2).toString() === '--') break;
    if (body.subarray(start, start + 2).toString() === '\r\n') start += 2;
  }
  return parts;
}

export function startMockSentryServer({ uploadDir, port = 0 } = {}) {
  if (uploadDir) fs.mkdirSync(uploadDir, { recursive: true });
  const requests = [];
  let artifactCount = 0;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const contentType = req.headers['content-type'] || '';
      const base = `http://${req.headers.host}`;
      const record = { method: req.method, url: req.url, headers: req.headers, body };
      requests.push(record);

      const send = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };

      // /assemble/ must be checked before the generic /releases/ branch:
      // its URL also contains "/releases/" but expects an assembly response.
      if (req.url.includes('/assemble/')) {
        return send(200, { state: 'ok', missingChunks: [], chunks: [] });
      }

      // Release lifecycle (new, finalize, setCommits, deploys, repos).
      if (req.url.includes('/releases/') && !contentType.includes('multipart')) {
        const match = req.url.match(/\/releases\/([^/]+)/);
        const version = match ? decodeURIComponent(match[1]) : 'mock-release';
        return send(200, releaseObject(version));
      }
      if (req.url.includes('/repos/')) {
        return send(200, []);
      }

      // Chunk-upload negotiation: the options sentry-cli validates strictly.
      if (req.url.includes('/chunk-upload')) {
        return send(200, {
          url: `${base}/chunk`,
          chunks: [],
          missingChunks: [],
          chunkSize: 8388608,
          chunksPerRequest: 1,
          maxFileSize: 268435456,
          maxFileSizeCompressed: 268435456,
          maxRequestSize: 268435456,
          hashAlgorithm: 'sha1',
          concurrency: 1,
          compression: ['gzip'],
          accept: ['release_files', 'pdbs', 'bcsymbolmaps', 'source_maps'],
        });
      }

      // The actual artifact chunk: multipart/form-data holding one gzip part.
      if (req.url === '/chunk' && contentType.includes('multipart/form-data')) {
        const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType);
        if (boundaryMatch) {
          const boundary = `--${boundaryMatch[1] || boundaryMatch[2]}`;
          for (const part of splitMultipartParts(body, boundary)) {
            const headerEnd = part.indexOf('\r\n\r\n');
            if (headerEnd === -1) continue;
            const headers = part.subarray(0, headerEnd).toString('utf8');
            const fileMatch = /filename="([^"]*)"/.exec(headers);
            const content = part.subarray(headerEnd + 4);
            const raw = content.subarray(0, content.length - 2); // trailing CRLF
            const decoded = raw.subarray(0, 2).toString('hex') === '1f8b' ? zlib.gunzipSync(raw) : raw;
            if (uploadDir) {
              const filename = path.basename(fileMatch ? fileMatch[1] : `chunk-${artifactCount}`);
              fs.writeFileSync(path.join(uploadDir, filename), decoded);
            }
            artifactCount += 1;
            record.savedArtifact = true;
          }
        }
        return send(200, { state: 'ok', chunkSize: 8388608 });
      }

      // Permissive fallback so an unseen probe never wedges the build.
      return send(200, { state: 'ok' });
    });
    req.on('error', () => {
      res.statusCode = 500;
      res.end();
    });
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        requests,
        get artifactCount() {
          return artifactCount;
        },
        close: () => new Promise((closeResolve) => server.close(() => closeResolve())),
      });
    });
  });
}
