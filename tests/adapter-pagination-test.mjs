// 适配层 range / fetchAll 行为测试：假 Supabase 服务端，不联网、不涉及照片。
// 运行：node tests/adapter-pagination-test.mjs
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const code = fs.readFileSync(path.join(root, 'vendor/cloud-adapter.js'), 'utf8');
const results = [];
const pass = (name, detail = '') => results.push(`PASS  ${name}${detail ? '  ' + detail : ''}`);
const fail = (name, detail = '') => results.push(`FAIL  ${name}  ${detail}`);

function makeRows(count, tieEvery = 1) {
  return Array.from({ length: count }, (_, i) => ({
    id: String(i + 1).padStart(6, '0'),
    ts: Math.floor(i / tieEvery),
    value: i + 1
  }));
}

function makeSupabase(dataset, opts = {}) {
  const calls = [];
  const serverCap = opts.serverCap || 73;
  const failAt = opts.failAt || 0;
  let queryCalls = 0;

  function builder(table) {
    const state = { filters: [], orders: [], range: null, limit: null };
    const b = {
      select() { return b; },
      eq(k, v) { state.filters.push(['eq', k, v]); return b; },
      in(k, arr) { state.filters.push(['in', k, arr]); return b; },
      gte(k, v) { state.filters.push(['gte', k, v]); return b; },
      lte(k, v) { state.filters.push(['lte', k, v]); return b; },
      order(k, o) { state.orders.push([k, o || {}]); return b; },
      range(from, to) { state.range = [from, to]; calls.push(['range', from, to]); return b; },
      limit(n) { state.limit = n; return b; },
      then(resolve, reject) {
        queryCalls += 1;
        if (failAt && queryCalls === failAt) {
          const error = new Error('simulated_page_error');
          resolve({ data: null, error });
          return;
        }
        let rows = dataset.slice();
        for (const [kind, key, value] of state.filters) {
          if (kind === 'eq') rows = rows.filter((row) => row[key] === value);
          else if (kind === 'in') rows = rows.filter((row) => value.includes(row[key]));
          else if (kind === 'gte') rows = rows.filter((row) => row[key] >= value);
          else if (kind === 'lte') rows = rows.filter((row) => row[key] <= value);
        }
        for (const [key, o] of state.orders.slice().reverse()) {
          rows.sort((a, b2) => {
            const av = a[key], bv = b2[key];
            if (av === bv) return 0;
            const cmp = av < bv ? -1 : 1;
            return o.ascending === false ? -cmp : cmp;
          });
        }
        if (state.range) {
          const [from, to] = state.range;
          const want = Math.min(serverCap, Math.max(0, to - from + 1));
          rows = rows.slice(from, from + want);
        }
        if (state.limit != null) rows = rows.slice(0, state.limit);
        resolve({ data: rows, error: null });
      },
      catch(onErr) { return b.then(undefined, onErr); }
    };
    return b;
  }

  return { from: builder, calls, getQueryCalls: () => queryCalls };
}

async function loadAdapter(fake) {
  const window = { supabase: { createClient: () => fake } };
  const context = vm.createContext({ window, console, Headers, Request, URL, Blob, setTimeout, clearTimeout });
  vm.runInContext(code, context);
  return window.SupabaseAdapter.createClient({ url: 'https://app.example.test/sb', key: 'public-key' });
}

// 1. 服务端每页上限低于请求量：按实际返回量推进到空页
{
  const rows = makeRows(1237, 10);
  const fake = makeSupabase(rows, { serverCap: 73 });
  const cloud = await loadAdapter(fake);
  const got = await cloud.database.fetchAll(
    () => cloud.database.from('rows').select('*').order('ts').order('id'),
    { pageSize: 500 }
  );
  const ids = new Set(got.map((row) => row.id));
  const expectedOrder = rows.map((row) => row.id);
  const ordered = got.map((row) => row.id).every((id, i) => id === expectedOrder[i]);
  if (got.length === rows.length && ids.size === rows.length && ordered) pass('超过请求上限时分页不重不漏且顺序稳定', `${got.length} 行`);
  else fail('超过请求上限时分页不重不漏且顺序稳定', `got=${got.length} unique=${ids.size} ordered=${ordered}`);
  const ranges = fake.calls.filter((call) => call[0] === 'range').map((call) => [call[1], call[2]]);
  if (ranges.length > 1 && ranges.slice(0, 4).every((r, i) => r[0] === i * 73)) pass('按实际返回行数推进而不是按请求页大小', JSON.stringify(ranges.slice(0, 4)));
  else fail('按实际返回行数推进而不是按请求页大小', JSON.stringify(ranges.slice(0, 4)));
}

// 2. 空表直接返回空
{
  const fake = makeSupabase([]);
  const cloud = await loadAdapter(fake);
  const got = await cloud.database.fetchAll(() => cloud.database.from('rows').select('*').order('id'));
  if (got.length === 0) pass('空页立即结束');
  else fail('空页立即结束', `got=${got.length}`);
}

// 3. 中途错误必须抛出，不返回半份
{
  const fake = makeSupabase(makeRows(500), { serverCap: 73, failAt: 3 });
  const cloud = await loadAdapter(fake);
  let threw = null;
  try {
    await cloud.database.fetchAll(() => cloud.database.from('rows').select('*').order('id'));
  } catch (error) {
    threw = error;
  }
  if (threw && String(threw.message).includes('simulated_page_error')) pass('中途错误直接抛出，不返回半份');
  else fail('中途错误直接抛出，不返回半份', String(threw && threw.message));
}

// 4. 普通查询的 range 透传
{
  const fake = makeSupabase(makeRows(50), { serverCap: 1000 });
  const cloud = await loadAdapter(fake);
  const { data, error } = await cloud.database.from('rows').select('*').order('id').range(5, 9);
  if (!error && data.length === 5 && data[0].id === '000006' && data[4].id === '000010') pass('range(from,to) 透传到查询');
  else fail('range(from,to) 透传到查询', JSON.stringify(data && data.map((row) => row.id)));
}

// 5. maxPages 安全上限
{
  const fake = makeSupabase(makeRows(5000), { serverCap: 10 });
  const cloud = await loadAdapter(fake);
  let threw = null;
  try {
    await cloud.database.fetchAll(() => cloud.database.from('rows').select('*').order('id'), { maxPages: 3 });
  } catch (error) {
    threw = error;
  }
  if (threw && String(threw.message).includes('pagination_limit_reached')) pass('分页安全上限触发明确错误');
  else fail('分页安全上限触发明确错误', String(threw && threw.message));
}

// 6. 超过旧 12000 记录上限
{
  const rows = makeRows(12050, 7);
  const fake = makeSupabase(rows, { serverCap: 137 });
  const cloud = await loadAdapter(fake);
  const got = await cloud.database.fetchAll(
    () => cloud.database.from('rows').select('*').order('ts').order('id'),
    { pageSize: 500 }
  );
  const ids = new Set(got.map((row) => row.id));
  if (got.length === rows.length && ids.size === rows.length) pass('超过旧 12000 记录上限仍不重不漏', `${got.length} 行`);
  else fail('超过旧 12000 记录上限仍不重不漏', `got=${got.length} unique=${ids.size}`);
}

// 7. 乱序输入 + 重复主排序键：用独立计算的期望验证排序没有漏传
{
  const source = Array.from({ length: 60 }, (_, i) => ({
    id: String(((i * 37) % 60) + 1).padStart(6, '0'),
    ts: (i * 5) % 4,
    value: i
  }));
  const shuffled = source.slice().sort((a, b) => ((a.value * 17) % 61) - ((b.value * 17) % 61));
  const alreadySorted = shuffled.every((row, i) => i === 0 || shuffled[i - 1].ts <= row.ts);
  const fake = makeSupabase(shuffled, { serverCap: 7 });
  const cloud = await loadAdapter(fake);
  const got = await cloud.database.fetchAll(
    () => cloud.database.from('rows').select('*').order('ts').order('id'),
    { pageSize: 500 }
  );
  const expected = shuffled.slice().sort((a, b) => (a.ts - b.ts) || a.id.localeCompare(b.id));
  const same = got.length === expected.length && got.every((row, i) => row.id === expected[i].id);
  if (!alreadySorted && same) pass('乱序输入按主键+次级键稳定排序', `${got.length} 行，重复 ts 共 ${new Set(source.map((r) => r.ts)).size} 组`);
  else fail('乱序输入按主键+次级键稳定排序', `alreadySorted=${alreadySorted} same=${same}`);

  const descFake = makeSupabase(shuffled, { serverCap: 7 });
  const descCloud = await loadAdapter(descFake);
  const gotDesc = await descCloud.database.fetchAll(
    () => descCloud.database.from('rows').select('*').order('ts', { ascending: false }).order('id'),
    { pageSize: 500 }
  );
  const expectedDesc = shuffled.slice().sort((a, b) => (b.ts - a.ts) || a.id.localeCompare(b.id));
  const sameDesc = gotDesc.length === expectedDesc.length && gotDesc.every((row, i) => row.id === expectedDesc[i].id);
  if (sameDesc) pass('降序主键与升序次级键同时生效');
  else fail('降序主键与升序次级键同时生效', `got=${gotDesc.slice(0, 4).map((r) => r.ts + ':' + r.id).join(' ')}`);
}

const failures = results.filter((line) => line.startsWith('FAIL')).length;
console.log(results.join('\n'));
console.log(`\nTotal ${results.length} checks, ${failures} failures`);
process.exit(failures ? 1 : 0);
