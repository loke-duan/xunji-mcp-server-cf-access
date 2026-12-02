import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

test('Workers + local D1 apply migration, reuse daily data and invalidate all parameter variants', async () => {
 const bundle = await build({
  stdin: { resolveDir: process.cwd(), contents: `
   import { getTraining, getFood } from './src/xunji.ts';
   export default { async fetch(request, env) {
    const input = await request.json();
    if (new URL(request.url).pathname === '/food') return Response.json(await getFood(env, input, fetch, new Date('2026-12-02T00:00:00Z')));
    return Response.json(await getTraining(env, input, fetch, new Date('2026-12-02T00:00:00Z')));
   }};` },
  bundle: true, write: false, format: 'esm', platform: 'neutral', external: ['node:zlib'],
 });
 let calls = 0;
 const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true, script: bundle.outputFiles[0].text,
  compatibilityDate: '2026-03-10', compatibilityFlags: ['nodejs_compat'],
  d1Databases: { 'xunji-mcp-d1': 'cache-test' },
  bindings: { XUNJI_TRAIN_API_KEY: 'synthetic-key', XUNJI_FOOD_API_KEY: 'synthetic-food-key' },
  outboundService: async request => {
   if (request.url.includes('eatings.xunjiapp.cn')) {
    const input = await request.json();
    calls++;
    return Response.json({ success: true, res: { schema: 'food_open_api_v1', schema_version: 'food_open_api_v1',
     start_date: input.start_date, end_date: input.end_date, window: { minDate: '2025-12-02', maxDate: '2027-03-02' },
     days: [{ datestr: '2026-11-29', date: '2026-11-29', totals: { totalCal: 900 }, item_count: 1,
      foods: { records: [{ amount: 100, unit: 'g', ntr: { cal: 200 } }] } }],
    } });
   }
   calls++;
   return Response.json({ res: { trains: calls > 2 ? [] : [{ title: 'example' }], unknown: 'preserved',
    echo: 'synthetic-key', api_key: 'unexpected-upstream-key', access_token: 'unexpected-token' } });
  },
 }));
 try {
  const db = await mf.getD1Database('xunji-mcp-d1');
  // Same checked-in migration used by Wrangler; no mock SQL implementation.
  await db.exec((await readFile('migrations/0001-xunji-cache.sql', 'utf8')).replace(/\n/g, ' '));
  const query = async (full = false, date = '2026-11-29') => {
   const result = await (await mf.dispatchFetch('https://test.invalid', {
    method: 'POST', body: JSON.stringify({ datestr: date, include_full_data: full }),
   })).json();
   assert.equal(result.isError, undefined, JSON.stringify(result));
   return JSON.parse(result.content[0].text);
  };
  const first = await query();
  assert.deepEqual(await query(), first);
  await query(true);
  assert.equal(calls, 2);
  const rows = await db.prepare('SELECT * FROM xunji_cache').all();
  assert.equal(rows.results.length, 2);
  for (const row of rows.results) {
   assert.equal(row.fetched_at, Date.parse('2026-12-02T00:00:00Z'));
   assert.equal(row.business_data.includes('synthetic-key'), false);
   assert.equal(row.business_data.includes('unexpected-upstream-key'), false);
   assert.equal(row.business_data.includes('unexpected-token'), false);
  }
  await db.prepare('DELETE FROM xunji_cache WHERE data_type = ? AND data_date = ?').bind('training', '2026-11-29').run();
  assert.deepEqual((await query()).res.trains, []);
  assert.deepEqual((await query(true)).res.trains, []);
  assert.equal(calls, 4);
  // A range delete removes all options; other dates survive.
  await query(false, '2026-11-20');
  await db.prepare('DELETE FROM xunji_cache WHERE data_type = ? AND data_date BETWEEN ? AND ?')
   .bind('training', '2026-11-28', '2026-11-30').run();
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM xunji_cache').first()).n, 1);
  const food = async () => (await mf.dispatchFetch('https://test.invalid/food', {
   method: 'POST', body: JSON.stringify({ start_date: '2026-11-28', end_date: '2026-11-29' }),
  })).json();
  const before = calls;
  const fresh = await food();
  assert.equal(fresh.isError, undefined);
  assert.deepEqual(await food(), fresh);
  assert.equal(calls, before + 1);
  const foodRows = await db.prepare("SELECT * FROM xunji_cache WHERE data_type = 'food' ORDER BY data_date").all();
  assert.equal(foodRows.results.length, 2);
  assert.equal(foodRows.results[0].business_data, 'null');
  const stored = JSON.parse(foodRows.results[1].business_data);
  assert.equal(stored.foods.records[0].totalCal, undefined);
  assert.equal(JSON.parse(fresh.content[0].text).res.days[0].foods.records[0].totalCal, 200);
 } finally { await mf.dispose(); }
});
