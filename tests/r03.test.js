'use strict';
// Offline only: every network call goes to a fake. Run: node --test tests/r03.test.js
const { test } = require('node:test'), assert = require('node:assert/strict'), zlib = require('node:zlib');
const { run } = require('./mini-lua.js');
const S = require('../api/_generation-safeguards.js'), { pdfPages } = require('../api/_pdf-pages.js');
console.error = () => {};
const K = 'CRY-RES-AAAA-BBBB-CCCC', K2 = 'CRY-RES-DDDD-EEEE-FFFF', DAY = '2027-01-05', L = S.LEDGER;
const ENV = { P06_GENERATION_ENABLED: 'true', P06_FREE_ALLOWANCE_VERIFIED: 'true', P06_ENTITLEMENTS_VERIFIED: 'true', P06_RUNTIME_VERIFIED: 'true', P06_CAPACITY_POLICY_VERIFIED: 'true',
  P06_MODEL_TIMEOUT_MS: '120000', P06_HOST_TIMEOUT_MS: '200000', P06_LICENCE_ATTEMPTS_PER_DAY: '20', P06_MONTHLY_BUDGET_MICRO_USD: '30000000', P06_DAILY_BUDGET_MICRO_USD: '5000000', P06_LICENCE_DAILY_BUDGET_MICRO_USD: '3000000',
  P06_LEDGER_START_DAY: DAY, PRODUCT_CODE: 'resume', ACCEPTED_PRODUCTS: 'resume', FAIR_USE_MONTHLY: '60', FAIR_USE_DAILY: '15', FAIR_USE_FROM: '2026-09-27',
  ANTHROPIC_API_KEY: 'sk-ant-synthetic-test-key-not-real', UPSTASH_REDIS_REST_URL: 'https://synthetic.upstash.io', UPSTASH_REDIS_REST_TOKEN: 'synthetic' };
const ok = d => ({ ok: true, status: 200, json: async () => d });
const RESERVE = (1000 * 11 / 10 + 200) * 2 + 4000 * 10, ACTUAL = 1000 * 2 + 800 * 10;   // 1,000 in, up to 2,000 + 2,000 thinking out, 800 used
function rig({ env = {}, created = '2026-10-10T00:00:00.000Z', tokens = 1000, model, count, fail, at = DAY + 'T10:00:00Z', db } = {}) {
  const g = { model: 0, count: 0, events: [], logs: '', at, fail, db: db || new Map([K, K2].map(k => ['license:' + k, JSON.stringify({ product: 'resume', created, email: 'a@example.invalid' })])) };
  const h = S.createHandler({ env: { ...ENV, ...env }, now: () => new Date(g.at), log: x => { g.logs += x; g.events.push(JSON.parse(x).event); }, fetchImpl: async (u, o) => {
    const b = JSON.parse(o.body);
    if (u.includes('upstash')) {
      if (g.down) throw Error('down');
      if (b[0] === 'GET') return ok({ result: g.db.get(b[1]) ?? null });
      const n = b[2], keys = b.slice(3, 3 + n), r = run(b[1], keys, b.slice(3 + n), g.db, g.fail && g.fail(keys, b[1]));
      return r.error ? { ok: false, status: 500 } : ok({ result: r.result });
    }
    if (u.endsWith('/count_tokens')) { g.count++; return count ? count(b) : ok({ input_tokens: tokens }); }
    g.model++; g.sent = b;
    return model ? model(b) : ok({ stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: 'done' }], usage: { input_tokens: 1000, output_tokens: 800 } });
  } });
  g.go = async (body = {}) => { const r = { status(s) { this.s = s; return this; }, json(d) { this.d = d; return this; } }; await h({ method: 'POST', body: { prompt: 'x', license: K, ...body } }, r); return { status: r.s, body: r.d }; };
  return g;
}

// ── Off by default ──
for (const f of ['P06_GENERATION_ENABLED', 'P06_FREE_ALLOWANCE_VERIFIED', 'P06_ENTITLEMENTS_VERIFIED', 'P06_RUNTIME_VERIFIED', 'P06_CAPACITY_POLICY_VERIFIED', 'P06_MONTHLY_BUDGET_MICRO_USD', 'P06_LICENCE_DAILY_BUDGET_MICRO_USD', 'P06_LEDGER_START_DAY', 'FAIR_USE_MONTHLY', 'ANTHROPIC_API_KEY'])
  test('missing ' + f + ' means no calls at all', async () => { const g = rig({ env: { [f]: undefined } }); assert.equal((await g.go()).status, 503); assert.equal(g.model + g.count, 0); });
test('shipped endpoint stays suspended with no settings', async () => {
  const f = global.fetch; let n = 0; global.fetch = () => { n++; throw Error('no'); };
  const r = { setHeader() {}, status(s) { this.s = s; return this; }, json(d) { this.d = d; return this; } };
  await require('../api/generate.js')({ method: 'POST', body: { prompt: 'x', license: K } }, r); global.fetch = f;
  assert.equal(r.s, 503); assert.equal(r.d.error, 'generation_suspended'); assert.equal(n, 0);
});

// ── Cost ──
test('cost is computed, reserved, then settled to the reported amount', async () => {
  let during; const g = rig({ model: () => { during = g.db.get(L); return ok({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1000, output_tokens: 800 } }); } });
  const r = await g.go(); assert.equal(r.status, 200); assert.deepEqual(r.body.crypode_usage, { used: 1, limit: 60, resets: '2027-02-01' });
  assert.equal(during, `${DAY}:${RESERVE}:${RESERVE}`); assert.equal(g.db.get(L), `${DAY}:${ACTUAL}:${ACTUAL}`);
});
test('Sonnet 5.6 is the default, with thinking room above the reply limit', async () => { const g = rig(); await g.go({ max_tokens: 3800 }); assert.equal(g.sent.model, 'claude-sonnet-5-6'); assert.equal(g.sent.max_tokens, 5800); assert.deepEqual(g.sent.output_config, { effort: 'medium' }); });
test('the largest allowed request fits its budget exactly', () => { const max = 44200 * 2 + 6000 * 10; assert.ok(S.config({ ...ENV, P06_LICENCE_DAILY_BUDGET_MICRO_USD: String(max) })); assert.throws(() => S.config({ ...ENV, P06_LICENCE_DAILY_BUDGET_MICRO_USD: String(max - 1) })); });
test('page prompts keep the quality-check wording', () => { const h = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'index.html'), 'utf8'); for (const w of ['never go below 250', 'equivalent in the language of the letter', '**Career Break** (Month Year - Month Year)', "Never calculate the candidate's total years", 'give each missing item its own watch point', 'a longer notice period for the employee', 'start each answer with the direct answer']) assert.ok(h.includes(w), w); });
for (const [status, want] of [[400, 400], [413, 400], [401, 503], [429, 503], [500, 503]])
  test('count reply ' + status + ' with a file gives the customer ' + want, async () => { const g = rig({ count: () => ({ ok: false, status }) }); const r = await g.go({ file: { type: 'image/png', data: Buffer.from('\x89PNG\r\n\x1a\nxxxx', 'latin1').toString('base64') } }); assert.equal(r.status, want); assert.equal(g.model, 0); });
test('model without a known price is refused', async () => { const g = rig({ env: { CLAUDE_MODEL: 'claude-unknown' } }); assert.equal((await g.go()).status, 503); assert.equal(g.model, 0); });
test('budget too small for the largest request is refused', async () => { const g = rig({ env: { P06_LICENCE_DAILY_BUDGET_MICRO_USD: '1' } }); assert.equal((await g.go()).status, 503); assert.equal(g.count, 0); });
test('higher reported cost is recorded and flagged', async () => { const g = rig({ model: () => ok({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 90000, output_tokens: 2000 } }) }); await g.go(); assert.equal(g.db.get(L), `${DAY}:200000:200000`); assert.ok(g.events.includes('cost_above_reservation')); });
test('unknown cost keeps the full reservation and returns the customer allowance', async () => {
  const g = rig({ model: () => ({ ok: true, status: 200, json: async () => { throw Error('cut'); } }) });
  assert.equal((await g.go()).status, 502); assert.equal(g.db.get(L), `${DAY}:${RESERVE}:${RESERVE}`); assert.equal(g.db.get(`usage:d:${K}:${DAY}`), '0'); assert.equal(g.db.get(`usage:m:${K}:2027-01`), '0');
});
test('endless failed replies stop at the attempt limit', async () => { const g = rig({ env: { P06_DAILY_BUDGET_MICRO_USD: '9000000', P06_LICENCE_DAILY_BUDGET_MICRO_USD: '8000000' }, model: () => ({ ok: false, status: 500 }) }); for (let i = 0; i < 40; i++) await g.go(); assert.equal(g.model, 20); });
test('daily and monthly budgets stop spending across licences', async () => {
  const model = () => ({ ok: false, status: 500 });
  const d = rig({ model, env: { P06_DAILY_BUDGET_MICRO_USD: '400000', P06_LICENCE_DAILY_BUDGET_MICRO_USD: '330000' } }); for (let i = 0; i < 12; i++) await d.go({ license: i % 2 ? K : K2 });
  assert.equal(d.model, Math.floor(400000 / RESERVE)); assert.ok(d.events.includes('refused_day_budget'));
  const m = rig({ model, env: { P06_MONTHLY_BUDGET_MICRO_USD: '400000', P06_DAILY_BUDGET_MICRO_USD: '400000', P06_LICENCE_DAILY_BUDGET_MICRO_USD: '330000' } }); for (let i = 0; i < 12; i++) await m.go({ license: i % 2 ? K : K2 });
  assert.equal(m.model, Math.floor(400000 / RESERVE)); assert.ok(m.events.includes('refused_month_budget'));
});
test('one licence cannot use the whole day', async () => { const g = rig({ model: () => ({ ok: false, status: 500 }), env: { P06_DAILY_BUDGET_MICRO_USD: '500000', P06_LICENCE_DAILY_BUDGET_MICRO_USD: '330000' } }); for (let i = 0; i < 12; i++) await g.go(); const used = g.model; await g.go({ license: K2 }); assert.equal(g.model, used + 1); });
test('older licences keep their exemption but not unlimited spending', async () => { const g = rig({ created: '2026-09-01T00:00:00.000Z' }); let r; for (let i = 0; i < 200; i++) r = await g.go(); assert.equal(g.model, 20); assert.equal(r.body.error, 'licence_capacity'); assert.equal(g.db.has(`usage:d:${K}:${DAY}`), false); });
test('regular licence gets 15 a day and 60 a month', async () => {
  const g = rig(); for (let i = 0; i < 16; i++) await g.go(); assert.equal(g.model, 15); assert.equal((await g.go()).body.scope, 'day');
  for (const d of ['06', '07', '08', '09']) { g.at = `2027-01-${d}T10:00:00Z`; for (let i = 0; i < 16; i++) await g.go(); } assert.equal(g.model, 60); assert.equal((await g.go()).body.scope, 'month');
});
test('parallel requests cannot exceed the allowance', async () => { const g = rig(); await Promise.all(Array.from({ length: 30 }, () => g.go())); assert.equal(g.model, 15); });

// ── Budget record ──
test('record is created on the start day, then rolls over by itself', async () => {
  const g = rig(); assert.equal((await g.go()).status, 200); g.at = '2027-01-06T10:00:00Z'; assert.equal((await g.go()).status, 200); assert.equal(g.db.get(L), `2027-01-06:${2 * ACTUAL}:${ACTUAL}`);
  g.at = '2027-02-01T10:00:00Z'; assert.equal((await g.go()).status, 200); assert.equal(g.db.get(L), `2027-02-01:${ACTUAL}:${ACTUAL}`);
});
test('lost record after the start day blocks spending', async () => { const g = rig(); await g.go(); g.at = '2027-01-06T10:00:00Z'; g.db.delete(L); assert.equal((await g.go()).status, 503); assert.equal(g.model, 1); assert.ok(g.events.includes('refused_ledger_missing')); });
for (const [n, v] of [['corrupt', 'x'], ['future', '2027-01-06:1:1'], ['day above month', DAY + ':1:2']]) test(n + ' record blocks spending', async () => { const g = rig(); g.db.set(L, v); assert.equal((await g.go()).status, 503); assert.equal(g.model, 0); });
test('database down blocks spending', async () => { const g = rig(); g.down = true; assert.equal((await g.go()).status, 503); assert.equal(g.model + g.count, 0); });
for (let i = 1; i < 6; i++) test('crash at reservation write ' + i + ' never reaches the model', async () => { const g = rig({ fail: (k, s) => s === S.RESERVE_SCRIPT && k[i] }); assert.equal((await g.go()).status, 503); assert.equal(g.model, 0); });
for (let i = 1; i < 6; i++) test('crash at closing write ' + i + ' still delivers and never undercounts', async () => { const g = rig({ fail: (k, s) => s === S.CLOSE_SCRIPT && k[i] }); assert.equal((await g.go()).status, 200); assert.ok(Number(g.db.get(L).split(':')[1]) >= ACTUAL); });
test('an attempt closes only once', async () => { const g = rig(); await g.go(); const id = [...g.db.keys()].find(k => k.startsWith('p06:attempt')), before = [...g.db]; assert.deepEqual(run(S.CLOSE_SCRIPT, ['a', 'b', 'c', L, id, 'd'], [String(RESERVE), '0', DAY, '1'], g.db).result, [0, 'not_open']); assert.deepEqual([...g.db], before); });
test('close after midnight adjusts the month but not the new day', () => { const db = new Map([['at', '100'], [L, '2027-01-06:500:50']]); run(S.CLOSE_SCRIPT, ['l', 'm', 'd', L, 'at', 'o'], ['100', '40', DAY, '0'], db); assert.equal(db.get(L), '2027-01-06:440:50'); });
test('requests just before midnight are refused', async () => { const g = rig({ at: DAY + 'T23:58:00Z' }); assert.equal((await g.go()).status, 503); assert.equal(g.count, 0); });
test('licence revoked mid-request is refused', async () => { const g = rig({ count: () => { g.db.set('license:' + K, JSON.stringify({ product: 'resume', created: '2026-10-10T00:00:00Z', revoked: true })); return ok({ input_tokens: 1000 }); } }); assert.equal((await g.go()).status, 503); assert.equal(g.model, 0); });

// ── Input and PDF ──
const tree = n => `1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Resources << /Font << /F1 5 0 R >> >> /Count ${n} >>\nendobj\n`;
const plain = n => Buffer.from('%PDF-1.4\n' + tree(n) + '%%EOF');
const packed = n => { const z = zlib.deflateSync(Buffer.from(`2 0 3 40 << /Count ${n} /Kids [3 0 R] /Type /Pages >> << /Type /Page >>`)); return Buffer.concat([Buffer.from(`%PDF-1.5\n9 0 obj\n<< /Type /ObjStm /N 2 /First 9 /Filter /FlateDecode /Length ${z.length} >>\nstream\r\n`), z, Buffer.from('\nendstream\nendobj\n%%EOF')]); };
const pdf = b => ({ file: { type: 'application/pdf', data: b.toString('base64') } });
for (const [n, make] of [['plain', plain], ['compressed', packed]]) {
  test(n + ' PDF pages are counted', () => { assert.equal(pdfPages(make(7)), 7); assert.equal(pdfPages(make(120)), 120); });
  test(n + ' PDF: 10 pages accepted, 11 refused before any count or cost', async () => { const g = rig(); assert.equal((await g.go(pdf(make(10)))).status, 200); const r = await g.go(pdf(make(11))); assert.equal(r.status, 413); assert.deepEqual(r.body, { error: 'too_many_pages', limit: 10 }); assert.equal(g.model, 1); assert.equal(g.count, 1); });
}
test('bookmark counts are not mistaken for pages', () => assert.equal(pdfPages(Buffer.from('%PDF-1.4\n<< /Type /Outlines /Count 99 >>\n' + tree(3))), 3));
test('compression bomb is contained', () => { const z = zlib.deflateSync(Buffer.alloc(200e6)); const t = Date.now(); assert.equal(pdfPages(Buffer.concat([Buffer.from('%PDF-1.5\n<< /Type /ObjStm >>\nstream\n'), z, Buffer.from('\nendstream')])), null); assert.ok(Date.now() - t < 2000); });
test('PDF with unreadable page count is still held to the token limit', async () => { const g = rig({ tokens: 40001 }); const r = await g.go(pdf(Buffer.from('%PDF-1.7 odd'))); assert.equal(r.status, 413); assert.equal(g.model, 0); });
test('PDF the provider rejects costs nothing', async () => { const g = rig({ count: () => ({ ok: false, status: 400 }) }); assert.equal((await g.go(pdf(plain(2)))).status, 400); assert.equal(g.model, 0); assert.equal(g.db.has(L), false); });
test('count unavailable or malformed blocks spending', async () => { for (const count of [() => ({ ok: false, status: 500 }), () => ok({}), () => ok({ input_tokens: -5 })]) { const g = rig({ count }); assert.equal((await g.go()).status, 503); assert.equal(g.model, 0); } });
for (const [n, b, s] of [['array prompt', { prompt: [{ type: 'text', text: 'a'.repeat(3e6) }] }, 400], ['object prompt', { prompt: {} }, 400], ['long prompt', { prompt: 'a'.repeat(40001) }, 413], ['too many output tokens', { max_tokens: 4001 }, 400], ['fake PDF', pdf(Buffer.from('hello')), 400], ['bad licence', { license: {} }, 402]])
  test(n + ' refused before any call', async () => { const g = rig(); assert.equal((await g.go(b)).status, s); assert.equal(g.count + g.model, 0); });
test('images pass through unchanged', async () => { const g = rig(), data = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]).toString('base64'); assert.equal((await g.go({ file: { type: 'image/png', data } })).status, 200); assert.equal(g.sent.messages[0].content[0].source.data, data); });
test('logs hold no licence, email or prompt', async () => { const g = rig(); await g.go({ prompt: 'SECRET_CV' }); for (const s of [K, 'example.invalid', 'SECRET_CV', ENV.ANTHROPIC_API_KEY]) assert.ok(!g.logs.includes(s)); });

// ── Payments ──
Object.assign(process.env, { PAYPAL_CLIENT_ID: 'x', PAYPAL_CLIENT_SECRET: 'x', PRODUCT_CODE: 'resume', PRICE_USD: '15', UPSTASH_REDIS_REST_URL: 'https://synthetic.upstash.io', UPSTASH_REDIS_REST_TOKEN: 'x' });
const TODAY = new Date().toISOString().slice(0, 10);
const pay = require('../api/paypal-order.js'), ID = 'ORDER12345';
function shop({ status = 'APPROVED', product = 'resume', value = '15.00', capStatus = 'COMPLETED', declined } = {}) {
  const p = { db: new Map([[L, TODAY + ':0:0']]), charges: 0, calls: [], fail: null, status };
  const order = () => ({ id: ID, status: p.status, payer: { email_address: 'Buyer@example.invalid' }, purchase_units: [{ custom_id: product, amount: { currency_code: 'USD', value }, ...(p.status === 'COMPLETED' ? { payments: { captures: [{ id: 'CAP1', status: capStatus, amount: { currency_code: 'USD', value }, create_time: '2026-09-20T08:00:00Z' }] } } : {}) }] });
  global.fetch = async (u, o) => {
    u = String(u); const reply = (s, d) => ({ ok: s < 400, status: s, json: async () => d });
    if (u.includes('upstash')) {
      const [c, ...a] = JSON.parse(o.body); if (p.fail && p.fail(c, a)) throw Error('db down');
      if (c === 'GET') return reply(200, { result: p.db.get(a[0]) ?? null });
      if (c === 'SADD') return reply(200, { result: 1 });
      const keys = a.slice(2, 4), r = run(a[0], keys, a.slice(4), p.db, p.crash && p.crash(keys)); return reply(200, r.error ? { error: 'crash' } : { result: r.result });
    }
    p.calls.push(o.method + ' ' + new URL(u).pathname);
    if (u.includes('oauth2')) return reply(200, { access_token: 't' });
    if (p.paypalDown) return reply(500, {});
    if (u.endsWith('/capture')) { if (declined) return reply(422, { details: [{ issue: declined === true ? 'INSTRUMENT_DECLINED' : declined }] }); if (p.status === 'COMPLETED') return reply(422, { details: [{ issue: 'ORDER_ALREADY_CAPTURED' }] }); p.charges++; p.status = 'COMPLETED'; if (p.dropReply) { p.dropReply = false; throw Error('reply lost'); } return reply(201, order()); }
    if (u.endsWith('/orders')) return reply(201, { id: ID });
    return p.missing ? reply(404, {}) : reply(200, order());
  };
  p.go = async (body = { action: 'capture', orderID: ID }) => { const r = { setHeader() {}, status(s) { this.s = s; return this; }, json(d) { this.d = d; return this; } }; await pay({ method: 'POST', body }, r); return { status: r.s, body: r.d }; };
  p.licences = () => [...p.db.keys()].filter(k => k.startsWith('license:'));
  return p;
}
const open = async f => { const extra = { ...ENV, P06_SALES_ENABLED: 'true' }, old = {}; for (const k in extra) { old[k] = process.env[k]; process.env[k] = extra[k]; } try { await f(); } finally { for (const k in old) old[k] === undefined ? delete process.env[k] : process.env[k] = old[k]; } };
test('sales off: no order created, no PayPal call', async () => { const p = shop(); assert.equal((await p.go({ action: 'create' })).body.error, 'sales_suspended'); assert.equal(p.calls.length, 0); });
test('sales switch alone cannot open sales while generation is off', async () => { process.env.P06_SALES_ENABLED = 'true'; const p = shop(); assert.equal((await p.go({ action: 'create' })).status, 503); delete process.env.P06_SALES_ENABLED; assert.equal(p.calls.length, 0); });
test('sales off: approved but uncharged order is not charged', async () => { const p = shop(); const r = await p.go(); assert.equal(r.body.error, 'sales_suspended'); assert.equal(p.charges, 0); assert.equal(p.licences().length, 0); });
test('sales off: customer who already paid gets a licence, dated from payment', async () => { const p = shop({ status: 'COMPLETED' }); const r = await p.go(); assert.equal(r.status, 200); const rec = JSON.parse(p.db.get('license:' + r.body.license)); assert.equal(rec.created, '2026-09-20T08:00:00.000Z'); assert.equal(rec.product, 'resume'); assert.equal((await p.go()).body.license, r.body.license); assert.equal(p.licences().length, 1); });
test('normal sale charges once and issues one key', () => open(async () => { const p = shop(); assert.equal((await p.go({ action: 'create' })).body.id, ID); const a = await p.go(), b = await p.go(); assert.equal(a.status, 200); assert.equal(a.body.license, b.body.license); assert.equal(p.charges, 1); }));
test('GAP 1: database fails right after the charge, retry succeeds', () => open(async () => { const p = shop(); p.fail = c => c === 'EVAL'; const r = await p.go(); assert.equal(r.status, 503); assert.equal(r.body.error, 'try_again'); p.fail = null; assert.equal((await p.go()).status, 200); assert.equal(p.charges, 1); assert.equal(p.licences().length, 1); }));
test('GAP 2: order saved without its licence is rebuilt under the same key', async () => { const p = shop({ status: 'COMPLETED' }); p.db.set('order:' + ID, K); const r = await p.go(); assert.equal(r.body.license, K); assert.ok(p.db.has('license:' + K)); });
test('PayPal reply lost after charging, retry succeeds without a second charge', () => open(async () => { const p = shop(); p.dropReply = true; assert.equal((await p.go()).status, 503); assert.equal((await p.go()).status, 200); assert.equal(p.charges, 1); }));
for (const i of [0, 1]) test('crash at licence write ' + i + ' recovers on retry', async () => { const p = shop({ status: 'COMPLETED' }); p.crash = k => k[i]; assert.equal((await p.go()).status, 503); if (p.db.has('order:' + ID)) assert.ok(p.db.has('license:' + p.db.get('order:' + ID))); p.crash = null; const r = await p.go(); assert.equal(r.status, 200); assert.ok(p.db.has('license:' + r.body.license)); });
test('simultaneous confirmations return the same key', async () => { const p = shop({ status: 'COMPLETED' }); const r = await Promise.all(Array.from({ length: 6 }, () => p.go())); assert.equal(new Set(r.map(x => x.body.license)).size, 1); assert.equal(p.licences().length, 1); });
test('email index failure does not hide the key', async () => { const p = shop({ status: 'COMPLETED' }); p.fail = c => c === 'SADD'; assert.equal((await p.go()).status, 200); });
for (const [n, o, e] of [['refunded', { capStatus: 'REFUNDED' }, 'payment_not_completed'], ['pending', { capStatus: 'PENDING' }, 'payment_pending'], ['underpaid', { value: '0.01' }, 'amount_mismatch'], ['other product', { product: 'bank' }, 'wrong_product']])
  test(n + ' payment gets no licence', async () => { const p = shop({ status: 'COMPLETED', ...o }); assert.equal((await p.go()).body.error, e); assert.equal(p.licences().length, 0); });
test('wrong product or amount is refused before charging', () => open(async () => { for (const o of [{ product: 'bank' }, { value: '1.00' }]) { const p = shop(o); assert.equal((await p.go()).status, 402); assert.equal(p.charges, 0); } }));
test('declined card, unknown order and PayPal outage', () => open(async () => { assert.equal((await shop({ declined: true }).go()).body.error, 'payment_declined'); const a = shop(); a.missing = true; assert.equal((await a.go()).status, 404); const b = shop(); b.paypalDown = true; assert.equal((await b.go()).body.error, 'try_again'); }));
test('two tabs confirming an uncharged order at once: one charge, one key, both succeed', () => open(async () => { const p = shop(); const r = await Promise.all([p.go(), p.go()]); assert.deepEqual(r.map(x => x.status), [200, 200]); assert.equal(r[0].body.license, r[1].body.license); assert.equal(p.calls.filter(c => c.endsWith('/capture')).length, 2); assert.equal(p.charges, 1); }));

// ── The $15 offer: 60 uses in total, 12 months ──
const O = require('../api/_offer.js'), verify = require('../api/verify-license.js');
const page = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'index.html'), 'utf8');
const TERMS = { offer: '60u12m', uses: 60, expires: '2028-01-05T00:00:00.000Z' };
const sell = (g, extra = {}) => { g.db.set('license:' + K, JSON.stringify({ product: 'resume', created: '2027-01-05T00:00:00.000Z', ...TERMS, ...extra })); return g; };
const call = async (h, method, body) => { const r = { setHeader() {}, status(s) { this.s = s; return this; }, json(d) { this.d = d; return this; } }; await h({ method, body }, r); return { status: r.s, body: r.d }; };
test('new licence: 60 uses in total, across months, 15 a day', async () => {
  const g = sell(rig()); let r = await g.go(); assert.deepEqual(r.body.crypode_usage, { used: 1, limit: 60, expires: '2028-01-05' });
  for (let i = 0; i < 15; i++) r = await g.go(); assert.equal(g.model, 15); assert.equal(r.body.scope, 'day');
  for (const d of ['2027-02-06', '2027-05-07', '2027-08-08', '2027-11-09', '2027-12-10']) { g.at = d + 'T10:00:00Z'; for (let i = 0; i < 16; i++) r = await g.go(); }
  assert.equal(g.model, 60); assert.equal(r.status, 429); assert.deepEqual(r.body, { error: 'fair_use', scope: 'total', limit: 60 }); assert.equal(g.db.has(`usage:m:${K}:2027-01`), false);
});
test('new licence: a failed reply gives the use back', async () => { const g = sell(rig({ model: () => ({ ok: false, status: 500 }) })); await g.go(); assert.equal(g.db.get('usage:t:' + K), '0'); });
test('new licence: parallel requests cannot pass the last use', async () => { const g = sell(rig()); g.db.set('usage:t:' + K, '58'); await Promise.all(Array.from({ length: 10 }, () => g.go())); assert.equal(g.model, 2); });
test('new licence works until its end and not after', async () => { for (const [at, s] of [['2028-01-04T10:00:00Z', 200], ['2028-01-05T00:00:00Z', 402]]) { const g = sell(rig({ env: { P06_LEDGER_START_DAY: at.slice(0, 10) }, at })); const r = await g.go(); assert.equal(r.status, s); if (s === 402) { assert.equal(r.body.reason, 'expired'); assert.equal(g.count + g.model, 0); } } });
test('new licence is never treated as an unlimited older one', async () => { const g = sell(rig({ env: { FAIR_USE_FROM: '2027-06-01' } })); assert.equal((await g.go()).body.crypode_usage.limit, 60); });
test('damaged terms block spending', async () => { for (const x of [{ uses: undefined }, { uses: 0 }, { uses: '60' }, { expires: undefined }, { expires: 'soon' }]) { const g = sell(rig(), x); assert.equal((await g.go()).status, 503); assert.equal(g.count + g.model, 0); } });
test('the total counter is kept longer than the licence lasts', async () => { const g = sell(rig()), ttl = []; const set = S.RESERVE_SCRIPT; assert.match(set, /usedMonth\+1\),'EX',ARGV\[12\]/); const real = JSON.parse; JSON.parse = x => { const v = real(x); if (Array.isArray(v) && v[1] === set) ttl.push(Number(v.at(-1))); return v; }; try { await g.go(); await g.go({ license: K2 }); } finally { JSON.parse = real; } assert.ok(ttl[0] > 366 * 86400); assert.equal(ttl[1], 3456000); });

const NEW = { product: 'resume:60u12m' };
const licenceOf = (p, r) => JSON.parse(p.db.get('license:' + r.body.license));
test('new payment gives 60 uses and 12 months from payment, repeatably', async () => { const p = shop({ status: 'COMPLETED', ...NEW }), a = await p.go(), b = await p.go(), rec = licenceOf(p, a); assert.equal(rec.uses, 60); assert.equal(rec.product, 'resume'); assert.equal(rec.expires, '2027-09-20T08:00:00.000Z'); assert.deepEqual(a.body, b.body); assert.equal(a.body.uses, 60); });
test('payment from the old checkout keeps the old terms', async () => { const p = shop({ status: 'COMPLETED' }), r = await p.go(), rec = licenceOf(p, r); assert.equal(rec.uses, undefined); assert.equal(rec.expires, undefined); assert.deepEqual(Object.keys(r.body), ['license', 'email']); });
test('a payment cannot claim terms that were never offered', async () => { for (const product of ['resume:9999u99m', 'resume:', 'resume:60u12m:x', 'resume:constructor', 'bank:60u12m']) { const p = shop({ status: 'COMPLETED', product }); assert.equal((await p.go()).body.error, 'wrong_product'); assert.equal(p.licences().length, 0); } });
test('an unmarked order made after the change gets the new terms', () => { assert.equal(O.readMark('resume', 'resume', '2026-12-29T23:59:59Z').offer, null); assert.equal(O.readMark('resume', 'resume', '2026-12-30T00:00:00Z').offer.uses, 60); assert.equal(O.readMark('resume', 'resume', undefined).offer.uses, 60); });
test('checkout order carries the offer and its wording', () => open(async () => { const p = shop(), f = global.fetch; let sent; global.fetch = (u, o) => { if (String(u).endsWith('/orders')) sent = JSON.parse(o.body); return f(u, o); }; assert.equal((await p.go({ action: 'create' })).status, 200); const unit = sent.purchase_units[0]; assert.equal(unit.custom_id, 'resume:60u12m'); assert.match(unit.description, /60 uses, valid 12 months$/); assert.equal(unit.amount.value, '15.00'); }));
test('a price setting that does not match the offer stops new orders', () => open(async () => { const old = process.env.PRICE_USD; process.env.PRICE_USD = '10'; const p = shop(); const r = await p.go({ action: 'create' }); process.env.PRICE_USD = old; assert.equal(r.status, 500); assert.equal(p.calls.length, 0); }));
test('licence check shows terms only for new licences, and reports the end', async () => {
  const p = shop(), put = x => p.db.set('license:' + K, JSON.stringify({ product: 'resume', created: '2026-10-10T00:00:00Z', email: 'a@example.invalid', ...x })), ask = async () => (await call(verify, 'POST', { license: K })).body;
  put({}); let r = await ask(); assert.equal(r.valid, true); assert.equal('uses' in r, false);
  put({ uses: 60, expires: '2999-01-01T00:00:00Z' }); r = await ask(); assert.equal(r.uses, 60); assert.equal(r.expires, '2999-01-01T00:00:00Z');
  put({ uses: 60, expires: '2020-01-01T00:00:00Z' }); r = await ask(); assert.deepEqual(r, { valid: false, reason: 'expired' });
});
test('page wording matches the offer in both languages', () => { const { uses, months } = O.OFFER; assert.ok(page.includes(`One payment gives you ${uses} AI generations`)); assert.ok(page.includes(`valid for ${months} months from purchase`)); assert.ok(page.includes(`تمنحك ${uses} استخدامًا`)); assert.ok(page.includes(`لمدة ${months} شهرًا`)); assert.ok(!/every month|monthly generations|كل شهر/.test(page)); });
for (const [error, keeps] of [['payment_declined', false], ['sales_suspended', false], ['try_again', true], ['payment_pending', true]])
  test('page after ' + error + (keeps ? ' keeps' : ' forgets') + ' the payment reference', async () => {
    const code = page.slice(page.indexOf('const CrypodeLicense = '), page.indexOf('})();', page.indexOf('const CrypodeLicense = ')) + 5), store = new Map(), el = {}, get = id => el[id] ||= { value: '', className: '', addEventListener() {} };
    const api = new Function('location', 'localStorage', 'document', 'fetch', 'CrypodeUsage', code + ';return CrypodeLicense;')({ hostname: 'h' }, { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k) }, { getElementById: get, addEventListener() {} }, async () => ({ json: async () => ({ error }) }), {});
    store.set('crypode_license_h_pending', ID); get('paymentRef').value = ID; await api.recover();
    assert.equal(store.has('crypode_license_h_pending'), keeps); assert.equal(el.licenseMsg.textContent.includes(ID), keeps); if (!keeps) assert.match(el.licenseMsg.textContent, /not been charged/); if (error === 'try_again') assert.match(el.licenseMsg.textContent, /don't pay again\. Reload this page/);
  });

// ── The page opens only when the server says so ──
const status = async (ledger = TODAY + ':0:0') => { global.fetch = async () => ok({ result: ledger }); return (await call(verify, 'GET')).body; };
test('server reports paused by default', async () => { const s = await status(); assert.equal(s.generation, false); assert.equal(s.sales, false); });
test('server reports each switch correctly', () => open(async () => {
  let s = await status(); assert.deepEqual([s.generation, s.sales], [true, true]);
  for (const [k, v, want] of [['P06_SALES_ENABLED', 'false', [true, false]], ['PRICE_USD', '10', [true, false]], ['PAYPAL_CLIENT_ID', '', [true, false]], ['P06_GENERATION_ENABLED', 'false', [false, false]], ['P06_LEDGER_START_DAY', '', [false, false]]]) { const old = process.env[k]; process.env[k] = v; s = await status(); process.env[k] = old; assert.deepEqual([s.generation, s.sales], want, k); }
}));
test('status never exposes a secret', () => open(async () => { const s = JSON.stringify(await status()); for (const k of ['ANTHROPIC_API_KEY', 'P06_MONTHLY_BUDGET_MICRO_USD']) assert.ok(!s.includes(process.env[k])); assert.deepEqual(Object.keys(await status()).sort(), ['currency', 'env', 'generation', 'months', 'paypalClientId', 'price', 'productName', 'sales', 'uses']); }));
test('page starts paused before the server answers', () => { assert.equal(page.match(/data-ai-button disabled/g).length, 4); assert.match(page, /<aside id="p06SuspensionNotice" class="license-card" role="status">/); assert.equal((page.match(/onclick="(JobAgent\.analyse|OfferReview\.review|generateResume|generateCoverLetter)\(\)"/g) || []).length, 4); });

// ── Test versions on Vercel must not touch live data ──
const KV = { UPSTASH_REDIS_REST_URL: undefined, UPSTASH_REDIS_REST_TOKEN: undefined, KV_REST_API_URL: 'https://live.upstash.io', KV_REST_API_TOKEN: 'live' };
test('generation: the live site uses the shared database, a test version refuses it', () => {
  assert.equal(S.config({ ...ENV, ...KV, VERCEL_ENV: 'production' }).url, 'https://live.upstash.io');
  for (const v of [undefined, 'development']) assert.throws(() => S.config({ ...ENV, ...KV, VERCEL_ENV: v }), { code: 'storage_config' });
  assert.throws(() => S.config({ ...ENV, ...KV, VERCEL_ENV: 'preview', UPSTASH_REDIS_REST_URL: 'https://live.upstash.io/', UPSTASH_REDIS_REST_TOKEN: 'live' }), { code: 'storage_config' });
  assert.throws(() => S.config({ ...ENV, ...KV, VERCEL_ENV: 'preview' }), { code: 'storage_config' });
  assert.equal(S.config({ ...ENV, ...KV, VERCEL_ENV: 'preview', UPSTASH_REDIS_REST_URL: 'https://test.upstash.io', UPSTASH_REDIS_REST_TOKEN: 't' }).url, 'https://test.upstash.io');
  assert.throws(() => S.config({ ...ENV, ...KV, UPSTASH_REDIS_REST_URL: 'https://test.upstash.io' }), { code: 'storage_config' });
});
test('licences and payments: a test version makes no call to the live database or live PayPal', async () => {
  const set = { ...KV, VERCEL_ENV: 'preview', PAYPAL_ENV: 'live' }, old = {}, hosts = []; for (const k in set) { old[k] = process.env[k]; set[k] === undefined ? delete process.env[k] : process.env[k] = set[k]; }
  global.fetch = async u => { hosts.push(new URL(u).hostname); return { ok: true, status: 200, json: async () => ({ access_token: 't' }) }; };
  try {
    assert.equal((await call(verify, 'POST', { license: K })).status, 502); assert.equal((await call(pay, 'POST', { action: 'capture', orderID: ID })).status, 503); assert.deepEqual(hosts, []);
    const lib = require('../api/_lib.js'); await lib.paypal('/x', 'GET'); assert.ok(hosts.length && hosts.every(h => h === 'api-m.sandbox.paypal.com'));
    hosts.length = 0; process.env.VERCEL_ENV = 'production'; await lib.paypal('/x', 'GET'); assert.ok(hosts.every(h => h === 'api-m.paypal.com')); await lib.redis('GET', 'x'); assert.equal(hosts.at(-1), 'live.upstash.io');
  } finally { for (const k in old) old[k] === undefined ? delete process.env[k] : process.env[k] = old[k]; }
});

// ── From the independent review, 30 December 2026 ──
for (const [name, ledger, want] of [['fresh', TODAY + ':0:0', true], ['missing after the start day', null, false], ['damaged', 'x', false], ['dated ahead', '2099-01-01:0:0', false], ['inconsistent', TODAY + ':1:2', false],
  ['month nearly spent', TODAY + ':27000001:0', false], ['month with just enough room', TODAY + ':27000000:0', true], ['day nearly spent', TODAY + ':4851601:4851601', false], ['day with just enough room', TODAY + ':4851600:4851600', true], ['old month spent', '2026-01-01:30000000:5000000', true]])
  test('sales follow the budget record: ' + name, () => open(async () => {
    assert.equal((await status(ledger)).sales, want); assert.equal((await status(ledger)).generation, true);
    const p = shop(); ledger === null ? p.db.delete(L) : p.db.set(L, ledger);
    assert.equal((await p.go({ action: 'create' })).status, want ? 200 : 503); const r = await p.go(); assert.equal(p.charges, want ? 1 : 0); if (!want) assert.equal(r.body.error, 'sales_suspended');
  }));
test('sales open on the start day before the first request', async () => { const f = async () => ok({ result: null }), env = { ...ENV, P06_SALES_ENABLED: 'true' }; assert.equal(await S.salesReady({ env, fetchImpl: f, now: () => new Date(DAY + 'T10:00:00Z') }), true); assert.equal(await S.salesReady({ env, fetchImpl: f, now: () => new Date('2027-01-06T10:00:00Z') }), false); });
test('budget record unreadable: page hides checkout, a pending payment is kept for a retry', () => open(async () => {
  global.fetch = async () => { throw Error('down'); }; const s = (await call(verify, 'GET')).body; assert.deepEqual([s.generation, s.sales], [true, false]);
  const p = shop(); p.fail = (c, a) => a[0] === L; assert.equal((await p.go()).body.error, 'try_again'); assert.equal(p.charges, 0);
}));
for (const code of [400, 401, 402, 403, 404, 413, 429, 529]) test('AI refusal ' + code + ' does not use up the budget', async () => { const g = rig({ model: () => ({ ok: false, status: code }) }); for (let i = 0; i < 25; i++) await g.go(); assert.equal(g.db.get(L), `${DAY}:0:0`); assert.equal(g.db.get(`usage:m:${K}:2027-01`), '0'); assert.equal(g.model, 20); });
for (const code of [408, 409, 500, 503, 504]) test('AI error ' + code + ' stays counted because its cost is unknown', async () => { const g = rig({ model: () => ({ ok: false, status: code }) }); await g.go(); assert.equal(g.db.get(L), `${DAY}:${RESERVE}:${RESERVE}`); });
test('reservation saved but its reply lost: everything is given back and no AI call is made', async () => {
  let lose = true; const db = new Map([['license:' + K, JSON.stringify({ product: 'resume', created: '2027-01-05T00:00:00.000Z', ...TERMS })]]), log = [];
  const h = S.createHandler({ env: ENV, now: () => new Date(DAY + 'T10:00:00Z'), log: x => log.push(x), fetchImpl: async (u, o) => {
    if (u.includes('anthropic')) { assert.ok(u.endsWith('/count_tokens')); return ok({ input_tokens: 1000 }); }
    const b = JSON.parse(o.body); if (b[0] === 'GET') return ok({ result: db.get(b[1]) ?? null });
    const n = b[2], r = run(b[1], b.slice(3, 3 + n), b.slice(3 + n), db); if (lose) { lose = false; throw Error('reply lost'); } return ok({ result: r.result });
  } });
  const r = await call((q, s) => h(q, s), 'POST', { prompt: 'x', license: K }); assert.equal(r.status, 503); assert.equal(lose, false);
  assert.equal(db.get(L), `${DAY}:0:0`); assert.equal(db.get('usage:t:' + K), '0'); assert.equal(db.get(`usage:d:${K}:${DAY}`), '0');
});
test('unclear PayPal refusal keeps the payment for a retry instead of saying not charged', () => open(async () => { assert.equal((await shop({ declined: 'SOMETHING_NEW' }).go()).body.error, 'try_again'); }));
test('unclear PayPal refusal while another tab completed the payment still gives the licence', () => open(async () => { const p = shop({ declined: 'SOMETHING_NEW' }), f = global.fetch; global.fetch = async (u, o) => { const r = await f(u, o); if (String(u).endsWith('/capture')) p.status = 'COMPLETED'; return r; }; const r = await p.go(); assert.equal(r.status, 200); assert.ok(r.body.license); }));
for (const c of ['DECLINED', 'FAILED']) test('completed order with a ' + c + ' charge is reported as not charged', async () => { const p = shop({ status: 'COMPLETED', capStatus: c }); assert.equal((await p.go()).body.error, 'payment_declined'); assert.equal(p.licences().length, 0); });
test('page explains an unreadable file', () => assert.match(page, /unsupported_file: \['This file could not be read/));
