#!/usr/bin/env tsx

/**
 * Integration Tests: MCP handler dispatch via InMemoryTransport
 *
 * Wires a real SDK Client to createMcpServer() using InMemoryTransport.
 * Every setRequestHandler in src/index.ts is exercised through the protocol.
 * Outbound fetch is intercepted by FetchMocker — no real network needed.
 */

import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import {
  createMcpServer,
  createToolAdmissionController,
  TOOL_ADMISSION_REJECTION_MESSAGE,
  ToolAdmissionController,
} from '../../src/index.js';
import {
  normalizePositiveInteger,
  parseBoundedInteger,
  parsePositiveInteger,
  parseStrictInteger,
} from '../../src/env-int.js';
import {
  initializeDiagnosticSanitizer,
  resetDiagnosticSanitizerForTests,
} from '../../src/diagnostic-sanitizer.js';
import {
  INSTANCE_INFO_TOOL,
  LITE_INSTANCE_INFO_TOOL,
  LITE_READ_URL_TOOL,
  LITE_SUGGESTIONS_TOOL,
  LITE_WEB_SEARCH_TOOL,
  READ_URL_TOOL,
  REVERSE_IMAGE_TOOL,
  LITE_REVERSE_IMAGE_TOOL,
  SUGGESTIONS_TOOL,
  WEB_SEARCH_TOOL,
} from '../../src/types.js';
import { clearInstanceInfoCacheForTests } from '../../src/instance-info.js';
import { FetchMocker, createCapturingMockFetch, createMockFetch } from '../helpers/mock-fetch.js';
import { testFunction, createTestResults, printTestSummary } from '../helpers/test-utils.js';

const results = createTestResults();
const fetchMocker = new FetchMocker();

type ToolSnapshotInput = {
  name: string;
  annotations?: unknown;
  inputSchema: { required?: unknown; properties?: Record<string, Record<string, unknown>> };
};

function propertyStructuralSnapshot(properties: Record<string, Record<string, unknown>>) {
  return Object.fromEntries(Object.entries(properties).map(([name, schema]) => [name, {
    type: schema.type,
    minimum: schema.minimum,
    maximum: schema.maximum,
    enum: schema.enum,
    default: schema.default,
  }]));
}

function toolSnapshot(tool: ToolSnapshotInput) {
  const properties = tool.inputSchema.properties ?? {};
  return {
    name: tool.name,
    annotations: tool.annotations,
    required: tool.inputSchema.required ?? [],
    propertyOrder: Object.keys(properties),
    properties: propertyStructuralSnapshot(properties),
  };
}

function toolStructuralSnapshot(tools: ToolSnapshotInput[]) {
  return tools.map(toolSnapshot);
}

async function checkStructuredResults(client: Client, lite: string) {
  const tools = (await client.listTools()).tools;
  for (const definition of [SUGGESTIONS_TOOL, INSTANCE_INFO_TOOL, WEB_SEARCH_TOOL]) {
    assert.ok(definition.outputSchema);
    assert.deepEqual(tools.find(tool => tool.name === definition.name)?.outputSchema, definition.outputSchema);
  }
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  const suggest = await call('searxng_search_suggestions', { query: 'term' });
  assert.deepEqual(suggest.structuredContent, { query: 'term', suggestions: ['one'] });
  assert.equal((suggest.content[0] as {text: string}).text, JSON.stringify(suggest.structuredContent, null, 2));
  const info = await call('searxng_instance_info', {});
  assert.equal((info.structuredContent as {available: boolean}).available, true);
  assert.deepEqual(info.structuredContent, JSON.parse((info.content[0] as {text: string}).text));

  process.env.SEARXNG_DEFAULT_RESPONSE_FORMAT = 'json';
  for (const detail of ['full', 'compact']) {
    const args = { query: 'lookup-' + lite + detail, result_detail: detail };
    for (let attempt = 0; attempt < 2; attempt++) {
      const json = await call('searxng_web_search', args);
      const data = JSON.parse((json.content[0] as {text: string}).text);
      assert.deepEqual(json.structuredContent, { format: 'json', data });
      if (detail === 'full' && attempt === 1) assert.equal(data.cached, true);
    }
    const text = await call('searxng_web_search', { ...args, response_format: 'text' });
    assert.deepEqual(text.structuredContent, { format: 'text', text: (text.content[0] as {text: string}).text });
  }
  const invalid = await call('searxng_web_search', { pageno: -1 });
  assert.equal(invalid.isError, true);
  assert.equal(invalid.structuredContent, undefined);
}

function wireJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

const FULL_TOOL_STRUCTURAL_SNAPSHOTS = [
  { name: 'searxng_web_search', annotations: { readOnlyHint: true, openWorldHint: true }, required: ['query'], propertyOrder: ['query', 'pageno', 'pages', 'time_range', 'language', 'safesearch', 'min_score', 'num_results', 'categories', 'engines', 'include_domains', 'exclude_domains', 'response_format', 'result_detail'], properties: {
    query: { type: 'string', minimum: undefined, maximum: undefined, enum: undefined, default: undefined },
    pageno: { type: 'integer', minimum: 1, maximum: undefined, enum: undefined, default: 1 },
    pages: { type: 'integer', minimum: 1, maximum: 5, enum: undefined, default: 1 },
    time_range: { type: 'string', minimum: undefined, maximum: undefined, enum: ['day', 'week', 'month', 'year'], default: undefined },
    language: { type: 'string', minimum: undefined, maximum: undefined, enum: undefined, default: 'all' },
    safesearch: { type: 'string', minimum: undefined, maximum: undefined, enum: ['0', '1', '2'], default: undefined },
    min_score: { type: 'number', minimum: 0, maximum: 1, enum: undefined, default: undefined },
    num_results: { type: 'number', minimum: 1, maximum: 20, enum: undefined, default: undefined },
    categories: { type: 'string', minimum: undefined, maximum: undefined, enum: undefined, default: undefined },
    engines: { type: 'string', minimum: undefined, maximum: undefined, enum: undefined, default: undefined },
    include_domains: { type: 'string', minimum: undefined, maximum: undefined, enum: undefined, default: undefined },
    exclude_domains: { type: 'string', minimum: undefined, maximum: undefined, enum: undefined, default: undefined },
    response_format: { type: 'string', minimum: undefined, maximum: undefined, enum: ['text', 'json'], default: undefined },
    result_detail: { type: 'string', minimum: undefined, maximum: undefined, enum: ['compact', 'full'], default: undefined },
  } },
  { name: 'web_url_read', annotations: { readOnlyHint: true, openWorldHint: true }, required: ['url'], propertyOrder: ['url', 'startChar', 'maxLength', 'section', 'paragraphRange', 'readHeadings', 'mainContent', 'response_format'], properties: {
    url: { type: 'string', minimum: undefined, maximum: undefined, enum: undefined, default: undefined },
    startChar: { type: 'number', minimum: 0, maximum: undefined, enum: undefined, default: undefined },
    maxLength: { type: 'number', minimum: 1, maximum: undefined, enum: undefined, default: undefined },
    section: { type: 'string', minimum: undefined, maximum: undefined, enum: undefined, default: undefined },
    paragraphRange: { type: 'string', minimum: undefined, maximum: undefined, enum: undefined, default: undefined },
    readHeadings: { type: 'boolean', minimum: undefined, maximum: undefined, enum: undefined, default: undefined },
    mainContent: { type: 'boolean', minimum: undefined, maximum: undefined, enum: undefined, default: undefined },
    response_format: { type: 'string', minimum: undefined, maximum: undefined, enum: ['markdown', 'json'], default: undefined },
  } },
  { name: 'searxng_search_suggestions', annotations: { readOnlyHint: true, openWorldHint: true }, required: ['query'], propertyOrder: ['query', 'language'], properties: {
    query: { type: 'string', minimum: undefined, maximum: undefined, enum: undefined, default: undefined },
    language: { type: 'string', minimum: undefined, maximum: undefined, enum: undefined, default: 'all' },
  } },
  { name: 'searxng_instance_info', annotations: { readOnlyHint: true, openWorldHint: true }, required: [], propertyOrder: ['includeEngines', 'includeDisabled', 'category', 'refresh'], properties: {
    includeEngines: { type: 'boolean', minimum: undefined, maximum: undefined, enum: undefined, default: false },
    includeDisabled: { type: 'boolean', minimum: undefined, maximum: undefined, enum: undefined, default: false },
    category: { type: 'string', minimum: undefined, maximum: undefined, enum: undefined, default: undefined },
    refresh: { type: 'boolean', minimum: undefined, maximum: undefined, enum: undefined, default: false },
  } },
];

const LITE_TOOL_STRUCTURAL_SNAPSHOTS = [
  { name: 'searxng_web_search', annotations: undefined, required: ['query'], propertyOrder: ['query'], properties: { query: { type: 'string', minimum: undefined, maximum: undefined, enum: undefined, default: undefined } } },
  { name: 'web_url_read', annotations: undefined, required: ['url'], propertyOrder: ['url'], properties: { url: { type: 'string', minimum: undefined, maximum: undefined, enum: undefined, default: undefined } } },
  { name: 'searxng_search_suggestions', annotations: undefined, required: ['query'], propertyOrder: ['query'], properties: { query: { type: 'string', minimum: undefined, maximum: undefined, enum: undefined, default: undefined } } },
  { name: 'searxng_instance_info', annotations: undefined, required: [], propertyOrder: [], properties: {} },
];

/** Spin up a fresh Client↔Server pair for each test. Call client.close() when done. */
function createTestAdmissionController() {
  return new ToolAdmissionController({
    rateWindowMs: 60_000,
    rateMax: 10_000,
    maxInFlight: 256,
  });
}

async function connect(controller = createTestAdmissionController()) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpServer = createMcpServer(controller);
  const client = new Client(
    { name: 'test-client', version: '1.0.0' },
    { capabilities: {} }
  );
  await mcpServer.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, mcpServer };
}

async function connectWithLogs(controller = createTestAdmissionController()) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpServer = createMcpServer(controller);
  const client = new Client(
    { name: 'test-client', version: '1.0.0' },
    { capabilities: { logging: {} } },
  );
  const logs: unknown[] = [];
  client.setNotificationHandler('notifications/message', (notification) => {
    logs.push(notification);
  });
  await mcpServer.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, logs };
}

async function waitForResponse(
  responses: Array<Record<string, any>>,
  id: number,
): Promise<Record<string, any>> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const response = responses.find((candidate) => candidate.id === id);
    if (response) return response;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`Timed out waiting for JSON-RPC response ${id}`);
}

/** Minimal valid SearXNG JSON response */
const SEARXNG_RESPONSE = JSON.stringify({
  results: [
    {
      title: 'Test Result',
      url: 'https://example.com/result',
      content: 'A test snippet',
      score: 1.0,
    },
  ],
});

const MANY_SEARXNG_RESULTS_RESPONSE = JSON.stringify({
  results: Array.from({ length: 5 }, (_, index) => ({
    title: `Result ${index + 1}`,
    url: `https://example.com/${index + 1}`,
    content: `Snippet ${index + 1}`,
    score: 1 - index * 0.1,
  })),
});

/** Minimal HTML for URL reader */
const HTML_RESPONSE = '<html><body><h1>Hello</h1><p>World</p></body></html>';
const LONG_HTML_RESPONSE = '<html><body><p>abcdefghijklmnopqrstuvwxyz</p></body></html>';

async function withLocalHtmlServer(body: string, test: (url: string) => Promise<void>) {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(body);
  });

  await new Promise<void>((resolve, reject) => {
    server.listen(0, '127.0.0.1', resolve);
    server.once('error', reject);
  });

  const address = server.address() as net.AddressInfo;
  try {
    await test(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  }
}

async function withPrivateUrlReadsAllowed(test: () => Promise<void>) {
  const originalValue = process.env.MCP_HTTP_ALLOW_PRIVATE_URLS;
  process.env.MCP_HTTP_ALLOW_PRIVATE_URLS = 'true';
  try {
    await test();
  } finally {
    if (originalValue === undefined) {
      delete process.env.MCP_HTTP_ALLOW_PRIVATE_URLS;
    } else {
      process.env.MCP_HTTP_ALLOW_PRIVATE_URLS = originalValue;
    }
  }
}

interface DiagnosticScenario {
  name: string;
  responses: Array<Record<string, unknown>>;
  degraded: boolean;
  metadata?: boolean;
  min_score?: number;
}

function diagnosticCases(scenario: DiagnosticScenario) {
  return [false, true].flatMap(fanout => [false, true].flatMap(reverse =>
    ['text', 'json'].flatMap(format => ['compact', 'full'].map(detail => ({
      scenario, fanout, reverse, format, detail,
    })))));
}

type DiagnosticCase = ReturnType<typeof diagnosticCases>[number];

function assertDiagnosticJson(text: string, scenario: DiagnosticScenario, detail: string): void {
  const data = JSON.parse(text);
  if (scenario.name === 'filtered') assert.deepEqual(data.results, []);
  if (scenario.name === 'malformed') assert.deepEqual(data.unresponsive_engines, [['bing', ''], ['google engine', 'rate limited']]);
  if (scenario.name === 'metadata' && detail === 'full') {
    for (const field of ['answers', 'infoboxes', 'corrections', 'suggestions']) assert.ok(data[field].length);
  }
}

function expectsDegraded(scenario: DiagnosticScenario, detail: string): boolean {
  return scenario.degraded && !(scenario.metadata && detail === 'full');
}

function assertSuccessfulDiagnostics(text: string, { scenario, format, detail }: DiagnosticCase): void {
  if (scenario.metadata && detail === 'full') assert.match(text, /Useful answer/);
  if (format === 'json') assertDiagnosticJson(text, scenario, detail);
  if (scenario.name === 'duplicate metadata') assert.equal(text.split('Useful answer').length - 1, 1);
}

function assertDiagnosticOutcome(result: Awaited<ReturnType<Client['callTool']>>, testCase: DiagnosticCase): void {
  const { scenario, fanout, reverse, format, detail } = testCase;
  const text = (result.content as Array<{ text: string }>)[0].text;
  const degraded = expectsDegraded(scenario, detail);
  const label = `${scenario.name}/${fanout}/${reverse}/${format}/${detail}`;
  assert.equal(result.isError === true, degraded, label);
  if (degraded) {
    assert.match(text, /Search Degraded/, label);
    assert.doesNotMatch(text, /every engine failed|all engines failed/i);
  } else assertSuccessfulDiagnostics(text, testCase);
  if (scenario.name !== 'clean') assert.match(text, /google|bing/, label);
  if (scenario.responses.length > 1 && scenario.degraded) {
    assert.match(text, /google/, label);
    assert.match(text, /bing/, label);
  }
}

async function runDiagnosticCase(testCase: DiagnosticCase): Promise<void> {
  const { scenario, fanout, reverse, format, detail } = testCase;
  const payloads = reverse ? [...scenario.responses].reverse() : scenario.responses;
  const instances = payloads.map((_, index) => `https://diagnostics-${index}.example.com`);
  process.env.SEARXNG_URL = instances.join(';');
  process.env.SEARXNG_FANOUT = String(fanout);
  fetchMocker.mock(async url => {
    const index = instances.indexOf(new URL(url.toString()).origin);
    assert.ok(index >= 0);
    return new Response(JSON.stringify({ query: 'test', number_of_results: 0, ...payloads[index] }));
  });
  const { client } = await connect();
  try {
    const result = await client.callTool({ name: 'searxng_web_search', arguments: {
      query: `${scenario.name}/${fanout}/${reverse}/${format}/${detail}`, response_format: format, result_detail: detail,
      ...(scenario.min_score ? { min_score: scenario.min_score } : {}),
    } });
    assertDiagnosticOutcome(result, testCase);
  } finally { await client.close(); fetchMocker.restore(); }
}

async function runTests() {
  await testFunction('engine diagnostics preserve MCP error and metadata semantics across formats and replicas', async () => {
    const row = { title: 'Useful row', url: 'https://example.com/row', content: 'Row content', score: 0.5 };
    const failure = [['google', 'CAPTCHA']];
    const scenarios = [
      { name: 'clean', responses: [{ results: [] }], degraded: false },
      { name: 'degraded', responses: [{ results: [], unresponsive_engines: failure }], degraded: true },
      { name: 'empty metadata', responses: [{ results: [], unresponsive_engines: failure, answers: ['', null], infoboxes: [{ infobox: '', content: '' }] }], degraded: true },
      { name: 'malformed', responses: [{ results: [row], unresponsive_engines: [null, 42, {}, [], [''], ['bad', {}], ['bing', ''], ['google\nengine', 'rate\nlimited']] }], degraded: false },
      { name: 'partial', responses: [{ results: [row], unresponsive_engines: failure }], degraded: false },
      { name: 'filtered', responses: [{ results: [row], unresponsive_engines: failure }], degraded: false, min_score: 0.9 },
      { name: 'metadata', responses: [{ results: [], unresponsive_engines: failure, answers: ['Useful answer'], infoboxes: [{ infobox: 'Useful infobox', content: 'Useful detail' }], corrections: ['Useful correction'], suggestions: ['Useful suggestion'] }], degraded: true, metadata: true },
      { name: 'clean replica', responses: [{ results: [], unresponsive_engines: failure }, { results: [] }], degraded: false },
      { name: 'failing replicas', responses: [{ results: [], unresponsive_engines: failure }, { results: [], unresponsive_engines: [['bing', 'timeout']] }], degraded: true },
      { name: 'metadata replica', responses: [{ results: [], unresponsive_engines: failure }, { results: [], unresponsive_engines: [['bing', 'timeout']], answers: ['Useful answer'] }], degraded: true, metadata: true },
      { name: 'duplicate metadata', responses: [{ results: [], unresponsive_engines: failure, answers: ['Useful answer'] }, { results: [], unresponsive_engines: [['bing', 'timeout']], answers: ['Useful answer'] }], degraded: true, metadata: true },
    ];
    try {
      for (const testCase of scenarios.flatMap(diagnosticCases)) await runDiagnosticCase(testCase);
    } finally { fetchMocker.restore(); }
  }, results);

  await testFunction('degraded retries recover without caching errors and cache successful diagnostics', async () => {
    process.env.SEARXNG_URL = 'https://retry-diagnostics.example.com';
    let recovered = false;
    let fetches = 0;
    fetchMocker.mock(async () => {
      fetches++;
      return new Response(JSON.stringify({ results: recovered ? [{ title: 'Recovered', url: 'https://example.com', content: 'Success' }] : [], unresponsive_engines: [['google', 'CAPTCHA']] }));
    });
    const { client } = await connect();
    const call = () => client.callTool({ name: 'searxng_web_search', arguments: { query: 'same diagnostic query', response_format: 'json', result_detail: 'compact' } });
    try {
      assert.equal((await call()).isError, true);
      recovered = true;
      const success = await call();
      assert.notEqual(success.isError, true);
      assert.deepEqual((await call()).content, success.content);
      assert.equal(fetches, 2);
    } finally { await client.close(); fetchMocker.restore(); }
  }, results);

  await testFunction('metadata-only upstream HTTP responses remain usable on the MCP wire', async () => {
    // Controlled HTTP fixture: proves the consumer network/wire path, not a live SearXNG engine.
    const upstream = http.createServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ results: [], answers: ['Controlled upstream answer'], unresponsive_engines: [['google', 'CAPTCHA']] }));
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    process.env.SEARXNG_URL = `http://127.0.0.1:${(upstream.address() as net.AddressInfo).port}`;
    const { client } = await connect();
    try {
      for (const format of ['text', 'json']) {
        const result = await client.callTool({ name: 'searxng_web_search', arguments: {
          query: `controlled metadata ${format}`, response_format: format, result_detail: 'full',
        } });
        assert.notEqual(result.isError, true);
        assert.match((result.content as Array<{ text: string }>)[0].text, /Controlled upstream answer/);
        assert.match((result.content as Array<{ text: string }>)[0].text, /google/);
      }
    } finally {
      await client.close();
      await new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()));
    }
  }, results);
  console.log('🧪 Integration Testing: MCP handler dispatch (InMemoryTransport)\n');

  await testFunction('createMcpServer fails fast without the required admission controller', () => {
    assert.throws(
      () => createMcpServer(undefined as never),
      /Tool admission controller is required/,
    );
  }, results);

  await testFunction('bounded tool admission configuration uses strict safe defaults', () => {
    assert.equal(parseStrictInteger(' +001 '), 1);
    assert.equal(parseStrictInteger('1e3'), undefined);
    assert.equal(parsePositiveInteger(undefined, 7), 7);
    assert.equal(parsePositiveInteger('  ', 7), 7);
    assert.equal(parsePositiveInteger('-1', 7), 7);
    assert.equal(normalizePositiveInteger(3, 7), 3);
    assert.equal(normalizePositiveInteger(0, 7), 7);
    assert.deepEqual(parseBoundedInteger(undefined, 300, 1, 10_000), { value: 300, invalid: false });
    assert.deepEqual(parseBoundedInteger('  ', 300, 1, 10_000), { value: 300, invalid: false });
    assert.deepEqual(parseBoundedInteger('  +001  ', 300, 1, 10_000), { value: 1, invalid: false });
    assert.deepEqual(parseBoundedInteger('10000', 300, 1, 10_000), { value: 10_000, invalid: false });
    assert.deepEqual(parseBoundedInteger('0', 300, 1, 10_000), { value: 300, invalid: true });
    assert.deepEqual(parseBoundedInteger('10ms', 300, 1, 10_000), { value: 300, invalid: true });
    assert.deepEqual(parseBoundedInteger('9007199254740992', 300, 1, 10_000), { value: 300, invalid: true });
  }, results);

  await testFunction('tool admission is rate-first, shared, and releases capacity exactly once', () => {
    let now = 0;
    const controller = new ToolAdmissionController(
      { rateWindowMs: 1_000, rateMax: 2, maxInFlight: 1 },
      () => now,
    );
    const first = controller.admit();
    assert.ok(first.release, 'first call should reserve a slot');
    assert.equal(controller.admit().reason, 'concurrency', 'rate admission must precede concurrency');
    first.release!();
    const exhausted = controller.admit();
    assert.equal(exhausted.reason, 'rate');
    now = 1_000;
    const recovered = controller.admit();
    assert.ok(recovered.release, 'the next fixed window should recover the rate budget');
    recovered.release!();
    recovered.release!();
  }, results);

  await testFunction('tool admission warnings are value-free and configuration is read once', () => {
    const originalWindow = process.env.MCP_TOOL_RATE_WINDOW_MS;
    const originalRate = process.env.MCP_TOOL_RATE_MAX;
    const originalInFlight = process.env.MCP_TOOL_MAX_IN_FLIGHT;
    const warnings: unknown[][] = [];
    const originalWarn = console.warn;
    process.env.MCP_TOOL_RATE_WINDOW_MS = 'window-invalid';
    process.env.MCP_TOOL_RATE_MAX = 'rate-invalid';
    process.env.MCP_TOOL_MAX_IN_FLIGHT = 'in-flight-invalid';
    console.warn = (...values: unknown[]) => { warnings.push(values); };
    try {
      const controller = createToolAdmissionController();
      assert.equal(controller.admit().release !== undefined, true);
      assert.equal(warnings.length, 3);
      const output = warnings.map((warning) => String(warning[0])).join('\n');
      assert.ok(output.includes('MCP_TOOL_RATE_WINDOW_MS'), output);
      assert.ok(output.includes('MCP_TOOL_RATE_MAX'), output);
      assert.ok(output.includes('MCP_TOOL_MAX_IN_FLIGHT'), output);
      assert.ok(output.includes('60000'), output);
      assert.ok(output.includes('300'), output);
      assert.ok(output.includes('16'), output);
      assert.ok(!output.includes('window-invalid'), output);
      assert.ok(!output.includes('rate-invalid'), output);
      assert.ok(!output.includes('in-flight-invalid'), output);
    } finally {
      console.warn = originalWarn;
      if (originalWindow === undefined) delete process.env.MCP_TOOL_RATE_WINDOW_MS;
      else process.env.MCP_TOOL_RATE_WINDOW_MS = originalWindow;
      if (originalRate === undefined) delete process.env.MCP_TOOL_RATE_MAX;
      else process.env.MCP_TOOL_RATE_MAX = originalRate;
      if (originalInFlight === undefined) delete process.env.MCP_TOOL_MAX_IN_FLIGHT;
      else process.env.MCP_TOOL_MAX_IN_FLIGHT = originalInFlight;
    }
  }, results);

  await testFunction('rate-window rollover leaves an outstanding in-flight reservation held', () => {
    let monotonicNow = 10;
    const controller = new ToolAdmissionController(
      { rateWindowMs: 1_000, rateMax: 1, maxInFlight: 1 },
      () => monotonicNow,
    );
    const held = controller.admit();
    assert.ok(held.release);
    const originalDateNow = Date.now;
    try {
      Date.now = () => Number.MAX_SAFE_INTEGER;
      assert.equal(controller.admit().reason, 'rate', 'wall-clock jumps must not reset the rate window');
      Date.now = () => -1_000_000;
      assert.equal(controller.admit().reason, 'rate', 'backward wall-clock jumps must not reset the rate window');
      monotonicNow = 1_010;
      assert.equal(controller.admit().reason, 'concurrency');
    } finally {
      Date.now = originalDateNow;
    }
    held.release!();
    monotonicNow = 2_010;
    assert.ok(controller.admit().release, 'only the rate counter resets at monotonic rollover');
  }, results);

  await testFunction('the in-flight ceiling is exact and racing terminal releases are idempotent', async () => {
    const controller = new ToolAdmissionController({ rateWindowMs: 60_000, rateMax: 10, maxInFlight: 2 });
    let active = 0;
    let peak = 0;
    const reserve = () => {
      const admission = controller.admit();
      assert.ok(admission.release);
      active += 1;
      peak = Math.max(peak, active);
      let terminal = false;
      return () => {
        admission.release!();
        if (terminal) return;
        terminal = true;
        active -= 1;
      };
    };
    const first = reserve();
    const second = reserve();
    assert.equal(controller.admit().reason, 'concurrency');
    assert.equal(peak, 2);
    await Promise.all([Promise.resolve().then(first), Promise.resolve().then(first)]);
    assert.equal(active, 1);
    const third = reserve();
    assert.equal(peak, 2, 'the observed peak must equal, never exceed, the configured ceiling');
    second();
    third();
    assert.equal(active, 0);
  }, results);

  await testFunction('shared servers reject exhausted tool calls while control traffic remains available', async () => {
    const controller = new ToolAdmissionController({ rateWindowMs: 60_000, rateMax: 1, maxInFlight: 1 });
    const first = await connect(controller);
    const second = await connect(controller);
    const originalUrl = process.env.SEARXNG_URL;
    process.env.SEARXNG_URL = 'http://localhost:8080';
    fetchMocker.mock(createMockFetch({ body: SEARXNG_RESPONSE }));
    try {
      const admitted = await first.client.callTool({ name: 'searxng_web_search', arguments: { query: 'admitted' } });
      assert.equal(admitted.isError, undefined);
      const listed = await second.client.listTools();
      assert.equal(listed.tools.length, 5);
      const rejection = await second.client.callTool({ name: 'searxng_web_search', arguments: { query: 'rejected' } });
      assert.equal(rejection.isError, true);
      assert.equal((rejection.content[0] as { text: string }).text, TOOL_ADMISSION_REJECTION_MESSAGE);
    } finally {
      fetchMocker.restore();
      if (originalUrl === undefined) delete process.env.SEARXNG_URL;
      else process.env.SEARXNG_URL = originalUrl;
      await first.client.close();
      await second.client.close();
    }
  }, results);

  await testFunction('concurrency rejection starts no extra upstream work and releases after completion', async () => {
    const controller = new ToolAdmissionController({ rateWindowMs: 60_000, rateMax: 3, maxInFlight: 1 });
    const first = await connect(controller);
    const second = await connect(controller);
    const originalUrl = process.env.SEARXNG_URL;
    process.env.SEARXNG_URL = 'http://localhost:8080';
    let fetches = 0;
    let resolveFetch: ((response: Response) => void) | undefined;
    fetchMocker.mock(() => {
      fetches += 1;
      return new Promise<Response>((resolve) => { resolveFetch = resolve; });
    });
    try {
      const pending = first.client.callTool({ name: 'searxng_web_search', arguments: { query: 'first' } });
      while (fetches === 0) await new Promise((resolve) => setTimeout(resolve, 1));
      const rejected = await second.client.callTool({ name: 'searxng_web_search', arguments: { query: 'second' } });
      assert.equal(rejected.isError, true);
      assert.equal(fetches, 1, 'the rejected call must not reach the upstream fetch');
      resolveFetch!(new Response(SEARXNG_RESPONSE, { status: 200, headers: { 'content-type': 'application/json' } }));
      await pending;
      fetchMocker.mock(createMockFetch({ body: SEARXNG_RESPONSE }));
      const afterRelease = await second.client.callTool({ name: 'searxng_web_search', arguments: { query: 'third' } });
      assert.equal(afterRelease.isError, undefined);
    } finally {
      fetchMocker.restore();
      if (originalUrl === undefined) delete process.env.SEARXNG_URL;
      else process.env.SEARXNG_URL = originalUrl;
      await first.client.close();
      await second.client.close();
    }
  }, results);

  await testFunction('a handler failure releases its admission slot for a later accepted call', async () => {
    const controller = new ToolAdmissionController({ rateWindowMs: 60_000, rateMax: 3, maxInFlight: 1 });
    const { client } = await connect(controller);
    const originalUrl = process.env.SEARXNG_URL;
    process.env.SEARXNG_URL = 'http://localhost:8080';
    fetchMocker.mock(createMockFetch({ body: SEARXNG_RESPONSE }));
    try {
      await assert.rejects(() => client.callTool({ name: 'not_a_tool', arguments: {} }));
      const accepted = await client.callTool({ name: 'searxng_web_search', arguments: { query: 'after-failure' } });
      assert.equal(accepted.isError, undefined);
    } finally {
      fetchMocker.restore();
      if (originalUrl === undefined) delete process.env.SEARXNG_URL;
      else process.env.SEARXNG_URL = originalUrl;
      await client.close();
    }
  }, results);

  await testFunction('an unexpected admission failure is a sanitized internal protocol error', async () => {
    const controller = createTestAdmissionController();
    controller.admit = () => { throw new Error('synthetic-internal-secret'); };
    const { client } = await connect(controller);

    try {
      await client.callTool({ name: 'searxng_web_search', arguments: { query: 'test' } });
      assert.fail('Expected an internal protocol error');
    } catch (error) {
      assert.ok(error instanceof Error);
      assert.equal((error as Error & { code?: number }).code, -32603);
      assert.equal(error.message, 'Internal server error');
      assert.ok(!`${error.message}\n${error.stack}`.includes('synthetic-internal-secret'));
    } finally {
      await client.close();
    }
  }, results);

  await testFunction('client cancellation releases an admitted URL-read slot exactly once', async () => {
    const controller = new ToolAdmissionController({ rateWindowMs: 60_000, rateMax: 100, maxInFlight: 1 });
    const { client } = await connect(controller);
    const originalPrivateUrls = process.env.MCP_HTTP_ALLOW_PRIVATE_URLS;
    const originalUrl = process.env.SEARXNG_URL;
    process.env.MCP_HTTP_ALLOW_PRIVATE_URLS = 'true';
    process.env.SEARXNG_URL = 'http://localhost:8080';
    const hangingServer = http.createServer((_request, _response) => { /* waits for client cancellation */ });
    await new Promise<void>((resolve, reject) => {
      hangingServer.listen(0, '127.0.0.1', resolve);
      hangingServer.once('error', reject);
    });
    const address = hangingServer.address() as net.AddressInfo;
    const aborter = new AbortController();
    fetchMocker.mock(createMockFetch({ body: SEARXNG_RESPONSE }));
    try {
      const pending = client.callTool(
        { name: 'web_url_read', arguments: { url: `http://127.0.0.1:${address.port}` } },
        { signal: aborter.signal },
      );
      setTimeout(() => aborter.abort(), 20);
      await assert.rejects(pending);
      hangingServer.closeAllConnections();
      await new Promise((resolve) => setTimeout(resolve, 20));
      const accepted = await client.callTool({ name: 'searxng_web_search', arguments: { query: 'after-cancel' } });
      assert.equal(accepted.isError, undefined);
    } finally {
      hangingServer.closeAllConnections();
      await new Promise<void>((resolve) => hangingServer.close(() => resolve()));
      fetchMocker.restore();
      if (originalPrivateUrls === undefined) delete process.env.MCP_HTTP_ALLOW_PRIVATE_URLS;
      else process.env.MCP_HTTP_ALLOW_PRIVATE_URLS = originalPrivateUrls;
      if (originalUrl === undefined) delete process.env.SEARXNG_URL;
      else process.env.SEARXNG_URL = originalUrl;
      await client.close();
    }
  }, results);

  await testFunction('client request timeout releases an admitted URL-read slot without an unhandled rejection', async () => {
    const controller = new ToolAdmissionController({ rateWindowMs: 60_000, rateMax: 100, maxInFlight: 1 });
    const { client } = await connect(controller);
    const originalPrivateUrls = process.env.MCP_HTTP_ALLOW_PRIVATE_URLS;
    const originalUrl = process.env.SEARXNG_URL;
    process.env.MCP_HTTP_ALLOW_PRIVATE_URLS = 'true';
    process.env.SEARXNG_URL = 'http://localhost:8080';
    const hangingServer = http.createServer((_request, _response) => { /* waits for request timeout */ });
    await new Promise<void>((resolve, reject) => {
      hangingServer.listen(0, '127.0.0.1', resolve);
      hangingServer.once('error', reject);
    });
    const address = hangingServer.address() as net.AddressInfo;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    fetchMocker.mock(createMockFetch({ body: SEARXNG_RESPONSE }));
    try {
      await assert.rejects(
        client.callTool(
          { name: 'web_url_read', arguments: { url: `http://127.0.0.1:${address.port}` } },
          { timeout: 20 },
        ),
      );
      hangingServer.closeAllConnections();
      await new Promise((resolve) => setTimeout(resolve, 50));
      const accepted = await client.callTool({ name: 'searxng_web_search', arguments: { query: 'after-timeout' } });
      assert.equal(accepted.isError, undefined);
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      hangingServer.closeAllConnections();
      await new Promise<void>((resolve) => hangingServer.close(() => resolve()));
      fetchMocker.restore();
      if (originalPrivateUrls === undefined) delete process.env.MCP_HTTP_ALLOW_PRIVATE_URLS;
      else process.env.MCP_HTTP_ALLOW_PRIVATE_URLS = originalPrivateUrls;
      if (originalUrl === undefined) delete process.env.SEARXNG_URL;
      else process.env.SEARXNG_URL = originalUrl;
      await client.close();
    }
  }, results);

  // ── tools/list ──────────────────────────────────────────────────────────────

  await testFunction('tools/list returns all search, discovery, and URL tools', async () => {
    const { client } = await connect();
    const result = await client.listTools();

    assert.equal(result.tools.length, 5);
    assert.ok(result.tools.find((t) => t.name === 'searxng_web_search'), 'missing searxng_web_search');
    assert.ok(result.tools.find((t) => t.name === 'searxng_search_suggestions'), 'missing searxng_search_suggestions');
    assert.ok(result.tools.find((t) => t.name === 'searxng_instance_info'), 'missing searxng_instance_info');
    assert.ok(result.tools.find((t) => t.name === 'web_url_read'), 'missing web_url_read');

    await client.close();
  }, results);

  // ── tools/list: SEARXNG_LITE_TOOLS ──────────────────────────────────────────

  await testFunction('tools/list with SEARXNG_LITE_TOOLS=true returns minimal schemas', async () => {
    process.env.SEARXNG_LITE_TOOLS = 'true';
    const { client } = await connect();
    const result = await client.listTools();

    assert.equal(result.tools.length, 5);
    const searchTool = result.tools.find((t) => t.name === 'searxng_web_search');
    const suggestionsTool = result.tools.find((t) => t.name === 'searxng_search_suggestions');
    const instanceInfoTool = result.tools.find((t) => t.name === 'searxng_instance_info');
    const readTool = result.tools.find((t) => t.name === 'web_url_read');
    assert.ok(searchTool, 'searxng_web_search must be registered');
    assert.ok(suggestionsTool, 'searxng_search_suggestions must be registered');
    assert.ok(instanceInfoTool, 'searxng_instance_info must be registered');
    assert.ok(readTool, 'web_url_read must be registered');

    const searchProps = searchTool.inputSchema.properties as Record<string, unknown>;
    assert.ok(searchProps.query, 'lite search tool must have query');
    assert.ok(!searchProps.language, 'lite search tool must NOT have language');
    assert.ok(!searchProps.safesearch, 'lite search tool must NOT have safesearch');

    const readProps = readTool.inputSchema.properties as Record<string, unknown>;
    assert.ok(readProps.url, 'lite read tool must have url');
    assert.ok(!readProps.maxLength, 'lite read tool must NOT have maxLength');

    const suggestionProps = suggestionsTool.inputSchema.properties as Record<string, unknown>;
    assert.ok(suggestionProps.query, 'lite suggestions tool must have query');
    assert.ok(!suggestionProps.language, 'lite suggestions tool must NOT have language');

    const instanceInfoProps = instanceInfoTool.inputSchema.properties as Record<string, unknown>;
    assert.equal(Object.keys(instanceInfoProps).length, 0, 'lite instance info tool must have no optional controls');

    delete process.env.SEARXNG_LITE_TOOLS;
    await client.close();
  }, results);

  await testFunction('legacy Lite calls honor explicit search and URL read options', async () => {
    const previousLite = process.env.SEARXNG_LITE_TOOLS;
    const previousPrivate = process.env.MCP_HTTP_ALLOW_PRIVATE_URLS;
    const previousSearch = process.env.SEARXNG_URL;
    process.env.SEARXNG_URL = 'https://test-searx.example.com';
    process.env.SEARXNG_LITE_TOOLS = 'true';
    process.env.MCP_HTTP_ALLOW_PRIVATE_URLS = 'true';
    const { client } = await connect();
    fetchMocker.mock(createMockFetch({ body: MANY_SEARXNG_RESULTS_RESPONSE }));
    try {
      const search = await client.callTool({ name: 'searxng_web_search', arguments: {
        query: 'legacy-lite-explicit-options', response_format: 'json', result_detail: 'compact', num_results: 1,
      } });
      const parsed = JSON.parse((search.content as Array<{ text: string }>)[0].text);
      assert.equal(parsed.results.length, 1);
      assert.deepEqual(Object.keys(parsed), ['results']);
      await withLocalHtmlServer(LONG_HTML_RESPONSE, async (url) => {
        const read = await client.callTool({ name: 'web_url_read', arguments: { url, maxLength: 5 } });
        const text = (read.content as Array<{ text: string }>)[0].text;
        assert.ok(text.includes('abcde'));
        assert.ok(!text.includes('abcdef'));
        const page = await client.callTool({ name: 'web_url_read', arguments: { url, maxLength: 5, response_format: 'json' } });
        assert.equal(JSON.parse((page.content as Array<{ text: string }>)[0].text).markdown, text);
      });
    } finally {
      fetchMocker.restore();
      if (previousLite === undefined) delete process.env.SEARXNG_LITE_TOOLS;
      else process.env.SEARXNG_LITE_TOOLS = previousLite;
      if (previousPrivate === undefined) delete process.env.MCP_HTTP_ALLOW_PRIVATE_URLS;
      else process.env.MCP_HTTP_ALLOW_PRIVATE_URLS = previousPrivate;
      if (previousSearch === undefined) delete process.env.SEARXNG_URL;
      else process.env.SEARXNG_URL = previousSearch;
      await client.close();
    }
  }, results);

  await testFunction('tools/list with SEARXNG_LITE_TOOLS unset returns full schemas', async () => {
    delete process.env.SEARXNG_LITE_TOOLS;
    const { client } = await connect();
    const result = await client.listTools();

    const searchTool = result.tools.find((t) => t.name === 'searxng_web_search');
    assert.ok(searchTool);
    const searchProps = searchTool!.inputSchema.properties as Record<string, unknown>;
    assert.ok(searchProps.language, 'full search tool must have language');
    assert.ok(searchProps.safesearch, 'full search tool must have safesearch');
    const safesearchSchema = searchProps.safesearch as Record<string, unknown>;
    assert.equal(safesearchSchema.type, 'string');
    assert.deepEqual(safesearchSchema.enum, ['0', '1', '2']);
    assert.equal(safesearchSchema.default, undefined);
    assert.ok(!Object.hasOwn(safesearchSchema, 'default'));
    assert.ok(!(safesearchSchema.enum as unknown[]).some((value) => typeof value === 'number'));

    const suggestionsTool = result.tools.find((t) => t.name === 'searxng_search_suggestions');
    assert.ok(suggestionsTool);
    const suggestionProps = suggestionsTool!.inputSchema.properties as Record<string, unknown>;
    assert.ok(suggestionProps.language, 'full suggestions tool must have language');

    const instanceInfoTool = result.tools.find((t) => t.name === 'searxng_instance_info');
    assert.ok(instanceInfoTool);
    const instanceInfoProps = instanceInfoTool!.inputSchema.properties as Record<string, unknown>;
    assert.ok(instanceInfoProps.includeEngines, 'full instance info tool must have includeEngines');

    await client.close();
  }, results);

  await testFunction('full and lite tools retain reviewable source, wire, and structural contracts', async () => {
    const fullDefinitions = [WEB_SEARCH_TOOL, SUGGESTIONS_TOOL, INSTANCE_INFO_TOOL, READ_URL_TOOL, REVERSE_IMAGE_TOOL];
    const liteDefinitions = [LITE_WEB_SEARCH_TOOL, LITE_SUGGESTIONS_TOOL, LITE_INSTANCE_INFO_TOOL, LITE_READ_URL_TOOL, LITE_REVERSE_IMAGE_TOOL];
    const imageUrl = { type: 'string', minimum: undefined, maximum: undefined, enum: undefined, default: undefined };
    const imageKey = { image_url: imageUrl };
    const reverseSnapshot = {
      name: 'reverse_image_search', required: ['image_url'], annotations: { readOnlyHint: true, openWorldHint: true },
      propertyOrder: ['image_url'], properties: imageKey,
    };
    const { query: _query, result_detail: _detail, ...filters } = FULL_TOOL_STRUCTURAL_SNAPSHOTS[0].properties;
    const fullReverse = { ...reverseSnapshot, properties: { ...imageKey, ...filters }, propertyOrder: ['image_url', ...Object.keys(filters)] };
    const fullExpectedInServedOrder = [FULL_TOOL_STRUCTURAL_SNAPSHOTS[0], FULL_TOOL_STRUCTURAL_SNAPSHOTS[2], FULL_TOOL_STRUCTURAL_SNAPSHOTS[3], FULL_TOOL_STRUCTURAL_SNAPSHOTS[1], fullReverse];
    const liteExpectedInServedOrder = [LITE_TOOL_STRUCTURAL_SNAPSHOTS[0], LITE_TOOL_STRUCTURAL_SNAPSHOTS[2], LITE_TOOL_STRUCTURAL_SNAPSHOTS[3], LITE_TOOL_STRUCTURAL_SNAPSHOTS[1], reverseSnapshot];

    const descriptionsChanged = wireJson(fullDefinitions);
    descriptionsChanged[0].description = 'Updated search tool wording';
    descriptionsChanged[0].inputSchema.properties!.query.description = 'Updated query wording';
    assert.deepEqual(toolStructuralSnapshot(descriptionsChanged), toolStructuralSnapshot(fullDefinitions));

    delete process.env.SEARXNG_LITE_TOOLS;
    const full = await connect();
    try {
      const fullTools = (await full.client.listTools()).tools;
      assert.deepEqual(wireJson(fullTools), fullDefinitions);
      assert.deepEqual(toolStructuralSnapshot(fullTools), fullExpectedInServedOrder);
    } finally {
      await full.client.close();
    }

    process.env.SEARXNG_LITE_TOOLS = 'true';
    const lite = await connect();
    try {
      const liteTools = (await lite.client.listTools()).tools;
      assert.deepEqual(wireJson(liteTools), liteDefinitions);
      assert.deepEqual(toolStructuralSnapshot(liteTools), liteExpectedInServedOrder);
    } finally {
      delete process.env.SEARXNG_LITE_TOOLS;
      await lite.client.close();
    }
  }, results);

  await testFunction('active package roots and server source exclude the retired monolithic SDK', () => {
    const packageManifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    assert.equal(packageManifest.dependencies?.['@modelcontextprotocol/sdk'], undefined);
    assert.equal(packageManifest.devDependencies?.['@modelcontextprotocol/sdk'], undefined);
    const serverSource = readFileSync(new URL('../../src/index.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(serverSource, /@modelcontextprotocol\/sdk/);
  }, results);

  await testFunction('tools/call searxng_web_search with SEARXNG_LITE_TOOLS=true still uses language arg', async () => {
    process.env.SEARXNG_LITE_TOOLS = 'true';
    process.env.SEARXNG_URL = 'http://localhost:8080';

    let capturedUrl = '';
    fetchMocker.mock(async (url, _opts) => {
      capturedUrl = url as string;
      const body = JSON.stringify({ results: [{ title: 'R', url: 'https://x.com', content: 'c', score: 1 }] });
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const { client } = await connect();

    await client.callTool({ name: 'searxng_web_search', arguments: { query: 'test', language: 'fr' } });

    assert.equal(new URL(capturedUrl).searchParams.get('language'), 'fr');

    fetchMocker.restore();
    delete process.env.SEARXNG_LITE_TOOLS;
    delete process.env.SEARXNG_URL;
    await client.close();
  }, results);

  // ── tools/call: searxng_web_search ──────────────────────────────────────────

  await testFunction('reverse image lookup validates before requesting capabilities and routes valid URLs', async () => {
    const { client } = await connect();
    clearInstanceInfoCacheForTests();
    let requests = 0;
    let disabled = false;
    fetchMocker.mock(async input => {
      requests++;
      const url = new URL(String(input));
      if (url.pathname.endsWith('/config')) return createMockFetch({ json: { engines: [{ name: 'TinEye', disabled }] } })(input);
      assert.equal(url.searchParams.get('engines'), 'TinEye');
      return createMockFetch({ json: { results: [], number_of_results: 0 } })(input);
    });
    try {
      for (const image_url of ['relative.jpg', 'foo', 'https://example.org/with raw spaces', 'https://example.org/a\\b', 'file:///tmp/image', 'https://', 'https://user:pass@example.com/i', 'http://localhost/i', 'https://192.168.0.1/i', 'http://[::1]/i']) {
        assert.equal((await client.callTool({ name: 'reverse_image_search', arguments: { image_url } })).isError, true);
      }
      for (const extra of [{ query: 'other' }, { result_detail: 'compact' }]) {
        const response = await client.callTool({ name: 'reverse_image_search', arguments: {
          image_url: 'https://example.org/art.jpg', ...extra,
        } });
        assert.equal(response.isError, true);
      }
      assert.equal(requests, 0);
      const image_url = 'https://example.org/art.jpg';
      const response = await client.callTool({ name: 'reverse_image_search', arguments: { image_url, response_format: 'json' } });
      assert.equal(response.isError, undefined, JSON.stringify(response.content));
      assert.equal(JSON.parse((response.content[0] as {text: string}).text).image_url, image_url);
      disabled = true;
      clearInstanceInfoCacheForTests();
      const unavailable = await client.callTool({ name: 'reverse_image_search', arguments: { image_url } });
      assert.equal(unavailable.isError, true);
      assert.match((unavailable.content[0] as {text: string}).text, /Enable TinEye/);
    } finally {
      clearInstanceInfoCacheForTests();
      fetchMocker.restore();
      await client.close();
    }
  }, results);

  await testFunction('full and Lite structured results preserve text, formats, cache hits and tool errors', async () => {
    const previous = { lite: process.env.SEARXNG_LITE_TOOLS, format: process.env.SEARXNG_DEFAULT_RESPONSE_FORMAT,
      url: process.env.SEARXNG_URL };
    process.env.SEARXNG_URL = 'https://structured.example.com';
    fetchMocker.mock(async input => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/autocompleter')) return createMockFetch({ json: ['term', ['one']] })(input);
      if (url.pathname.endsWith('/config')) return createMockFetch({ json: { categories: ['general'] } })(input);
      return createMockFetch({ body: SEARXNG_RESPONSE })(input);
    });
    try {
      for (const lite of ['false', 'true']) {
        process.env.SEARXNG_LITE_TOOLS = lite;
        const { client } = await connect();
        try {
          await checkStructuredResults(client, lite);
        } finally {
          await client.close();
        }
      }
    } finally {
      fetchMocker.restore();
      for (const [key, value] of Object.entries({ SEARXNG_LITE_TOOLS: previous.lite,
        SEARXNG_DEFAULT_RESPONSE_FORMAT: previous.format, SEARXNG_URL: previous.url })) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }, results);

  await testFunction('tools/call searxng_web_search returns text content', async () => {
    process.env.SEARXNG_URL = 'http://localhost:8080';
    fetchMocker.mock(createMockFetch({ body: SEARXNG_RESPONSE }));
    const { client } = await connect();

    const result = await client.callTool({
      name: 'searxng_web_search',
      arguments: { query: 'test query' },
    });

    assert.ok(Array.isArray(result.content), 'content should be an array');
    assert.equal(result.content[0].type, 'text');
    assert.ok(
      (result.content[0] as { type: string; text: string }).text.includes('Test Result'),
      'result text should include the mocked title'
    );

    fetchMocker.restore();
    delete process.env.SEARXNG_URL;
    await client.close();
  }, results);

  await testFunction('tools/call searxng_web_search returns prepended search metadata', async () => {
    process.env.SEARXNG_URL = 'http://localhost:8080';
    fetchMocker.mock(createMockFetch({
      body: JSON.stringify({
        answers: ['Paris'],
        suggestions: ['capital of France'],
        results: [
          {
            title: 'France Result',
            url: 'https://example.com/france',
            content: 'France snippet',
            score: 1.0,
          },
        ],
      }),
    }));
    const { client } = await connect();

    const result = await client.callTool({
      name: 'searxng_web_search',
      arguments: { query: 'capital france' },
    });

    const text = (result.content[0] as { type: string; text: string }).text;
    assert.ok(text.startsWith('Direct answer: Paris'), text);
    assert.ok(text.includes('Suggestions: capital of France'), text);
    assert.ok(text.includes('Title: France Result'), text);

    fetchMocker.restore();
    delete process.env.SEARXNG_URL;
    await client.close();
  }, results);

  await testFunction('full and legacy Lite calls forward an explicit page count', async () => {
    const previousLite = process.env.SEARXNG_LITE_TOOLS;
    const previousUrl = process.env.SEARXNG_URL;
    process.env.SEARXNG_URL = 'http://localhost:8080';
    try {
      for (const lite of [false, true]) {
        process.env.SEARXNG_LITE_TOOLS = String(lite);
        const requested: number[] = [];
        fetchMocker.mock(async input => {
          requested.push(Number(new URL(String(input)).searchParams.get('pageno')));
          return createMockFetch({ body: SEARXNG_RESPONSE })(input);
        });
        const { client } = await connect();
        try {
          const result = await client.callTool({ name: 'searxng_web_search', arguments: {
            query: `page-handler-${lite}`, pageno: 3, pages: 2,
          } });
          assert.notEqual(result.isError, true);
          assert.deepEqual(requested, [3, 4]);
          const inventory = await client.listTools();
          const search = inventory.tools.find(tool => tool.name === 'searxng_web_search');
          assert.equal(Boolean(search?.inputSchema.properties?.pages), !lite);
        } finally { await client.close(); }
      }
    } finally {
      fetchMocker.restore();
      if (previousLite === undefined) delete process.env.SEARXNG_LITE_TOOLS;
      else process.env.SEARXNG_LITE_TOOLS = previousLite;
      if (previousUrl === undefined) delete process.env.SEARXNG_URL;
      else process.env.SEARXNG_URL = previousUrl;
    }
  }, results);

  await testFunction('tools/call searxng_web_search with all optional params succeeds', async () => {
    process.env.SEARXNG_URL = 'http://localhost:8080';
    fetchMocker.mock(createMockFetch({ body: SEARXNG_RESPONSE }));
    const { client } = await connect();

    const result = await client.callTool({
      name: 'searxng_web_search',
      arguments: {
        query: 'test',
        pageno: 2,
        time_range: 'week',
        language: 'en',
        safesearch: 1,
        min_score: 0.5,
      },
    });

    assert.equal(result.content[0].type, 'text');

    fetchMocker.restore();
    delete process.env.SEARXNG_URL;
    await client.close();
  }, results);

  await testFunction('tools/call searxng_web_search accepts string safesearch and forwards numeric query param', async () => {
    process.env.SEARXNG_URL = 'http://localhost:8080';
    const { mockFetch, getCapturedUrl } = createCapturingMockFetch();
    fetchMocker.mock(mockFetch);
    const { client } = await connect();

    const result = await client.callTool({
      name: 'searxng_web_search',
      arguments: {
        query: 'test',
        safesearch: '2',
      },
    });

    assert.equal(result.content[0].type, 'text');
    const url = new URL(getCapturedUrl());
    assert.equal(url.searchParams.get('safesearch'), '2');

    fetchMocker.restore();
    delete process.env.SEARXNG_URL;
    await client.close();
  }, results);

  await testFunction('tools/call preserves legacy numeric safesearch arguments', async () => {
    process.env.SEARXNG_URL = 'http://localhost:8080';
    const { mockFetch, getCapturedUrl } = createCapturingMockFetch();
    fetchMocker.mock(mockFetch);
    const { client } = await connect();

    try {
      const result = await client.callTool({
        name: 'searxng_web_search',
        arguments: { query: 'test', safesearch: 1 },
      });
      assert.equal(result.isError, undefined);
      assert.equal(new URL(getCapturedUrl()).searchParams.get('safesearch'), '1');
    } finally {
      fetchMocker.restore();
      delete process.env.SEARXNG_URL;
      await client.close();
    }
  }, results);

  await testFunction('tools/call returns expected upstream failures as tool errors', async () => {
    process.env.SEARXNG_URL = 'http://localhost:8080';
    fetchMocker.mock(createMockFetch({ status: 503, statusText: 'Unavailable', ok: false, body: 'offline' }));
    const { client } = await connect();

    try {
      const result = await client.callTool({ name: 'searxng_web_search', arguments: { query: 'test' } });
      assert.equal(result.isError, true);
      assert.match((result.content[0] as { type: string; text: string }).text, /Error \(503\)/);
    } finally {
      fetchMocker.restore();
      delete process.env.SEARXNG_URL;
      await client.close();
    }
  }, results);

  await testFunction('tools/call searxng_web_search honors num_results', async () => {
    process.env.SEARXNG_URL = 'http://localhost:8080';
    fetchMocker.mock(createMockFetch({ body: MANY_SEARXNG_RESULTS_RESPONSE }));
    const { client } = await connect();

    const result = await client.callTool({
      name: 'searxng_web_search',
      arguments: {
        query: 'test',
        num_results: 2,
      },
    });

    const text = (result.content[0] as { type: string; text: string }).text;
    assert.ok(text.includes('Result 1'));
    assert.ok(text.includes('Result 2'));
    assert.ok(!text.includes('Result 3'));

    fetchMocker.restore();
    delete process.env.SEARXNG_URL;
    await client.close();
  }, results);

  await testFunction('tools/call searxng_web_search supports response_format=json', async () => {
    process.env.SEARXNG_URL = 'http://localhost:8080';
    fetchMocker.mock(createMockFetch({
      body: JSON.stringify({
        query: 'json test',
        number_of_results: 1,
        results: [
          {
            title: 'JSON Result',
            url: 'https://example.com/json',
            content: 'JSON snippet',
            score: 1.0,
            engines: ['google'],
          },
        ],
      }),
    }));
    const { client } = await connect();

    const result = await client.callTool({
      name: 'searxng_web_search',
      arguments: { query: 'json test', response_format: 'json' },
    });

    const payload = JSON.parse((result.content[0] as { type: string; text: string }).text);
    assert.equal(payload.query, 'json test');
    assert.equal(payload.results[0].title, 'JSON Result');
    assert.deepEqual(payload.results[0].engines, ['google']);

    fetchMocker.restore();
    delete process.env.SEARXNG_URL;
    await client.close();
  }, results);

  await testFunction('tools/call in lite mode uses the configured response default and accepts an explicit override', async () => {
    process.env.SEARXNG_URL = 'http://localhost:8080';
    process.env.SEARXNG_LITE_TOOLS = 'true';
    process.env.SEARXNG_DEFAULT_RESPONSE_FORMAT = 'json';
    fetchMocker.mock(createMockFetch({
      body: JSON.stringify({
        query: 'configured default',
        number_of_results: 1,
        results: [
          {
            title: 'Configured Default Result',
            url: 'https://example.com/configured-default',
            content: 'Configured default snippet',
            score: 1.0,
          },
        ],
      }),
    }));
    const { client } = await connect();

    try {
      const omitted = await client.callTool({
        name: 'searxng_web_search',
        arguments: { query: 'configured default omitted' },
      });
      const omittedPayload = JSON.parse((omitted.content[0] as { type: string; text: string }).text);
      assert.equal(omittedPayload.results[0].title, 'Configured Default Result');

      const explicit = await client.callTool({
        name: 'searxng_web_search',
        arguments: { query: 'configured default explicit', response_format: 'text' },
      });
      const explicitText = (explicit.content[0] as { type: string; text: string }).text;
      assert.ok(explicitText.includes('Title: Configured Default Result'), explicitText);
      assert.throws(() => JSON.parse(explicitText));
    } finally {
      fetchMocker.restore();
      delete process.env.SEARXNG_DEFAULT_RESPONSE_FORMAT;
      delete process.env.SEARXNG_LITE_TOOLS;
      delete process.env.SEARXNG_URL;
      await client.close();
    }
  }, results);

  await testFunction('full schema defaults to full and routes compact text and JSON', async () => {
    process.env.SEARXNG_URL = 'http://localhost:8080';
    fetchMocker.mock(createMockFetch({ body: JSON.stringify({
      answers: ['42'],
      results: [{ title: 'Detail', url: 'https://example.com/detail', content: 'Snippet', score: 0.5, engines: ['google'] }],
    }) }));
    const { client } = await connect();
    try {
      const omitted = await client.callTool({ name: 'searxng_web_search', arguments: { query: 'omitted full' } });
      const omittedText = (omitted.content[0] as { text: string }).text;
      assert.ok(omittedText.includes('Direct answer: 42'), omittedText);
      assert.ok(omittedText.includes('Relevance Score: 0.500'), omittedText);

      const compactText = await client.callTool({ name: 'searxng_web_search', arguments: { query: 'compact text', result_detail: 'compact' } });
      assert.equal((compactText.content[0] as { text: string }).text, 'Title: Detail\nDescription: Snippet\nURL: https://example.com/detail');

      const compactJson = await client.callTool({ name: 'searxng_web_search', arguments: { query: 'compact json', response_format: 'json', result_detail: 'compact' } });
      assert.deepEqual(JSON.parse((compactJson.content[0] as { text: string }).text), {
        results: [{ title: 'Detail', url: 'https://example.com/detail', content: 'Snippet' }],
      });
    } finally {
      fetchMocker.restore();
      delete process.env.SEARXNG_URL;
      await client.close();
    }
  }, results);

  await testFunction('tools/call searxng_web_search applies include_domains and exclude_domains', async () => {
    process.env.SEARXNG_URL = 'http://localhost:8080';
    fetchMocker.mock(createMockFetch({ body: JSON.stringify({ results: [
      { title: 'Repo', url: 'https://github.com/org/repo', content: 'Snippet', score: 0.9 },
      { title: 'Gist', url: 'https://gist.github.com/user/1', content: 'Snippet', score: 0.8 },
      { title: 'Elsewhere', url: 'https://example.com/page', content: 'Snippet', score: 0.7 },
    ] }) }));
    const { client } = await connect();
    try {
      const result = await client.callTool({ name: 'searxng_web_search', arguments: {
        query: 'domain filters over MCP', response_format: 'json', result_detail: 'compact',
        include_domains: 'github.com', exclude_domains: 'gist.github.com',
      } });
      assert.deepEqual(JSON.parse((result.content[0] as { text: string }).text), {
        results: [{ title: 'Repo', url: 'https://github.com/org/repo', content: 'Snippet' }],
      });

      const invalid = await client.callTool({ name: 'searxng_web_search', arguments: { query: 'bad domain filter', include_domains: 'https://github.com/org' } });
      assert.equal(invalid.isError, true);
      assert.match((invalid.content[0] as { text: string }).text, /Invalid include_domains entry "https:\/\/github\.com\/org"/);

      const wrongType = await client.callTool({ name: 'searxng_web_search', arguments: { query: 'array domain filter', exclude_domains: ['github.com'] } });
      assert.equal(wrongType.isError, true);
    } finally {
      fetchMocker.restore();
      delete process.env.SEARXNG_URL;
      await client.close();
    }
  }, results);

  await testFunction('tools/call in lite mode honors explicitly supplied result_detail without changing its schema', async () => {
    process.env.SEARXNG_URL = 'http://localhost:8080';
    process.env.SEARXNG_LITE_TOOLS = 'true';
    fetchMocker.mock(createMockFetch({ body: JSON.stringify({ results: [{ title: 'Lite', url: 'https://example.com/lite', content: 'Snippet', score: 1 }] }) }));
    const { client } = await connect();
    try {
      const result = await client.callTool({ name: 'searxng_web_search', arguments: { query: 'lite compact', result_detail: 'compact' } });
      assert.equal((result.content[0] as { text: string }).text, 'Title: Lite\nDescription: Snippet\nURL: https://example.com/lite');
    } finally {
      fetchMocker.restore();
      delete process.env.SEARXNG_LITE_TOOLS;
      delete process.env.SEARXNG_URL;
      await client.close();
    }
  }, results);

  await testFunction('lite image search forwards categories and returns image metadata', async () => {
    process.env.SEARXNG_URL = 'http://localhost:8081';
    process.env.SEARXNG_LITE_TOOLS = 'true';
    let imageRequests = 0;
    fetchMocker.mock(async (input) => {
      const url = new URL(input.toString());
      if (url.pathname.endsWith('/config')) return new Response(JSON.stringify({ categories: ['images'], engines: [] }));
      assert.equal(url.searchParams.get('categories'), 'images');
      imageRequests++;
      return new Response(JSON.stringify({ results: [{ title: 'Image', url: 'https://example.com/page', content: '', img_src: 'https://example.com/image.jpg', resolution: '640 × 480' }] }));
    });
    const { client } = await connect();
    try {
      const result = await client.callTool({ name: 'searxng_web_search', arguments: { query: 'lite image', categories: 'images', result_detail: 'full' } });
      assert.ok(!result.isError);
      const text = (result.content[0] as { text: string }).text;
      assert.ok(text.includes('Image Source: https://example.com/image.jpg'), text);
      assert.ok(text.includes('Resolution: 640 × 480'), text);
      assert.equal(imageRequests, 1);
    } finally {
      fetchMocker.restore();
      delete process.env.SEARXNG_LITE_TOOLS;
      delete process.env.SEARXNG_URL;
      await client.close();
    }
  }, results);

  await testFunction('tools/call searxng_search_suggestions returns JSON suggestions', async () => {
    process.env.SEARXNG_URL = 'http://localhost:8080';
    fetchMocker.mock(createMockFetch({ body: JSON.stringify(['type', ['typescript', 'typescript tutorial']]) }));
    const { client } = await connect();

    const result = await client.callTool({
      name: 'searxng_search_suggestions',
      arguments: { query: 'type', language: 'en' },
    });

    assert.equal(result.content[0].type, 'text');
    const payload = JSON.parse((result.content[0] as { type: string; text: string }).text);
    assert.deepEqual(payload, {
      query: 'type',
      suggestions: ['typescript', 'typescript tutorial'],
    });

    fetchMocker.restore();
    delete process.env.SEARXNG_URL;
    await client.close();
  }, results);

  await testFunction('tools/call searxng_instance_info returns JSON instance info', async () => {
    process.env.SEARXNG_URL = 'http://localhost:8080';
    fetchMocker.mock(createMockFetch({
      body: JSON.stringify({
        categories: { general: {}, news: {} },
        engines: [
          { name: 'google', categories: ['general'], disabled: false },
          { name: 'bing', categories: ['general'], disabled: true },
        ],
        search: { safe_search: 1 },
        default_theme: 'simple',
        plugins: [],
      }),
    }));
    const { client } = await connect();

    const result = await client.callTool({
      name: 'searxng_instance_info',
      arguments: { includeEngines: true, includeDisabled: true },
    });

    assert.equal(result.content[0].type, 'text');
    const payload = JSON.parse((result.content[0] as { type: string; text: string }).text);
    assert.equal(payload.available, true);
    assert.deepEqual(payload.instancesReachable, ['http://localhost:8080']);
    assert.equal(payload.sourceUrl, undefined);
    assert.deepEqual(payload.categories.common, ['general', 'news']);
    assert.deepEqual(payload.categories.available, ['general', 'news']);
    assert.deepEqual(payload.engines.common.enabled, ['google']);
    assert.deepEqual(payload.engines.available.enabled, ['google']);
    assert.deepEqual(payload.engines.common.disabled, ['bing']);
    assert.deepEqual(payload.engines.available.disabled, ['bing']);

    fetchMocker.restore();
    delete process.env.SEARXNG_URL;
    await client.close();
  }, results);

  await testFunction('tools/call returns tool errors for invalid web-search arguments without upstream work', async () => {
    process.env.SEARXNG_DEFAULT_RESPONSE_FORMAT = 'json';
    const { client } = await connect();
    let fetchCount = 0;
    fetchMocker.mock(async () => {
      fetchCount++;
      throw new Error('invalid arguments must not fetch');
    });

    try {
      for (const arguments_ of [
        { notQuery: 'oops' },
        { query: 'invalid detail', result_detail: 'Compact' },
        { query: 'invalid format', response_format: 'xml' },
      ]) {
        const result = await client.callTool({ name: 'searxng_web_search', arguments: arguments_ });
        assert.equal(result.isError, true);
        assert.match((result.content[0] as { type: string; text: string }).text, /Invalid arguments for web search/);
      }
      assert.equal(fetchCount, 0, 'invalid arguments must fail before fetch');
    } finally {
      fetchMocker.restore();
      delete process.env.SEARXNG_DEFAULT_RESPONSE_FORMAT;
      await client.close();
    }
  }, results);

  await testFunction('tool errors and MCP logs never expose configured Basic Auth material', async () => {
    const originalUrl = process.env.SEARXNG_URL;
    const originalUsername = process.env.AUTH_USERNAME;
    const originalPassword = process.env.AUTH_PASSWORD;
    delete process.env.AUTH_USERNAME;
    delete process.env.AUTH_PASSWORD;
    process.env.SEARXNG_URL = 'ftp://protocol-user:protocol-secret@search.example.com/path';
    resetDiagnosticSanitizerForTests();
    initializeDiagnosticSanitizer();
    const { client, logs } = await connectWithLogs();
    let resultText = '';

    try {
      const result = await client.callTool({ name: 'searxng_web_search', arguments: { query: 'test' } });
      assert.equal(result.isError, true);
      resultText = (result.content[0] as { type: string; text: string }).text;
    } finally {
      await new Promise(resolve => setTimeout(resolve, 10));
      await client.close();
      if (originalUrl === undefined) delete process.env.SEARXNG_URL;
      else process.env.SEARXNG_URL = originalUrl;
      if (originalUsername === undefined) delete process.env.AUTH_USERNAME;
      else process.env.AUTH_USERNAME = originalUsername;
      if (originalPassword === undefined) delete process.env.AUTH_PASSWORD;
      else process.env.AUTH_PASSWORD = originalPassword;
      resetDiagnosticSanitizerForTests();
    }

    const output = `${resultText}\n${JSON.stringify(logs)}`;
    assert.ok(!output.includes('protocol-user'), output);
    assert.ok(!output.includes('protocol-secret'), output);
    assert.ok(output.includes('unsupported protocol'), output);
    assert.ok(output.includes('Configuration Issues'), output);
  }, results);

  // ── tools/call: web_url_read ─────────────────────────────────────────────────

  await testFunction('tools/call web_url_read returns markdown text', async () => {
    const { client } = await connect();

    await withPrivateUrlReadsAllowed(async () => {
      await withLocalHtmlServer(HTML_RESPONSE, async (url) => {
        const result = await client.callTool({
          name: 'web_url_read',
          arguments: { url },
        });

        assert.equal(result.content[0].type, 'text');
        assert.ok(
          (result.content[0] as { type: string; text: string }).text.length > 0,
          'result text should be non-empty'
        );
      });
    });

    await client.close();
  }, results);

  await testFunction('URL read JSON describes the selected text on fresh and cached reads', async () => {
    const { client } = await connect();
    try {
      const tool = (await client.listTools()).tools.find(t => t.name === 'web_url_read');
      assert.match(tool?.description ?? '', /response_format.*total_length.*returned_length.*truncated.*hint/);
      await withPrivateUrlReadsAllowed(async () => {
        await withLocalHtmlServer(HTML_RESPONSE, async (url) => {
          const read = async (args: Record<string, unknown>) => {
            const output = await client.callTool({ name: 'web_url_read', arguments: { url, ...args } });
            assert.ok(!output.isError);
            return (output.content as Array<{ text: string }>)[0].text;
          };
          const json = async (args: Record<string, unknown>) =>
            JSON.parse(await read({ ...args, response_format: 'json' }));
          const full = await json({});
          const plain = await read({});
          assert.equal(await read({ response_format: 'markdown' }), plain);
          assert.deepEqual(full, {
            url: new URL(url).href, mode: 'full', markdown: plain, total_length: plain.length,
            returned_length: plain.length, truncated: false,
          });
          const headings = await json({ readHeadings: true });
          assert.equal(headings.mode, 'headings');
          assert.equal(headings.markdown, '# Hello');
          assert.equal(headings.total_length, headings.markdown.length);
          assert.equal((await json({ section: 'Hello' })).mode, 'section');
          const paragraph = await json({ paragraphRange: '2' });
          assert.equal(paragraph.mode, 'range');
          assert.equal(paragraph.markdown, 'World');
          assert.equal(paragraph.total_length, 5);
          const window = await json({ startChar: 1, maxLength: 4 });
          assert.equal(window.mode, 'range');
          assert.equal(window.markdown, plain.slice(1, 5));
          assert.equal(window.total_length, plain.length);
          assert.equal(window.returned_length, 4);
          assert.equal(window.truncated, true);
          assert.match(window.hint, /startChar=5\b/);
          const last = await json({ startChar: 5 });
          assert.equal(last.markdown, plain.slice(5));
          assert.equal(last.truncated, false);
          assert.ok(!('hint' in last));
          for (const args of [{ section: 'missing' }, { paragraphRange: '999' }]) {
            assert.equal(await read({ ...args, response_format: 'json' }), await read(args));
          }
          const invalid = await client.callTool({ name: 'web_url_read', arguments: { url, response_format: 'text' } });
          assert.equal(invalid.isError, true);
        });
      });
    } finally {
      await client.close();
    }
  }, results);

  await testFunction('tools/call web_url_read with pagination options succeeds', async () => {
    const { client } = await connect();

    await withPrivateUrlReadsAllowed(async () => {
      await withLocalHtmlServer(HTML_RESPONSE, async (url) => {
        const result = await client.callTool({
          name: 'web_url_read',
          arguments: { url, startChar: 0, maxLength: 100 },
        });

        assert.equal(result.content[0].type, 'text');
      });
    });

    await client.close();
  }, results);

  await testFunction('tools/call web_url_read uses URL_READ_MAX_CHARS when maxLength is omitted', async () => {
    process.env.URL_READ_MAX_CHARS = '10';
    const { client } = await connect();

    await withPrivateUrlReadsAllowed(async () => {
      await withLocalHtmlServer(LONG_HTML_RESPONSE, async (url) => {
        const result = await client.callTool({
          name: 'web_url_read',
          arguments: { url },
        });

        const text = (result.content[0] as { type: string; text: string }).text;
        assert.ok(text.length <= 10);
        assert.ok(text.startsWith('abcde'));
      });
    });

    delete process.env.URL_READ_MAX_CHARS;
    await client.close();
  }, results);

  await testFunction('tools/call web_url_read maxLength overrides URL_READ_MAX_CHARS', async () => {
    process.env.URL_READ_MAX_CHARS = '10';
    const { client } = await connect();

    await withPrivateUrlReadsAllowed(async () => {
      await withLocalHtmlServer(LONG_HTML_RESPONSE, async (url) => {
        const result = await client.callTool({
          name: 'web_url_read',
          arguments: { url, maxLength: 5 },
        });

        const text = (result.content[0] as { type: string; text: string }).text;
        assert.ok(text.length <= 5);
        assert.ok(text.startsWith('abcde'));
      });
    });

    delete process.env.URL_READ_MAX_CHARS;
    await client.close();
  }, results);

  await testFunction('tools/call web_url_read ignores invalid URL_READ_MAX_CHARS', async () => {
    process.env.URL_READ_MAX_CHARS = '0';
    const { client } = await connect();

    await withPrivateUrlReadsAllowed(async () => {
      await withLocalHtmlServer(LONG_HTML_RESPONSE, async (url) => {
        const result = await client.callTool({
          name: 'web_url_read',
          arguments: { url },
        });

        const text = (result.content[0] as { type: string; text: string }).text;
        assert.ok(text.includes('abcdefghijklmnopqrstuvwxyz'));
      });
    });

    delete process.env.URL_READ_MAX_CHARS;
    await client.close();
  }, results);

  await testFunction('tools/call web_url_read rejects a numeric prefix with a suffix in URL_READ_MAX_CHARS', async () => {
    const originalValue = process.env.URL_READ_MAX_CHARS;
    process.env.URL_READ_MAX_CHARS = '10x';
    const { client } = await connect();

    try {
      await withPrivateUrlReadsAllowed(async () => {
        await withLocalHtmlServer(LONG_HTML_RESPONSE, async (url) => {
          const result = await client.callTool({
            name: 'web_url_read',
            arguments: { url },
          });

          const text = (result.content[0] as { type: string; text: string }).text;
          assert.ok(text.includes('abcdefghijklmnopqrstuvwxyz'), text);
        });
      });
    } finally {
      await client.close();
      if (originalValue === undefined) {
        delete process.env.URL_READ_MAX_CHARS;
      } else {
        process.env.URL_READ_MAX_CHARS = originalValue;
      }
    }
  }, results);

  await testFunction('tools/call web_url_read rejects FETCH_TIMEOUT_MS with a unit suffix', async () => {
    const originalValue = process.env.FETCH_TIMEOUT_MS;
    process.env.FETCH_TIMEOUT_MS = '10s';
    const { client, logs } = await connectWithLogs();

    try {
      await withPrivateUrlReadsAllowed(async () => {
        await withLocalHtmlServer(HTML_RESPONSE, async (url) => {
          const result = await client.callTool({
            name: 'web_url_read',
            arguments: { url },
          });
          assert.equal(result.content[0].type, 'text');
        });
      });
      const hasExpectedWarning = () => logs.some((entry: any) =>
        entry.params?.level === 'warning'
        && entry.params?.data?.message?.includes('Ignoring invalid FETCH_TIMEOUT_MS="10s"')
      );
      const deadline = Date.now() + 1000;
      while (!hasExpectedWarning() && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.ok(hasExpectedWarning(), JSON.stringify(logs));
    } finally {
      await client.close();
      if (originalValue === undefined) {
        delete process.env.FETCH_TIMEOUT_MS;
      } else {
        process.env.FETCH_TIMEOUT_MS = originalValue;
      }
    }
  }, results);

  await testFunction('tools/call web_url_read FETCH_TIMEOUT_MS=100 times out against hanging server', async () => {
    process.env.FETCH_TIMEOUT_MS = '100';
    process.env.MCP_HTTP_ALLOW_PRIVATE_URLS = 'true';
    const { client } = await connect();

    const hangingServer = http.createServer((_req, _res) => { /* never responds */ });
    await new Promise<void>((resolve, reject) => {
      hangingServer.listen(0, '127.0.0.1', resolve);
      hangingServer.once('error', reject);
    });
    const addr = hangingServer.address() as net.AddressInfo;
    const hangUrl = `http://127.0.0.1:${addr.port}`;

    const start = Date.now();
    const result = await client.callTool({ name: 'web_url_read', arguments: { url: hangUrl } });
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 3000, `Expected timeout within 3 s, took ${elapsed} ms`);
    assert.equal(result.isError, true);
    assert.match((result.content[0] as { type: string; text: string }).text, /network|abort|timeout/i);

    await new Promise<void>((resolve) => { hangingServer.closeAllConnections(); hangingServer.close(() => resolve()); });
    delete process.env.FETCH_TIMEOUT_MS;
    delete process.env.MCP_HTTP_ALLOW_PRIVATE_URLS;
    await client.close();
  }, results);

  await testFunction('tools/call web_url_read FETCH_TIMEOUT_MS default 10000 used when env unset', async () => {
    delete process.env.FETCH_TIMEOUT_MS;
    const { client } = await connect();

    await withPrivateUrlReadsAllowed(async () => {
      await withLocalHtmlServer(HTML_RESPONSE, async (url) => {
        // Normal request succeeds - confirms the default timeout path doesn't break anything
        const result = await client.callTool({ name: 'web_url_read', arguments: { url } });
        assert.equal(result.content[0].type, 'text');
        assert.ok((result.content[0] as { type: string; text: string }).text.length > 0);
      });
    });

    await client.close();
  }, results);

  await testFunction('tools/call web_url_read with readHeadings=true succeeds', async () => {
    const { client } = await connect();

    await withPrivateUrlReadsAllowed(async () => {
      await withLocalHtmlServer(HTML_RESPONSE, async (url) => {
        const result = await client.callTool({
          name: 'web_url_read',
          arguments: { url, readHeadings: true },
        });

        assert.equal(result.content[0].type, 'text');
      });
    });

    await client.close();
  }, results);

  await testFunction('tools/call returns a tool error for invalid URL-reader arguments', async () => {
    const { client } = await connect();

    const result = await client.callTool({ name: 'web_url_read', arguments: { notUrl: 'oops' } });
    assert.equal(result.isError, true);
    assert.match((result.content[0] as { type: string; text: string }).text, /Invalid arguments for URL reading/);

    await client.close();
  }, results);

  // ── tools/call: unknown tool ─────────────────────────────────────────────────

  await testFunction('tools/call unknown tool throws protocol error', async () => {
    const { client } = await connect();

    try {
      await client.callTool({ name: 'non_existent_tool', arguments: {} });
      assert.fail('Expected error was not thrown');
    } catch (error) {
      assert.ok(error instanceof Error);
      assert.equal((error as Error & { code?: number }).code, -32602);
      assert.ok(
        error.message.toLowerCase().includes('unknown') ||
        error.message.toLowerCase().includes('tool'),
        `unexpected message: ${error.message}`
      );
    }

    await client.close();
  }, results);

  await testFunction('malformed tools/call params are rejected as invalid protocol parameters', async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpServer = createMcpServer(createTestAdmissionController());
    const responses: Array<Record<string, any>> = [];
    clientTransport.onmessage = (message) => { responses.push(message as Record<string, any>); };
    await mcpServer.connect(serverTransport);
    await clientTransport.start();

    try {
      await clientTransport.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'raw-test-client', version: '1.0.0' },
        },
      } as any);
      const initialized = await waitForResponse(responses, 1);
      assert.ok(initialized.result, JSON.stringify(initialized));
      await clientTransport.send({ jsonrpc: '2.0', method: 'notifications/initialized' } as any);
      await clientTransport.send({
        jsonrpc: '2.0', id: 2, method: 'tools/call', params: {},
      } as any);
      const malformed = await waitForResponse(responses, 2);
      assert.equal(malformed.error?.code, -32602, JSON.stringify(malformed));
    } finally {
      await clientTransport.close();
      await mcpServer.close();
    }
  }, results);

  // ── logging/setLevel ──────────────────────────────────────────────────────────

  await testFunction('logging/setLevel accepted without error', async () => {
    const { client } = await connect();

    // setLoggingLevel sends a logging/setLevel request; no return value expected
    await client.setLoggingLevel('debug');
    // If it threw, the test fails; reaching here means the handler ran successfully.

    await client.close();
  }, results);

  await testFunction('logging/setLevel rejects invalid protocol values before the handler mutates state', async () => {
    const { client } = await connect();
    try {
      await client.setLoggingLevel('debug');
      await assert.rejects(() => client.setLoggingLevel('invalid-level' as any));
      const config = await client.readResource({ uri: 'config://server-config' });
      const payload = JSON.parse((config.contents[0] as { text: string }).text);
      assert.ok(!('currentLogLevel' in payload.environment));
    } finally {
      await client.close();
    }
  }, results);

  await testFunction('logging/setLevel and config resources stay isolated per server', async () => {
    const first = await connectWithLogs();
    const second = await connectWithLogs();

    try {
      await first.client.setLoggingLevel('debug');
      await second.client.setLoggingLevel('error');
      first.logs.length = 0;
      second.logs.length = 0;

      await first.client.listTools();
      await second.client.listTools();

      const firstConfig = await first.client.readResource({ uri: 'config://server-config' });
      const secondConfig = await second.client.readResource({ uri: 'config://server-config' });
      const firstPayload = JSON.parse((firstConfig.contents[0] as { text: string }).text);
      const secondPayload = JSON.parse((secondConfig.contents[0] as { text: string }).text);

      assert.ok(!('currentLogLevel' in firstPayload.environment));
      assert.ok(!('currentLogLevel' in secondPayload.environment));
      assert.match(JSON.stringify(first.logs), /Handling read_resource/);
      assert.doesNotMatch(JSON.stringify(second.logs), /Handling read_resource/);
    } finally {
      await first.client.close();
      await second.client.close();
    }
  }, results);

  // ── resources/list ───────────────────────────────────────────────────────────

  await testFunction('legacy discovery and resource results omit modern cache hints', async () => {
    const { client } = await connect();
    try {
      const replies = [
        await client.listTools(), await client.listResources(), await client.listResourceTemplates(),
        await client.readResource({ uri: 'help://usage-guide' }),
        await client.readResource({ uri: 'config://server-config' }),
      ];
      for (const reply of replies) {
        assert.ok(!('ttlMs' in reply));
        assert.ok(!('cacheScope' in reply));
      }
    } finally {
      await client.close();
    }
  }, results);

  await testFunction('resources/list returns config and help resources', async () => {
    const { client } = await connect();

    const result = await client.listResources();

    assert.deepEqual(result.resources, [
      {
        name: 'Server Configuration',
        uri: 'config://server-config',
        mimeType: 'application/json',
        description: 'Current server configuration and environment variables',
      },
      {
        name: 'Usage Guide',
        uri: 'help://usage-guide',
        mimeType: 'text/markdown',
        description: 'How to use the MCP SearXNG server effectively',
      },
    ]);

    await client.close();
  }, results);

  // ── resources/templates/list ─────────────────────────────────────────────────

  await testFunction('resources/templates/list returns empty list', async () => {
    const { client } = await connect();

    const result = await client.listResourceTemplates();

    assert.ok(Array.isArray(result.resourceTemplates));
    assert.equal(result.resourceTemplates.length, 0);

    await client.close();
  }, results);

  // ── resources/read ───────────────────────────────────────────────────────────

  await testFunction('resources/read config://server-config returns valid JSON', async () => {
    const { client } = await connect();

    const result = await client.readResource({ uri: 'config://server-config' });

    assert.ok(Array.isArray(result.contents));
    assert.equal(result.contents[0].uri, 'config://server-config');
    assert.equal((result.contents[0] as any).mimeType, 'application/json');

    const text = (result.contents[0] as { text?: string }).text ?? '';
    assert.doesNotThrow(() => JSON.parse(text), 'config resource must be valid JSON');

    await client.close();
  }, results);

  await testFunction('resources/read help://usage-guide returns non-empty markdown', async () => {
    const { client } = await connect();

    const result = await client.readResource({ uri: 'help://usage-guide' });

    assert.ok(Array.isArray(result.contents));
    const text = (result.contents[0] as { text?: string }).text ?? '';
    assert.ok(text.length > 0, 'help resource must be non-empty');

    await client.close();
  }, results);

  await testFunction('resources/read unknown URI throws protocol error', async () => {
    const { client } = await connect();

    try {
      await client.readResource({ uri: 'unknown://does-not-exist' });
      assert.fail('Expected error was not thrown');
    } catch (error) {
      assert.ok(error instanceof Error);
      assert.equal((error as Error & { code?: number }).code, -32602);
      assert.ok(
        error.message.toLowerCase().includes('unknown') ||
        error.message.toLowerCase().includes('resource'),
        `unexpected message: ${error.message}`
      );
    }

    await client.close();
  }, results);

  await testFunction('resources/read malformed URI throws invalid-parameters protocol error', async () => {
    const { client } = await connect();

    try {
      await client.readResource({ uri: 'not a valid URI' });
      assert.fail('Expected error was not thrown');
    } catch (error) {
      assert.ok(error instanceof Error);
      assert.equal((error as Error & { code?: number }).code, -32602);
      assert.equal(error.message, 'Invalid resource URI');
    } finally {
      await client.close();
    }
  }, results);

  await testFunction('resources/read errors redact credential-bearing URIs', async () => {
    const originalUrl = process.env.SEARXNG_URL;
    const markerUrl = 'https://resource-user:resource-secret@search.example.com';
    process.env.SEARXNG_URL = markerUrl;
    resetDiagnosticSanitizerForTests();
    initializeDiagnosticSanitizer();
    const { client } = await connect();
    let caughtError: unknown;
    let output = '';

    try {
      await client.readResource({ uri: markerUrl });
    } catch (error) {
      caughtError = error;
      output = error instanceof Error ? `${error.message}\n${error.stack}` : String(error);
    } finally {
      await client.close();
      if (originalUrl === undefined) delete process.env.SEARXNG_URL;
      else process.env.SEARXNG_URL = originalUrl;
      resetDiagnosticSanitizerForTests();
    }

    assert.ok(!output.includes('resource-user'), output);
    assert.ok(!output.includes('resource-secret'), output);
    assert.ok(caughtError instanceof Error, 'Expected resource error');
    assert.equal(
      caughtError.message,
      'Resource not found: https://search.example.com/',
      output,
    );
  }, results);

  printTestSummary(results, 'MCP Handler Dispatch');
  return results;
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  runTests().then((r) => process.exit(r.failed > 0 ? 1 : 0)).catch(console.error);
}

export { runTests };
