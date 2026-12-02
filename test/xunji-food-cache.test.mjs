import assert from 'node:assert/strict';
import test from 'node:test';
import { getFood, registerXunjiTools } from '../src/xunji.ts';

const now = new Date('2026-12-02T00:00:00Z');
const window = { minDate: '2025-12-02', maxDate: '2027-03-02' };
const parse = result => JSON.parse(result.content[0].text);
const day = (date, detail) => ({ datestr: date, date, template_id: -1,
 totals: { totalCal: 999 }, item_count: 1, unknown: { retained: true },
 ...(detail ? { foods: { records: [{ amount: 120, unit: 'g', ntr: { cal: 276, foodUnit: [] } }] } } : {}) });
function setup() {
 const rows = new Map(); const calls = [];
 const db = { failRead: false, failWrite: false,
  async batch(statements) { return Promise.all(statements.map(s => s.run())); },
  prepare() { return { bind(...args) { return {
   async all() {
    if (db.failRead) throw new Error('read failure');
    const [type, start, end, params] = args;
    return { results: [...rows].flatMap(([key, business_data]) => {
     const [t, date, p] = JSON.parse(key);
     return t === type && date >= start && date <= end && p === params ? [{ data_date: date, business_data }] : [];
    }) };
   },
   async run() {
    if (db.failWrite) throw new Error('write failure');
    rows.set(JSON.stringify(args.slice(0, 3)), args[3]);
   },
  }; } }; },
 };
 const env = { 'xunji-mcp-d1': db, XUNJI_FOOD_API_KEY: 'synthetic-food-key' };
 const fetcher = async (_, init) => {
  const request = JSON.parse(init.body); calls.push(request);
  const days = [];
  for (const date = new Date(`${request.start_date}T00:00:00Z`); date.toISOString().slice(0,10) <= request.end_date; date.setUTCDate(date.getUTCDate()+1)) {
   const d = date.toISOString().slice(0,10);
   if (d !== '2026-11-28') days.push(day(d, request.include_detail));
  }
  return Response.json({ success: true, res: { schema: 'food_open_api_v1', schema_version: 'food_open_api_v1',
   start_date: request.start_date, end_date: request.end_date, window, days } });
 };
 const query = (start_date, end_date = start_date, include_detail) => getFood(env, { start_date, end_date, ...(include_detail === undefined ? {} : { include_detail }) }, fetcher, now);
 return { env, db, rows, calls, fetcher, query };
}

test('food cold/hot paths preserve daily objects, totals, order, empty dates and derived calories', async () => {
 const { query, calls, rows, env } = setup();
 const first = await query('2026-11-27', '2026-11-29');
 const second = await query('2026-11-27', '2026-11-29', true);
 assert.deepEqual(second, first); assert.equal(calls.length, 1); assert.equal(rows.size, 3);
 const data = parse(first);
 assert.deepEqual(data.res.days.map(d => d.date), ['2026-11-27', '2026-11-29']);
 assert.equal(data.res.days[0].totals.totalCal, 999);
 assert.equal(data.res.days[0].foods.records[0].totalCal, 331.2);
 assert.equal([...rows.values()].some(v => v.includes('331.2')), false);
 assert.deepEqual(parse(await query('2026-11-28')).res.days, []);
 assert.equal(calls.length, 1);
 const hit = await getFood({ ...env, XUNJI_FOOD_API_KEY: undefined }, { start_date:'2026-11-27', end_date:'2026-11-29' }, () => assert.fail('hit must not check key'), now);
 assert.deepEqual(hit, first);
});

test('food merges contiguous misses and multiple disjoint gaps without duplicating cached days', async () => {
 const { query, calls } = setup();
 await query('2026-11-27'); await query('2026-11-29');
 calls.length = 0;
 const result = await query('2026-11-26', '2026-12-02');
 assert.deepEqual(calls.map(c => [c.start_date,c.end_date]), [
  ['2026-11-26','2026-11-26'], ['2026-11-28','2026-11-28'], ['2026-11-30','2026-12-02'],
 ]);
 assert.deepEqual(parse(result).res.days.map(d => d.date), ['2026-11-26','2026-11-27','2026-11-29','2026-11-30','2026-12-01','2026-12-02']);
 calls.length = 0;
 await query('2026-11-26','2026-12-02');
 assert.deepEqual(calls.map(c=>[c.start_date,c.end_date]), [['2026-11-30','2026-12-02']]);
});

test('food parameter variants and current UTC window are rebuilt independently of historical cache', async () => {
 const { query, rows, calls, env } = setup();
 const summary = await query('2026-11-29', undefined, false);
 const detail = await query('2026-11-29');
 assert.equal(parse(summary).res.days[0].foods, undefined);
 assert.equal(parse(detail).res.days[0].foods.records.length, 1);
 assert.equal(rows.size, 2); assert.equal(calls.length, 2);
 const later = await getFood(env, { start_date:'2026-11-29',end_date:'2026-11-29' }, () => assert.fail('no fetch'), new Date('2026-12-03T00:00:00Z'));
 assert.deepEqual(parse(later).res.window, { minDate:'2025-12-03',maxDate:'2027-03-03' });
});

test('food input, existing range boundaries and login are validated before cache reads', async () => {
 const { env } = setup();
 const never = () => assert.fail('no fetch');
 for (const input of [
  { start_date:'2026-02-30',end_date:'2026-03-01' },
  { start_date:'2026-11-29',end_date:'2026-11-28' },
  { start_date:'2025-12-01',end_date:'2026-11-29' },
 ]) assert.equal((await getFood(env,input,never,now)).isError,true);
 const registered = {};
 registerXunjiTools({ registerTool(name,config,callback){ registered[name]=callback; } },env,false);
 assert.equal((await registered.xunji_get_food({ start_date:'2026-11-29',end_date:'2026-11-29' })).isError,true);
});

test('food D1 errors and corrupt/incompatible rows fall back without duplicate upstream requests', async () => {
 for (const failure of ['failRead','failWrite','corrupt','incompatible']) {
  const { db, query, rows, calls } = setup();
  if (failure.startsWith('fail')) db[failure]=true;
  else rows.set(JSON.stringify(['food','2026-11-29',JSON.stringify({ schema_version:'food_open_api_v1',include_detail:true })]), failure==='corrupt'?'not JSON':JSON.stringify({ date:'wrong',foods:{} }));
  assert.equal((await query('2026-11-29')).isError,undefined);
  assert.equal(calls.length,1);
 }
});

test('food errors are not cached; unsupported range fields return unchanged via original range fallback', async () => {
 const { query, env, calls, rows } = setup();
 const input = { start_date:'2026-11-27',end_date:'2026-11-29' };
 for (const response of [new Response('',{status:429}), Response.json({success:false}),new Response('bad JSON')]) {
  const result=await getFood(env,input,async()=>response,now);
  assert.equal(result.isError,true); assert.equal(rows.size,0);
 }
 await query('2026-11-27');
 let requests = [];
 const result = await getFood(env,input,async(_,init)=>{
  requests.push(JSON.parse(init.body));
  return Response.json({success:true,res:{days:[], unknownRangeTotal:123}});
 },now);
 assert.deepEqual(requests.map(c=>[c.start_date,c.end_date]),[['2026-11-28','2026-11-29'],['2026-11-27','2026-11-29']]);
 assert.deepEqual(parse(result).res,{days:[],unknownRangeTotal:123});
 assert.equal(rows.size,1); assert.equal(calls.length,1);
});

test('food never infers empty dates from malformed, duplicated, reordered or partial envelopes', async () => {
 for (const change of [
  res => ({ ...res, next_page: 'more' }),
  res => ({ ...res, days: [day('2026-02-30', true)] }),
  res => ({ ...res, days: [day('2026-11-27suffix', true)] }),
  res => ({ ...res, days: [day('2026-11-27',true),day('2026-11-27',true)] }),
  res => ({ ...res, days: [day('2026-11-29',true),day('2026-11-27',true)] }),
  res => ({ ...res, days: [{ date: '2026-11-27' }] }),
 ]) {
  const { env, rows } = setup();
  const res = change({ schema:'food_open_api_v1',schema_version:'food_open_api_v1',
   start_date:'2026-11-27',end_date:'2026-11-29',window,days:[] });
  const result = await getFood(env,{start_date:'2026-11-27',end_date:'2026-11-29'},async()=>Response.json({success:true,res}),now);
  assert.equal(result.isError,undefined); assert.equal(rows.size,0);
  assert.equal(parse(result).res.days.length,res.days.length);
 }
});
