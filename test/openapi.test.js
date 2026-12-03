// The OpenAPI document (src/docs/openapi.js) must be valid and list exactly
// the routes the Express routers serve. A new or removed route fails here
// until the document is updated.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import SwaggerParser from '@apidevtools/swagger-parser';
import { createFakePrisma } from './support/fakePrisma.js';

delete process.env.REDIS_URL;
const fake = createFakePrisma();
mock.module(new URL('../src/config/prisma.js', import.meta.url).href, {
  defaultExport: fake.client,
  namedExports: { pool: {} },
});

const { default: router } = await import('../src/routes/index.js');
const { openApiSpec } = await import('../src/docs/openapi.js');
const { apiDocsEnabled } = await import('../src/docs/index.js');

const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

// "METHOD /path/{param}" for every route mounted on the API router.
function expressRoutes() {
  const out = new Set();
  const walk = (stack, prefix) => {
    for (const layer of stack) {
      if (layer.route) {
        const path = (prefix + layer.route.path).replace(/:(\w+)/g, '{$1}').replace(/(.)\/$/, '$1');
        for (const m of Object.keys(layer.route.methods)) if (METHODS.includes(m)) out.add(`${m.toUpperCase()} ${path}`);
      } else if (layer.name === 'router' && layer.handle.stack) {
        const mount = layer.regexp.source.match(/^\^\\\/([\w-]+)/)?.[1];
        if (mount === 'docs') continue; // Swagger UI itself
        walk(layer.handle.stack, mount ? `${prefix}/${mount}` : prefix);
      }
    }
  };
  walk(router.stack, '');
  return out;
}

function documentedRoutes() {
  const out = new Set();
  for (const [path, ops] of Object.entries(openApiSpec.paths))
    for (const m of Object.keys(ops)) if (METHODS.includes(m)) out.add(`${m.toUpperCase()} ${path}`);
  return out;
}

test('the OpenAPI document is valid', async () => {
  await SwaggerParser.validate(structuredClone(openApiSpec));
});

test('every route is documented, and every documented route exists', () => {
  const live = expressRoutes();
  const documented = documentedRoutes();
  assert.ok(live.size > 100, `found only ${live.size} routes; the route walk is broken`);
  assert.deepEqual([...live].filter((r) => !documented.has(r)).sort(), [], 'routes missing from src/docs/openapi.js');
  assert.deepEqual([...documented].filter((r) => !live.has(r)).sort(), [], 'documented routes the server does not have');
});

test('every operation has a summary and a tag', () => {
  for (const [path, ops] of Object.entries(openApiSpec.paths))
    for (const [m, op] of Object.entries(ops)) {
      assert.ok(op.summary, `${m} ${path} has no summary`);
      assert.equal(op.tags?.length, 1, `${m} ${path} needs one tag`);
    }
});

test('API docs are off in production unless switched on', () => {
  assert.equal(apiDocsEnabled({ NODE_ENV: 'production' }), false);
  assert.equal(apiDocsEnabled({ NODE_ENV: 'production', API_DOCS_ENABLED: 'true' }), true);
  assert.equal(apiDocsEnabled({ NODE_ENV: 'development' }), true);
  assert.equal(apiDocsEnabled({ API_DOCS_ENABLED: 'false' }), false);
});
