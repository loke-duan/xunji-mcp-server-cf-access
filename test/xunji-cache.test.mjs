import assert from 'node:assert/strict';
import test from 'node:test';
import { cacheEligible, trainingParamsKey } from '../src/xunji-cache.ts';
import { getTraining, getLatestTraining, registerXunjiTools } from '../src/xunji.ts';

const now = new Date('2026-12-01T16:00:00Z'); // Shanghai December 2 midnight.
const input = { datestr: '2026-11-29' };
const parse = result => JSON.parse(result.content[0].text);
function database() {
 const rows = new Map();
 const db = { reads: 0, writes: 0, failRead: false, failWrite: false,
  async batch(statements) { return Promise.all(statements.map(s => s.run())); },
  prepare(sql) { return { bind(...args) { return {
   async first() {
    db.reads++;
    if (db.failRead) throw new Error('private D1 failure');
    const business_data = rows.get(JSON.stringify(args));
    return business_data === undefined ? null : { business_data };
   },
   async run() {
    db.writes++;
    if (db.failWrite) throw new Error('private D1 failure');
    assert.match(sql, /ON CONFLICT/);
    rows.set(JSON.stringify(args.slice(0, 3)), args[3]);
   },
  }; } }; },
 };
 return { db, rows, env: { 'xunji-mcp-d1': db, XUNJI_TRAIN_API_KEY: 'synthetic-training-key' } };
}

test('Shanghai T-3 includes old history and excludes recent/future dates across calendar boundaries', () => {
 for (const [time, last] of [
  ['2026-12-01T15:59:59Z', '2026-11-28'], ['2026-12-01T16:00:00Z', '2026-11-29'],
  ['2026-01-01T16:00:00Z', '2025-12-30'], ['2024-03-02T16:00:00Z', '2024-02-29'],
 ]) {
  const clock = new Date(time);
  assert.equal(cacheEligible(last, clock), true);
  assert.equal(cacheEligible('2020-01-01', clock), true);
  const next = new Date(`${last}T00:00:00Z`); next.setUTCDate(next.getUTCDate() + 1);
  assert.equal(cacheEligible(next.toISOString().slice(0, 10), clock), false);
  assert.equal(cacheEligible('2099-01-01', clock), false);
 }
});

test('training caches complete daily business data and empty results without checking upstream keys on hits', async () => {
 for (const trains of [[], [{ title: 'example', unknown: { sets: [1, 2] } }]]) {
  const { env, db, rows } = database();
  let calls = 0;
  const fetcher = async () => { calls++; return Response.json({ res: { trains, extra: { version: 2 } }, unused: 'envelope' }); };
  const first = await getTraining(env, input, fetcher, now);
  const second = await getTraining({ ...env, XUNJI_TRAIN_API_KEY: undefined }, { ...input, include_full_data: false }, () => assert.fail('hit must not fetch'), now);
  assert.deepEqual(second, first);
  assert.equal(calls, 1); assert.equal(db.writes, 1);
  assert.equal(rows.size, 1);
  assert.deepEqual(parse(first).res, { trains, extra: { version: 2 } });
  assert.ok([...rows.keys()][0].includes('train_open_api_v2'));
 }
});

test('full-data variants are isolated; T-0 through T-2 never read or write cache', async () => {
 const { env, db, rows } = database();
 let calls = 0;
 const fetcher = async (_, init) => { calls++; return Response.json({ res: { trains: [], full: JSON.parse(init.body).include_full_data } }); };
 for (const full of [false, true]) await getTraining(env, { ...input, include_full_data: full }, fetcher, now);
 assert.equal(rows.size, 2);
 for (const date of ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03']) {
  for (let i = 0; i < 2; i++) await getTraining(env, { datestr: date }, fetcher, now);
 }
 assert.equal(calls, 10); assert.equal(db.reads, 2); assert.equal(db.writes, 2);
});

test('read/write failures, incompatible shapes and corrupt JSON fall back once and replace on success', async () => {
 for (const corrupt of ['bad JSON', '{}', '{"trains":null}', 'null',
  '{"trains":[],"schema_version":"old"}', '{"trains":[],"datestr":"2020-01-01"}', '{"trains":[],"include_full_data":true}']) {
  const { env, rows } = database();
  const rowKey = JSON.stringify(['training', input.datestr, trainingParamsKey(false)]);
  rows.set(rowKey, corrupt);
  let calls = 0;
  const result = await getTraining(env, input, async () => { calls++; return Response.json({ res: { trains: [], replaced: true } }); }, now);
  assert.equal(calls, 1); assert.equal(parse(result).res.replaced, true);
  assert.equal(JSON.parse(rows.get(rowKey)).replaced, true);
 }
 for (const failure of ['failRead', 'failWrite']) {
  const { env, db } = database(); db[failure] = true;
  let calls = 0;
  const result = await getTraining(env, input, async () => { calls++; return Response.json({ res: { trains: [] } }); }, now);
  assert.equal(calls, 1); assert.deepEqual(parse(result).res.trains, []);
 }
});

test('all upstream failures stay errors without caching a successful empty day', async () => {
 for (const fetcher of [
  async () => new Response('', { status: 401 }),
  async () => new Response('', { status: 429 }),
  async () => new Response('bad JSON'),
  async () => new Response(new Uint8Array([0x1f, 0x8b, 0])),
  async () => Response.json({ success: false, message: 'apikey invalid' }),
  async () => Response.json({ success: false, message: 'too frequent' }),
  async () => Response.json({ res: { trains: null } }),
  async () => { throw new Error('network'); },
 ]) {
  const { env, db, rows } = database();
  assert.equal((await getTraining(env, input, fetcher, now)).isError, true);
  assert.equal(db.writes, 0); assert.equal(rows.size, 0);
 }
});

test('credentials are redacted before persistence, oversized UTF-8 rows return normally without writes', async () => {
 const { env, rows, db } = database();
 const result = await getTraining(env, input, async () => Response.json({ res: { trains: [], echo: env.XUNJI_TRAIN_API_KEY } }), now);
 assert.equal(JSON.stringify(result).includes(env.XUNJI_TRAIN_API_KEY), false);
 assert.equal([...rows.values()].some(text => text.includes(env.XUNJI_TRAIN_API_KEY)), false);
 const big = await getTraining(env, { datestr: '2026-11-28' }, async () => Response.json({ res: { trains: [], text: '中'.repeat(700000) } }), now);
 assert.equal(big.isError, undefined); assert.equal(db.writes, 1);
});

test('invalid input and unauthenticated callers never read cached health data', async () => {
 const { env, db } = database();
 assert.equal((await getTraining(env, { datestr: '2026-02-30' }, () => assert.fail('no fetch'), now)).isError, true);
 const registered = {};
 registerXunjiTools({ registerTool(name, config, callback) { registered[name] = callback; } }, env, false);
 assert.equal((await registered.xunji_get_training(input)).isError, true);
 assert.equal((await registered.xunji_get_latest_training({ as_of_date: input.datestr })).isError, true);
 assert.equal(db.reads, 0);
});

test('latest uses the server clock, mixes real-time and cached days, and stops at failures', async () => {
 const { env } = database();
 await getTraining(env, { datestr: '2026-11-29' }, async () => Response.json({ res: { trains: [{ title: 'cached' }] } }), now);
 const calls = [];
 const result = await getLatestTraining(env, { as_of_date: '2026-12-02' }, async (_, init) => {
  calls.push(JSON.parse(init.body).datestr); return Response.json({ res: { trains: [] } });
 }, now);
 assert.deepEqual(calls, ['2026-12-02', '2026-12-01', '2026-11-30']);
 assert.equal(parse(result).matched_date, '2026-11-29');
 assert.equal(parse(result).checked_dates.length, 4);
 const failed = await getLatestTraining(env, { as_of_date: '2026-11-30' }, async () => new Response('', { status: 429 }), now);
 assert.equal(failed.isError, true); assert.equal(parse(failed).failed_date, '2026-11-30');
 assert.equal(parse(failed).search_complete, false);
});
