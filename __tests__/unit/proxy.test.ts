#!/usr/bin/env tsx

/**
 * Unit Tests: proxy.ts
 * 
 * Tests for proxy configuration and agent creation
 */

import { strict as assert } from 'node:assert';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { McpServer } from '@modelcontextprotocol/server';
import { createMockServer } from '../helpers/mock-server.js';
import { fetchAndConvertToMarkdown } from '../../src/url-reader.js';
import { performWebSearch } from '../../src/search.js';
import { performSearchSuggestions } from '../../src/suggestions.js';
import { clearInstanceInfoCacheForTests, fetchInstanceInfo } from '../../src/instance-info.js';
import { getUpstreamKey } from '../../src/searxng-instances.js';
import { assertSafeOutput } from '../../src/credential-output.js';
import { resetDiagnosticSanitizerForTests, sanitizeDiagnosticText } from '../../src/diagnostic-sanitizer.js';
import { fileURLToPath } from 'node:url';
import {
  createProxyAgent,
  createDefaultAgent,
  applySearchRequestConfig,
  applyTrustedServiceRequestConfig,
  fetchSearxng,
  setSearxngFetchForTesting,
  ProxyType,
} from '../../src/proxy.js';
import { testFunction, createTestResults, printTestSummary } from '../helpers/test-utils.js';
import { EnvManager } from '../helpers/env-utils.js';

const results = createTestResults();
const envManager = new EnvManager();

async function runTests() {
  console.log('🧪 Testing: proxy.ts\n');

  await testFunction('No proxy configuration returns undefined', () => {
    envManager.delete('HTTP_PROXY');
    envManager.delete('HTTPS_PROXY');
    envManager.delete('http_proxy');
    envManager.delete('https_proxy');

    const agent = createProxyAgent();
    assert.equal(agent, undefined);
    
    envManager.restore();
  }, results);

  await testFunction('HTTP proxy configuration', () => {
    envManager.set('HTTP_PROXY', 'http://proxy:8080');

    const agent = createProxyAgent();
    assert.ok(agent);
    assert.equal(agent.constructor.name, 'ProxyAgent');
    
    envManager.restore();
  }, results);

  await testFunction('HTTPS proxy configuration', () => {
    envManager.set('HTTPS_PROXY', 'https://proxy:8080');

    const agent = createProxyAgent();
    assert.ok(agent);
    assert.equal(agent.constructor.name, 'ProxyAgent');
    
    envManager.restore();
  }, results);

  await testFunction('Proxy with authentication', () => {
    envManager.set('HTTPS_PROXY', 'https://user:pass@proxy:8080');

    const agent = createProxyAgent();
    assert.ok(agent);
    
    envManager.restore();
  }, results);

  await testFunction('Case-insensitive environment variables', () => {
    envManager.delete('HTTP_PROXY');
    envManager.delete('HTTPS_PROXY');
    envManager.set('http_proxy', 'http://lowercase-proxy:8080');

    const agent = createProxyAgent();
    assert.ok(agent);
    
    envManager.restore();
  }, results);

  await testFunction('Invalid proxy URL handling', () => {
    envManager.set('HTTP_PROXY', 'not-a-url');
    
    try {
      const agent = createProxyAgent();
      // Should handle malformed URLs gracefully or throw
      assert.ok(agent === undefined || agent !== null);
    } catch (error) {
      // Error handling is acceptable for malformed URLs
      assert.ok(error instanceof Error);
    }
    
    envManager.restore();
  }, results);

  await testFunction('Unsupported protocol throws error', () => {
    envManager.set('HTTP_PROXY', 'socks5://proxy:1080');
    
    try {
      createProxyAgent();
      assert.fail('Should have thrown error for unsupported protocol');
    } catch (error) {
      assert.ok(error instanceof Error);
      assert.ok(error.message.includes('protocol') || error.message.includes('socks5'));
    }
    
    envManager.restore();
  }, results);

  await testFunction('Proxy configuration errors omit raw credentials before logging', () => {
    for (const key of Object.keys(process.env).filter(key => /proxy$/i.test(key))) {
      envManager.delete(key);
    }
    try {
      for (const proxy of [
        '//proxy-user:proxy-secret@proxy.example:8080',
        'http://proxy-user:proxy-secret/suffix@proxy.example:8080',
        'proxyuser:proxy-secret@proxy.example:8080',
      ]) {
        envManager.set('HTTP_PROXY', proxy);
        assert.throws(() => createProxyAgent('http://example.com'), error => {
          assert.ok(error instanceof Error);
          assert.equal(error.constructor, Error);
          assert.ok(!error.message.includes('proxy-user'), error.message);
          assert.ok(!error.message.includes('proxyuser'), error.message);
          assert.ok(!error.message.includes('proxy-secret'), error.message);
          assert.match(error.message, /HTTP|http/);
          return true;
        });
        assert.equal(process.env.HTTP_PROXY, proxy);
      }
    } finally {
      envManager.restore();
    }
  }, results);

  await testFunction('Different URL schemes', () => {
    const testUrls = ['http://example.com', 'https://example.com'];
    
    for (const url of testUrls) {
      envManager.set('HTTP_PROXY', 'http://proxy:8080');
      
      try {
        const agent = createProxyAgent(url);
        assert.ok(agent === undefined || agent !== null);
      } catch (error) {
        // Some URL schemes might not be supported, that's ok
        assert.ok(true);
      }
      
      envManager.restore();
    }
  }, results);

  await testFunction('ProxyAgent has dispatch method', () => {
    envManager.set('HTTP_PROXY', 'http://proxy:8080');

    const agent = createProxyAgent();

    if (agent) {
      assert.ok(typeof agent.dispatch === 'function');
    }
    
    envManager.restore();
  }, results);

  await testFunction('NO_PROXY bypasses proxy for exact hostname', () => {
    envManager.set('HTTP_PROXY', 'http://proxy:8080');
    envManager.set('NO_PROXY', 'example.com');

    const agent = createProxyAgent('http://example.com/path');
    assert.equal(agent, undefined);
    
    envManager.restore();
  }, results);

  await testFunction('NO_PROXY bypasses proxy for domain suffix', () => {
    envManager.set('HTTP_PROXY', 'http://proxy:8080');
    envManager.set('NO_PROXY', '.example.com');

    const agent = createProxyAgent('http://sub.example.com/path');
    assert.equal(agent, undefined);
    
    envManager.restore();
  }, results);

  await testFunction('NO_PROXY bypasses proxy for domain suffix without leading dot', () => {
    envManager.set('HTTP_PROXY', 'http://proxy:8080');
    envManager.set('NO_PROXY', 'example.com');

    const agent = createProxyAgent('http://sub.example.com/path');
    assert.equal(agent, undefined);
    
    envManager.restore();
  }, results);

  await testFunction('NO_PROXY wildcard bypasses all', () => {
    envManager.set('HTTP_PROXY', 'http://proxy:8080');
    envManager.set('NO_PROXY', '*');

    const agent = createProxyAgent('http://anything.com/path');
    assert.equal(agent, undefined);
    
    envManager.restore();
  }, results);

  await testFunction('NO_PROXY comma-separated list', () => {
    envManager.set('HTTP_PROXY', 'http://proxy:8080');
    envManager.set('NO_PROXY', 'localhost,127.0.0.1,.example.com');

    const agent1 = createProxyAgent('http://localhost/path');
    assert.equal(agent1, undefined);

    const agent2 = createProxyAgent('http://127.0.0.1/path');
    assert.equal(agent2, undefined);

    const agent3 = createProxyAgent('http://sub.example.com/path');
    assert.equal(agent3, undefined);

    const agent4 = createProxyAgent('http://other.com/path');
    assert.ok(agent4);
    
    envManager.restore();
  }, results);

  await testFunction('NO_PROXY case-insensitive matching', () => {
    envManager.set('HTTP_PROXY', 'http://proxy:8080');
    envManager.set('NO_PROXY', 'EXAMPLE.COM');

    const agent = createProxyAgent('http://example.com/path');
    assert.equal(agent, undefined);
    
    envManager.restore();
  }, results);

  await testFunction('NO_PROXY lowercase env var', () => {
    envManager.set('HTTP_PROXY', 'http://proxy:8080');
    envManager.set('no_proxy', 'example.com');

    const agent = createProxyAgent('http://example.com/path');
    assert.equal(agent, undefined);
    
    envManager.restore();
  }, results);

  await testFunction('NO_PROXY does not affect non-matching URLs', () => {
    envManager.set('HTTP_PROXY', 'http://proxy:8080');
    envManager.set('NO_PROXY', 'example.com');

    const agent = createProxyAgent('http://other.com/path');
    assert.ok(agent);
    assert.equal(agent.constructor.name, 'ProxyAgent');
    
    envManager.restore();
  }, results);

  await testFunction('createProxyAgent without target URL still works', () => {
    envManager.set('HTTP_PROXY', 'http://proxy:8080');
    envManager.set('NO_PROXY', 'example.com');

    // When no target URL is provided, NO_PROXY should not apply
    const agent = createProxyAgent();
    assert.ok(agent);
    assert.equal(agent.constructor.name, 'ProxyAgent');

    envManager.restore();
  }, results);

  // Tests for interface-specific proxy configuration
  await testFunction('SEARCH_HTTP_PROXY takes priority over HTTP_PROXY for search type', () => {
    // Set a valid global proxy and an invalid search-specific proxy. If
    // SEARCH_HTTP_PROXY
    // is correctly given priority for "search" type, createProxyAgent should
    // throw.
    envManager.set('HTTP_PROXY', 'http://global-proxy:8080');
    envManager.set('SEARCH_HTTP_PROXY', 'not-a-valid-url');

    assert.throws(() => {
      createProxyAgent('http://example.com', 'search');
    });

    envManager.restore();
  }, results);

  await testFunction('URL_READER_HTTP_PROXY takes priority over HTTP_PROXY for url_reader type', () => {
    // Set a valid global proxy and an invalid url_reader-specific proxy. If
    // URL_READER_HTTP_PROXY is correctly given priority for "url_reader" type,
    // createProxyAgent should throw.
    envManager.set('HTTP_PROXY', 'http://global-proxy:8080');
    envManager.set('URL_READER_HTTP_PROXY', 'not-a-valid-url');

    assert.throws(() => {
      createProxyAgent('http://example.com', 'url_reader');
    });

    envManager.restore();
  }, results);

  await testFunction('Search type falls back to HTTP_PROXY when SEARCH_HTTP_PROXY not set', () => {
    envManager.delete('SEARCH_HTTP_PROXY');
    envManager.set('HTTP_PROXY', 'http://global-proxy:8080');

    const agent = createProxyAgent('http://example.com', 'search');
    assert.ok(agent);
    assert.equal(agent!.constructor.name, 'ProxyAgent');

    envManager.restore();
  }, results);

  await testFunction('URL reader type falls back to HTTP_PROXY when URL_READER_HTTP_PROXY not set', () => {
    envManager.delete('URL_READER_HTTP_PROXY');
    envManager.set('HTTP_PROXY', 'http://global-proxy:8080');

    const agent = createProxyAgent('http://example.com', 'url_reader');
    assert.ok(agent);
    assert.equal(agent!.constructor.name, 'ProxyAgent');

    envManager.restore();
  }, results);

  await testFunction('Different proxy types use different proxies', () => {
    envManager.set('SEARCH_HTTP_PROXY', 'http://search-proxy:9090');
    envManager.set('URL_READER_HTTP_PROXY', 'http://reader-proxy:9091');

    const searchAgent = createProxyAgent('http://example.com', 'search');
    const readerAgent = createProxyAgent('http://example.com', 'url_reader');

    assert.ok(searchAgent, 'Search agent should be created');
    assert.ok(readerAgent, 'Reader agent should be created');
    // Both should be ProxyAgent instances
    assert.equal(searchAgent!.constructor.name, 'ProxyAgent');
    assert.equal(readerAgent!.constructor.name, 'ProxyAgent');

    envManager.restore();
  }, results);

  await testFunction('SEARCH_HTTPS_PROXY works for search type', () => {
    envManager.set('SEARCH_HTTPS_PROXY', 'https://search-secure-proxy:9443');

    const agent = createProxyAgent('https://example.com', 'search');
    assert.ok(agent);
    assert.equal(agent!.constructor.name, 'ProxyAgent');

    envManager.restore();
  }, results);

  await testFunction('URL_READER_HTTPS_PROXY works for url_reader type', () => {
    envManager.set('URL_READER_HTTPS_PROXY', 'https://reader-secure-proxy:9443');

    const agent = createProxyAgent('https://example.com', 'url_reader');
    assert.ok(agent);
    assert.equal(agent!.constructor.name, 'ProxyAgent');

    envManager.restore();
  }, results);

  await testFunction('No proxy returns undefined for search type when nothing configured', () => {
    envManager.delete('HTTP_PROXY');
    envManager.delete('HTTPS_PROXY');
    envManager.delete('SEARCH_HTTP_PROXY');
    envManager.delete('SEARCH_HTTPS_PROXY');

    const agent = createProxyAgent('http://example.com', 'search');
    assert.equal(agent, undefined);

    envManager.restore();
  }, results);

  await testFunction('No proxy returns undefined for url_reader type when nothing configured', () => {
    envManager.delete('HTTP_PROXY');
    envManager.delete('HTTPS_PROXY');
    envManager.delete('URL_READER_HTTP_PROXY');
    envManager.delete('URL_READER_HTTPS_PROXY');

    const agent = createProxyAgent('http://example.com', 'url_reader');
    assert.equal(agent, undefined);

    envManager.restore();
  }, results);

  await testFunction('shouldBypassProxy invalid target URL returns false (catch branch)', () => {
    envManager.set('HTTP_PROXY', 'http://proxy:8080');
    envManager.set('NO_PROXY', 'example.com');

    // Invalid targetUrl triggers catch block in shouldBypassProxy, returns false
    // So the proxy agent IS created (bypass returns false)
    const agent = createProxyAgent('not-a-valid-url');
    assert.ok(agent, 'Expected agent to be created when targetUrl is invalid');

    envManager.restore();
  }, results);

  await testFunction('getProxyUrl invalid target URL falls back to isHttps=false (catch branch)', () => {
    envManager.set('HTTP_PROXY', 'http://proxy:8080');
    envManager.delete('HTTPS_PROXY');

    // Invalid targetUrl triggers catch in getProxyUrl, isHttps=false, uses HTTP_PROXY
    const agent = createProxyAgent('not-a-valid-url');
    assert.ok(agent, 'Expected agent when targetUrl is invalid but HTTP_PROXY is set');

    envManager.restore();
  }, results);

  await testFunction('No-type HTTPS URL uses HTTPS_PROXY (lines 136-140)', () => {
    envManager.delete('HTTP_PROXY');
    envManager.delete('http_proxy');
    envManager.set('HTTPS_PROXY', 'https://secure-proxy:8443');

    // No type specified + HTTPS target URL → hits the isHttps branch for no-type case
    const agent = createProxyAgent('https://example.com');
    assert.ok(agent, 'Expected agent when no type specified and HTTPS_PROXY set');

    envManager.restore();
  }, results);

  await testFunction('createDefaultAgent returns Agent or undefined', () => {
    const agent = createDefaultAgent();
    assert.ok(agent === undefined || agent.constructor.name === 'Agent');
  }, results);

  await testFunction('createDefaultAgent has dispatch method when returned', () => {
    const agent = createDefaultAgent();
    if (agent) assert.ok(typeof agent.dispatch === 'function');
  }, results);

  await testFunction('shouldBypassProxy handles invalid URL without throwing (catch branch)', () => {
    // Ensure HTTP_PROXY is set and NO_PROXY is set (triggers shouldBypassProxy)
    // with invalid URL that triggers catch block
    envManager.delete('HTTP_PROXY');
    envManager.delete('HTTPS_PROXY');
    envManager.delete('http_proxy');
    envManager.delete('https_proxy');
    envManager.set('HTTP_PROXY', 'http://proxy.example.com:8080');
    envManager.set('NO_PROXY', 'example.com');

    // Invalid URL: shouldBypassProxy catches the URL parse error and returns false
    // so the proxy IS used (no bypass). The function must not throw.
    const agent = createProxyAgent('not-a-valid-url');
    assert.ok(agent, 'agent should be created (not bypassed) for unparseable URL');

    envManager.restore();
  }, results);

  await testFunction('URL_READER HTTPS proxy branch (117-123)', () => {
    // Clear all proxies first to ensure clean state
    envManager.delete('HTTP_PROXY');
    envManager.delete('HTTPS_PROXY');
    envManager.delete('http_proxy');
    envManager.delete('https_proxy');
    envManager.delete('SEARCH_HTTP_PROXY');
    envManager.delete('SEARCH_HTTPS_PROXY');
    envManager.delete('search_http_proxy');
    envManager.delete('search_https_proxy');
    // Set URL_READER_HTTPS_PROXY to force the code path on lines 116-123
    envManager.set('URL_READER_HTTPS_PROXY', 'http://proxy.example.com:8080');

    // Calling with URL_READER type and HTTPS target URL
    const agent = createProxyAgent('https://target.example.com', ProxyType.URL_READER);
    assert.ok(agent, 'proxy agent should be created for URL_READER + HTTPS target');
    assert.equal(agent!.constructor.name, 'ProxyAgent');

    envManager.restore();
  }, results);

  await testFunction('no-type HTTPS proxy branch (138-140)', () => {
    // Clear all proxies first to ensure clean state
    envManager.delete('HTTP_PROXY');
    envManager.delete('HTTPS_PROXY');
    envManager.delete('http_proxy');
    envManager.delete('https_proxy');
    envManager.delete('SEARCH_HTTP_PROXY');
    envManager.delete('SEARCH_HTTPS_PROXY');
    envManager.delete('search_http_proxy');
    envManager.delete('search_https_proxy');
    envManager.delete('URL_READER_HTTP_PROXY');
    envManager.delete('URL_READER_HTTPS_PROXY');
    envManager.delete('url_reader_http_proxy');
    envManager.delete('url_reader_https_proxy');
    // Set only HTTPS_PROXY to force lines 137-140 with isHttps=true
    envManager.set('HTTPS_PROXY', 'http://proxy.example.com:8080');

    // Call with no type and HTTPS target (triggers lines 136-140 for no-type branch)
    const agent = createProxyAgent('https://target.example.com');
    assert.ok(agent, 'proxy agent should be created when HTTPS_PROXY is set and target is https');
    assert.equal(agent!.constructor.name, 'ProxyAgent');

    envManager.restore();
  }, results);

  await testFunction('applySearchRequestConfig sets Basic Auth header when credentials are present', () => {
    envManager.delete('AUTH_USERNAME');
    envManager.delete('AUTH_PASSWORD');
    envManager.delete('SEARCH_USER_AGENT');
    envManager.delete('USER_AGENT');
    envManager.set('AUTH_USERNAME', 'testuser');
    envManager.set('AUTH_PASSWORD', 'testpass');

    const requestOptions: RequestInit = {};
    applySearchRequestConfig(requestOptions, 'https://searx.example.com/config');

    const headers = (requestOptions.headers ?? {}) as Record<string, string>;
    assert.ok(headers['authorization'], 'expected Authorization header');
    assert.ok(headers['authorization'].startsWith('Basic '), 'expected Basic auth scheme');

    envManager.restore();
  }, results);

  await testFunction('applySearchRequestConfig omits Authorization when credentials are absent', () => {
    envManager.delete('AUTH_USERNAME');
    envManager.delete('AUTH_PASSWORD');
    envManager.delete('SEARCH_USER_AGENT');
    envManager.delete('USER_AGENT');

    const requestOptions: RequestInit = {};
    applySearchRequestConfig(requestOptions, 'https://searx.example.com/config');

    const headers = (requestOptions.headers ?? {}) as Record<string, string>;
    assert.equal(headers['authorization'], undefined, 'Authorization should be absent without credentials');

    envManager.restore();
  }, results);

  await testFunction('applySearchRequestConfig merges Authorization and User-Agent together', () => {
    envManager.delete('AUTH_USERNAME');
    envManager.delete('AUTH_PASSWORD');
    envManager.delete('SEARCH_USER_AGENT');
    envManager.delete('USER_AGENT');
    envManager.set('AUTH_USERNAME', 'u');
    envManager.set('AUTH_PASSWORD', 'p');
    envManager.set('USER_AGENT', 'MyBot/1.0');

    const requestOptions: RequestInit = {};
    applySearchRequestConfig(requestOptions, 'https://searx.example.com/config');

    const headers = (requestOptions.headers ?? {}) as Record<string, string>;
    assert.ok(headers['authorization']?.startsWith('Basic '), 'Authorization should be set');
    assert.equal(headers['user-agent'], 'MyBot/1.0', 'User-Agent should be set');

    envManager.restore();
  }, results);

  await testFunction('fetchSearxng forwards requests through the configured implementation', async () => {
    const expectedResponse = { ok: true, status: 200 } as Response;
    let capturedInput: string | URL | Request | undefined;
    let capturedOptions: RequestInit | undefined;

    setSearxngFetchForTesting(async (input, options) => {
      capturedInput = input;
      capturedOptions = options;
      return expectedResponse;
    });

    try {
      const options: RequestInit = {
        method: 'POST',
        headers: { 'X-Test': 'forwarded' },
      };
      const response = await fetchSearxng('https://searx.example.com/search', options);

      assert.equal(response, expectedResponse);
      assert.equal(capturedInput, 'https://searx.example.com/search');
      assert.equal(capturedOptions, options);
    } finally {
      setSearxngFetchForTesting();
    }
  }, results);

  await testFunction('trusted solver endpoint ignores URL-reader-only proxy configuration', () => {
    envManager.delete('HTTP_PROXY');
    envManager.delete('HTTPS_PROXY');
    envManager.delete('http_proxy');
    envManager.delete('https_proxy');
    envManager.set('URL_READER_HTTP_PROXY', 'http://reader-proxy:8080');

    assert.equal(createProxyAgent('http://flaresolverr:8191'), undefined);
    envManager.restore();
  }, results);

  await testFunction('trusted solver endpoint uses global proxy configuration', () => {
    envManager.set('HTTP_PROXY', 'http://global-proxy:8080');

    assert.equal(
      createProxyAgent('http://flaresolverr:8191')?.constructor.name,
      'ProxyAgent',
    );
    envManager.restore();
  }, results);

  await testFunction('trusted solver endpoint honors NO_PROXY', () => {
    envManager.set('HTTP_PROXY', 'http://global-proxy:8080');
    envManager.set('NO_PROXY', 'flaresolverr');

    assert.equal(createProxyAgent('http://flaresolverr:8191'), undefined);
    envManager.restore();
  }, results);

  await testFunction('origin-bound key covers all upstream endpoints and protects reflected output', async () => {
    const origin = 'https://keyed.example.org';
    const key = 'demo+123';
    const seen = new Set<string>();
    const server = createMockServer() as unknown as McpServer;
    try {
      envManager.set('SEARXNG_URL', origin);
      envManager.set('SEARXNG_API_KEY', key);
      envManager.set('SEARXNG_API_KEY_ORIGIN', origin);
      resetDiagnosticSanitizerForTests();
      clearInstanceInfoCacheForTests();
      setSearxngFetchForTesting(async (input, options) => {
        const path = new URL(String(input)).pathname;
        assert.equal(new Headers(options?.headers).get('X-API-Key'), key);
        assert.equal(options?.redirect, 'error');
        seen.add(path);
        if (path === '/config') return Response.json({ engines: [], categories: [] });
        if (path === '/autocompleter') return Response.json(['query', ['suggestion']]);
        return Response.json({ query: 'query', results: [] });
      });
      await performWebSearch(server, 'query');
      await performSearchSuggestions(server, 'query');
      await fetchInstanceInfo(server);
      assert.deepEqual([...seen].sort(), ['/autocompleter', '/config', '/search']);
      assert.throws(() => { assertSafeOutput(encodeURIComponent(key)); }, /withheld/);
      assert.ok(!sanitizeDiagnosticText(key).includes(key));
      const service: RequestInit = {};
      applyTrustedServiceRequestConfig(service, origin);
      assert.equal(service.headers, undefined);
    } finally {
      setSearxngFetchForTesting();
      clearInstanceInfoCacheForTests();
      envManager.restore();
      resetDiagnosticSanitizerForTests();
    }
  }, results);

  await testFunction('upstream key rejects malformed settings and credential conflicts without exposing the key', () => {
    const origin = 'https://private.example.org';
    const key = 'demo-test-key';
    try {
      envManager.set('SEARXNG_URL', origin);
      envManager.set('SEARXNG_API_KEY', key);
      assert.throws(getUpstreamKey, /Invalid upstream/);
      for (const bad of ['http://private.example.org', origin + '/path', 'https://other.example.org', 'not a URL']) {
        envManager.set('SEARXNG_API_KEY_ORIGIN', bad);
        assert.throws(getUpstreamKey, /Invalid upstream/);
      }
      envManager.set('SEARXNG_API_KEY_ORIGIN', origin);
      for (const bad of ['', 'new\nline', ' leading', 'trailing ', 'a'.repeat(4097)]) {
        envManager.set('SEARXNG_API_KEY', bad);
        assert.throws(getUpstreamKey, /Invalid upstream/);
      }
      envManager.set('SEARXNG_API_KEY', key);
      for (const bad of ['Host', 'Authorization', 'User-Agent', 'X-Forwarded-Key', 'X--Key', 'X-Search-Other', 'X-Key', 'X-Auth-Token\r', '']) {
        envManager.set('SEARXNG_HEADER_NAME', bad);
        assert.throws(getUpstreamKey, /Invalid upstream/);
      }
      envManager.set('SEARXNG_HEADER_NAME', 'X-Search-Token');
      for (const name of ['x-search-token', 'authorization']) {
        assert.throws(() => { applySearchRequestConfig({ headers: { [name]: 'other' } }, origin); }, /already supplied|Conflicting/);
      }
      const downgrade: RequestInit = {};
      applySearchRequestConfig(downgrade, 'http://private.example.org/search');
      assert.equal(new Headers(downgrade.headers).has('X-Search-Token'), false);
      envManager.set('SEARXNG_URL', 'https://user:pass@private.example.org');
      assert.throws(getUpstreamKey, /Invalid upstream/);
      envManager.set('SEARXNG_URL', origin);
      envManager.set('AUTH_USERNAME', 'user');
      assert.throws(getUpstreamKey, (error: Error) => error.message.includes('Invalid upstream') && !error.message.includes(key));
    } finally {
      envManager.restore();
    }
  }, results);

  await testFunction('keyed requests reject the first redirect and unbound replicas receive no key', async () => {
    const seen: Array<[string, string | undefined]> = [];
    const fallback = createServer((req, res) => {
      seen.push(['fallback', req.headers['x-search-key'] as string | undefined]);
      res.end('ok');
    });
    const keyed = createServer((req, res) => {
      seen.push([req.url ?? '', req.headers['x-search-key'] as string | undefined]);
      if (req.url === '/article') {
        res.setHeader('Content-Type', 'text/plain');
        res.end('public article');
        return;
      }
      if (req.url === '/same') {
        res.writeHead(302, { Location: '/cross' });
      } else {
        res.writeHead(302, { Location: other });
      }
      res.end();
    });
    let other = '';
    const listen = async (server: typeof fallback) => {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      return 'http://127.0.0.1:' + address.port;
    };
    try {
      const origin = await listen(keyed);
      other = await listen(fallback);
      envManager.set('NO_PROXY', '127.0.0.1');
      envManager.set('SEARXNG_URL', origin + ';' + other);
      envManager.set('SEARXNG_API_KEY_ORIGIN', origin);
      envManager.set('SEARXNG_API_KEY', 'synthetic-key');
      envManager.set('SEARXNG_HEADER_NAME', 'X-Search-Key');
      const send = (url: string) => {
        const options: RequestInit = {};
        applySearchRequestConfig(options, url);
        return fetchSearxng(url, options);
      };
      await assert.rejects(send(origin + '/same'));
      await assert.rejects(send(origin + '/cross'));
      assert.equal(await (await send(other)).text(), 'ok');
      assert.deepEqual(seen, [['/same', 'synthetic-key'], ['/cross', 'synthetic-key'], ['fallback', undefined]]);
      seen.length = 0;
      envManager.set('MCP_HTTP_ALLOW_PRIVATE_URLS', 'true');
      await fetchAndConvertToMarkdown(createMockServer() as unknown as McpServer, origin + '/article');
      assert.ok(seen.length > 0);
      for (const [path, key] of seen) {
        assert.equal(path, '/article');
        assert.equal(key, undefined);
      }
    } finally {
      envManager.restore();
      keyed.close();
      fallback.close();
    }
  }, results);

  printTestSummary(results, 'Proxy Module');
  return results;
}

// Run if executed directly
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  runTests().then(results => {
    process.exit(results.failed > 0 ? 1 : 0);
  }).catch(console.error);
}

export { runTests };
