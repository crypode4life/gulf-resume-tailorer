// Best-effort PDF page count using only Node built-ins. Returns null when it cannot tell.
// This gives a clear early refusal; the input-token limit is what actually bounds cost.
const zlib = require('node:zlib');
const MAX_INFLATED = 8 * 1024 * 1024;   // total, so a compressed "bomb" cannot exhaust memory

// Page trees record their size as /Type /Pages ... /Count N. The root holds the largest count.
function largestCount(text) {
  let best = 0;
  for (const m of text.matchAll(/\/Type\s*\/Pages(?![A-Za-z])/g)) {
    // Expand to the dictionary << ... >> that encloses this match (bounded search).
    let depth = 0, start = -1, end = -1;
    for (let i = m.index; i > 0 && m.index - i < 200000; i--) {
      if (text[i] === '>' && text[i - 1] === '>') { depth++; i--; }
      else if (text[i] === '<' && text[i - 1] === '<') { if (depth === 0) { start = i - 1; break; } depth--; i--; }
    }
    depth = 0;
    for (let i = m.index; i < text.length - 1 && i - m.index < 200000; i++) {
      if (text[i] === '<' && text[i + 1] === '<') { depth++; i++; }
      else if (text[i] === '>' && text[i + 1] === '>') { if (depth === 0) { end = i; break; } depth--; i++; }
    }
    if (start < 0 || end < 0) continue;
    const c = /\/Count\s+(\d{1,7})(?!\s+\d+\s+R)/.exec(text.slice(start, end));
    if (c) best = Math.max(best, Number(c[1]));
  }
  return best;
}

function pdfPages(buffer) {
  try {
    const raw = buffer.toString('latin1');
    let best = largestCount(raw), budget = MAX_INFLATED;
    // Newer PDFs keep the page tree inside compressed object streams.
    for (const m of raw.matchAll(/\/Type\s*\/ObjStm/g)) {
      const s = raw.indexOf('stream', m.index);
      if (s < 0 || s - m.index > 2000 || budget <= 0) continue;
      const from = raw[s + 6] === '\r' ? s + 8 : s + 7;
      const to = raw.indexOf('endstream', from);
      if (to < 0) continue;
      try {
        const out = zlib.inflateSync(buffer.subarray(from, to), { maxOutputLength: budget, finishFlush: zlib.constants.Z_SYNC_FLUSH });
        budget -= out.length;
        best = Math.max(best, largestCount(out.toString('latin1')));
      } catch (e) {}
    }
    return best || null;
  } catch (e) { return null; }
}
module.exports = { pdfPages };
