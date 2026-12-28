#!/usr/bin/env tsx

/**
 * Unit Tests: url-reader.ts
 *
 * Tests for URL fetching and markdown conversion.
 *
 * Uses real local HTTP servers instead of global-fetch mocks so the tests
 * exercise the actual undici + Agent dispatch pipeline — including the
 * Content-Encoding decompression path that was broken by issue #81.
 */

import { htmlToMarkdown } from '../../src/html-to-markdown.js';
import { strict as assert } from 'node:assert';
import * as http from 'node:http';
import * as net from 'node:net';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import * as zlib from 'node:zlib';
import { checkContentLength, fetchAndConvertToMarkdown } from '../../src/url-reader.js';
import {
  MAX_BYPARR_RESPONSE_BYTES,
  acquireBrowserSolverSolution,
  resolveBrowserSolverConfigs,
} from '../../src/browser-solver.js';
import { createUrlReaderLookup } from '../../src/proxy.js';
import { isUrlSecurityPolicyDnsError } from '../../src/url-security.js';
import { createUrlCacheKey, urlCache } from '../../src/cache.js';
import { testFunction, createTestResults, printTestSummary } from '../helpers/test-utils.js';
import { createMockServer, createMockServerWithTracking } from '../helpers/mock-server.js';
import { EnvManager } from '../helpers/env-utils.js';
import { createTextPdf } from '../helpers/pdf-fixtures.js';

const results = createTestResults();
const envManager = new EnvManager();
const require = createRequire(import.meta.url);
const dnsModule = require('node:dns') as typeof import('node:dns');
const TEST_PUBLIC_IP = '93.184.216.34';

// ─── local test-server helpers ───────────────────────────────────────────────

type ServerOpts = {
  status?: number;
  headers?: Record<string, string>;
  body?: string | Buffer;
  /** Destroy the socket immediately — simulates ECONNRESET / hard close. */
  closeImmediately?: boolean;
  /** Accept the connection but never write anything — simulates a hung server. */
  hangForever?: boolean;
};

interface TestServer {
  url: string;
  close: () => Promise<void>;
}

type ServerHandler = (req: http.IncomingMessage, res: http.ServerResponse) => void;
type ConnectProxyHandler = (authority: string, requestText: string) => {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
};

function startHttpServer(handler: ServerHandler): Promise<TestServer> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as net.AddressInfo;
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise<void>((res) => {
            server.closeAllConnections();
            server.close(() => res());
          }),
      });
    });

    server.once('error', reject);
  });
}

function startConnectProxyServer(handler: ConnectProxyHandler): Promise<TestServer> {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    const sockets = new Set<net.Socket>();
    server.on('connection', socket => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });

    server.on('connect', (req, socket) => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      socket.once('data', (data) => {
        const response = handler(req.url || '', data.toString('utf8'));
        const status = response.status ?? 200;
        const headers = {
          'content-type': 'text/html; charset=utf-8',
          ...response.headers,
        };
        const headerLines = Object.entries(headers)
          .map(([key, value]) => `${key}: ${value}`)
          .join('\r\n');
        socket.end(`HTTP/1.1 ${status} OK\r\n${headerLines}\r\n\r\n${response.body ?? ''}`);
      });
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as net.AddressInfo;
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise<void>((res) => {
            // closeAllConnections excludes upgraded CONNECT sockets.
            for (const socket of sockets) socket.destroy();
            server.closeAllConnections();
            server.close(() => res());
          }),
      });
    });

    server.once('error', reject);
  });
}

function startTestServer(opts: ServerOpts = {}): Promise<TestServer> {
  return startHttpServer((req, res) => {
      if (opts.closeImmediately) {
        req.socket.destroy();
        return;
      }
      if (opts.hangForever) {
        // keep the socket open but never send any bytes
        return;
      }
      const status = opts.status ?? 200;
      const headers: Record<string, string> = {
        'content-type': 'text/html; charset=utf-8',
        ...opts.headers,
      };
      res.writeHead(status, headers);
      res.end(opts.body ?? '');
  });
}

/**
 * Grab a free TCP port (open a server on port 0, record the assigned port,
 * then close it). Connecting to this port right after will get ECONNREFUSED.
 */
function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
    srv.once('error', reject);
  });
}

type MockDnsRecords = Record<string, Array<{ address: string; family: 4 | 6 }>>;

function installDnsLookupMock(recordsByHostname: MockDnsRecords): () => void {
  const originalLookup = dnsModule.lookup;

  (dnsModule as any).lookup = (hostname: string, options: any, callback?: any) => {
    const cb = typeof options === 'function' ? options : callback;
    if (net.isIP(hostname)) {
      return (originalLookup as any).call(dnsModule, hostname, options, callback);
    }

    const records = recordsByHostname[hostname];

    if (!records) {
      const err = new Error(`Mock DNS has no records for ${hostname}`) as NodeJS.ErrnoException;
      err.code = 'ENOTFOUND';
      cb(err);
      return;
    }

    if (options?.all) {
      cb(null, records);
      return;
    }

    const first = records[0];
    cb(null, first.address, first.family);
  };
  syncBuiltinESMExports();

  return () => {
    (dnsModule as any).lookup = originalLookup;
    syncBuiltinESMExports();
  };
}

// ─── tests ───────────────────────────────────────────────────────────────────

async function runTests() {
  console.log('🧪 Testing: url-reader.ts\n');
  const originalAllowPrivateUrls = process.env.MCP_HTTP_ALLOW_PRIVATE_URLS;
  process.env.MCP_HTTP_ALLOW_PRIVATE_URLS = 'true';

  // ── invalid URLs (blocked before any network call) ────────────────────────

  await testFunction('Error handling for invalid URL', async () => {
    const mockServer = createMockServer();

    try {
      await fetchAndConvertToMarkdown(mockServer as any, 'not-a-valid-url');
      assert.fail('Should have thrown URL format error');
    } catch (error: any) {
      assert.ok(error.message.includes('URL Format Error') || error.message.includes('Invalid URL'));
    }
  }, results);

  await testFunction('Various invalid URL formats', async () => {
    const mockServer = createMockServer();
    const invalidUrls = ['', 'not-a-url', 'invalid://protocol'];

    for (const invalidUrl of invalidUrls) {
      try {
        await fetchAndConvertToMarkdown(mockServer as any, invalidUrl);
        assert.fail(`Should have thrown error for invalid URL: ${invalidUrl}`);
      } catch (error: any) {
        assert.ok(
          error.message.includes('URL Format Error') ||
          error.message.includes('Invalid URL') ||
          error.name === 'MCPSearXNGError',
        );
      }
    }
  }, results);

  for (const provider of ['FLARESOLVERR_URL', 'BYPARR_URL']) {
    await testFunction(`${provider} consumes rendered HTML without a blocked replay and caches pagination`, async () => {
      urlCache.clear();
      let gets = 0;
      let heads = 0;
      let solves = 0;
      const target = await startHttpServer((req, res) => {
        if (req.method === 'GET') gets++;
        else heads++;
        res.writeHead(403);
        res.end();
      });
      const solver = await startHttpServer((req, res) => {
        req.resume();
        solves++;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', solution: {
          url: target.url, status: 200, cookies: [], userAgent: 'browser',
          headers: { 'Content-Type': 'text/html' },
          response: '<html><body><h1>Rendered page</h1><p>Browser-only content</p></body></html>',
        } }));
      });
      try {
        envManager.set(provider, solver.url);
        const result = await fetchAndConvertToMarkdown(createMockServer() as any, target.url);
        assert.ok(result.includes('Browser-only content'));
        const headings = await fetchAndConvertToMarkdown(createMockServer() as any, target.url, 1000, { readHeadings: true });
        assert.equal(headings, '# Rendered page');
        assert.equal(gets, 0);
        assert.equal(heads, 1);
        assert.equal(solves, 1);
      } finally {
        envManager.restore(); urlCache.clear();
        await solver.close(); await target.close();
      }
    }, results);
  }

  await testFunction('retryable primary replay failure advances once to Byparr rendered content', async () => {
    let gets = 0;
    let secondary = 0;
    const target = await startHttpServer((req, res) => {
      if (req.method === 'GET') gets++;
      res.writeHead(403); res.end();
    });
    const flare = await startHttpServer((req, res) => {
      req.resume(); res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', solution: { url: target.url, status: 200, cookies: [], userAgent: 'browser', response: '<html><body></body></html>' } }));
    });
    const byparr = await startHttpServer((req, res) => {
      req.resume(); secondary++; res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', solution: { url: target.url, status: 200, cookies: [], userAgent: 'browser', response: '<html><body>Secondary success</body></html>' } }));
    });
    try {
      envManager.set('FLARESOLVERR_URL', flare.url); envManager.set('BYPARR_URL', byparr.url);
      assert.ok((await fetchAndConvertToMarkdown(createMockServer() as any, target.url)).includes('Secondary success'));
      assert.equal(gets, 1); assert.equal(secondary, 1);
    } finally {
      envManager.restore(); urlCache.clear();
      await flare.close(); await byparr.close(); await target.close();
    }
  }, results);

  await testFunction('Byparr consumes explicit base64 PDF without replay', async () => {
    let gets = 0;
    const target = await startHttpServer((req, res) => {
      if (req.method === 'GET') gets++;
      res.writeHead(403); res.end();
    });
    const solver = await startHttpServer((req, res) => {
      req.resume(); res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', solution: {
        url: target.url, status: 200, cookies: [], userAgent: 'browser',
        headers: { 'content-type': 'application/pdf' },
        response: Buffer.from(createTextPdf(['Browser PDF content'])).toString('base64'),
      } }));
    });
    try {
      envManager.set('BYPARR_URL', solver.url);
      assert.ok((await fetchAndConvertToMarkdown(createMockServer() as any, target.url)).includes('Browser PDF content'));
      assert.equal(gets, 0);
    } finally {
      envManager.restore(); urlCache.clear(); await solver.close(); await target.close();
    }
  }, results);

  await testFunction('solver saturation returns busy without an unprotected direct fetch', async () => {
    let gets = 0;
    let notify!: () => void;
    const entered = new Promise<void>(resolve => { notify = resolve; });
    const target = await startHttpServer((req, res) => {
      if (req.method === 'GET') gets++;
      res.end();
    });
    const solver = await startHttpServer((req) => { req.resume(); notify(); });
    const controller = new AbortController();
    try {
      envManager.set('FLARESOLVERR_URL', solver.url);
      envManager.set('FLARESOLVERR_MAX_CONCURRENT_REQUESTS', '1');
      envManager.set('FLARESOLVERR_TIMEOUT_MS', '20');
      const server = createMockServer() as any;
      const held = acquireBrowserSolverSolution(server, resolveBrowserSolverConfigs(server)[0], new URL(target.url), controller.signal);
      const cancelled = assert.rejects(held, { name: 'AbortError' });
      await entered;
      await assert.rejects(fetchAndConvertToMarkdown(server, target.url), /solver is busy/);
      assert.equal(gets, 0);
      assert.equal(urlCache.getStats().size, 0);
      controller.abort(); await cancelled;
    } finally {
      controller.abort(); envManager.restore(); urlCache.clear(); await solver.close(); await target.close();
    }
  }, results);

  await testFunction('replay status classification respects rate limits and persistent client failures', async () => {
    for (const scenario of [
      { status: 403, retry: true }, { status: 408, retry: true }, { status: 503, retry: true },
      { status: 404, retry: false }, { status: 401, retry: false }, { status: 429, retry: false },
      { status: 503, retry: false, retryAfter: '60' },
    ]) {
      let secondary = 0;
      const target = await startHttpServer((req, res) => {
        res.writeHead(scenario.status, scenario.retryAfter ? { 'retry-after': scenario.retryAfter } : {}); res.end();
      });
      const flare = await startHttpServer((req, res) => {
        req.resume(); res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', solution: { url: target.url, status: 200, cookies: [], userAgent: 'browser' } }));
      });
      const byparr = await startHttpServer((req, res) => {
        req.resume(); secondary++; res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', solution: { url: target.url, status: 200, cookies: [], userAgent: 'browser', response: '<html>Recovered</html>' } }));
      });
      try {
        envManager.set('FLARESOLVERR_URL', flare.url); envManager.set('BYPARR_URL', byparr.url);
        const read = fetchAndConvertToMarkdown(createMockServer() as any, target.url);
        if (scenario.retry) assert.ok((await read).includes('Recovered'));
        else await assert.rejects(read, error => error instanceof Error && error.message.includes(String(scenario.status)));
        assert.equal(secondary, scenario.retry ? 1 : 0);
      } finally {
        envManager.restore(); urlCache.clear(); await flare.close(); await byparr.close(); await target.close();
      }
    }
  }, results);

  await testFunction('a stalled replay body fails over after its independent timeout', async () => {
    const target = await startHttpServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      if (req.method === 'HEAD') res.end();
      else res.write('<html>partial');
    });
    const flare = await startHttpServer((req, res) => {
      req.resume(); res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', solution: { url: target.url, status: 200, cookies: [], userAgent: 'browser' } }));
    });
    const byparr = await startHttpServer((req, res) => {
      req.resume(); res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', solution: { url: target.url, status: 200, cookies: [], userAgent: 'browser', response: '<html>Complete secondary</html>' } }));
    });
    try {
      envManager.set('FLARESOLVERR_URL', flare.url); envManager.set('BYPARR_URL', byparr.url);
      const result = await fetchAndConvertToMarkdown(createMockServer() as any, target.url, 40);
      assert.ok(result.includes('Complete secondary')); assert.ok(!result.includes('partial'));
      assert.equal(urlCache.get(createUrlCacheKey(new URL(target.url), { provider: 'flaresolverr' })), null);
      envManager.delete('BYPARR_URL'); urlCache.clear();
      await assert.rejects(fetchAndConvertToMarkdown(createMockServer() as any, target.url, 40), /Timeout Error/);
    } finally { envManager.restore(); urlCache.clear(); await flare.close(); await byparr.close(); await target.close(); }
  }, results);

  await testFunction('terminal binary and empty-conversion replay results match direct reads without failover', async () => {
    for (const scenario of [
      { type: 'image/png', body: 'binary fixture' },
      { type: 'text/html', body: '<html><body></body></html>' },
    ]) {
      let secondary = 0;
      const target = await startHttpServer((req, res) => {
        res.writeHead(200, { 'content-type': scenario.type }); res.end(req.method === 'HEAD' ? '' : scenario.body);
      });
      const flare = await startHttpServer((req, res) => {
        req.resume(); res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', solution: { url: target.url, status: 200, cookies: [], userAgent: 'browser' } }));
      });
      const byparr = await startHttpServer((req, res) => { req.resume(); secondary++; res.writeHead(503); res.end(); });
      try {
        const server = createMockServer() as any;
        const direct = await fetchAndConvertToMarkdown(server, target.url);
        envManager.set('FLARESOLVERR_URL', flare.url); envManager.set('BYPARR_URL', byparr.url);
        assert.equal(await fetchAndConvertToMarkdown(server, target.url), direct);
        assert.equal(secondary, 0);
      } finally { envManager.restore(); urlCache.clear(); await flare.close(); await byparr.close(); await target.close(); }
    }
  }, results);

  await testFunction('browser wrappers preserve image JSON and plain-text replay behavior', async () => {
    for (const scenario of [
      { type: 'image/png', body: 'image fixture', wrapper: '<html><body><img src="https://example.com/image.png"></body></html>' },
      { type: 'application/json', body: '{"value":42}', wrapper: '<html><body><pre>{"value":42}</pre></body></html>' },
      { type: 'text/plain', body: 'Plain text fixture', wrapper: '<html><body><pre>Plain text fixture</pre></body></html>' },
    ]) {
      const target = await startHttpServer((req, res) => {
        res.writeHead(200, { 'content-type': scenario.type }); res.end(req.method === 'HEAD' ? '' : scenario.body);
      });
      const flare = await startHttpServer((req, res) => {
        req.resume(); res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', solution: { url: target.url, status: 200, cookies: [], userAgent: 'browser', response: scenario.wrapper } }));
      });
      try {
        const server = createMockServer() as any;
        const direct = await fetchAndConvertToMarkdown(server, target.url);
        envManager.set('FLARESOLVERR_URL', flare.url);
        assert.equal(await fetchAndConvertToMarkdown(server, target.url), direct);
      } finally { envManager.restore(); urlCache.clear(); await flare.close(); await target.close(); }
    }
  }, results);

  await testFunction('rendered content is withheld when the final hostname resolves private after solving', async () => {
    const records: MockDnsRecords = { 'public.example': [{ address: TEST_PUBLIC_IP, family: 4 }] };
    const restoreDns = installDnsLookupMock(records);
    let gets = 0;
    const proxy = await startConnectProxyServer((_authority, request) => {
      if (request.startsWith('GET')) gets++;
      return { status: 200, body: '' };
    });
    const solver = await startHttpServer((req, res) => {
      req.resume(); records['public.example'] = [{ address: '127.0.0.1', family: 4 }];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', solution: { url: 'http://public.example/page', status: 200, cookies: [], userAgent: 'browser', response: '<html><body>Private content</body></html>' } }));
    });
    try {
      envManager.delete('MCP_HTTP_ALLOW_PRIVATE_URLS');
      envManager.set('FLARESOLVERR_URL', solver.url); envManager.set('URL_READER_HTTP_PROXY', proxy.url);
      await assert.rejects(fetchAndConvertToMarkdown(createMockServer() as any, 'http://public.example/page'), /blocked by security policy/);
      assert.equal(gets, 0); assert.equal(urlCache.getStats().size, 0);
    } finally { restoreDns(); envManager.restore(); urlCache.clear(); await solver.close(); await proxy.close(); }
  }, results);

  await testFunction('malformed solver PDF fails closed without replay or caching', async () => {
    let gets = 0;
    const target = await startHttpServer((req, res) => { if (req.method === 'GET') gets++; res.end(); });
    const solver = await startHttpServer((req, res) => {
      req.resume(); res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', solution: { url: target.url, status: 200, cookies: [], userAgent: 'browser', contentType: 'application/pdf', response: 'bm90IGEgcGRm' } }));
    });
    try {
      envManager.set('BYPARR_URL', solver.url);
      await assert.rejects(fetchAndConvertToMarkdown(createMockServer() as any, target.url), /invalid PDF/);
      assert.equal(gets, 0); assert.equal(urlCache.getStats().size, 0);
    } finally { envManager.restore(); urlCache.clear(); await solver.close(); await target.close(); }
  }, results);

  // ── network-error wrapping ────────────────────────────────────────────────

  await testFunction('configured FlareSolverr session is replayed with its user agent and cookies', async () => {
    urlCache.clear();
    let targetGetCount = 0;
    let targetGetPath = '';
    let receivedUserAgent = '';
    let receivedCookie = '';
    const target = await startHttpServer((req, res) => {
      const isHeadRequest = req.method === 'HEAD';
      if (!isHeadRequest) {
        targetGetCount++;
        targetGetPath = req.url as string;
        receivedUserAgent = req.headers['user-agent'] as string;
        receivedCookie = req.headers.cookie as string;
      }
      if (isHeadRequest) {
        res.writeHead(403, {
          'content-type': 'text/html; charset=utf-8',
        });
        res.end();
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
      });
      res.end('<html><body><h1>Solved page</h1></body></html>');
    });
    let solverRequest: Record<string, unknown> | null = null;
    const solver = await startHttpServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        solverRequest = JSON.parse(body) as Record<string, unknown>;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          status: 'ok',
          solution: {
            url: `${target.url}/solver-final`,
            status: 200,
            cookies: [{
              name: 'cf_clearance',
              value: 'clearance-token',
              domain: '127.0.0.1',
              path: '/',
            }],
            userAgent: 'flaresolverr-browser-agent',
          },
        }));
      });
    });

    try {
      envManager.set('FLARESOLVERR_URL', solver.url);
      envManager.set('NO_PROXY', '127.0.0.1');
      const requestedUrl = `${target.url}/original`;
      const result = await fetchAndConvertToMarkdown(createMockServer() as any, requestedUrl);

      assert.ok(result.includes('# Solved page'));
      assert.equal(targetGetCount, 1);
      assert.equal(targetGetPath, '/original');
      assert.equal(receivedUserAgent, 'flaresolverr-browser-agent');
      assert.equal(receivedCookie, 'cf_clearance=clearance-token');
      assert.equal(solverRequest?.cmd, 'request.get');
      assert.equal(solverRequest?.url, requestedUrl);
      assert.equal(solverRequest?.returnOnlyCookies, false);
    } finally {
      envManager.restore();
      urlCache.clear();
      await solver.close();
      await target.close();
    }
  }, results);

  await testFunction('transient FlareSolverr failure falls back once to the direct fetch path', async () => {
    urlCache.clear();
    let targetGetCount = 0;
    let targetHeadCount = 0;
    const target = await startHttpServer((req, res) => {
      if (req.method === 'GET') {
        targetGetCount++;
      } else if (req.method === 'HEAD') {
        targetHeadCount++;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(req.method === 'HEAD' ? '' : '<html><body><h1>Direct fallback</h1></body></html>');
    });
    let solverPostCount = 0;
    const solver = await startHttpServer((req, res) => {
      if (req.method === 'POST') {
        solverPostCount++;
      }
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end('unavailable');
    });

    try {
      envManager.set('FLARESOLVERR_URL', solver.url);
      envManager.set('NO_PROXY', '127.0.0.1');
      const result = await fetchAndConvertToMarkdown(createMockServer() as any, target.url);

      assert.ok(result.includes('# Direct fallback'));
      assert.equal(solverPostCount, 1);
      assert.equal(targetGetCount, 1);
      assert.equal(targetHeadCount, 1);
      assert.equal(urlCache.getStats().size, 0);
    } finally {
      envManager.restore();
      urlCache.clear();
      await solver.close();
      await target.close();
    }
  }, results);

  await testFunction('final malformed, top-level-error, and oversized responses direct-fetch once', async () => {
    const scenarios = [
      { name: 'malformed', body: '{"status":' },
      { name: 'top-level-error', body: JSON.stringify({ status: 'error' }) },
      {
        name: 'oversized',
        body: JSON.stringify({
          status: 'error',
          response: 'x'.repeat(MAX_BYPARR_RESPONSE_BYTES + 1024),
        }),
      },
    ];

    for (const scenario of scenarios) {
      urlCache.clear();
      let targetGets = 0;
      let flarePosts = 0;
      let byparrPosts = 0;
      const target = await startHttpServer((req, res) => {
        if (req.method === 'GET') {
          targetGets++;
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(req.method === 'HEAD' ? '' : '<h1>Dual direct fallback</h1>');
      });
      const flare = await startHttpServer((_req, res) => {
        flarePosts++;
        res.writeHead(503);
        res.end();
      });
      const byparr = await startHttpServer((_req, res) => {
        byparrPosts++;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(scenario.body);
      });

      try {
        envManager.set('FLARESOLVERR_URL', flare.url);
        envManager.set('BYPARR_URL', byparr.url);
        envManager.set('NO_PROXY', '127.0.0.1');
        const result = await fetchAndConvertToMarkdown(
          createMockServer() as any,
          target.url,
        );
        assert.ok(result.includes('# Dual direct fallback'), scenario.name);
        assert.equal(flarePosts, 1, scenario.name);
        assert.equal(byparrPosts, 1, scenario.name);
        assert.equal(targetGets, 1, scenario.name);
        assert.equal(urlCache.getStats().size, 0, scenario.name);
      } finally {
        await byparr.close();
        await flare.close();
        await target.close();
      }
    }
    envManager.restore();
    urlCache.clear();
  }, results);

  await testFunction('solver-service retry delay allows Byparr and caches only the winning provider', async () => {
    urlCache.clear();
    let targetHeadCount = 0;
    let targetGetCount = 0;
    let receivedUserAgent = '';
    let receivedCookie = '';
    const target = await startHttpServer((req, res) => {
      if (req.method === 'HEAD') {
        targetHeadCount++;
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end();
        return;
      }
      targetGetCount++;
      receivedUserAgent = req.headers['user-agent'] ?? '';
      receivedCookie = req.headers.cookie ?? '';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><body><h1>Byparr winner</h1></body></html>');
    });
    let flarePosts = 0;
    const flare = await startHttpServer((_req, res) => {
      flarePosts++;
      res.writeHead(503, { 'retry-after': '60' });
      res.end();
    });
    let byparrPosts = 0;
    const byparr = await startHttpServer((req, res) => {
      byparrPosts++;
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const request = JSON.parse(body) as { url: string };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          status: 'ok',
          solution: {
            url: request.url,
            status: 200,
            cookies: [{ name: 'cf_clearance', value: 'byparr-cookie', domain: '127.0.0.1', path: '/' }],
            userAgent: 'byparr-winner-agent',
          },
        }));
      });
    });

    try {
      envManager.set('FLARESOLVERR_URL', flare.url);
      envManager.set('BYPARR_URL', byparr.url);
      envManager.set('NO_PROXY', '127.0.0.1');
      const first = await fetchAndConvertToMarkdown(createMockServer() as any, target.url);
      const second = await fetchAndConvertToMarkdown(createMockServer() as any, target.url);

      assert.ok(first.includes('# Byparr winner'));
      assert.equal(second, first);
      assert.equal(flarePosts, 1);
      assert.equal(byparrPosts, 1);
      assert.equal(targetHeadCount, 1);
      assert.equal(targetGetCount, 1);
      assert.equal(receivedUserAgent, 'byparr-winner-agent');
      assert.equal(receivedCookie, 'cf_clearance=byparr-cookie');
      assert.equal(
        urlCache.get(createUrlCacheKey(new URL(target.url), { provider: 'flaresolverr' })),
        null,
      );
      assert.notEqual(
        urlCache.get(createUrlCacheKey(new URL(target.url), { provider: 'byparr' })),
        null,
      );
    } finally {
      envManager.restore();
      urlCache.clear();
      await byparr.close();
      await flare.close();
      await target.close();
    }
  }, results);

  await testFunction('cancellation discards a partial solver-backed body and writes no cache entry', async () => {
    urlCache.clear();
    let targetGetCount = 0;
    const target = await startHttpServer((req, res) => {
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end();
        return;
      }
      targetGetCount++;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.write('<html><body><h1>partial');
    });
    const solver = await startHttpServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        const request = JSON.parse(body) as { url: string };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          status: 'ok',
          solution: {
            url: request.url,
            status: 200,
            cookies: [],
            userAgent: 'solver-agent',
          },
        }));
      });
    });
    const controller = new AbortController();

    try {
      envManager.set('FLARESOLVERR_URL', solver.url);
      envManager.set('NO_PROXY', '127.0.0.1');
      const pending = fetchAndConvertToMarkdown(
        createMockServer() as any,
        target.url,
        10_000,
        {},
        controller.signal,
      );
      while (targetGetCount < 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      controller.abort(new DOMException('cancelled body', 'AbortError'));
      await assert.rejects(pending, /cancelled body/u);
      assert.equal(urlCache.getStats().size, 0);
    } finally {
      envManager.restore();
      urlCache.clear();
      await solver.close();
      await target.close();
    }
  }, results);

  await testFunction('solver cache entries are isolated from direct URL cache entries', async () => {
    urlCache.clear();
    let targetBody = '<html><body><h1>Direct version</h1></body></html>';
    const target = await startHttpServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(req.method === 'HEAD' ? '' : targetBody);
    });
    let solverPostCount = 0;
    const solver = await startHttpServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        solverPostCount++;
        const request = JSON.parse(body) as { url: string };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          status: 'ok',
          solution: {
            url: request.url,
            status: 200,
            cookies: [],
            userAgent: 'solver-agent',
          },
        }));
      });
    });

    try {
      envManager.delete('FLARESOLVERR_URL');
      envManager.set('NO_PROXY', '127.0.0.1');
      const direct = await fetchAndConvertToMarkdown(createMockServer() as any, target.url);
      assert.ok(direct.includes('# Direct version'));

      targetBody = '<html><body><h1>Solver version</h1></body></html>';
      envManager.set('FLARESOLVERR_URL', solver.url);
      const solved = await fetchAndConvertToMarkdown(createMockServer() as any, target.url);
      const cachedSolved = await fetchAndConvertToMarkdown(createMockServer() as any, target.url);

      assert.ok(solved.includes('# Solver version'));
      assert.equal(cachedSolved, solved);
      assert.equal(solverPostCount, 1);
    } finally {
      envManager.restore();
      urlCache.clear();
      await solver.close();
      await target.close();
    }
  }, results);

  await testFunction('persistent non-success solver status is surfaced without a direct replay', async () => {
    urlCache.clear();
    let targetGetCount = 0;
    const target = await startHttpServer((req, res) => {
      if (req.method === 'GET') {
        targetGetCount++;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end();
    });
    const solver = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        status: 'ok',
        solution: {
          url: target.url,
          status: 404,
          cookies: [],
          userAgent: 'solver-agent',
        },
      }));
    });
    let byparrPostCount = 0;
    const byparr = await startHttpServer((_req, res) => {
      byparrPostCount++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end();
    });

    try {
      envManager.set('FLARESOLVERR_URL', solver.url);
      envManager.set('BYPARR_URL', byparr.url);
      envManager.set('NO_PROXY', '127.0.0.1');
      await assert.rejects(
        fetchAndConvertToMarkdown(createMockServer() as any, target.url),
        /404/u,
      );
      assert.equal(targetGetCount, 0);
      assert.equal(byparrPostCount, 0);
    } finally {
      envManager.restore();
      urlCache.clear();
      await byparr.close();
      await solver.close();
      await target.close();
    }
  }, results);

  await testFunction('hostname-divergent solver solutions fail closed before replay', async () => {
    urlCache.clear();
    let targetGetCount = 0;
    const target = await startHttpServer((req, res) => {
      if (req.method === 'GET') {
        targetGetCount++;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end();
    });
    const targetPort = new URL(target.url).port;
    const solver = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        status: 'ok',
        solution: {
          url: `http://localhost:${targetPort}/`,
          status: 200,
          cookies: [],
          userAgent: 'solver-agent',
        },
      }));
    });
    let byparrPostCount = 0;
    const byparr = await startHttpServer((_req, res) => {
      byparrPostCount++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end();
    });

    try {
      envManager.set('FLARESOLVERR_URL', solver.url);
      envManager.set('BYPARR_URL', byparr.url);
      envManager.set('NO_PROXY', '127.0.0.1,localhost');
      await assert.rejects(
        fetchAndConvertToMarkdown(createMockServer() as any, target.url),
        /different or unsupported hostname/iu,
      );
      assert.equal(targetGetCount, 0);
      assert.equal(byparrPostCount, 0);
    } finally {
      envManager.restore();
      urlCache.clear();
      await byparr.close();
      await solver.close();
      await target.close();
    }
  }, results);

  await testFunction('URL security policy blocks a target before contacting FlareSolverr', async () => {
    urlCache.clear();
    let solverPostCount = 0;
    const target = await startTestServer();
    const solver = await startHttpServer((_req, res) => {
      solverPostCount++;
      res.writeHead(500);
      res.end();
    });

    try {
      envManager.delete('MCP_HTTP_ALLOW_PRIVATE_URLS');
      envManager.set('FLARESOLVERR_URL', solver.url);
      envManager.set('NO_PROXY', '127.0.0.1');
      await assert.rejects(
        fetchAndConvertToMarkdown(createMockServer() as any, target.url),
        /not allowed|security/iu,
      );
      assert.equal(solverPostCount, 0);
    } finally {
      envManager.restore();
      urlCache.clear();
      await solver.close();
      await target.close();
    }
  }, results);

  await testFunction('oversized target HEAD response is rejected before contacting FlareSolverr', async () => {
    urlCache.clear();
    let targetGetCount = 0;
    const target = await startHttpServer((req, res) => {
      if (req.method === 'GET') {
        targetGetCount++;
      }
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': '100',
      });
      res.end();
    });
    let solverPostCount = 0;
    const solver = await startHttpServer((_req, res) => {
      solverPostCount++;
      res.writeHead(500);
      res.end();
    });

    try {
      envManager.set('FLARESOLVERR_URL', solver.url);
      envManager.set('URL_READ_MAX_CONTENT_LENGTH_BYTES', '8');
      envManager.set('NO_PROXY', '127.0.0.1');
      const result = await fetchAndConvertToMarkdown(createMockServer() as any, target.url);

      assert.ok(result.includes('Content too large'));
      assert.equal(solverPostCount, 0);
      assert.equal(targetGetCount, 0);
    } finally {
      envManager.restore();
      urlCache.clear();
      await solver.close();
      await target.close();
    }
  }, results);

  await testFunction('Network error handling', async () => {
    const mockServer = createMockServer();
    // Obtain a free port then release it — connecting right after yields ECONNREFUSED.
    const port = await getFreePort();
    try {
      await fetchAndConvertToMarkdown(mockServer as any, `http://127.0.0.1:${port}`);
      assert.fail('Should have thrown a network error');
    } catch (error: any) {
      assert.ok(
        error.message.includes('Network Error') ||
        error.message.includes('Connection') ||
        error.name === 'MCPSearXNGError',
        `Unexpected error: ${error.message}`,
      );
    }
  }, results);

  // ── HTTP error status codes ───────────────────────────────────────────────

  await testFunction('HTTP error status codes', async () => {
    const mockServer = createMockServer();
    const statusCodes = [404, 403, 500, 502, 503, 429];

    for (const statusCode of statusCodes) {
      const { url, close } = await startTestServer({
        status: statusCode,
        body: `Error ${statusCode} response body`,
      });
      try {
        await fetchAndConvertToMarkdown(mockServer as any, url);
        assert.fail(`Should have thrown server error for status ${statusCode}`);
      } catch (error: any) {
        assert.ok(
          error.message.includes('Server Error') ||
          error.message.includes(`${statusCode}`) ||
          error.name === 'MCPSearXNGError',
          `Unexpected error for ${statusCode}: ${error.message}`,
        );
      } finally {
        await close();
      }
    }
  }, results);

  // ── timeout ───────────────────────────────────────────────────────────────

  await testFunction('Timeout handling', async () => {
    const mockServer = createMockServer();
    const { url, close } = await startTestServer({ hangForever: true });
    try {
      await fetchAndConvertToMarkdown(mockServer as any, url, 100);
      assert.fail('Should have thrown timeout error');
    } catch (error: any) {
      assert.ok(
        error.message.includes('Timeout Error') ||
        error.message.includes('timeout') ||
        error.name === 'MCPSearXNGError',
        `Unexpected error: ${error.message}`,
      );
    } finally {
      await close();
    }
  }, results);

  await testFunction('SEARCH_USER_AGENT does not override USER_AGENT for URL reads', async () => {
    envManager.set('SEARCH_USER_AGENT', 'SearchBot/2.0');
    envManager.set('USER_AGENT', 'GlobalBot/1.0');
    envManager.delete('URL_READER_USER_AGENT');
    const mockServer = createMockServer();
    const seenUserAgents: string[] = [];
    const { url, close } = await startHttpServer((req, res) => {
      seenUserAgents.push(req.headers['user-agent'] ?? '');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><body><h1>Readable</h1></body></html>');
    });

    try {
      await fetchAndConvertToMarkdown(mockServer as any, url);

      assert.ok(seenUserAgents.length > 0, 'Expected the URL reader to make a request');
      assert.ok(seenUserAgents.every((userAgent) => userAgent === 'GlobalBot/1.0'));
    } finally {
      await close();
      envManager.restore();
    }
  }, results);

  await testFunction('URL_READER_USER_AGENT still overrides USER_AGENT when SEARCH_USER_AGENT is set', async () => {
    envManager.set('SEARCH_USER_AGENT', 'SearchBot/2.0');
    envManager.set('USER_AGENT', 'GlobalBot/1.0');
    envManager.set('URL_READER_USER_AGENT', 'ReaderBot/3.0');
    const mockServer = createMockServer();
    const seenUserAgents: string[] = [];
    const { url, close } = await startHttpServer((req, res) => {
      seenUserAgents.push(req.headers['user-agent'] ?? '');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><body><h1>Readable</h1></body></html>');
    });

    try {
      await fetchAndConvertToMarkdown(mockServer as any, url);

      assert.ok(seenUserAgents.length > 0, 'Expected the URL reader to make a request');
      assert.ok(seenUserAgents.every((userAgent) => userAgent === 'ReaderBot/3.0'));
    } finally {
      await close();
      envManager.restore();
    }
  }, results);

  // ── HEAD content-length preflight ─────────────────────────────────────────

  await testFunction('HEAD preflight returns Content-Length when present', async () => {
    const mockServer = createMockServer();
    const { url, close } = await startHttpServer((req, res) => {
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'content-length': '1234' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><body>GET fallback</body></html>');
    });

    try {
      const contentLength = await checkContentLength(mockServer as any, url, 1000);
      assert.equal(contentLength, 1234);
    } finally {
      await close();
    }
  }, results);

  await testFunction('HEAD preflight returns null when Content-Length is absent', async () => {
    const mockServer = createMockServer();
    const { url, close } = await startHttpServer((req, res) => {
      if (req.method === 'HEAD') {
        res.writeHead(200);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><body>GET fallback</body></html>');
    });

    try {
      const contentLength = await checkContentLength(mockServer as any, url, 1000);
      assert.equal(contentLength, null);
    } finally {
      await close();
    }
  }, results);

  await testFunction('HEAD preflight failure is non-fatal and returns null', async () => {
    const mockServer = createMockServer();
    const port = await getFreePort();

    const contentLength = await checkContentLength(mockServer as any, `http://127.0.0.1:${port}`, 100);

    assert.equal(contentLength, null);
  }, results);

  await testFunction('HEAD preflight blocks GET when Content-Length exceeds URL_READ_MAX_CONTENT_LENGTH_BYTES', async () => {
    const mockServer = createMockServer();
    urlCache.clear();
    envManager.set('URL_READ_MAX_CONTENT_LENGTH_BYTES', '100');

    const seenMethods: string[] = [];
    const { url, close } = await startHttpServer((req, res) => {
      seenMethods.push(req.method || 'UNKNOWN');
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'content-length': '101' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><body><h1>Should not download</h1></body></html>');
    });

    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url);
      assert.ok(result.includes('Content too large'));
      // Small sizes render as exact bytes, not a misleading "0.00 MB".
      assert.ok(result.includes('101 bytes'), `Expected exact byte count, got: ${result}`);
      assert.ok(result.includes('100 bytes'), `Expected exact limit in bytes, got: ${result}`);
      // Message must state readHeadings/section cannot bypass the cap...
      assert.ok(result.includes('cannot fetch a page over the size cap'), `Expected disclaimer, got: ${result}`);
      // ...and name the env var that actually raises the limit.
      assert.ok(result.includes('URL_READ_MAX_CONTENT_LENGTH_BYTES'), `Expected env var hint, got: ${result}`);
      assert.deepEqual(seenMethods, ['HEAD']);
    } finally {
      await close();
      envManager.restore();
      urlCache.clear();
    }
  }, results);

  await testFunction('HEAD preflight allows GET when Content-Length is within limit', async () => {
    const mockServer = createMockServer();
    urlCache.clear();
    envManager.set('URL_READ_MAX_CONTENT_LENGTH_BYTES', '1000');

    const seenMethods: string[] = [];
    const { url, close } = await startHttpServer((req, res) => {
      seenMethods.push(req.method || 'UNKNOWN');
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'content-length': '1000' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><body><h1>Allowed Content</h1></body></html>');
    });

    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url);
      assert.ok(result.includes('Allowed Content'));
      assert.deepEqual(seenMethods, ['HEAD', 'GET']);
    } finally {
      await close();
      envManager.restore();
      urlCache.clear();
    }
  }, results);

  await testFunction('Streaming GET body without Content-Length is capped', async () => {
    const mockServer = createMockServer();
    urlCache.clear();
    envManager.set('URL_READ_MAX_CONTENT_LENGTH_BYTES', '64');

    const seenMethods: string[] = [];
    const { url, close } = await startHttpServer((req, res) => {
      seenMethods.push(req.method || 'UNKNOWN');
      if (req.method === 'HEAD') {
        res.writeHead(200);
        res.end();
        return;
      }

      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.write('<html><body><h1>Chunked</h1>');
      res.write('x'.repeat(128));
      res.end('</body></html>');
    });

    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url);
      assert.ok(result.includes('Content too large'), `Expected content-too-large message, got: ${result}`);
      assert.deepEqual(seenMethods, ['HEAD', 'GET']);
    } finally {
      await close();
      envManager.restore();
      urlCache.clear();
    }
  }, results);

  await testFunction('Streaming GET body with understated HEAD Content-Length is capped', async () => {
    const mockServer = createMockServer();
    urlCache.clear();
    envManager.set('URL_READ_MAX_CONTENT_LENGTH_BYTES', '64');

    const seenMethods: string[] = [];
    const { url, close } = await startHttpServer((req, res) => {
      seenMethods.push(req.method || 'UNKNOWN');
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'content-length': '10' });
        res.end();
        return;
      }

      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.write('<html><body><h1>Understated</h1>');
      res.write('x'.repeat(128));
      res.end('</body></html>');
    });

    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url);
      assert.ok(result.includes('Content too large'), `Expected content-too-large message, got: ${result}`);
      assert.deepEqual(seenMethods, ['HEAD', 'GET']);
    } finally {
      await close();
      envManager.restore();
      urlCache.clear();
    }
  }, results);

  await testFunction('Streaming GET body just under limit is returned in full', async () => {
    const mockServer = createMockServer();
    urlCache.clear();
    envManager.set('URL_READ_MAX_CONTENT_LENGTH_BYTES', '128');

    const html = '<html><body><h1>Within Limit</h1><p>Complete body.</p></body></html>';
    const { url, close } = await startHttpServer((req, res) => {
      if (req.method === 'HEAD') {
        res.writeHead(200);
        res.end();
        return;
      }

      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
    });

    try {
      assert.ok(Buffer.byteLength(html, 'utf8') < 128, 'Test body must stay below configured cap');
      const result = await fetchAndConvertToMarkdown(mockServer as any, url);
      assert.ok(result.includes('Within Limit'), `Expected converted content, got: ${result}`);
      assert.ok(result.includes('Complete body'), `Expected complete converted body, got: ${result}`);
    } finally {
      await close();
      envManager.restore();
      urlCache.clear();
    }
  }, results);

  await testFunction('Over-limit streaming GET result is not cached', async () => {
    const mockServer = createMockServer();
    urlCache.clear();
    envManager.set('URL_READ_MAX_CONTENT_LENGTH_BYTES', '64');

    let headCount = 0;
    let getCount = 0;
    const { url, close } = await startHttpServer((req, res) => {
      if (req.method === 'HEAD') {
        headCount++;
        res.writeHead(200);
        res.end();
        return;
      }

      getCount++;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.write('<html><body><h1>Not cached</h1>');
      res.write('x'.repeat(128));
      res.end('</body></html>');
    });

    try {
      const first = await fetchAndConvertToMarkdown(mockServer as any, url);
      const second = await fetchAndConvertToMarkdown(mockServer as any, url);

      assert.ok(first.includes('Content too large'), `Expected first read to be capped, got: ${first}`);
      assert.ok(second.includes('Content too large'), `Expected second read to be capped, got: ${second}`);
      assert.equal(headCount, 2, 'Second over-limit read should repeat HEAD instead of using cache');
      assert.equal(getCount, 2, 'Second over-limit read should re-fetch instead of using cache');
    } finally {
      await close();
      envManager.restore();
      urlCache.clear();
    }
  }, results);

  await testFunction('Oversized HTTP error response body is capped', async () => {
    const mockServer = createMockServer();
    urlCache.clear();
    envManager.set('URL_READ_MAX_CONTENT_LENGTH_BYTES', '64');

    let chunksWritten = 0;
    let responseClosed = false;
    let resolveResponseClosed: () => void = () => {};
    const responseClosedPromise = new Promise<void>((resolve) => {
      resolveResponseClosed = resolve;
    });
    const totalChunks = 100;
    const { url, close } = await startHttpServer((req, res) => {
      if (req.method === 'HEAD') {
        res.writeHead(500);
        res.end();
        return;
      }

      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.on('close', () => {
        responseClosed = true;
        resolveResponseClosed();
      });

      const writeNext = () => {
        if (res.destroyed || chunksWritten >= totalChunks) {
          res.end();
          return;
        }

        chunksWritten++;
        res.write('x'.repeat(32));
        setImmediate(writeNext);
      };

      writeNext();
    });

    try {
      await fetchAndConvertToMarkdown(mockServer as any, url);
      assert.fail('Expected server error');
    } catch (error: any) {
      assert.ok(
        error.message.includes('Website Error (500)') || error.name === 'MCPSearXNGError',
        `Expected server error, got: ${error.message}`,
      );
      await Promise.race([
        responseClosedPromise,
        new Promise<void>((resolve) => setTimeout(resolve, 50)),
      ]);
      assert.ok(responseClosed, 'Expected response stream to be closed');
      assert.ok(chunksWritten < totalChunks, `Expected capped error-body read, wrote all ${chunksWritten} chunks`);
    } finally {
      await close();
      envManager.restore();
      urlCache.clear();
    }
  }, results);

  await testFunction('Invalid URL_READ_MAX_CONTENT_LENGTH_BYTES falls back to default cap', async () => {
    const mockServer = createMockServer();
    urlCache.clear();
    envManager.set('URL_READ_MAX_CONTENT_LENGTH_BYTES', 'not-a-number');

    const seenMethods: string[] = [];
    const { url, close } = await startHttpServer((req, res) => {
      seenMethods.push(req.method || 'UNKNOWN');
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'content-length': String(6 * 1024 * 1024) });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><body><h1>Should not download</h1></body></html>');
    });

    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url);
      assert.ok(result.includes('Content too large'));
      assert.deepEqual(seenMethods, ['HEAD']);
    } finally {
      await close();
      envManager.restore();
      urlCache.clear();
    }
  }, results);

  await testFunction('URL_READ_MAX_CONTENT_LENGTH_BYTES rejects a numeric prefix with a suffix', async () => {
    const { server: mockServer, getLoggingCalls } = createMockServerWithTracking();
    urlCache.clear();
    envManager.set('URL_READ_MAX_CONTENT_LENGTH_BYTES', '5MB');

    const seenMethods: string[] = [];
    const { url, close } = await startHttpServer((req, res) => {
      seenMethods.push(req.method || 'UNKNOWN');
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'content-length': '6' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><body><h1>Readable Content</h1></body></html>');
    });

    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url);
      assert.ok(result.includes('Readable Content'), `Expected default limit to allow the read, got: ${result}`);
      assert.deepEqual(seenMethods, ['HEAD', 'GET']);
      assert.ok(
        getLoggingCalls().some((entry: any) =>
          entry.level === 'warning'
          && entry.data?.message?.includes(
            'Ignoring invalid URL_READ_MAX_CONTENT_LENGTH_BYTES="5MB"',
          )),
        `Expected invalid-value warning, got: ${JSON.stringify(getLoggingCalls())}`,
      );
    } finally {
      await close();
      envManager.restore();
      urlCache.clear();
    }
  }, results);

  // ── empty / whitespace body ───────────────────────────────────────────────

  await testFunction('Empty content handling', async () => {
    const mockServer = createMockServer();
    urlCache.clear();
    const { url, close } = await startTestServer({ body: '' });
    try {
      await fetchAndConvertToMarkdown(mockServer as any, url);
      assert.fail('Should have thrown content error for empty content');
    } catch (error: any) {
      assert.ok(
        error.message.includes('Content Error') ||
        error.message.includes('empty') ||
        error.name === 'MCPSearXNGError',
      );
    } finally {
      await close();
    }
  }, results);

  await testFunction('Whitespace-only content handling', async () => {
    const mockServer = createMockServer();
    urlCache.clear();
    const { url, close } = await startTestServer({ body: '   \n\t   ' });
    try {
      await fetchAndConvertToMarkdown(mockServer as any, url);
      assert.fail('Should have thrown content error for whitespace-only content');
    } catch (error: any) {
      assert.ok(
        error.message.includes('Content Error') ||
        error.message.includes('empty') ||
        error.name === 'MCPSearXNGError',
      );
    } finally {
      await close();
    }
  }, results);

  // ── gzip decompression (regression test for issue #81) ───────────────────

  await testFunction('Gzip-encoded response is correctly decompressed', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const testHtml =
      '<html><body><h1>Gzip Test</h1><p>This content was gzip-compressed.</p></body></html>';
    const gzipped = zlib.gzipSync(Buffer.from(testHtml, 'utf-8'));

    const { url, close } = await startTestServer({
      headers: {
        'content-encoding': 'gzip',
        'content-type': 'text/html; charset=utf-8',
      },
      body: gzipped,
    });
    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url);
      assert.ok(typeof result === 'string', 'Result should be a string');
      assert.ok(
        !result.startsWith('\x1f\x8b'),
        'Result must not contain raw gzip bytes',
      );
      assert.ok(
        result.includes('Gzip Test'),
        `Expected "Gzip Test" in result; got: ${result.slice(0, 200)}`,
      );
    } finally {
      await close();
    }
  }, results);

  await testFunction('Content-Type charset is used to decode the response body', async () => {
    const mockServer = createMockServer();
    const cases = [
      // "Привет" in windows-1251
      { charset: 'windows-1251', bytes: [0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2], expected: 'Привет' },
      // "日本" in Shift_JIS, with a quoted, mixed-case parameter
      { charset: '"Shift_JIS"', bytes: [0x93, 0xfa, 0x96, 0x7b], expected: '日本' },
      // "café" in ISO-8859-1
      { charset: 'ISO-8859-1', bytes: [0x63, 0x61, 0x66, 0xe9], expected: 'café' },
    ];

    for (const { charset, bytes, expected } of cases) {
      urlCache.clear();
      const body = Buffer.concat([
        Buffer.from('<html><body><h1>', 'ascii'),
        Buffer.from(bytes),
        Buffer.from('</h1></body></html>', 'ascii'),
      ]);
      const { url, close } = await startTestServer({
        headers: { 'content-type': `text/html; charset=${charset}` },
        body,
      });
      try {
        const result = await fetchAndConvertToMarkdown(mockServer as any, url);
        assert.equal(result, `# ${expected}`, `charset=${charset}`);
      } finally {
        await close();
      }
    }
    urlCache.clear();
  }, results);

  await testFunction('UTF-8 byte order mark takes precedence over the Content-Type charset', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const { url, close } = await startTestServer({
      headers: { 'content-type': 'text/html; charset=windows-1251' },
      body: Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from('<html><body><h1>Привет</h1></body></html>', 'utf-8'),
      ]),
    });
    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url);
      assert.equal(result, '# Привет');
    } finally {
      await close();
      urlCache.clear();
    }
  }, results);

  await testFunction('Unknown Content-Type charset falls back to UTF-8', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const { url, close } = await startTestServer({
      headers: { 'content-type': 'text/plain; charset=x-not-a-charset' },
      body: Buffer.from('naïve', 'utf-8'),
    });
    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url);
      assert.ok(result.includes('naïve'), `Expected UTF-8 text, got: ${result}`);
    } finally {
      await close();
      urlCache.clear();
    }
  }, results);

  await testFunction('JSON is decoded as UTF-8 even when Content-Type declares another charset', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    // RFC 8259 §8.1 and §11: JSON is UTF-8 and a charset parameter has no effect.
    const { url, close } = await startTestServer({
      headers: { 'content-type': 'application/json; charset=iso-8859-1' },
      body: Buffer.from('{"name":"café"}', 'utf-8'),
    });
    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url);
      const json = result.match(/^```json\n([\s\S]*)\n```$/);
      assert.ok(json, `Expected a fenced JSON block, got: ${result}`);
      assert.equal(JSON.parse(json[1]).name, 'café');
    } finally {
      await close();
      urlCache.clear();
    }
  }, results);

  await testFunction('A charset inside a quoted Content-Type parameter is not the charset', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const { url, close } = await startTestServer({
      headers: { 'content-type': 'text/plain; note="a;charset=windows-1251;b"; charset=utf-8' },
      body: Buffer.from('café', 'utf-8'),
    });
    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url);
      assert.ok(result.includes('café'), `Expected the declared charset=utf-8 to be used, got: ${result}`);
    } finally {
      await close();
      urlCache.clear();
    }
  }, results);

  // ── HTML → Markdown conversion ────────────────────────────────────────────

  await testFunction('Successful HTML to Markdown conversion', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const testHtml = `
      <html>
        <head><title>Test Page</title></head>
        <body>
          <h1>Main Title</h1>
          <p>This is a test paragraph with <strong>bold text</strong>.</p>
          <ul>
            <li>First item</li>
            <li>Second item</li>
          </ul>
          <a href="https://example.com">Test Link</a>
        </body>
      </html>
    `;
    const { url, close } = await startTestServer({ body: testHtml });
    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url);
      assert.ok(typeof result === 'string');
      assert.ok(result.length > 0);
      assert.ok(result.includes('Main Title') || result.includes('#'));
    } finally {
      await close();
    }
  }, results);

  await testFunction('HTML conversion keeps table cells, links and captions without exposing page chrome', async () => {
    urlCache.clear();
    const { url, close } = await startTestServer({
      body: '<html><head><title>Hidden title</title></head><body><style>Hidden style</style>' +
        '<h1>Report</h1><script>Hidden script</script><p>Use&nbsp;<s>old</s> ~ new</p><svg><title>Costs</title></svg>' +
        '<table><caption>Prices</caption><tr><td>Name</td><td>Cost</td></tr>' +
        '<tr><td><a href="/a">A</a></td><td>1 | 2</td></tr>' +
        '<tr><td></td><td><code>x_y</code></td></tr></table></body></html>',
    });
    try {
      const server = createMockServer() as any;
      const page = await fetchAndConvertToMarkdown(server, url);
      assert.equal(page, [
        '# Report', '', 'Use ~~old~~ \\~ new', '', 'Costs', '', 'Prices', '',
        '| Name | Cost |', '| - | - |', '| [A](/a) | 1 \\| 2 |', '|  | `x_y` |',
      ].join('\n'));
      const window = JSON.parse(await fetchAndConvertToMarkdown(server, url, 10000, {
        responseFormat: 'json', startChar: 2, maxLength: 6,
      }));
      assert.equal(urlCache.getStats().entries.find(entry => entry.url === createUrlCacheKey(new URL(url)))?.hitCount, 1);
      assert.equal(window.markdown, 'Report');
      assert.equal(window.total_length, page.length);
      assert.equal(window.returned_length, 6);
      assert.equal(window.truncated, true);
    } finally {
      await close();
      urlCache.clear();
    }
  }, results);

  await testFunction('preformatted text stays literal and table headers span the data columns', async () => {
    urlCache.clear();
    const { url, close } = await startTestServer({
      body: '<h1>Start</h1><pre><script>Hidden</script>some_value<br># not a heading</pre>' +
        '<pre><code class="language-ts">const a_b = 1;</code>\n</pre>' +
        '<table><tr></tr><tr><input type="hidden"><th colspan="2">Name</th></tr><tr><td>A</td><td>B</td></tr></table>' +
        '<p>\x5c~text~</p><p>&nbsp;&nbsp;# prose</p><h2>End</h2>',
    });
    try {
      const server = createMockServer() as any;
      const page = await fetchAndConvertToMarkdown(server, url);
      assert.ok(page.includes('```\nsome_value\n# not a heading\n```'));
      assert.ok(page.includes('```ts\nconst a_b = 1;\n```'));
      assert.ok(page.includes(' \\# prose'));
      assert.ok(page.includes('| Name |  |\n| - | - |\n| A | B |'));
      assert.ok(page.includes('\\'.repeat(3) + '~text\\~'));
      assert.equal(await fetchAndConvertToMarkdown(server, url, 10000, { readHeadings: true }), '# Start\n## End');
    } finally {
      await close();
      urlCache.clear();
    }
  }, results);

  await testFunction('code blocks with one block element per line keep their line breaks', async () => {
    urlCache.clear();
    const { url, close } = await startTestServer({
      // Expressive Code (Astro Starlight): no newline between lines, one inside an empty line.
      body: '<pre data-language="sh"><code><div class="ec-line"><div class="code"><span>cd</span> app</div></div>' +
        '<div class="ec-line"><div class="code"><span>npm</span> ci</div></div>' +
        '<div class="ec-line"><div class="code">\n</div></div>' +
        '<div class="ec-line"><div class="code"><span>npm</span> start</div></div></code></pre>' +
        '<pre><ol><li>first</li><li>second</li></ol></pre>' +
        '<pre><code><div>one</div>\n<div>two\n</div><div>three</div></code></pre>',
    });
    try {
      assert.equal(
        await fetchAndConvertToMarkdown(createMockServer() as any, url),
        '```\ncd app\nnpm ci\n\nnpm start\n```\n\n```\nfirst\nsecond\n```\n\n```\none\ntwo\nthree\n```',
      );
    } finally {
      await close();
      urlCache.clear();
    }
  }, results);

  await testFunction('HTML without Content-Type still uses HTML to Markdown conversion', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const testHtml = '<html><body><h1>No Type Title</h1><p>This is <strong>HTML</strong>.</p></body></html>';
    const { url, close } = await startHttpServer((req, res) => {
      if (req.method === 'HEAD') {
        res.writeHead(200);
        res.end();
        return;
      }

      res.writeHead(200);
      res.end(testHtml);
    });

    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url);
      assert.equal(result, '# No Type Title\n\nThis is **HTML**.');
    } finally {
      await close();
      urlCache.clear();
    }
  }, results);

  await testFunction('Generic non-NUL content still uses HTML to Markdown conversion', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const testHtml = '<html><body><h1>Generic Type Title</h1><p>Still HTML.</p></body></html>';
    const { url, close } = await startHttpServer((req, res) => {
      if (req.method === 'HEAD') {
        res.writeHead(200);
        res.end();
        return;
      }

      res.writeHead(200, { 'content-type': 'application/x-custom' });
      res.end(testHtml);
    });

    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url);
      assert.equal(result, '# Generic Type Title\n\nStill HTML.');
    } finally {
      await close();
      urlCache.clear();
    }
  }, results);

  await testFunction('XHTML content uses HTML to Markdown conversion', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const testHtml = '<html><body><h1>XHTML Title</h1><p>Readable page.</p></body></html>';
    const { url, close } = await startTestServer({
      headers: { 'content-type': 'application/xhtml+xml; charset=utf-8' },
      body: testHtml,
    });

    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url);
      assert.equal(result, '# XHTML Title\n\nReadable page.');
    } finally {
      await close();
      urlCache.clear();
    }
  }, results);

  await testFunction('JSON content is pretty-printed in a fenced block', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const { url, close } = await startTestServer({
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: '{"name":"searxng","enabled":true,"items":[1,2]}',
    });

    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url);
      assert.equal(result, '```json\n{\n  "name": "searxng",\n  "enabled": true,\n  "items": [\n    1,\n    2\n  ]\n}\n```');
    } finally {
      await close();
      urlCache.clear();
    }
  }, results);

  await testFunction('Problem JSON content is pretty-printed in a fenced block', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const { url, close } = await startTestServer({
      headers: { 'content-type': 'application/problem+json' },
      body: '{"type":"about:blank","title":"Bad Request","status":400}',
    });

    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url);
      assert.equal(result, '```json\n{\n  "type": "about:blank",\n  "title": "Bad Request",\n  "status": 400\n}\n```');
    } finally {
      await close();
      urlCache.clear();
    }
  }, results);

  await testFunction('Invalid JSON content-type returns fenced text with a note', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const { url, close } = await startTestServer({
      headers: { 'content-type': 'application/json' },
      body: '{"name":',
    });

    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url);
      assert.ok(result.startsWith('Note: Response declared JSON but could not be parsed.'));
      assert.ok(result.includes('```text\n{"name":\n```'), `Expected fenced text, got: ${result}`);
    } finally {
      await close();
      urlCache.clear();
    }
  }, results);

  await testFunction('Readable fenced content uses a longer fence when the body contains backticks', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const body = 'before ``` after';
    const { url, close } = await startTestServer({
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body,
    });

    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url);
      assert.ok(result.startsWith('````text\n'), `Expected four-backtick opening fence, got: ${result}`);
      assert.ok(result.endsWith('\n````'), `Expected four-backtick closing fence, got: ${result}`);
      assert.ok(result.includes(body), `Expected original backticks preserved, got: ${result}`);
    } finally {
      await close();
      urlCache.clear();
    }
  }, results);

  await testFunction('Plain text, YAML, TOML, and XML content return fenced readable text', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const cases = [
      {
        contentType: 'text/plain; charset=utf-8',
        body: 'plain text\nsecond line',
        expected: '```text\nplain text\nsecond line\n```',
      },
      {
        contentType: 'application/yaml',
        body: 'name: searxng\nenabled: true',
        expected: '```yaml\nname: searxng\nenabled: true\n```',
      },
      {
        contentType: 'application/toml',
        body: 'name = "searxng"\nenabled = true',
        expected: '```toml\nname = "searxng"\nenabled = true\n```',
      },
      {
        contentType: 'application/xml',
        body: '<root><name>searxng</name></root>',
        expected: '```xml\n<root><name>searxng</name></root>\n```',
      },
    ];

    for (const testCase of cases) {
      const { url, close } = await startTestServer({
        headers: { 'content-type': testCase.contentType },
        body: testCase.body,
      });

      try {
        const result = await fetchAndConvertToMarkdown(mockServer as any, url);
        assert.equal(result, testCase.expected);
      } finally {
        await close();
        urlCache.clear();
      }
    }
  }, results);

  await testFunction('Explicit text content with NUL byte in prefix returns binary hint', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const { url, close } = await startTestServer({
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body: Buffer.from([0x74, 0x65, 0x78, 0x74, 0x00, 0x01, 0x02]),
    });

    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url);
      assert.ok(result.includes('declared text/plain'), `Expected declared content type in hint, got: ${result}`);
      assert.ok(result.includes('appears binary'), `Expected binary explanation, got: ${result}`);
      assert.ok(!result.includes('```text'), `Expected binary hint, not fenced text, got: ${result}`);
    } finally {
      await close();
      urlCache.clear();
    }
  }, results);

  await testFunction('Explicit binary, archive, image, and video content-types return unsupported hints', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const cases = [
      'application/zip',
      'image/png',
      'video/mp4',
      'application/octet-stream',
    ];

    for (const contentType of cases) {
      const { url, close } = await startTestServer({
        headers: { 'content-type': contentType },
        body: Buffer.from([0, 1, 2, 3, 4, 5]),
      });

      try {
        const result = await fetchAndConvertToMarkdown(mockServer as any, url);
        assert.ok(result.includes('Unsupported content type'), `Expected unsupported hint for ${contentType}, got: ${result}`);
        assert.ok(result.includes(contentType), `Expected content type in hint, got: ${result}`);
        assert.ok(!result.includes('\u0000'), `Hint must not include raw binary bytes: ${result}`);
      } finally {
        await close();
        urlCache.clear();
      }
    }
  }, results);

  await testFunction('Explicit binary content-type cancels before full body download', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    let chunksWritten = 0;
    let responseClosed = false;
    let resolveResponseClosed: () => void = () => {};
    const responseClosedPromise = new Promise<void>((resolve) => {
      resolveResponseClosed = resolve;
    });
    const totalChunks = 100;

    const { url, close } = await startHttpServer((req, res) => {
      if (req.method === 'HEAD') {
        res.writeHead(200);
        res.end();
        return;
      }

      res.writeHead(200, { 'content-type': 'application/zip' });
      res.on('close', () => {
        responseClosed = true;
        resolveResponseClosed();
      });

      const writeNext = () => {
        if (res.destroyed || chunksWritten >= totalChunks) {
          res.end();
          return;
        }

        chunksWritten++;
        res.write(Buffer.alloc(32, chunksWritten));
        setImmediate(writeNext);
      };

      writeNext();
    });

    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url);
      assert.ok(result.includes('Unsupported content type'), `Expected unsupported hint, got: ${result}`);
      await Promise.race([
        responseClosedPromise,
        new Promise<void>((resolve) => setTimeout(resolve, 100)),
      ]);
      assert.ok(responseClosed, 'Expected response stream to be closed');
      assert.ok(chunksWritten < totalChunks, `Expected early cancellation before ${totalChunks} chunks, wrote ${chunksWritten}`);
    } finally {
      await close();
      urlCache.clear();
    }
  }, results);

  await testFunction('application/pdf responses return extracted text and use the normal cache and pagination', async () => {
    const mockServer = createMockServer();
    urlCache.clear();
    let requestCount = 0;
    const pdf = Buffer.from(createTextPdf(['Encrypted Matrix-Vector Products', 'Abstract test content']));
    const { url, close } = await startHttpServer((req, res) => {
      requestCount++;
      res.writeHead(200, { 'content-type': 'application/pdf' });
      res.end(req.method === 'HEAD' ? undefined : pdf);
    });

    try {
      const first = await fetchAndConvertToMarkdown(mockServer as any, url, 10000, { maxLength: 32 });
      const second = await fetchAndConvertToMarkdown(mockServer as any, url, 10000, { startChar: 0 });
      assert.equal(first.length, 32);
      assert.ok(first.startsWith('```text\nEncrypted Matrix-'));
      assert.ok(second.includes('Encrypted Matrix-Vector Products'));
      assert.ok(second.includes('Abstract test content'));
      assert.ok(second.startsWith('```text\n'));
      assert.ok(second.endsWith('\n```'));
      assert.equal(requestCount, 2, 'Successful PDF text should be cached after one HEAD and GET');
    } finally {
      await close();
      urlCache.clear();
    }
  }, results);

  await testFunction('application/pdf enforces both configured and fixed input byte ceilings', async () => {
    const mockServer = createMockServer();
    urlCache.clear();
    const limits = [
      {
        configured: '64',
        bodyBytes: 65,
        expectedLimit: '64 bytes',
        expectedHint: 'raise URL_READ_MAX_CONTENT_LENGTH_BYTES',
      },
      {
        configured: String(20 * 1024 * 1024),
        bodyBytes: 16 * 1024 * 1024 + 1,
        expectedLimit: '16.00 MB (16777216 bytes)',
        expectedHint: 'fixed PDF input ceiling',
      },
    ];

    for (const limit of limits) {
      envManager.set('URL_READ_MAX_CONTENT_LENGTH_BYTES', limit.configured);
      const body = Buffer.alloc(limit.bodyBytes);
      body.write('%PDF-', 0, 'ascii');
      const { url, close } = await startHttpServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/pdf' });
        res.end(req.method === 'HEAD' ? undefined : body);
      });
      try {
        const result = await fetchAndConvertToMarkdown(mockServer as any, url);
        assert.ok(result.startsWith('Content too large:'), result);
        assert.ok(result.includes(limit.expectedLimit), result);
        assert.ok(result.includes(limit.expectedHint), result);
        if (limit.expectedHint === 'fixed PDF input ceiling') {
          assert.ok(!result.includes('raise URL_READ_MAX_CONTENT_LENGTH_BYTES'), result);
        }
      } finally {
        await close();
        urlCache.clear();
      }
    }
  }, results);

  await testFunction('application/pdf rejects a mismatched signature without starting a parser', async () => {
    const mockServer = createMockServer();
    urlCache.clear();
    const { url, close } = await startTestServer({
      headers: { 'content-type': 'application/pdf' },
      body: 'not a pdf',
    });

    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url);
      assert.equal(result, 'Response declared application/pdf but did not contain a PDF document.');
    } finally {
      await close();
      urlCache.clear();
    }
  }, results);

  await testFunction('application/pdf body timeouts preserve the standard timeout error', async () => {
    const mockServer = createMockServer();
    urlCache.clear();
    const { url, close } = await startHttpServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/pdf' });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      res.write('%PDF-');
    });

    try {
      await assert.rejects(
        fetchAndConvertToMarkdown(mockServer as any, url, 100),
        (error: any) => error.message.includes('Timeout Error'),
      );
    } finally {
      await close();
      urlCache.clear();
    }
  }, results);

  await testFunction('application/pdf reports malformed and no-text documents without caching them', async () => {
    const mockServer = createMockServer();
    urlCache.clear();
    const cases = [
      {
        body: Buffer.from('%PDF-not-valid'),
        expected: 'Unable to extract text from PDF.',
      },
      {
        body: Buffer.from(createTextPdf([''])),
        expected: 'No extractable text (likely a scanned/image PDF; OCR is not supported).',
      },
      {
        body: Buffer.from(createTextPdf(Array.from({ length: 501 }, () => ''))),
        expected: 'PDF has too many pages to extract safely (observed: 501; limit: 500).',
      },
    ];

    for (const testCase of cases) {
      let requestCount = 0;
      const { url, close } = await startHttpServer((req, res) => {
        requestCount++;
        res.writeHead(200, { 'content-type': 'application/pdf' });
        res.end(req.method === 'HEAD' ? undefined : testCase.body);
      });
      try {
        assert.equal(await fetchAndConvertToMarkdown(mockServer as any, url), testCase.expected);
        assert.equal(await fetchAndConvertToMarkdown(mockServer as any, url), testCase.expected);
        assert.equal(requestCount, 4, 'Failed PDF extraction must not be cached');
      } finally {
        await close();
        urlCache.clear();
      }
    }
  }, results);

  await testFunction('Explicit text content with early NUL cancels before full body download', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    let chunksWritten = 0;
    let responseClosed = false;
    let resolveResponseClosed: () => void = () => {};
    const responseClosedPromise = new Promise<void>((resolve) => {
      resolveResponseClosed = resolve;
    });
    const totalChunks = 100;

    const { url, close } = await startHttpServer((req, res) => {
      if (req.method === 'HEAD') {
        res.writeHead(200);
        res.end();
        return;
      }

      res.writeHead(200, { 'content-type': 'text/plain' });
      res.on('close', () => {
        responseClosed = true;
        resolveResponseClosed();
      });

      const writeNext = () => {
        if (res.destroyed || chunksWritten >= totalChunks) {
          res.end();
          return;
        }

        chunksWritten++;
        const chunk = chunksWritten === 1
          ? Buffer.from([0x74, 0x65, 0x78, 0x74, 0x00])
          : Buffer.alloc(32, chunksWritten);
        res.write(chunk);
        setImmediate(writeNext);
      };

      writeNext();
    });

    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url);
      assert.ok(result.includes('declared text/plain'), `Expected declared content type in hint, got: ${result}`);
      assert.ok(result.includes('appears binary'), `Expected binary explanation, got: ${result}`);
      await Promise.race([
        responseClosedPromise,
        new Promise<void>((resolve) => setTimeout(resolve, 100)),
      ]);
      assert.ok(responseClosed, 'Expected response stream to be closed');
      assert.ok(chunksWritten < totalChunks, `Expected early cancellation before ${totalChunks} chunks, wrote ${chunksWritten}`);
    } finally {
      await close();
      urlCache.clear();
    }
  }, results);

  await testFunction('Missing Content-Type with NUL byte in prefix returns unsupported hint', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const { url, close } = await startHttpServer((req, res) => {
      if (req.method === 'HEAD') {
        res.writeHead(200);
        res.end();
        return;
      }

      res.writeHead(200);
      res.end(Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0x01, 0x02]));
    });

    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url);
      assert.ok(result.includes('Unsupported content type'), `Expected unsupported hint, got: ${result}`);
      assert.ok(result.includes('binary'), `Expected binary explanation, got: ${result}`);
    } finally {
      await close();
      urlCache.clear();
    }
  }, results);

  await testFunction('Successful JSON and text reads are cached', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    let jsonRequestCount = 0;
    const jsonServer = await startHttpServer((req, res) => {
      jsonRequestCount++;
      if (req.method === 'HEAD') {
        res.writeHead(200);
        res.end();
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"cached":true}');
    });

    let textRequestCount = 0;
    const textServer = await startHttpServer((req, res) => {
      textRequestCount++;
      if (req.method === 'HEAD') {
        res.writeHead(200);
        res.end();
        return;
      }

      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('cached text');
    });

    try {
      await fetchAndConvertToMarkdown(mockServer as any, jsonServer.url);
      await fetchAndConvertToMarkdown(mockServer as any, jsonServer.url);
      await fetchAndConvertToMarkdown(mockServer as any, textServer.url);
      await fetchAndConvertToMarkdown(mockServer as any, textServer.url);

      assert.equal(jsonRequestCount, 2, 'Second JSON read should use cache');
      assert.equal(textRequestCount, 2, 'Second text read should use cache');
    } finally {
      await jsonServer.close();
      await textServer.close();
      urlCache.clear();
    }
  }, results);

  await testFunction('Binary-rejected URLs are not cached', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    let requestCount = 0;
    const { url, close } = await startHttpServer((req, res) => {
      requestCount++;
      if (req.method === 'HEAD') {
        res.writeHead(200);
        res.end();
        return;
      }

      res.writeHead(200, { 'content-type': 'application/zip' });
      res.end(Buffer.from([0, 1, 2, 3]));
    });

    try {
      const first = await fetchAndConvertToMarkdown(mockServer as any, url);
      const second = await fetchAndConvertToMarkdown(mockServer as any, url);

      assert.ok(first.includes('Unsupported content type'));
      assert.ok(second.includes('Unsupported content type'));
      assert.equal(requestCount, 4, 'Second binary-rejected read should re-fetch instead of using cache');
    } finally {
      await close();
      urlCache.clear();
    }
  }, results);

  // ── character pagination ──────────────────────────────────────────────────

  await testFunction('Character pagination - maxLength', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const testHtml =
      '<html><body><h1>Test Title</h1><p>This is a long paragraph with lots of content that we can paginate through.</p></body></html>';
    const { url, close } = await startTestServer({ body: testHtml });
    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url, 10000, { maxLength: 20 });
      assert.ok(typeof result === 'string');
      assert.ok(result.length <= 20, `Expected length <= 20, got ${result.length}`);
    } finally {
      await close();
    }
  }, results);

  await testFunction('Character pagination - startChar', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const testHtml = '<html><body><h1>Test Title</h1><p>Content here.</p></body></html>';
    const { url, close } = await startTestServer({ body: testHtml });
    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url, 10000, { startChar: 10 });
      assert.ok(typeof result === 'string');
    } finally {
      await close();
    }
  }, results);

  await testFunction('Character pagination - both startChar and maxLength', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const testHtml = '<html><body><p>Content for pagination test.</p></body></html>';
    const { url, close } = await startTestServer({ body: testHtml });
    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url, 10000, {
        startChar: 5,
        maxLength: 15,
      });
      assert.ok(typeof result === 'string');
      assert.ok(result.length <= 15, `Expected length <= 15, got ${result.length}`);
    } finally {
      await close();
    }
  }, results);

  // ── cache integration ─────────────────────────────────────────────────────

  await testFunction('Cache integration with pagination', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    let requestCount = 0;
    const testHtml =
      '<html><body><h1>Cached Content</h1><p>This content should be cached.</p></body></html>';

    // Persistent server — both calls must use the same URL.
    const server = http.createServer((_req, res) => {
      requestCount++;
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(testHtml);
    });
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
    const serverUrl = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;

    try {
      const result1 = await fetchAndConvertToMarkdown(mockServer as any, serverUrl, 10000, {
        maxLength: 50,
      });
      assert.equal(requestCount, 2);
      assert.ok(typeof result1 === 'string');

      // Second call with different pagination options must hit the cache.
      const result2 = await fetchAndConvertToMarkdown(mockServer as any, serverUrl, 10000, {
        startChar: 10,
        maxLength: 30,
      });
      assert.equal(requestCount, 2, 'Second call should use the cache, not re-fetch');
      assert.ok(typeof result2 === 'string');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((res) => server.close(() => res()));
      urlCache.clear();
    }
  }, results);

  // ── proxy env: NO_PROXY bypass ────────────────────────────────────────────

  await testFunction('Proxy agent integration', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const testHtml = '<html><body><h1>Test with proxy env</h1></body></html>';
    const { url, close } = await startTestServer({ body: testHtml });

    // Point HTTPS_PROXY at a non-existent host, then exempt localhost via NO_PROXY
    // so the request goes directly to our test server.
    envManager.set('HTTPS_PROXY', 'http://proxy.example.com:8080');
    envManager.set('NO_PROXY', '127.0.0.1,localhost');
    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url);
      assert.ok(result.includes('Test with proxy env'));
    } finally {
      await close();
      envManager.restore();
    }
  }, results);

  // ── security: hardened mode ───────────────────────────────────────────────

  await testFunction('default mode blocks private URL reads', async () => {
    const mockServer = createMockServer();
    envManager.delete('MCP_HTTP_HARDEN');
    envManager.delete('MCP_HTTP_ALLOW_PRIVATE_URLS');

    const privateUrls = [
      'http://127.0.0.1:1/private',
      'http://localhost:1/private',
      'http://10.0.0.1/private',
      'http://[::ffff:0:127.0.0.1]:1/private',
    ];

    try {
      for (const privateUrl of privateUrls) {
        try {
          await fetchAndConvertToMarkdown(mockServer as any, privateUrl, 50);
          assert.fail(`Expected private URL to be blocked: ${privateUrl}`);
        } catch (error: any) {
          assert.ok(
            error.message.includes('blocked by security policy'),
            `Expected security policy error for ${privateUrl}, got: ${error.message}`,
          );
        }
      }
    } finally {
      envManager.restore();
    }
  }, results);

  await testFunction('default mode blocks native non-global IPv6 literals before proxy dispatch', async () => {
    const mockServer = createMockServer();
    envManager.delete('MCP_HTTP_HARDEN');
    envManager.delete('MCP_HTTP_ALLOW_PRIVATE_URLS');

    let deniedTargetDispatches = 0;
    const proxy = await startConnectProxyServer(() => {
      deniedTargetDispatches++;
      return { body: '<html><body><h1>Denied target</h1></body></html>' };
    });
    envManager.set('URL_READER_HTTP_PROXY', proxy.url);
    envManager.delete('NO_PROXY');

    try {
      for (const literal of ['http://[fec0::1]:12345/private', 'http://[ff0e::1]:12345/private']) {
        try {
          await fetchAndConvertToMarkdown(mockServer as any, literal, 250);
          assert.fail(`Expected native non-global IPv6 literal to be blocked: ${literal}`);
        } catch (error: any) {
          assert.ok(error.message.includes('blocked by security policy'));
        }
      }
      assert.equal(deniedTargetDispatches, 0, 'Denied literal targets must not be dispatched');
    } finally {
      await proxy.close();
      envManager.restore();
    }
  }, results);

  await testFunction('default mode blocks hostnames resolving to private IPv4 ranges', async () => {
    const mockServer = createMockServer();
    envManager.delete('MCP_HTTP_HARDEN');
    envManager.delete('MCP_HTTP_ALLOW_PRIVATE_URLS');
    envManager.delete('HTTP_PROXY');
    envManager.delete('HTTPS_PROXY');
    envManager.delete('http_proxy');
    envManager.delete('https_proxy');
    envManager.delete('URL_READER_HTTP_PROXY');
    envManager.delete('URL_READER_HTTPS_PROXY');
    envManager.delete('url_reader_http_proxy');
    envManager.delete('url_reader_https_proxy');

    const privateCases: MockDnsRecords = {
      'loopback.example': [{ address: '127.0.0.1', family: 4 }],
      'ten.example': [{ address: '10.0.0.5', family: 4 }],
      'lan.example': [{ address: '192.168.1.20', family: 4 }],
      'rfc1918.example': [{ address: '172.16.0.9', family: 4 }],
      'metadata.example': [{ address: '169.254.169.254', family: 4 }],
      'cgnat.example': [{ address: '100.64.0.1', family: 4 }],
    };
    const restoreDns = installDnsLookupMock(privateCases);

    try {
      for (const hostname of Object.keys(privateCases)) {
        try {
          await fetchAndConvertToMarkdown(mockServer as any, `http://${hostname}/private`, 250);
          assert.fail(`Expected hostname resolving to private IP to be blocked: ${hostname}`);
        } catch (error: any) {
          assert.ok(
            error.message.includes('blocked by security policy'),
            `Expected security policy error for ${hostname}, got: ${error.message}`,
          );
        }
      }
    } finally {
      restoreDns();
      envManager.restore();
    }
  }, results);

  await testFunction('default mode blocks hostnames resolving to private IPv6 ranges', async () => {
    const mockServer = createMockServer();
    envManager.delete('MCP_HTTP_HARDEN');
    envManager.delete('MCP_HTTP_ALLOW_PRIVATE_URLS');
    envManager.delete('HTTP_PROXY');
    envManager.delete('HTTPS_PROXY');
    envManager.delete('http_proxy');
    envManager.delete('https_proxy');
    envManager.delete('URL_READER_HTTP_PROXY');
    envManager.delete('URL_READER_HTTPS_PROXY');
    envManager.delete('url_reader_http_proxy');
    envManager.delete('url_reader_https_proxy');

    const privateCases: MockDnsRecords = {
      'v6-loopback.example': [{ address: '::1', family: 6 }],
      'v6-ula.example': [{ address: 'fc00::1', family: 6 }],
      'v6-linklocal.example': [{ address: 'fe80::1', family: 6 }],
      'v6-site-local.example': [{ address: 'FEC0::1', family: 6 }],
      'v6-multicast.example': [{ address: 'ff0e::1', family: 6 }],
      'v6-translated.example': [{ address: '::ffff:0:127.0.0.1', family: 6 }],
    };
    const restoreDns = installDnsLookupMock(privateCases);

    try {
      for (const hostname of Object.keys(privateCases)) {
        try {
          await fetchAndConvertToMarkdown(mockServer as any, `http://${hostname}/private`, 250);
          assert.fail(`Expected hostname resolving to private IPv6 to be blocked: ${hostname}`);
        } catch (error: any) {
          assert.ok(
            error.message.includes('blocked by security policy'),
            `Expected security policy error for ${hostname}, got: ${error.message}`,
          );
        }
      }
    } finally {
      restoreDns();
      envManager.restore();
    }
  }, results);

  await testFunction('default mode pins the first resolver-ordered public answer without relookup', async () => {
    envManager.delete('MCP_HTTP_HARDEN');
    envManager.delete('MCP_HTTP_ALLOW_PRIVATE_URLS');

    let lookupCount = 0;
    const originalLookup = dnsModule.lookup;
    (dnsModule as any).lookup = (hostname: string, options: any, callback?: any) => {
      if (net.isIP(hostname)) {
        return (originalLookup as any).call(dnsModule, hostname, options, callback);
      }

      lookupCount++;
      const cb = typeof options === 'function' ? options : callback;
      if (options?.all) {
        cb(null, [
          { address: TEST_PUBLIC_IP, family: 4 },
          { address: '1.1.1.1', family: 4 },
        ]);
        return;
      }
      cb(null, TEST_PUBLIC_IP, 4);
    };
    syncBuiltinESMExports();
    const lookup = createUrlReaderLookup();

    try {
      const result = await new Promise<{ address: string; family: number }>((resolve, reject) => {
        lookup('public.example', {}, (error, address, family) => {
          if (error) {
            reject(error);
            return;
          }
          resolve({ address: address || '', family: family || 0 });
        });
      });

      assert.deepEqual(result, { address: TEST_PUBLIC_IP, family: 4 });
      const allResult = await new Promise<Array<{ address: string; family: number }>>((resolve, reject) => {
        lookup('public.example', { all: true }, (error, address) => {
          if (error) {
            reject(error);
            return;
          }
          resolve(Array.isArray(address) ? address : []);
        });
      });

      assert.deepEqual(allResult, [{ address: TEST_PUBLIC_IP, family: 4 }]);
      assert.equal(lookupCount, 2, 'Expected exactly one DNS lookup per custom lookup invocation');
    } finally {
      (dnsModule as any).lookup = originalLookup;
      syncBuiltinESMExports();
      envManager.restore();
    }
  }, results);

  await testFunction('default mode blocks rebinding when any DNS answer is private', async () => {
    const mockServer = createMockServer();
    envManager.delete('MCP_HTTP_HARDEN');
    envManager.delete('MCP_HTTP_ALLOW_PRIVATE_URLS');
    envManager.delete('HTTP_PROXY');
    envManager.delete('HTTPS_PROXY');
    envManager.delete('http_proxy');
    envManager.delete('https_proxy');
    envManager.delete('URL_READER_HTTP_PROXY');
    envManager.delete('URL_READER_HTTPS_PROXY');
    envManager.delete('url_reader_http_proxy');
    envManager.delete('url_reader_https_proxy');

    const restoreDns = installDnsLookupMock({
      'mixed.example': [
        { address: TEST_PUBLIC_IP, family: 4 },
        { address: '::ffff:0:127.0.0.1', family: 6 },
      ],
      'mixed-native-v6.example': [
        { address: TEST_PUBLIC_IP, family: 4 },
        { address: 'ff0e::1', family: 6 },
      ],
      'mixed-site-local-v6.example': [
        { address: TEST_PUBLIC_IP, family: 4 },
        { address: 'fec0::1', family: 6 },
      ],
    });

    try {
      for (const hostname of ['mixed.example', 'mixed-native-v6.example', 'mixed-site-local-v6.example']) {
        try {
          await fetchAndConvertToMarkdown(mockServer as any, `http://${hostname}/private`, 250);
          assert.fail(`Expected hostname with a denied DNS answer to be blocked: ${hostname}`);
        } catch (error: any) {
          assert.ok(
            error.message.includes('blocked by security policy'),
            `Expected security policy error, got: ${error.message}`,
          );
        }
      }
    } finally {
      restoreDns();
      envManager.restore();
    }
  }, results);

  await testFunction('translated DNS answers produce URLSecurityPolicyDnsError while public answers map through', async () => {
    envManager.delete('MCP_HTTP_HARDEN');
    envManager.delete('MCP_HTTP_ALLOW_PRIVATE_URLS');
    const restoreDns = installDnsLookupMock({
      'translated-dns.example': [{ address: '::ffff:0:127.0.0.1', family: 6 }],
      'scoped-dns.example': [{ address: 'fe80::1%eth0', family: 6 }],
      'site-local-dns.example': [{ address: 'fec0::1', family: 6 }],
      'multicast-dns.example': [{ address: 'ff00::1', family: 6 }],
      'public-dns.example': [{ address: TEST_PUBLIC_IP, family: 4 }],
    });
    const lookup = createUrlReaderLookup();

    try {
      const blocked = await new Promise<unknown>((resolve) => {
        lookup('translated-dns.example', {}, (error) => resolve(error));
      });
      assert.equal((blocked as Error).name, 'URLSecurityPolicyDnsError');
      assert.equal(isUrlSecurityPolicyDnsError(blocked), true);

      const scopedBlocked = await new Promise<unknown>((resolve) => {
        lookup('scoped-dns.example', {}, (error) => resolve(error));
      });
      assert.equal((scopedBlocked as Error).name, 'URLSecurityPolicyDnsError');
      assert.equal(isUrlSecurityPolicyDnsError(scopedBlocked), true);

      for (const hostname of ['site-local-dns.example', 'multicast-dns.example']) {
        const nativeBlocked = await new Promise<unknown>((resolve) => {
          lookup(hostname, {}, (error) => resolve(error));
        });
        assert.equal((nativeBlocked as Error).name, 'URLSecurityPolicyDnsError');
        assert.equal(isUrlSecurityPolicyDnsError(nativeBlocked), true);
      }

      const allowed = await new Promise<{ address: string; family: number }>((resolve, reject) => {
        lookup('public-dns.example', {}, (error, address, family) => {
          if (error) return reject(error);
          resolve({ address: address as string, family: family as number });
        });
      });
      assert.deepEqual(allowed, { address: TEST_PUBLIC_IP, family: 4 });
    } finally {
      restoreDns();
      envManager.restore();
    }
  }, results);

  await testFunction('MCP_HTTP_ALLOW_PRIVATE_URLS allows private DNS resolution', async () => {
    const mockServer = createMockServer();
    urlCache.clear();
    envManager.delete('MCP_HTTP_HARDEN');
    envManager.set('MCP_HTTP_ALLOW_PRIVATE_URLS', 'true');
    envManager.delete('HTTP_PROXY');
    envManager.delete('HTTPS_PROXY');
    envManager.delete('http_proxy');
    envManager.delete('https_proxy');
    envManager.delete('URL_READER_HTTP_PROXY');
    envManager.delete('URL_READER_HTTPS_PROXY');
    envManager.delete('url_reader_http_proxy');
    envManager.delete('url_reader_https_proxy');

    const restoreDns = installDnsLookupMock({
      'internal.example': [{ address: '127.0.0.1', family: 4 }],
      'translated-override.example': [{ address: '::ffff:0:127.0.0.1', family: 6 }],
      'rfc8215-override.example': [{ address: '64:ff9b:1::1', family: 6 }],
      'site-local-override.example': [{ address: 'fec0::1', family: 6 }],
      'multicast-override.example': [{ address: 'ff0e::1', family: 6 }],
    });
    const { url, close } = await startTestServer({ body: '<html><body><h1>Internal DNS target</h1></body></html>' });
    const port = new URL(url).port;

    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, `http://internal.example:${port}/article`, 1000);
      assert.ok(result.includes('Internal DNS target'), `Expected private DNS opt-out fetch, got: ${result}`);
      for (const hostname of [
        'translated-override.example', 'rfc8215-override.example',
        'site-local-override.example', 'multicast-override.example',
      ]) {
        const allowed = await new Promise<{ address: string; family: number }>((resolve, reject) => {
          createUrlReaderLookup()(hostname, {}, (error, address, family) => {
            if (error) return reject(error);
            resolve({ address: address as string, family: family as number });
          });
        });
        assert.equal(allowed.family, 6, `${hostname} should be allowed by the override`);
      }
    } finally {
      restoreDns();
      await close();
      envManager.restore();
      urlCache.clear();
    }
  }, results);

  await testFunction('redirect target resolving to a private IP is blocked', async () => {
    envManager.delete('MCP_HTTP_HARDEN');
    envManager.delete('MCP_HTTP_ALLOW_PRIVATE_URLS');

    const restoreDns = installDnsLookupMock({
      'private-redirect.example': [{ address: '::ffff:0:127.0.0.1', family: 6 }],
    });
    const lookup = createUrlReaderLookup();

    try {
      await new Promise<void>((resolve, reject) => {
        lookup('private-redirect.example', {}, (error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
      assert.fail('Expected redirect target resolving to private IP to be blocked');
    } catch (error: any) {
      assert.ok(
        error.name === 'URLSecurityPolicyDnsError',
        `Expected DNS security policy error, got: ${error.name}: ${error.message}`,
      );
    } finally {
      restoreDns();
      envManager.restore();
    }
  }, results);

  await testFunction('default mode blocks 0.0.0.0 URL reads', async () => {
    const mockServer = createMockServer();
    envManager.delete('MCP_HTTP_HARDEN');
    envManager.delete('MCP_HTTP_ALLOW_PRIVATE_URLS');

    try {
      await fetchAndConvertToMarkdown(mockServer as any, 'http://0.0.0.0:1/private', 50);
      assert.fail('Expected 0.0.0.0 URL to be blocked');
    } catch (error: any) {
      assert.ok(error.message.includes('blocked by security policy'));
    } finally {
      envManager.restore();
    }
  }, results);

  await testFunction('default mode blocks hex IPv4-mapped IPv6 private URL reads', async () => {
    const mockServer = createMockServer();
    envManager.delete('MCP_HTTP_HARDEN');
    envManager.delete('MCP_HTTP_ALLOW_PRIVATE_URLS');

    try {
      await fetchAndConvertToMarkdown(mockServer as any, 'http://[::ffff:7f00:1]:1/private', 50);
      assert.fail('Expected IPv4-mapped IPv6 URL to be blocked');
    } catch (error: any) {
      assert.ok(error.message.includes('blocked by security policy'));
    } finally {
      envManager.restore();
    }
  }, results);

  await testFunction('redirects to private URLs are blocked', async () => {
    const mockServer = createMockServer();
    envManager.delete('MCP_HTTP_HARDEN');
    envManager.delete('MCP_HTTP_ALLOW_PRIVATE_URLS');

    const proxy = await startConnectProxyServer((authority) => {
      if (authority === 'public.example:80') {
        return {
          status: 302,
          headers: { Location: 'http://127.0.0.1:12345/private' },
        };
      }

      return {
        body: '<html><body><h1>Internal redirect target</h1></body></html>',
      };
    });

    envManager.set('URL_READER_HTTP_PROXY', proxy.url);
    envManager.delete('NO_PROXY');
    try {
      await fetchAndConvertToMarkdown(mockServer as any, 'http://public.example/article', 1000);
      assert.fail('Expected redirect to private URL to be blocked');
    } catch (error: any) {
      assert.ok(
        error.message.includes('blocked by security policy'),
        `Expected security policy error, got: ${error.message}`,
      );
    } finally {
      await proxy.close();
      envManager.restore();
    }
  }, results);

  await testFunction('redirects to native non-global IPv6 URLs are blocked before target dispatch', async () => {
    const mockServer = createMockServer();
    envManager.delete('MCP_HTTP_HARDEN');
    envManager.delete('MCP_HTTP_ALLOW_PRIVATE_URLS');

    let deniedTargetDispatches = 0;
    const redirectTargets = ['fec0::1', 'ff0e::1'];
    let currentTarget = redirectTargets[0];
    const proxy = await startConnectProxyServer((authority) => {
      if (authority === 'public.example:80') {
        return {
          status: 302,
          headers: { Location: `http://[${currentTarget}]:12345/private` },
        };
      }
      deniedTargetDispatches++;
      return { body: '<html><body><h1>Denied target</h1></body></html>' };
    });

    envManager.set('URL_READER_HTTP_PROXY', proxy.url);
    envManager.delete('NO_PROXY');
    try {
      for (const target of redirectTargets) {
        currentTarget = target;
        try {
          await fetchAndConvertToMarkdown(mockServer as any, `http://public.example/${target}`, 1000);
          assert.fail(`Expected redirect to native non-global IPv6 URL to be blocked: ${target}`);
        } catch (error: any) {
          assert.ok(error.message.includes('blocked by security policy'));
        }
      }
      assert.equal(deniedTargetDispatches, 0, 'Denied redirect target must not be dispatched');
    } finally {
      await proxy.close();
      envManager.restore();
    }
  }, results);

  await testFunction('redirects to public URLs are followed', async () => {
    const mockServer = createMockServer();
    urlCache.clear();
    envManager.delete('MCP_HTTP_HARDEN');
    envManager.delete('MCP_HTTP_ALLOW_PRIVATE_URLS');

    const proxy = await startConnectProxyServer((authority, requestText) => {
      if (authority === 'public.example:80' && requestText.startsWith('GET /start ')) {
        return {
          status: 302,
          headers: { Location: 'http://safe.example/final' },
        };
      }

      return {
        body: '<html><body><h1>Public redirect target</h1></body></html>',
      };
    });

    envManager.set('URL_READER_HTTP_PROXY', proxy.url);
    envManager.delete('NO_PROXY');
    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, 'http://public.example/start', 1000);
      assert.ok(result.includes('Public redirect target'), `Expected public redirect content, got: ${result}`);
    } finally {
      await proxy.close();
      envManager.restore();
    }
  }, results);

  await testFunction('HEAD preflight checks redirected final URL before downloading it', async () => {
    const mockServer = createMockServer();
    urlCache.clear();
    envManager.set('URL_READ_MAX_CONTENT_LENGTH_BYTES', '100');

    const seenRequests: string[] = [];
    const { url, close } = await startHttpServer((req, res) => {
      seenRequests.push(`${req.method} ${req.url}`);
      if (req.url === '/start' && req.method === 'HEAD') {
        res.writeHead(302, { location: '/final' });
        res.end();
        return;
      }
      if (req.url === '/start' && req.method === 'GET') {
        res.writeHead(302, { location: '/final' });
        res.end();
        return;
      }
      if (req.url === '/final' && req.method === 'HEAD') {
        res.writeHead(200, { 'content-length': '101' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><body><h1>Should not download final</h1></body></html>');
    });

    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, `${url}/start`);
      assert.ok(result.includes('Content too large'));
      assert.deepEqual(seenRequests, ['HEAD /start', 'GET /start', 'HEAD /final']);
    } finally {
      await close();
      envManager.restore();
      urlCache.clear();
    }
  }, results);

  await testFunction('redirect responses without Location are treated as server errors', async () => {
    const mockServer = createMockServer();
    envManager.delete('MCP_HTTP_HARDEN');
    envManager.delete('MCP_HTTP_ALLOW_PRIVATE_URLS');

    const proxy = await startConnectProxyServer(() => ({
      status: 302,
      body: '<html><body>Missing location</body></html>',
    }));

    envManager.set('URL_READER_HTTP_PROXY', proxy.url);
    envManager.delete('NO_PROXY');
    try {
      await fetchAndConvertToMarkdown(mockServer as any, 'http://public.example/missing-location', 1000);
      assert.fail('Expected redirect without Location to be treated as a server error');
    } catch (error: any) {
      assert.ok(error.message.includes('Server Error') || error.message.includes('302'));
    } finally {
      await proxy.close();
      envManager.restore();
    }
  }, results);

  await testFunction('redirect chains are capped', async () => {
    const mockServer = createMockServer();
    envManager.delete('MCP_HTTP_HARDEN');
    envManager.delete('MCP_HTTP_ALLOW_PRIVATE_URLS');

    let redirectCount = 0;
    const proxy = await startConnectProxyServer(() => {
      redirectCount++;
      return {
        status: 302,
        headers: { Location: `http://loop.example/redirect-${redirectCount}` },
      };
    });

    envManager.set('URL_READER_HTTP_PROXY', proxy.url);
    envManager.delete('NO_PROXY');
    try {
      await fetchAndConvertToMarkdown(mockServer as any, 'http://public.example/start-loop', 1000);
      assert.fail('Expected redirect chain to be capped');
    } catch (error: any) {
      assert.ok(error.message.includes('Too many redirects'), `Unexpected error: ${error.message}`);
    } finally {
      await proxy.close();
      envManager.restore();
    }
  }, results);

  await testFunction('hardened mode blocks localhost URL reads', async () => {
    const mockServer = createMockServer();
    envManager.set('MCP_HTTP_HARDEN', 'true');
    envManager.delete('MCP_HTTP_ALLOW_PRIVATE_URLS');
    try {
      await fetchAndConvertToMarkdown(mockServer as any, 'http://127.0.0.1:8080/private');
      assert.fail('Expected localhost URL to be blocked');
    } catch (error: any) {
      assert.ok(error.message.includes('blocked by security policy'));
    } finally {
      envManager.restore();
    }
  }, results);

  await testFunction('override allows localhost URL reads in hardened mode', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const testHtml = '<html><body><h1>Internal</h1></body></html>';
    const { url, close } = await startTestServer({ body: testHtml });

    envManager.set('MCP_HTTP_HARDEN', 'true');
    envManager.set('MCP_HTTP_ALLOW_PRIVATE_URLS', 'true');
    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url);
      assert.ok(result.includes('Internal'));
    } finally {
      await close();
      envManager.restore();
    }
  }, results);

  // ── section extraction ────────────────────────────────────────────────────

  await testFunction('Section extraction - existing section', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const testHtml = `
      <html><body>
        <h1>Introduction</h1><p>Intro paragraph.</p>
        <h2>Installation</h2><p>Install steps here.</p>
        <h2>Usage</h2><p>Usage details here.</p>
      </body></html>
    `;
    const { url, close } = await startTestServer({ body: testHtml });
    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url, 10000, {
        section: 'Installation',
      });
      assert.ok(result.includes('Installation'), `Expected "Installation" in: ${result}`);
      assert.ok(!result.includes('Usage'), `Expected "Usage" NOT in section result`);
    } finally {
      await close();
    }
  }, results);

  await testFunction('Section extraction - matches escaped and visible heading text', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const testHtml = `
      <h2><a href="#depends%5Fon">depends_on</a></h2><p>Dependency options.</p>
      <h3>Short syntax</h3><p>Child section.</p>
      <h2>Sibling</h2><p>Outside the selected section.</p>
    `;
    const { url, close } = await startTestServer({ body: testHtml });
    try {
      const expected = [
        '## [depends\\_on](#depends%5Fon)',
        'Dependency options.',
        '### Short syntax',
        'Child section.',
      ].join('\n\n');
      for (const section of ['depends\\_on', 'depends%5Fon', 'depends_on', 'DEPENDS_ON']) {
        const result = await fetchAndConvertToMarkdown(mockServer as any, url, 10000, { section });
        assert.equal(result.trimEnd(), expected, `Expected section for ${section}`);
      }
    } finally {
      await close();
      urlCache.clear();
    }
  }, results);

  await testFunction('Section extraction - exact heading wins over a partial match', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const body = `
      <h2>Uninstall</h2><p>remove it</p>
      <h2>Installation notes</h2><p>read first</p>
      <h2>Install ##</h2><p>run npm i</p>
      <h3>install</h3><p>second copy</p>
    `;
    const { url, close } = await startTestServer({ body });
    try {
      const read = async (section: string) =>
        fetchAndConvertToMarkdown(mockServer as any, url, 10000, { section });
      for (const section of ['Install', 'INSTALL', '## Install ##']) {
        const result = await read(section);
        assert.ok(result.includes('run npm i'), `Expected the Install section for ${section}: ${result}`);
        assert.ok(!result.includes('remove it') && !result.includes('read first'), result);
      }
      // Without an exact heading the first partial match is still used.
      assert.ok((await read('nstall')).includes('remove it'));
      assert.ok((await read('notes')).includes('read first'));
    } finally {
      await close();
      urlCache.clear();
    }
  }, results);

  await testFunction('Section extraction - exact match ignores heading markup', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const headings = [
      '<a href="/install">Install</a>',
      'Install <a href="#install">¶</a>',
      'Install<a href="#install" title="Direct link">\u200b</a>',
      '<strong>Install</strong>',
      '<em>Install</em>',
      '<code>Install</code>',
      '<a href="/Install_(macOS)">Install</a>',
    ];
    for (const heading of headings) {
      urlCache.clear();
      const body = `<h2>Uninstall</h2><p>remove it</p><h2>${heading}</h2><p>run npm i</p>`;
      const { url, close } = await startTestServer({ body });
      try {
        const result = await fetchAndConvertToMarkdown(mockServer as any, url, 10000, { section: 'install' });
        assert.ok(result.includes('run npm i') && !result.includes('remove it'), `${heading}: ${result}`);
      } finally {
        await close();
        urlCache.clear();
      }
    }
  }, results);

  await testFunction('Section extraction - a heading full of brackets is matched in linear time', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const body = `<h2>${'['.repeat(80_000)}</h2><p>noise</p><h2>Install</h2><p>run npm i</p>`;
    const { url, close } = await startTestServer({ body });
    try {
      const start = performance.now();
      const result = await fetchAndConvertToMarkdown(mockServer as any, url, 10000, { section: 'Install' });
      const elapsed = performance.now() - start;
      assert.ok(result.includes('run npm i') && !result.includes('noise'), result.slice(0, 200));
      assert.ok(elapsed < 2000, `Expected linear matching, took ${Math.round(elapsed)} ms`);
    } finally {
      await close();
      urlCache.clear();
    }
  }, results);

  await testFunction('Section extraction - section not found returns message', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const testHtml = '<html><body><h1>Overview</h1><p>Text.</p></body></html>';
    const { url, close } = await startTestServer({ body: testHtml });
    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url, 10000, {
        section: 'NonExistentSection',
      });
      assert.ok(result.includes('not found'), `Expected "not found" message, got: ${result}`);
    } finally {
      await close();
    }
  }, results);

  await testFunction('Section extraction - treats regex metacharacters as literals', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const testHtml = `
      <html><body>
        <h1>Overview</h1><p>Intro paragraph.</p>
        <h2>API (v1.0+) reference?</h2><p>Literal metacharacter heading content.</p>
        <h2>API v100 referencex</h2><p>Regex-like near miss should not be selected.</p>
      </body></html>
    `;
    const { url, close } = await startTestServer({ body: testHtml });
    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url, 10000, {
        section: 'API (v1.0+) reference?',
      });
      assert.ok(
        result.includes('API (v1.0+) reference?'),
        `Expected literal heading match, got: ${result}`,
      );
      assert.ok(
        result.includes('Literal metacharacter heading content'),
        `Expected matching section body, got: ${result}`,
      );
      assert.ok(
        !result.includes('Regex-like near miss'),
        'Expected regex-like near miss to be excluded',
      );
    } finally {
      await close();
    }
  }, results);

  await testFunction('Section extraction - ignores # lines inside fenced code blocks', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const testHtml = `
      <html><body>
        <h2>Installation</h2>
        <pre><code># install dependencies
npm ci
## build
npm run build</code></pre>
        <p>Install steps here.</p>
        <h2>Usage</h2><p>Usage details here.</p>
      </body></html>
    `;
    const { url, close } = await startTestServer({ body: testHtml });
    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url, 10000, {
        section: 'Installation',
      });
      assert.ok(result.includes('npm run build'), `Expected the whole code block, got: ${result}`);
      assert.ok(result.includes('Install steps here.'), `Expected text after the code block, got: ${result}`);
      assert.ok(!result.includes('Usage'), `Expected "Usage" NOT in section result: ${result}`);
    } finally {
      await close();
    }
  }, results);

  await testFunction('Section extraction - "#" text without a space does not end a section', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const testHtml = `
      <html><body>
        <h2>Usage</h2><p>#hashtag paragraph.</p><p>Usage details here.</p>
        <h2>License</h2><p>MIT.</p>
      </body></html>
    `;
    const { url, close } = await startTestServer({ body: testHtml });
    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url, 10000, {
        section: 'Usage',
      });
      assert.ok(result.includes('Usage details here.'), `Expected full section body, got: ${result}`);
      assert.ok(!result.includes('MIT.'), `Expected "License" NOT in section result: ${result}`);
    } finally {
      await close();
    }
  }, results);

  // ── paragraph range ───────────────────────────────────────────────────────

  await testFunction('Paragraph range - single paragraph', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const testHtml =
      '<html><body><p>First paragraph.</p><p>Second paragraph.</p><p>Third paragraph.</p></body></html>';
    const { url, close } = await startTestServer({ body: testHtml });
    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url, 10000, {
        paragraphRange: '1',
      });
      assert.ok(result.includes('First paragraph'), `Expected first paragraph, got: ${result}`);
      assert.ok(!result.includes('Second paragraph'), `Expected only first paragraph`);
    } finally {
      await close();
    }
  }, results);

  await testFunction('Paragraph range - specific range', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const testHtml =
      '<html><body><p>Para one.</p><p>Para two.</p><p>Para three.</p><p>Para four.</p></body></html>';
    const { url, close } = await startTestServer({ body: testHtml });
    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url, 10000, {
        paragraphRange: '2-3',
      });
      assert.ok(result.includes('Para two'), `Expected para two, got: ${result}`);
      assert.ok(result.includes('Para three'), `Expected para three, got: ${result}`);
      assert.ok(!result.includes('Para one'), `Expected para one excluded`);
    } finally {
      await close();
    }
  }, results);

  await testFunction('Paragraph range - range to end', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const testHtml =
      '<html><body><p>Alpha.</p><p>Beta.</p><p>Gamma.</p></body></html>';
    const { url, close } = await startTestServer({ body: testHtml });
    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url, 10000, {
        paragraphRange: '2-',
      });
      assert.ok(result.includes('Beta'), `Expected Beta, got: ${result}`);
      assert.ok(result.includes('Gamma'), `Expected Gamma, got: ${result}`);
      assert.ok(!result.includes('Alpha'), `Expected Alpha excluded`);
    } finally {
      await close();
    }
  }, results);

  await testFunction('Paragraph range - out of bounds returns message', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const testHtml = '<html><body><p>Only one paragraph.</p></body></html>';
    const { url, close } = await startTestServer({ body: testHtml });
    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url, 10000, {
        paragraphRange: '99',
      });
      assert.ok(
        result.includes('invalid') || result.includes('out of bounds'),
        `Expected out-of-bounds message, got: ${result}`,
      );
    } finally {
      await close();
    }
  }, results);

  // ── mainContent ───────────────────────────────────────────────────────────

  await testFunction('mainContent leaves out menus and keeps the article, cached apart from the whole page', async () => {
    const server = createMockServer() as any;
    urlCache.clear();
    const prose = '<p>A long enough paragraph of the article, with commas, clauses, and words that say something.</p>'.repeat(8);
    const { url, close } = await startTestServer({
      body: '<html><head><title>Guide</title></head><body>' +
        '<nav><ul><li><a href="/a">Menu entry</a></li><li><a href="/b">Other entry</a></li></ul></nav>' +
        '<main><article><h2>First part</h2>' + prose + '<pre><code class="language-ts">const a = 1;</code></pre>' +
        '<h2>Second part</h2>' + prose + '</article></main>' +
        '<footer><a href="/legal">Legal notice</a></footer></body></html>',
    });
    try {
      const whole = await fetchAndConvertToMarkdown(server, url);
      assert.ok(whole.includes('Menu entry') && whole.includes('Legal notice'));

      const main = await fetchAndConvertToMarkdown(server, url, 10000, { mainContent: true });
      assert.ok(!main.includes('Menu entry') && !main.includes('Legal notice'), main);
      assert.ok(main.includes('## First part') && main.includes('A long enough paragraph'), main);
      assert.ok(main.includes('```ts\nconst a = 1;\n```'), main);

      // Each comes back from the cache as it was, and the other options select within it.
      assert.equal(await fetchAndConvertToMarkdown(server, url), whole);
      assert.equal(await fetchAndConvertToMarkdown(server, url, 10000, { mainContent: true }), main);
      assert.equal(await fetchAndConvertToMarkdown(server, url, 10000, { mainContent: true, maxLength: 20 }), main.slice(0, 20));
      assert.equal(await fetchAndConvertToMarkdown(server, url, 10000, { mainContent: true, readHeadings: true }), '## First part\n## Second part');
    } finally {
      await close();
      urlCache.clear();
    }
  }, results);

  await testFunction('mainContent returns the whole page when there is no article', async () => {
    const server = createMockServer() as any;
    urlCache.clear();
    const { url, close } = await startTestServer({ body: '<html><body><ul><li>Only an entry</li></ul></body></html>' });
    try {
      const main = await fetchAndConvertToMarkdown(server, url, 10000, { mainContent: true });
      assert.ok(main.includes('Only an entry'), main);
      assert.equal(main, await fetchAndConvertToMarkdown(server, url));
    } finally {
      await close();
      urlCache.clear();
    }
  }, results);

  await testFunction('mainContent returns the whole page when it is too deep or too large to search', async () => {
    const article = '<nav>Menu entry</nav><article>' +
      '<p>A long enough paragraph, with commas, and words that say something.</p>'.repeat(12) + '</article>';
    const page = (body: string) => '<html><body>' + body + '</body></html>';
    assert.ok(!htmlToMarkdown(page(article), { mainContentUrl: 'https://example.com/' }).includes('Menu entry'));
    for (const body of [
      '<div>'.repeat(300) + article + '</div>'.repeat(300),
      article + '<i>x</i>'.repeat(20_000),
      article + '<div></div>'.repeat(50_000),
    ]) {
      assert.equal(htmlToMarkdown(page(body), { mainContentUrl: 'https://example.com/' }), htmlToMarkdown(page(body)));
    }
  }, results);

  await testFunction('mainContent and whole pages never share a cache entry, in either order, direct or through a solver', async () => {
    const env = new EnvManager();
    const page = (path: string) => '<html><body><nav>Menu entry</nav><article><h2>Page ' + path + '</h2>' +
      '<p>A long enough paragraph, with commas, and words that say something.</p>'.repeat(12) + '</article></body></html>';
    const target = await startHttpServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(req.method === 'HEAD' ? undefined : page(req.url!));
    });
    const solver = await startHttpServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        const { url } = JSON.parse(body) as { url: string };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', solution: { url, status: 200, cookies: [], userAgent: 'solver', response: page(new URL(url).pathname) } }));
      });
    });
    try {
      env.set('NO_PROXY', '127.0.0.1');
      for (const provider of [undefined, 'FLARESOLVERR_URL']) {
        if (provider) env.set(provider, solver.url);
        // The URL parser drops the newline, so the second URL is the page /amain and not a variant of /a.
        const requests: Array<{ url: string; mainContent: boolean; heading: string }> = [
          { url: target.url + '/a', mainContent: true, heading: 'Page /a\n' },
          { url: target.url + '/a\nmain', mainContent: false, heading: 'Page /amain\n' },
          { url: target.url + '/a', mainContent: false, heading: 'Page /a\n' },
        ];
        for (const order of [requests, [...requests].reverse()]) {
          urlCache.clear();
          for (const { url, mainContent, heading } of [...order, ...order]) {
            const text = await fetchAndConvertToMarkdown(createMockServer() as any, url, 10000, { mainContent });
            assert.ok(text.includes(heading), `${provider} ${JSON.stringify(url)} ${mainContent}: ${text.slice(0, 80)}`);
            assert.equal(text.includes('Menu entry'), !mainContent);
          }
          assert.equal(urlCache.getStats().size, 3);
        }
      }
    } finally { env.restore(); urlCache.clear(); await solver.close(); await target.close(); }
  }, results);

  await testFunction('mainContent keeps where links and images lead, after a redirect and with a base element', async () => {
    const env = new EnvManager();
    const prose = '<p>A long enough paragraph, with commas, and words that say something.</p>'.repeat(12);
    const page = (head: string) => '<html><head>' + head + '</head><body><article>' + prose +
      '<p><a href="next">next</a> <a href="/root?a=1&amp;b=2#c">root</a> <a href="#part">part</a> ' +
      '<a href="https://other.example/z">other</a> <img src="img/a.png" alt="image"></p>' + prose + '</article></body></html>';
    const heads: Record<string, string> = {
      '/docs/page': '', '/docs/absolute': '<base href="https://base.example/dir/">', '/docs/relative': '<base href="/assets/">',
      '/docs/unusable': '<base href="data:text/plain,x">',
    };
    const target = await startHttpServer((req, res) => {
      if (req.url === '/old') { res.writeHead(302, { location: '/docs/page' }); res.end(); return; }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(req.method === 'HEAD' ? undefined : page(heads[req.url!]));
    });
    const solver = await startHttpServer((req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', solution: { url: target.url + '/docs/page', status: 200, cookies: [], userAgent: 'solver', response: page('') } }));
    });
    const read = (path: string) => fetchAndConvertToMarkdown(createMockServer() as any, target.url + path, 10000, { mainContent: true });
    const check = (text: string, directory: string, root: string, part: string) => {
      for (const link of [`[next](${directory}next)`, `[root](${root}/root?a=1&b=2#c)`, `[part](${part})`,
        '[other](https://other.example/z)', `![image](${directory}img/a.png)`]) assert.ok(text.includes(link), `${link} not in ${text}`);
    };
    try {
      env.set('NO_PROXY', '127.0.0.1');
      urlCache.clear();
      for (const path of ['/docs/page', '/docs/unusable', '/old']) check(await read(path), target.url + '/docs/', target.url, '#part');
      check(await read('/docs/absolute'), 'https://base.example/dir/', 'https://base.example', 'https://base.example/dir/#part');
      check(await read('/docs/relative'), target.url + '/assets/', target.url, target.url + '/assets/#part');
      env.set('FLARESOLVERR_URL', solver.url);
      check(await read('/old'), target.url + '/docs/', target.url, '#part');
    } finally { env.restore(); urlCache.clear(); await solver.close(); await target.close(); }
  }, results);

  // ── readHeadings ──────────────────────────────────────────────────────────

  await testFunction('readHeadings option returns heading list', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const testHtml = `
      <html><body>
        <h1>Main Title</h1>
        <h2>Chapter One</h2>
        <h3>Section A</h3>
        <p>Some paragraph text that should not appear.</p>
        <h2>Chapter Two</h2>
      </body></html>
    `;
    const { url, close } = await startTestServer({ body: testHtml });
    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url, 10000, {
        readHeadings: true,
      });
      assert.ok(result.includes('Main Title'), `Expected Main Title, got: ${result}`);
      assert.ok(result.includes('Chapter One'), `Expected Chapter One, got: ${result}`);
      assert.ok(!result.includes('Some paragraph text'), `Paragraph should be excluded`);
    } finally {
      await close();
    }
  }, results);

  await testFunction('readHeadings ignores # lines inside fenced code blocks', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const testHtml = `
      <html><body>
        <h1>Main Title</h1>
        <pre><code># shell comment
echo hi</code></pre>
        <h2>Chapter One</h2>
      </body></html>
    `;
    const { url, close } = await startTestServer({ body: testHtml });
    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url, 10000, {
        readHeadings: true,
      });
      assert.equal(result, '# Main Title\n## Chapter One');
    } finally {
      await close();
    }
  }, results);

  await testFunction('readHeadings does not treat inline code with backticks as a fence', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const testHtml = `
      <html><body>
        <h1>Code blocks</h1>
        <p><code>\`\`\`</code> starts a fenced block.</p>
        <h2>Closing</h2>
      </body></html>
    `;
    const { url, close } = await startTestServer({ body: testHtml });
    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url, 10000, {
        readHeadings: true,
      });
      assert.equal(result, '# Code blocks\n## Closing');
    } finally {
      await close();
    }
  }, results);

  await testFunction('A fence followed by a no-break space does not close a code block', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    // The converter keeps &nbsp; as U+00A0, which trim() would strip; only
    // spaces or tabs may follow a closing fence (CommonMark §4.5).
    const testHtml = '<h1>Start</h1><pre><code>line\n```&nbsp;\n# snippet</code></pre><h1>Next</h1><p>next body</p>';
    const { url, close } = await startTestServer({ body: testHtml });
    try {
      const headings = await fetchAndConvertToMarkdown(mockServer as any, url, 10000, {
        readHeadings: true,
      });
      assert.equal(headings, '# Start\n# Next');

      urlCache.clear();
      const section = await fetchAndConvertToMarkdown(mockServer as any, url, 10000, {
        section: 'Next',
      });
      assert.equal(section, '# Next\n\nnext body');
    } finally {
      await close();
      urlCache.clear();
    }
  }, results);

  // ── fence-classification regression for the linear-scan fix (#411) ────────

  await testFunction('long backtick run with a later backtick does not stall heading scans (bounded, readHeadings + section)', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    // One attacker-controlled line: a long backtick run followed by any later
    // backtick, kept verbatim inside <pre><code>. The old lookahead regex
    // backtracked quadratically on it (~18 s at n=100000 on the reference
    // machine); the linear scan finishes in milliseconds.
    const n = 100000;
    const evil = '`'.repeat(n) + 'x' + '`'.repeat(n);
    // Static template + placeholder substitution: the page structure is a fixed
    // literal and the locally generated payload is substituted into it (no
    // interpolation of values into HTML-looking strings).
    const testHtml = '<html><body><h1>Start</h1><pre><code>__CODE__</code></pre><h1>End</h1><p>end body</p></body></html>'
      .replace('__CODE__', evil);
    const { url, close } = await startTestServer({ body: testHtml });
    try {
      const t0 = Date.now();
      const headings = await fetchAndConvertToMarkdown(mockServer as any, url, 30000, {
        readHeadings: true,
      });
      const headingsMs = Date.now() - t0;
      assert.equal(headings, '# Start\n# End');
      assert.ok(headingsMs < 10000, `readHeadings scan took ${headingsMs} ms (bound 10000 ms)`);

      urlCache.clear();
      const t1 = Date.now();
      const section = await fetchAndConvertToMarkdown(mockServer as any, url, 30000, {
        section: 'End',
      });
      const sectionMs = Date.now() - t1;
      assert.ok(section.includes('end body'), `Expected section body, got: ${section}`);
      assert.ok(!section.includes('Start'), `Expected only the End section, got: ${section}`);
      assert.ok(sectionMs < 10000, `section scan took ${sectionMs} ms (bound 10000 ms)`);
    } finally {
      await close();
      urlCache.clear();
    }
  }, results);

  await testFunction('inline code span with backticks does not open a fence (readHeadings + section)', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    // The old lookahead rule (and the linear check that replaced it) must keep
    // treating "```` ``` ````" as an inline code span, not a fence, so later
    // real headings are still classified in BOTH modes.
    const testHtml = `
      <html><body>
        <h1>Code blocks</h1>
        <p><code>\`\`\`</code> starts a fenced block.</p>
        <h2>Closing</h2><p>closing body.</p>
      </body></html>
    `;
    const { url, close } = await startTestServer({ body: testHtml });
    try {
      const headings = await fetchAndConvertToMarkdown(mockServer as any, url, 10000, {
        readHeadings: true,
      });
      assert.equal(headings, '# Code blocks\n## Closing');

      urlCache.clear();
      const section = await fetchAndConvertToMarkdown(mockServer as any, url, 10000, {
        section: 'Closing',
      });
      assert.ok(section.includes('closing body.'), `Expected section body, got: ${section}`);
    } finally {
      await close();
      urlCache.clear();
    }
  }, results);

  await testFunction('readHeadings with no headings returns message', async () => {
    const mockServer = createMockServer();
    urlCache.clear();

    const testHtml = '<html><body><p>Only plain text, no headings here.</p></body></html>';
    const { url, close } = await startTestServer({ body: testHtml });
    try {
      const result = await fetchAndConvertToMarkdown(mockServer as any, url, 10000, {
        readHeadings: true,
      });
      assert.ok(
        result.includes('No headings found'),
        `Expected "No headings found", got: ${result}`,
      );
    } finally {
      await close();
    }
  }, results);

  if (originalAllowPrivateUrls === undefined) {
    delete process.env.MCP_HTTP_ALLOW_PRIVATE_URLS;
  } else {
    process.env.MCP_HTTP_ALLOW_PRIVATE_URLS = originalAllowPrivateUrls;
  }

  printTestSummary(results, 'URL Reader Module');
  return results;
}

// Run if executed directly
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  runTests().then(results => {
    process.exit(results.failed > 0 ? 1 : 0);
  }).catch(console.error);
}

export { runTests };
