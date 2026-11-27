// Fast drop-in for makefun-diff 1.0.0: run(input) returns exactly makefun-diff's patch of
// { old, new }, as one JSON string, for every input. Same rule as vendor/makefun-diff/index.js
// (its header states it): lines cut after every "\n" only; longest common prefix, then suffix;
// Myers greedy search between them, furthest into the old text per diagonal, deletion winning a
// tie, no move past either end, no edge-diagonal pruning, snakes to the end, first path to both
// ends wins; patch header + hunks with 3 lines of context, runs at most 6 kept lines apart
// merged, deletions before insertions, a line with no trailing newline written with one plus "%".
//
// Speed comes from removing the reference's per-step allocation: lines are hashed once to integer
// ids (one shared Map, one indexOf('\n') pass per text), the search runs on flat Int32Array
// V-snapshots (one per depth d), and the path is rebuilt by backtracking those snapshots with
// the reference's exact decision rule, so the edit script — including its deletion-preferred
// tie-break — is reproduced exactly. No objects are allocated inside the search loop.

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

const KEEP = 0;
const DEL = 1;
const INS = 2;

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? `${op}${line}` : `${op}${line}\n%\n`;
}

/**
 * A text's lines, each with its "\n" (the last one without, when the text does not end in one),
 * interned to integer ids through the shared map so equal lines in both texts share one id.
 * ids and lines grow in parallel; the empty text yields no lines.
 */
function tokenize(text, map, ids, lines) {
  const len = text.length;
  let start = 0;
  while (start < len) {
    const idx = text.indexOf('\n', start);
    const end = idx === -1 ? len : idx + 1;
    const line = text.slice(start, end);
    let id = map.get(line);
    if (id === undefined) {
      id = map.size;
      map.set(line, id);
    }
    ids.push(id);
    lines.push(line);
    start = end;
  }
}

/**
 * The runs of the edit script of the middle slices a into b: [{ kind, count }], in order.
 * a and b are Int32Array views of line ids. V snapshots: snapshot d is flat[d*d + (k + d)],
 * the old position (last old line consumed, -1 for none) after d edits and the snake on
 * diagonal k, -2 where the diagonal is unreachable at that depth.
 */
function editRuns(a, b) {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];

  let cap = 128;
  let flat = new Int32Array((cap + 1) * (cap + 1));
  flat.fill(-2);

  // d = 0, diagonal 0: the snake from (-1, -1).
  let x = -1;
  while (x + 1 < n && x + 1 < m && a[x + 1] === b[x + 1]) x++;
  flat[0] = x;
  if (x + 1 >= n && x + 1 >= m) return x >= 0 ? [{ kind: KEEP, count: x + 1 }] : [];

  let foundD = -1;
  let foundK = 0;
  for (let d = 1; d <= n + m; d++) {
    if (d > cap) {
      const next = cap * 2;
      const grown = new Int32Array((next + 1) * (next + 1));
      grown.fill(-2);
      grown.set(flat.subarray(0, (cap + 1) * (cap + 1)));
      flat = grown;
      cap = next;
    }
    const base = d * d;
    const prev = (d - 1) * (d - 1);
    for (let k = -d; k <= d; k += 2) {
      const vd = k > -d ? flat[prev + k + d - 2] : -2;
      const vu = k < d ? flat[prev + k + d] : -2;
      const canDel = vd !== -2 && vd + 1 < n;
      const canIns = vu !== -2 && vu - k < m;
      if (!canDel && !canIns) continue; // stays -2
      // The reference's tie-break: further into the old text, and the deletion on a tie.
      const byDel = canDel ? vd + 1 : -2;
      const byIns = canIns ? vu : -2;
      const px = byDel >= byIns ? vd + 1 : vu;
      let xx = px;
      let yy = px - k;
      while (xx + 1 < n && yy + 1 < m && a[xx + 1] === b[yy + 1]) {
        xx++;
        yy++;
      }
      flat[base + k + d] = xx;
      if (xx + 1 >= n && yy + 1 >= m) {
        foundD = d;
        foundK = k;
        break;
      }
    }
    if (foundD !== -1) break;
  }
  if (foundD === -1) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Backtrack the recorded path, newest step first, with the same decision rule.
  const rev = [];
  let d = foundD;
  let k = foundK;
  let cur = n - 1; // V_d[k], the old position after the snake at this depth
  while (d > 0) {
    const prev = (d - 1) * (d - 1);
    const vd = k > -d ? flat[prev + k + d - 2] : -2;
    const vu = k < d ? flat[prev + k + d] : -2;
    const canDel = vd !== -2 && vd + 1 < n;
    const canIns = vu !== -2 && vu - k < m;
    const byDel = canDel ? vd + 1 : -2;
    const byIns = canIns ? vu : -2;
    let preX;
    let kind;
    let prevK;
    if (byDel >= byIns) {
      preX = vd + 1;
      kind = DEL;
      prevK = k - 1;
    } else {
      preX = vu;
      kind = INS;
      prevK = k + 1;
    }
    if (cur > preX) rev.push({ kind: KEEP, count: cur - preX });
    rev.push({ kind, count: 1 });
    cur = kind === DEL ? vd : vu;
    k = prevK;
    d--;
  }
  if (cur >= 0) rev.push({ kind: KEEP, count: cur + 1 });
  rev.reverse();
  // The reference merges consecutive edits of one kind into a single component.
  const runs = [];
  for (const r of rev) {
    const last = runs.at(-1);
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  return runs;
}

/** make.fun's own patch of input.old into input.new (the header). */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const map = new Map();
  const aIds = [];
  const aLines = [];
  const bIds = [];
  const bLines = [];
  tokenize(input.old, map, aIds, aLines);
  tokenize(input.new, map, bIds, bLines);
  const a = Int32Array.from(aIds);
  const b = Int32Array.from(bIds);
  const n = a.length;
  const m = b.length;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...editRuns(a.subarray(prefix, n - suffix), b.subarray(prefix, m - suffix)));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes.at(-1);
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DEL) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks.at(-1);
    const prev = h?.at(-1);
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h.at(-1);
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', aLines[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', aLines[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', bLines[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', aLines[at]));
  }
  return out.join('');
}
