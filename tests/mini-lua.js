'use strict';
// Runs the exact Lua script text against a fake Redis, for machines without Lua or Redis.
// Supports only the Lua features these scripts use, and fails loudly on anything else.
function lex(src) {
  const out = [], re = /\s+|--[^\n]*|([A-Za-z_]\w*)|(\d+)|'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|(\.\.|==|~=|<=|>=|[-+*/#<>=(){}\[\],;.])/y;
  while (re.lastIndex < src.length) {
    const at = re.lastIndex, m = re.exec(src);
    if (!m) throw Error('lex error: ' + src.slice(at, at + 40));
    if (m[1]) out.push({ t: 'n', v: m[1] }); else if (m[2]) out.push({ t: 'd', v: m[2] });
    else if (m[3] !== undefined || m[4] !== undefined) out.push({ t: 's', v: m[3] ?? m[4] }); else if (m[5]) out.push({ t: 'o', v: m[5] });
  }
  return out;
}
const PREC = { or: 1, and: 2, '<': 3, '>': 3, '<=': 3, '>=': 3, '~=': 3, '==': 3, '..': 4, '+': 5, '-': 5, '*': 6, '/': 6 };
function compile(src) {
  const k = lex(src); let i = 0;
  const is = v => k[i] && k[i].t !== 's' && k[i].v === v, eat = v => is(v) && ++i, need = v => { if (!eat(v)) throw Error('expected ' + v + ' near ' + JSON.stringify(k.slice(i, i + 5))); };
  const name = () => { const x = k[i++]; if (x?.t !== 'n') throw Error('name expected'); return '$' + x.v; };
  const list = () => { const a = [expr(0, true)]; while (eat(',')) a.push(expr(0, true)); return a; };
  const multi = a => '[' + a.map((e, n) => e.multi ? (n === a.length - 1 ? '...' + e.js : e.js + '[0]') : e.js).join(',') + ']';
  const one = e => e.multi ? e.js + '[0]' : e.js;
  function primary() {
    const x = k[i++]; let e;
    if (x.t === 'd') return { js: x.v };
    if (x.t === 's') return { js: JSON.stringify(x.v) };
    if (x.v === '(') { e = { js: '(' + one(expr(0)) + ')' }; need(')'); }
    else if (x.v === '{') { const a = is('}') ? [] : list(); need('}'); return { js: 'R.table(' + multi(a) + ')' }; }
    else if (x.v === '#') return { js: 'R.len(' + one(expr(7)) + ')' };
    else if (x.v === 'not') return { js: '!R.t(' + one(expr(7)) + ')' };
    else if (x.v === '-') return { js: '(-' + one(expr(7)) + ')' };
    else if (['nil', 'true', 'false'].includes(x.v)) return { js: x.v === 'nil' ? 'undefined' : x.v };
    else if (x.t === 'n') e = { js: '$' + x.v }; else throw Error('unexpected ' + x.v);
    for (;;) {
      if (eat('.')) e = { js: `R.get(${one(e)},${JSON.stringify(k[i++].v)})` };
      else if (eat('[')) { const n = one(expr(0)); need(']'); e = { js: `R.get(${one(e)},${n})` }; }
      else if (eat('(')) { const a = is(')') ? [] : list(); need(')'); e = { js: `R.call(${one(e)},${multi(a)})`, multi: true }; }
      else return e;
    }
  }
  function expr(min) {
    let l = primary();
    while (k[i] && k[i].t !== 's' && PREC[k[i].v] > min) {
      const op = k[i++].v, r = one(expr(PREC[op])), a = one(l);
      l = { js: op === 'and' ? `R.and(${a},()=>${r})` : op === 'or' ? `R.or(${a},()=>${r})` : op === '==' ? `(${a}===${r})` : op === '~=' ? `(${a}!==${r})` : `R.op(${JSON.stringify(op)},${a},${r})` };
    }
    return l;
  }
  function block(...ends) {
    let js = '';
    while (k[i] && !ends.some(is)) {
      if (eat(';')) continue;
      if (eat('return')) { js += 'return ' + (ends.some(is) || !k[i] ? '[]' : multi(list())) + ';'; eat(';'); continue; }
      if (eat('local')) {
        if (eat('function')) { js += fn(); continue; }
        const v = [name()]; while (eat(',')) v.push(name());
        js += `let [${v.join(',')}]=${eat('=') ? multi(list()) : '[]'};`; continue;
      }
      if (eat('if')) {
        js += `if(R.t(${one(expr(0))})){`; need('then'); js += block('elseif', 'else', 'end') + '}';
        for (;;) {
          if (eat('elseif')) { js += `else if(R.t(${one(expr(0))})){`; need('then'); js += block('elseif', 'else', 'end') + '}'; }
          else if (eat('else')) js += 'else{' + block('end') + '}'; else { need('end'); break; }
        }
        continue;
      }
      if (eat('for')) { const a = name(); need(','); const b = name(); need('in'); need('ipairs'); need('('); const e = one(expr(0)); need(')'); need('do'); js += `for(const [${a},${b}] of R.ipairs(${e})){` + block('end') + '}'; need('end'); continue; }
      const e = primary();
      if (eat('=')) { const v = one(expr(0)); const m = /^R\.get\((.*)\)$/s.exec(e.js); js += m ? `R.set(${m[1]},${v});` : `${e.js}=${v};`; } else if (e.multi) js += e.js + ';'; else throw Error('statement expected');
    }
    return js;
  }
  function fn() { const n = name(); need('('); const a = []; while (!eat(')')) { a.push(name()); eat(','); } const b = block('end'); need('end'); return `const ${n}=(${a.join(',')})=>{${b} return [];};`; }
  const js = block(); if (i !== k.length) throw Error('trailing tokens');
  return new Function('R', '$KEYS', '$ARGV', '$redis', '$string', '$math', '$tonumber', '$tostring', '$type', '"use strict";' + js);
}
const pattern = p => new RegExp(p.replace(/%d/g, '\\d').replace(/%([^\w])/g, '\\$1'));
const R = {
  t: v => v !== undefined && v !== null && v !== false,
  and: (a, b) => R.t(a) ? b() : a, or: (a, b) => R.t(a) ? a : b(),
  table: a => new Map(a.map((v, i) => [i + 1, v])), get: (o, k) => o.get(k), set: (o, k, v) => o.set(k, v),
  len: v => typeof v === 'string' ? v.length : v.size, ipairs: m => [...m],
  call: (f, a) => { if (typeof f !== 'function') throw Error('call of a non-function'); return f(...a); },
  op(o, a, b) {
    if (o === '..') { if ([a, b].some(v => !['string', 'number'].includes(typeof v))) throw Error('bad concat'); return '' + a + b; }
    if ('+-*/'.includes(o)) { if (typeof a !== 'number' || typeof b !== 'number') throw Error('arithmetic on ' + typeof a + '/' + typeof b); return o === '+' ? a + b : o === '-' ? a - b : o === '*' ? a * b : a / b; }
    if (typeof a !== typeof b || !['string', 'number'].includes(typeof a)) throw Error('compare ' + typeof a + '/' + typeof b);
    return o === '<' ? a < b : o === '>' ? a > b : o === '<=' ? a <= b : a >= b;
  }
};
// fail: a key whose write throws, to imitate a crash part-way through.
function run(script, keys, args, db, fail) {
  const writes = [], expiries = [];
  const call = (op, k, v, ex, ttl) => {
    if (op === 'GET') return [db.has(k) ? db.get(k) : false];
    if (op !== 'SET' || typeof v !== 'string') throw Error('unexpected command');
    if (fail && k === fail) throw Error('synthetic write failure');
    db.set(k, v); writes.push(k); expiries.push([k, ex === 'EX' ? Number(ttl) : null]); return ['OK'];
  };
  const lib = o => new Map(Object.entries(o)); let result, error = false;
  try {
    const out = compile(script)(R, R.table(keys), R.table(args.map(String)), lib({ call }),
      lib({ match: (s, p) => { const m = pattern(p).exec(s); return !m ? [undefined] : m.length > 1 ? m.slice(1) : [m[0]]; }, sub: (s, a, b) => [s.slice(a - 1, b)] }),
      lib({ floor: n => [Math.floor(n)] }), v => [v === undefined || v === '' || !Number.isFinite(Number(v)) ? undefined : Number(v)],
      v => [String(v)], v => [v === undefined ? 'nil' : v instanceof Map ? 'table' : typeof v]);
    result = out[0] instanceof Map ? [...out[0].values()] : out[0];
  } catch (e) { if (e.message !== 'synthetic write failure') throw e; error = true; }
  return { result, error, writes, expiries };
}
module.exports = { run };
