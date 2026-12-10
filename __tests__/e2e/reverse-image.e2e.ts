import { strict as assert } from 'node:assert';
import { checkSkipConditions, INIT_PARAMS, spawnWithMessages } from './helpers/spawn-server.js';
import { createTestResults, testFunction } from '../helpers/test-utils.js';

export async function runTests() {
  const results = createTestResults();
  const skip = checkSkipConditions();
  if (skip) {
    console.log('[SKIP] Reverse image E2E requires a built CLI and SEARXNG_LIVE_URL.');
    return results;
  }
  const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: INIT_PARAMS };
  const capabilities = await spawnWithMessages([initialize, {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'searxng_instance_info', arguments: { includeEngines: true } },
  }]);
  assert.ok(capabilities[2]?.result && !capabilities[2].result.isError);
  const info = JSON.parse(capabilities[2].result.content[0].text);
  if (!info.available || !info.engines.available.enabled.some((name: string) => name.toLowerCase() === 'tineye')) {
    console.log('[SKIP] Reverse image search requires a reachable SearXNG instance with TinEye enabled.');
    return results;
  }
  await testFunction('TinEye lookup accepts a public image URL and returns matching-page results', async () => {
    const image_url = 'https://www.python.org/static/community_logos/python-logo.png';
    const responses = await spawnWithMessages([initialize, {
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'reverse_image_search', arguments: { image_url, response_format: 'json' } },
    }]);
    assert.ok(responses[2]?.result && !responses[2].result.isError, JSON.stringify(responses[2]));
    const data = JSON.parse(responses[2].result.content[0].text);
    assert.equal(data.image_url, image_url);
    assert.ok(Array.isArray(data.results));
  }, results);
  return results;
}
