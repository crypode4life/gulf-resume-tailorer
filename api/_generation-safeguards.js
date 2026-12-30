'use strict';
// P06-EXPS-R03. Off by default: with any activation setting missing, no network call is made.
// Builds on P06-EXPS-R02-A01. Changes: self-maintaining budget record, cost computed per request
// (never typed in), actual cost settled from the provider's usage report, PDF and input limits.
const crypto = require('node:crypto');
const { pdfPages } = require('./_pdf-pages.js');
const { savedTerms, ended } = require('./_offer.js');
const { database } = require('./_live.js');

// Published standard prices in USD per million tokens, which equals micro-USD per token.
// Source: platform.claude.com/docs/en/about-claude/pricing, read 29 December 2026. Re-check before activation.
const PRICES = {
  'claude-opus-5': { input: 5, output: 25 },
  'claude-opus-5-6': { input: 4, output: 20 },
  'claude-sonnet-5-6': { input: 2, output: 10 }
};
const DEFAULT_MODEL = 'claude-sonnet-5-6';   // owner's choice, 29 December 2026; confirmed after the quality check
const EFFORT = 'medium';
// This model always thinks first, and thinking counts towards max_tokens. Extra room stops it
// from cutting CVs short. The reservation includes it, and unused room costs nothing.
const THINKING_ROOM = 2000;
const FLAGS = ['P06_GENERATION_ENABLED', 'P06_FREE_ALLOWANCE_VERIFIED', 'P06_ENTITLEMENTS_VERIFIED', 'P06_RUNTIME_VERIFIED', 'P06_CAPACITY_POLICY_VERIFIED'];
const STORE_TIMEOUT = 3000, COUNT_TIMEOUT = 10000, MARGIN = 5000;
const MAX_INTEGER = 1000000000;
const MAX_PROMPT_CHARS = 40000, MAX_OUTPUT_TOKENS = 4000, MAX_FILE_B64 = 4300000;
// Replies that mean the AI refused the request before doing any work, so nothing was spent.
// Timeouts, server errors and lost replies are not here: their cost is unknown and stays counted.
const REFUSED = [400, 401, 402, 403, 404, 413, 429, 529];
const LEDGER = 'p06:budget:v2';
// How long usage counters are kept after the last use. A licence total must outlive the 12-month licence.
const MONTH_COUNTER_TTL = 3456000, TOTAL_COUNTER_TTL = 34560000;

// The provider calls its token count an estimate, so allow 10% plus 200 tokens above it.
function maxCost(price, inputTokens, outputTokens) {
  return (Math.ceil(inputTokens * 11 / 10) + 200) * price.input + outputTokens * price.output;
}

// One record holds the whole budget: "YYYY-MM-DD:spent this month:spent today" in micro-USD.
// A single SET updates it, so it cannot be half-written, and it rolls to a new day or month by itself.
// If the record is missing after the start day, data was lost: refuse instead of restarting from zero.
const RESERVE_SCRIPT = `
local function count(v)
 if not v then return 0 end
 if not string.match(v,'^%d+$') then return nil end
 return tonumber(v)
end
local reserve=tonumber(ARGV[7])
local today=ARGV[8]
if redis.call('GET',KEYS[1])~=ARGV[1] then return {0,'license_changed'} end
if redis.call('GET',KEYS[5]) then return {0,'attempt_exists'} end
local spentMonth=0
local spentDay=0
local record=redis.call('GET',KEYS[4])
if record then
 local date,m,d=string.match(record,'^(%d%d%d%d%-%d%d%-%d%d):(%d+):(%d+)$')
 if not date then return {0,'ledger_corrupt'} end
 if date>today then return {0,'ledger_ahead'} end
 spentMonth=tonumber(m)
 spentDay=tonumber(d)
 if spentDay>spentMonth then return {0,'ledger_corrupt'} end
 if date~=today then spentDay=0 end
 if string.sub(date,1,7)~=string.sub(today,1,7) then spentMonth=0 end
elseif today~=ARGV[11] then
 return {0,'ledger_missing'}
end
if spentMonth+reserve>tonumber(ARGV[5]) then return {0,'month_budget'} end
if spentDay+reserve>tonumber(ARGV[6]) then return {0,'day_budget'} end
local usedMonth=0
local usedDay=0
if ARGV[2]=='0' then
 usedMonth=count(redis.call('GET',KEYS[2]))
 usedDay=count(redis.call('GET',KEYS[3]))
 if not usedMonth or not usedDay or usedDay>usedMonth then return {0,'counter_unavailable'} end
 if usedMonth>=tonumber(ARGV[3]) then return {0,'month_allowance'} end
 if usedDay>=tonumber(ARGV[4]) then return {0,'day_allowance'} end
end
local attempts=0
local licenceSpent=0
local own=redis.call('GET',KEYS[6])
if own then
 local a,s=string.match(own,'^(%d+):(%d+)$')
 if not a then return {0,'counter_unavailable'} end
 attempts=tonumber(a)
 licenceSpent=tonumber(s)
end
if attempts>=tonumber(ARGV[9]) or licenceSpent+reserve>tonumber(ARGV[10]) then return {0,'licence_capacity'} end
redis.call('SET',KEYS[4],today..':'..tostring(spentMonth+reserve)..':'..tostring(spentDay+reserve))
if ARGV[2]=='0' then
 redis.call('SET',KEYS[2],tostring(usedMonth+1),'EX',ARGV[12])
 redis.call('SET',KEYS[3],tostring(usedDay+1),'EX',172800)
end
redis.call('SET',KEYS[6],tostring(attempts+1)..':'..tostring(licenceSpent+reserve),'EX',172800)
redis.call('SET',KEYS[5],ARGV[7],'EX',172800)
return {1,usedMonth+1,spentMonth+reserve,spentDay+reserve}
`;

// Closes one attempt exactly once. Replaces the reservation with the provider-reported cost when known,
// and returns the customer's allowance when no answer was delivered. Attempts are never given back.
const CLOSE_SCRIPT = `
if redis.call('GET',KEYS[5])~=ARGV[1] then return {0,'not_open'} end
redis.call('SET',KEYS[5],'closed','EX',172800)
local change=tonumber(ARGV[2])-tonumber(ARGV[1])
local record=redis.call('GET',KEYS[4])
if record and change~=0 then
 local date,m,d=string.match(record,'^(%d%d%d%d%-%d%d%-%d%d):(%d+):(%d+)$')
 if date and string.sub(date,1,7)==string.sub(ARGV[3],1,7) then
  local month=tonumber(m)+change
  local day=tonumber(d)
  if date==ARGV[3] then day=day+change end
  if day>=0 and month>=day then redis.call('SET',KEYS[4],date..':'..tostring(month)..':'..tostring(day)) end
 end
end
local own=redis.call('GET',KEYS[6])
if own and change~=0 then
 local a,s=string.match(own,'^(%d+):(%d+)$')
 if a and tonumber(s)+change>=0 then redis.call('SET',KEYS[6],a..':'..tostring(tonumber(s)+change),'EX',172800) end
end
if ARGV[4]=='1' then
 local m=redis.call('GET',KEYS[2])
 local d=redis.call('GET',KEYS[3])
 if m and d and string.match(m,'^[1-9]%d*$') and string.match(d,'^[1-9]%d*$') then
  redis.call('SET',KEYS[3],tostring(tonumber(d)-1),'EX',172800)
  redis.call('SET',KEYS[2],tostring(tonumber(m)-1),'EX',ARGV[5])
 end
end
return {1,'closed'}
`;

function fault(code) { return Object.assign(new Error(code), { code }); }
function uint(value, min = 0, max = MAX_INTEGER) {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) throw fault('config_invalid');
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw fault('config_invalid');
  return n;
}
function dateOnly(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw fault('config_invalid');
  const d = new Date(value + 'T00:00:00.000Z');
  if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0, 10) !== value) throw fault('config_invalid');
  return value;
}

// Returns null when switched off; throws when switched on but incomplete or inconsistent.
function config(env) {
  if (!FLAGS.every(k => env[k] === 'true')) return null;
  if (env.PRODUCT_CODE !== 'resume') throw fault('product_config');
  if (!/^[a-z][a-z0-9_-]*(,[a-z][a-z0-9_-]*)*$/.test(env.ACCEPTED_PRODUCTS || '')) throw fault('product_config');
  const accepted = env.ACCEPTED_PRODUCTS.split(',');
  if (!accepted.includes('resume')) throw fault('product_config');

  const model = env.CLAUDE_MODEL || DEFAULT_MODEL;
  if (!Object.hasOwn(PRICES, model)) throw fault('model_config');   // no known price, no spending
  const price = PRICES[model];
  const maxInputTokens = uint(env.P06_MAX_INPUT_TOKENS ?? '40000', 1000, 100000);
  const maxPages = uint(env.P06_PDF_MAX_PAGES ?? '10', 1, 100);

  const monthly = uint(env.P06_MONTHLY_BUDGET_MICRO_USD, 1);
  const daily = uint(env.P06_DAILY_BUDGET_MICRO_USD, 1);
  const licenceDaily = uint(env.P06_LICENCE_DAILY_BUDGET_MICRO_USD, 1);
  // The largest allowed request must fit, and one licence must not be able to use the whole day.
  if (daily > monthly || licenceDaily >= daily || maxCost(price, maxInputTokens, MAX_OUTPUT_TOKENS + THINKING_ROOM) > licenceDaily) throw fault('budget_config');
  const startDay = dateOnly(env.P06_LEDGER_START_DAY);

  const quotaMonth = uint(env.FAIR_USE_MONTHLY, 1), quotaDay = uint(env.FAIR_USE_DAILY, 1), cutoff = dateOnly(env.FAIR_USE_FROM);
  const attemptLimit = uint(env.P06_LICENCE_ATTEMPTS_PER_DAY, 1);
  if (attemptLimit < quotaDay) throw fault('capacity_config');

  const modelTimeout = uint(env.P06_MODEL_TIMEOUT_MS, 60000, 240000), hostTimeout = uint(env.P06_HOST_TIMEOUT_MS, 1, 300000);
  if (hostTimeout < modelTimeout + COUNT_TIMEOUT + 3 * STORE_TIMEOUT + MARGIN) throw fault('runtime_config');

  const { url, token } = database(env);
  let u; try { u = new URL(url); } catch { throw fault('storage_config'); }
  if (u.protocol !== 'https:' || !u.hostname.endsWith('.upstash.io') || !token) throw fault('storage_config');
  const apiKey = env.ANTHROPIC_API_KEY;
  if (typeof apiKey !== 'string' || !/^sk-ant-[A-Za-z0-9_-]{16,512}$/.test(apiKey)) throw fault('model_config');
  return { accepted, model, price, maxInputTokens, maxPages, monthly, daily, licenceDaily, startDay, quotaMonth, quotaDay, cutoff, attemptLimit, modelTimeout, url: u.origin, token, apiKey };
}

function input(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw fault('input_invalid');
  const prompt = body.prompt;
  if (typeof prompt !== 'string' || !prompt.trim() || !prompt.isWellFormed()) throw fault('input_invalid');
  if (prompt.length > MAX_PROMPT_CHARS) throw fault('input_too_long');
  const license = typeof body.license === 'string' ? body.license.trim().toUpperCase() : '';
  if (!/^CRY-[A-Z]{3}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(license)) throw fault('license_invalid');
  let maxTokens = body.max_tokens === undefined ? 2000 : body.max_tokens;
  if (typeof maxTokens === 'string' && /^[1-9][0-9]*$/.test(maxTokens)) maxTokens = Number(maxTokens);
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 500 || maxTokens > MAX_OUTPUT_TOKENS) throw fault('input_invalid');
  let file = null;
  if (body.file !== undefined && body.file !== null) {
    const f = body.file;
    if (typeof f !== 'object' || typeof f.data !== 'string' || !['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(f.type)) throw fault('unsupported_file');
    if (f.data.length > MAX_FILE_B64) throw fault('file_too_large');
    const bytes = Buffer.from(f.data, 'base64');
    if (!bytes.length || bytes.toString('base64') !== f.data) throw fault('unsupported_file');
    const head = bytes.subarray(0, 12).toString('latin1');
    // Real PDFs may carry a few bytes before the header; readers accept it within the first 1024.
    const ok = f.type === 'application/pdf' ? bytes.subarray(0, 1024).includes('%PDF-')
      : f.type === 'image/jpeg' ? head.startsWith('\xff\xd8\xff')
      : f.type === 'image/png' ? head.startsWith('\x89PNG\r\n\x1a\n')
      : f.type === 'image/gif' ? /^GIF8[79]a/.test(head)
      : head.startsWith('RIFF') && head.slice(8) === 'WEBP';
    if (!ok) throw fault('unsupported_file');
    file = { type: f.type, data: f.data, bytes };
  }
  return { prompt, license, maxTokens, file };
}

function licence(raw, cfg, now) {
  if (raw === null) return { valid: false, reason: 'invalid' };
  let data; try { data = JSON.parse(raw); } catch { throw fault('license_record_invalid'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw fault('license_record_invalid');
  if (data.revoked) return { valid: false, reason: 'disabled' };
  if (!cfg.accepted.includes(data.product)) return { valid: false, reason: 'wrong_product' };
  // An unknown date must not silently turn a possibly unlimited customer into a limited one.
  if (typeof data.created !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(data.created) || !Number.isFinite(Date.parse(data.created))) throw fault('entitlement_unknown');
  const terms = savedTerms(data);
  if (ended(terms, now)) return { valid: false, reason: 'expired' };
  // Licences sold with their own terms never fall under the older exemption.
  return { valid: true, terms, exempt: !terms && data.created.slice(0, 10) < cfg.cutoff };
}

async function jsonRequest(fetchImpl, url, options, timeout) {
  const c = new AbortController(); let timer;
  const deadline = new Promise((_, reject) => { timer = setTimeout(() => { c.abort(); reject(fault('upstream_timeout')); }, timeout); });
  const request = (async () => {
    let r; try { r = await fetchImpl(url, { ...options, redirect: 'error', signal: c.signal }); } catch { throw fault('upstream_transport'); }
    if (!r || r.ok !== true) throw Object.assign(fault([400, 413].includes(r?.status) ? 'upstream_rejected' : 'upstream_status'), { status: r?.status });
    try { return await r.json(); } catch { throw fault('upstream_json'); }
  })();
  try { return await Promise.race([request, deadline]); } finally { clearTimeout(timer); }
}

function createHandler({ env = process.env, fetchImpl = (...a) => fetch(...a), now = () => new Date(), log = v => console.error(v) } = {}) {
  return async function handler(req, res) {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    const attempt = crypto.randomUUID();
    // Logs carry an attempt number and amounts only: never licence keys, emails or CV text.
    const record = (event, extra = {}) => { try { log(JSON.stringify({ event, attempt, ...extra })); } catch {} };
    const unavailable = () => res.status(503).json({ error: 'temporarily_unavailable' });

    let cfg;
    try { cfg = config(env); } catch (e) { record('config_' + (e.code || 'unexpected')); return unavailable(); }
    if (!cfg) return unavailable();

    let body;
    try { body = input(req.body); } catch (e) {
      if (e.code === 'license_invalid') return res.status(402).json({ error: 'licence_required', reason: 'invalid' });
      return res.status(['input_too_long', 'file_too_large'].includes(e.code) ? 413 : 400).json({ error: e.code || 'input_invalid' });
    }

    const store = async (...command) => {
      const data = await jsonRequest(fetchImpl, cfg.url, { method: 'POST', headers: { Authorization: 'Bearer ' + cfg.token, 'Content-Type': 'application/json' }, body: JSON.stringify(command) }, STORE_TIMEOUT);
      if (!data || data.error || !Object.hasOwn(data, 'result')) throw fault('store_reply');
      return data.result;
    };
    const anthropic = (path, payload, timeout) => jsonRequest(fetchImpl, 'https://api.anthropic.com/v1/messages' + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': cfg.apiKey, 'anthropic-version': '2023-06-01' }, body: JSON.stringify(payload) }, timeout);

    // Keep one attempt inside one UTC day, so its cost always lands on the day that reserved it.
    const start = now(), today = start.toISOString().slice(0, 10), month = today.slice(0, 7);
    const midnight = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate() + 1);
    const resets = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
    if (midnight - start.getTime() <= cfg.modelTimeout + COUNT_TIMEOUT + 3 * STORE_TIMEOUT + MARGIN) return unavailable();

    const keys = ['license:' + body.license, `usage:m:${body.license}:${month}`, `usage:d:${body.license}:${today}`, LEDGER, 'p06:attempt:v2:' + attempt, `p06:licence-day:v2:${body.license}:${today}`];
    const file = body.file;
    const messages = [{ role: 'user', content: file
      ? [{ type: file.type === 'application/pdf' ? 'document' : 'image', source: { type: 'base64', media_type: file.type, data: file.data } }, { type: 'text', text: body.prompt }]
      : body.prompt }];

    let lic, reserve, quota, limit, counterTtl, reserving = false;
    try {
      const raw = await store('GET', keys[0]);
      lic = licence(raw, cfg, start);
      if (!lic.valid) return res.status(402).json({ error: 'licence_required', reason: lic.reason });
      // New licences count every use towards one total that never resets; older ones count by month.
      if (lic.terms) keys[1] = 'usage:t:' + body.license;
      limit = lic.terms ? lic.terms.uses : cfg.quotaMonth;
      counterTtl = String(lic.terms ? TOTAL_COUNTER_TTL : MONTH_COUNTER_TTL);

      if (file && file.type === 'application/pdf') {
        const pages = pdfPages(file.bytes);
        if (pages !== null && pages > cfg.maxPages) return res.status(413).json({ error: 'too_many_pages', limit: cfg.maxPages });
      }
      // Free endpoint: measures the exact request, including PDF pages, before anything is spent.
      let counted;
      try { counted = await anthropic('/count_tokens', { model: cfg.model, messages }, COUNT_TIMEOUT); }
      catch (e) {
        record('count_' + (e.code || 'unexpected'));
        return e.code === 'upstream_rejected' && file ? res.status(400).json({ error: 'unsupported_file' }) : unavailable();
      }
      if (!Number.isSafeInteger(counted?.input_tokens) || counted.input_tokens < 1) throw fault('count_reply');
      if (counted.input_tokens > cfg.maxInputTokens) return res.status(413).json({ error: 'input_too_long' });
      reserve = maxCost(cfg.price, counted.input_tokens, body.maxTokens + THINKING_ROOM);

      reserving = true;
      quota = await store('EVAL', RESERVE_SCRIPT, keys.length, ...keys, raw, lic.exempt ? '1' : '0', String(limit), String(cfg.quotaDay), String(cfg.monthly), String(cfg.daily), String(reserve), today, String(cfg.attemptLimit), String(cfg.licenceDaily), cfg.startDay, counterTtl);
      if (!Array.isArray(quota) || !(quota[0] === 0 || (quota[0] === 1 && quota.length === 4 && quota.every(Number.isSafeInteger)))) throw fault('store_reply');
    } catch (e) {
      record('authorization_' + (e.code || 'unexpected'));
      // The reservation may have been saved although its reply was lost. Nothing was sent to the AI, so undo it.
      if (reserving) await close(null, false, true);
      return unavailable();
    }

    if (quota[0] === 0) {
      const reason = String(quota[1]);
      record('refused_' + reason);
      if (reason === 'licence_capacity') return res.status(503).json({ error: 'licence_capacity' });
      if (reason === 'month_allowance') return res.status(429).json(lic.terms ? { error: 'fair_use', scope: 'total', limit } : { error: 'fair_use', scope: 'month', limit, resets });
      if (reason === 'day_allowance') return res.status(429).json({ error: 'fair_use', scope: 'day', limit: cfg.quotaDay, resets: 'tomorrow' });
      return unavailable();
    }
    record('reserved', { micro_usd: reserve });

    // Unknown cost keeps the full reservation. Reported cost replaces it, whether lower or higher.
    async function close(usage, delivered, unspent = false) {
      let cost = unspent ? 0 : reserve;
      const n = k => usage?.[k] ?? 0;
      const parts = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'].map(n);
      if (usage && usage.input_tokens > 0 && parts.every(v => Number.isSafeInteger(v) && v >= 0)) {
        cost = (parts[0] + 2 * parts[2] + parts[3]) * cfg.price.input + parts[1] * cfg.price.output;   // cache rates rounded up; caching is not used
        if (cost > reserve) record('cost_above_reservation', { micro_usd: cost, reserved: reserve });
      }
      try {
        const r = await store('EVAL', CLOSE_SCRIPT, keys.length, ...keys, String(reserve), String(cost), today, delivered || lic.exempt ? '0' : '1', counterTtl);
        record(Array.isArray(r) && r[0] === 1 ? 'closed' : 'close_unconfirmed', { micro_usd: cost, delivered });
      } catch (e) { record('close_unconfirmed', { micro_usd: cost, delivered }); }
    }

    let data;
    try { data = await anthropic('', { model: cfg.model, max_tokens: body.maxTokens + THINKING_ROOM, output_config: { effort: EFFORT }, messages }, cfg.modelTimeout); }
    catch (e) { record('generation_' + (e.code || 'unexpected')); await close(null, false, REFUSED.includes(e.status)); return res.status(502).json({ error: 'Failed to generate response' }); }

    const blocks = Array.isArray(data?.content) ? data.content.filter(x => x && x.type === 'text' && typeof x.text === 'string' && x.text.trim()) : [];
    const usable = blocks.length > 0 && ['end_turn', 'max_tokens'].includes(data.stop_reason);
    await close(data?.usage, usable);
    if (!usable) return res.status(502).json({ error: 'Failed to generate response' });
    const output = { content: blocks.map(x => ({ type: 'text', text: x.text })), stop_reason: data.stop_reason };
    if (!lic.exempt) output.crypode_usage = { used: quota[1], limit, ...(lic.terms ? { expires: lic.terms.expires.slice(0, 10) } : { resets }) };
    return res.status(200).json(output);
  };
}

function generationOpen(env = process.env) { try { return config(env) !== null; } catch { return false; } }
// New sales need their own switch AND working generation, so nobody can buy a paused tool.
function salesOpen(env = process.env) { return env.P06_SALES_ENABLED === 'true' && generationOpen(env); }
// Settings alone are not enough: the budget record must be healthy, today must have room for the largest
// request, and the month must have room for one more customer's day. Throws if the record cannot be read.
async function salesReady({ env = process.env, fetchImpl = (...a) => fetch(...a), now = () => new Date() } = {}) {
  if (!salesOpen(env)) return false;
  const cfg = config(env), today = now().toISOString().slice(0, 10);
  const data = await jsonRequest(fetchImpl, cfg.url, { method: 'POST', headers: { Authorization: 'Bearer ' + cfg.token, 'Content-Type': 'application/json' }, body: JSON.stringify(['GET', LEDGER]) }, STORE_TIMEOUT);
  if (!data || data.error || !Object.hasOwn(data, 'result')) throw fault('store_reply');
  if (data.result === null) return today === cfg.startDay;
  const m = /^(\d{4}-\d{2}-\d{2}):(\d+):(\d+)$/.exec(data.result);
  if (!m || m[1] > today || Number(m[3]) > Number(m[2])) return false;
  const month = m[1].slice(0, 7) === today.slice(0, 7) ? Number(m[2]) : 0, day = m[1] === today ? Number(m[3]) : 0;
  return month + cfg.licenceDaily <= cfg.monthly && day + maxCost(cfg.price, cfg.maxInputTokens, MAX_OUTPUT_TOKENS + THINKING_ROOM) <= cfg.daily;
}

module.exports = { createHandler, config, input, licence, maxCost, generationOpen, salesOpen, salesReady, RESERVE_SCRIPT, CLOSE_SCRIPT, PRICES, LEDGER };
