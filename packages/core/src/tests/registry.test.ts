import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { NpmRegistryClient } from '../index.js';

describe('NpmRegistryClient ETag + TTL cache', () => {
  it('serves cached responses within TTL, revalidates with If-None-Match, and refreshes on ETag change', async () => {
    let requestCount = 0;
    let lastIfNoneMatch: string | undefined;
    let currentEtag = '"etag-v1"';
    let currentTag = '1.0.0';

    const server = createServer((req, res) => {
      requestCount++;
      lastIfNoneMatch = req.headers['if-none-match'];
      if (lastIfNoneMatch === currentEtag) {
        res.statusCode = 304;
        res.setHeader('ETag', currentEtag);
        res.end();
        return;
      }

      const payload = JSON.stringify({
        name: 'demo-pkg',
        'dist-tags': { latest: currentTag },
        versions: {
          [currentTag]: { name: 'demo-pkg', version: currentTag },
        },
      });
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('ETag', currentEtag);
      res.end(payload);
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const registryUrl = `http://127.0.0.1:${addr.port}`;
    const cacheDir = await mkdtemp(join(tmpdir(), 'peerproof-reg-test-'));

    try {
      // 1. Cold fetch -> 200 OK
      const c1 = new NpmRegistryClient({ registryUrl, cacheDir, cacheTtlMs: 60_000 });
      const p1 = await c1.getPackument('demo-pkg');
      assert.equal(p1?.['dist-tags']?.latest, '1.0.0');
      assert.equal(requestCount, 1);

      // 2. Fresh cache instance within TTL -> zero HTTP requests
      const c2 = new NpmRegistryClient({ registryUrl, cacheDir, cacheTtlMs: 60_000 });
      const p2 = await c2.getPackument('demo-pkg');
      assert.equal(p2?.['dist-tags']?.latest, '1.0.0');
      assert.equal(requestCount, 1);

      // 3. Expired TTL with matching ETag -> sends If-None-Match, gets 304
      const c3 = new NpmRegistryClient({ registryUrl, cacheDir, cacheTtlMs: 0 });
      const p3 = await c3.getPackument('demo-pkg');
      assert.equal(p3?.['dist-tags']?.latest, '1.0.0');
      assert.equal(requestCount, 2);
      assert.equal(lastIfNoneMatch, '"etag-v1"');

      // 4. Server rotates ETag -> gets 200 OK and updates cache
      currentEtag = '"etag-v2"';
      currentTag = '2.0.0';
      const c4 = new NpmRegistryClient({ registryUrl, cacheDir, cacheTtlMs: 0 });
      const p4 = await c4.getPackument('demo-pkg');
      assert.equal(p4?.['dist-tags']?.latest, '2.0.0');
      assert.equal(requestCount, 3);
      assert.equal(lastIfNoneMatch, '"etag-v1"');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(cacheDir, { recursive: true, force: true });
    }
  });
});
