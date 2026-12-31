// The real page script in a fake browser: click again while an answer is still being written. No network, no cost.
// node tests/double-click.js [page.html]
const fs = require('fs'), vm = require('vm'), path = require('path');
const html = fs.readFileSync(process.argv[2] || path.join(__dirname, '../index.html'), 'utf8');
const on = [], store = {}, els = {}; let sent = 0, waiting = [];
const mk = () => new Proxy({ value: '', innerHTML: '', style: {}, dataset: {}, disabled: true, classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, addEventListener() {} }, { get: (o, k) => k in o ? o[k] : k === 'querySelectorAll' ? () => [] : typeof k === 'string' ? () => mk() : undefined, set: (o, k, v) => (o[k] = v, true) });
const btn = mk(), id = i => els[i] ||= mk();
const ctx = { console: { log() {}, error() {}, warn() {} }, setTimeout, clearTimeout, URL, Blob, navigator: {}, location: { hostname: 'x', search: '', href: 'http://x/' }, history: { replaceState() {} }, confirm: () => true, scrollTo() {}, addEventListener() {},
  localStorage: { getItem: k => store[k] ?? null, setItem: (k, v) => store[k] = v, removeItem: k => delete store[k] },
  document: { getElementById: id, querySelector: () => mk(), querySelectorAll: q => q.includes('data-ai-button') ? [btn] : [], addEventListener: (k, f) => on.push(f), createElement: () => mk(), body: mk(), head: mk(), documentElement: mk() },
  fetch: async (u, o) => {
    const reply = d => ({ status: 200, ok: true, json: async () => d });
    if (!u.includes('generate')) return reply(o && o.method === 'POST' ? { valid: true, email: 'd***' } : { paypalClientId: 'x', price: '15.00', currency: 'USD', env: 'live', uses: 30, months: 12, generation: true, sales: true });
    sent++; await new Promise(r => waiting.push(r)); if (ctx.down) throw Error('network');
    return reply({ content: [{ type: 'text', text: ctx.answer }], stop_reason: 'end_turn' });
  } };
ctx.window = ctx; vm.createContext(ctx);
vm.runInContext([...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).join('\n;\n') + ';globalThis.T={L:CrypodeLicense,J:JobAgent,O:OfferReview,resume:generateResume,cover:generateCoverLetter};', ctx);
const tick = () => new Promise(r => setTimeout(r, 15)), ok = (n, c) => { console.log((c ? 'pass ' : 'FAIL ') + n); if (!c) process.exitCode = 1; };
const answerAll = async p => { let done = false; p.then(() => done = true); while (!done) { waiting.splice(0).forEach(f => f()); await tick(); } };
const twice = async (name, first, second, expected = 1) => {
  const n = sent, a = first(), b = second(); await tick(); const off = btn.disabled; await answerAll(Promise.all([a, b]));
  ok(`${name}: ${expected} request${expected > 1 ? 's' : ''} sent (got ${sent - n})`, sent - n === expected); ok(`${name}: button off while working, back after`, off === true && btn.disabled === false);
};
(async () => {
  for (const f of on) try { await f(); } catch {}
  await tick(); id('licenseInput').value = 'CRY-RES-AAAA-AAAA-AAAA'; try { await ctx.T.L.submit(); } catch {} await tick();
  ok('unlocked and ready', !!ctx.T.L.key && btn.disabled === false);
  const long = 'Example text about a fictional engineer in Muscat with ten years of work. '.repeat(5), { J, O, resume, cover } = ctx.T;
  id('cvText').value = long; id('jobAd').value = long; id('jobCountry').value = 'Oman'; id('docLang').value = 'English'; id('offerText').value = long; id('offerCountry').value = 'Oman'; id('offerLang').value = 'English';
  ['fullName', 'email', 'phone', 'summary', 'experience', 'education', 'targetRole', 'coverName', 'coverEmail', 'companyName', 'jobDescription', 'coverBackground'].forEach(i => id(i).value = 'x');
  const match = '{"match_score":70,"verdict":"v","summary":"s"}';
  ctx.answer = match; ctx.down = true; await twice('analysis that fails', () => J.analyse(), () => J.analyse());
  ctx.down = false; await twice('analysis', () => J.analyse(), () => J.analyse());
  const S = J._state();
  ok('analysis is kept', S.analysis && S.analysis.match_score === 70);
  ctx.answer = 'A document'; await twice('CV', () => J.generate('cv'), () => J.generate('cv'));
  ok('CV is kept', J._state().docs.cv === 'A document');
  await twice('create the rest', () => J.generateAll(), () => J.generateAll(), 2);
  ok('all three documents are kept', ['cv', 'cover', 'interview'].every(k => J._state().docs[k]));
  await twice('rewrite, then another document', () => J.generate('cover'), () => J.generate('interview'));
  await twice('simple resume', resume, resume); await twice('simple cover letter', cover, cover);
  ctx.answer = '{"employer":"E","package":[]}'; await twice('offer review, then analysis', () => O.review(), () => J.analyse());
  ctx.down = true; await twice('CV that fails', () => J.generate('cv'), () => J.generate('cv')); ctx.down = false;
  ctx.answer = 'Again'; await twice('works again after a failure', () => J.generate('cv'), () => J.generate('cv'));
})();
