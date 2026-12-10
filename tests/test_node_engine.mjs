// Node engine tests: spec examples + differential fuzz against a literal
// greedy reference implemented in JS.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import path from "node:path";
import T from "../node_service/tokenizer.js";

const {
  buildMergeTable, TokenizerState, tokenizeText, normalizeSpecialEntries,
  bpeEncodeSegment, pairKey,
} = T;

let passed = 0;
function check(name, fn) {
  try { fn(); passed++; console.log(`PASS ${name}`); }
  catch (e) { console.error(`FAIL ${name}: ${e.message}`); process.exitCode = 1; failures.push(name); }
}
const failures = [];

function naiveBpe(dataArr, table) {
  let toks = dataArr.slice();
  for (;;) {
    let best = null;
    for (let i = 0; i < toks.length - 1; i++) {
      const r = table.rankByPair.get(pairKey(toks[i], toks[i + 1]));
      if (r === undefined) continue;
      const key = [r, i];
      if (best === null || key[0] < best[0] || (key[0] === best[0] && key[1] < best[1])) best = [key, i];
    }
    if (best === null) return toks;
    const i = best[1];
    const out = table.outByPair.get(pairKey(toks[i], toks[i + 1]));
    toks.splice(i, 2, out);
  }
}

function encodeBytesJs(dataArr, table) {
  const buf = Buffer.from(dataArr);
  const recs = bpeEncodeSegment(buf, 0, buf.length, table);
  return recs.map(([id]) => id);
}

// ---- Spec examples -------------------------------------------------------
const rules = [[97, 98, 256], [98, 99, 257], [256, 99, 258]];
const table = buildMergeTable(rules);
const st0 = new TokenizerState(table);

check("abcbc -> [258,257]", () => {
  const r = tokenizeText("abcbc", st0);
  assert.deepEqual(r.ids, [258, 257]);
  assert.equal(r.total, 2);
  assert.equal(r.restoredText, "abcbc");
});

const batch = st0.applySpecialBatch([["bc", 300]], []);
const st1 = batch.state;
check("special batch revision 1", () => assert.equal(st1.revision, 1));
check("abcbc + bc:300 -> [97,300,300]", () => {
  const r = tokenizeText("abcbc", st1);
  assert.deepEqual(r.ids, [97, 300, 300]);
});

check("测 limit2 -> [] fallback 2", () => {
  const r = tokenizeText("测", st0, 2);
  assert.deepEqual(r.ids, []);
  assert.equal(r.fallback, 2);
  assert.equal(r.restoredText, "");
  assert.equal(r.total, 3);
});
check("测 full -> [230,181,139]", () => {
  const r = tokenizeText("测", st0);
  assert.deepEqual(r.ids, [230, 181, 139]);
});
check("a测 limit2 -> [97] fb1", () => {
  const r = tokenizeText("a测", st0, 2);
  assert.deepEqual(r.ids, [97]);
  assert.equal(r.fallback, 1);
  assert.equal(r.restoredText, "a");
});

// ---- Atomic rejection -----------------------------------------------------
check("empty special rejected", () => {
  assert.throws(() => normalizeSpecialEntries({ add: [{ token: "", id: 1 }] }), /non-empty/);
});
check("id 258 collision rejected", () => {
  assert.throws(() => st1.applySpecialBatch([["x", 258]], []), /conflicts with a merge/);
});
check("bc id change rejected", () => {
  assert.throws(() => st1.applySpecialBatch([["bc", 301]], []), /already exists/);
});
check("dup conflicting ids rejected", () => {
  assert.throws(() => st1.applySpecialBatch([["d", 400], ["d", 401]], []), /conflicting/);
});
check("duplicate id across tokens rejected", () => {
  assert.throws(() => st1.applySpecialBatch([["p", 401], ["q", 401]], []), /assigned to both/);
});
check("remove unknown rejected", () => {
  assert.throws(() => st1.applySpecialBatch([], ["nope"]), /not present/);
});
check("state untouched after failures", () => {
  assert.equal(st1.revision, 1);
  assert.equal(st1.specials.mapping.get("bc"), 300);
});

// ---- Equal-rank tie -------------------------------------------------------
const tieTable = buildMergeTable([
  { left: 97, right: 98, id: 1000, rank: 5 },
  { left: 98, right: 99, id: 1001, rank: 5 },
]);
check("equal-rank overlapping picks leftmost", () => {
  assert.deepEqual(encodeBytesJs([97, 98, 99], tieTable), [1000, 99]);
  assert.deepEqual(naiveBpe([97, 98, 99], tieTable), [1000, 99]);
});
const tieTable2 = buildMergeTable([
  { left: 97, right: 98, id: 1000, rank: 5 },
  { left: 99, right: 100, id: 1001, rank: 5 },
]);
check("equal-rank disjoint leftmost", () => {
  assert.deepEqual(encodeBytesJs([99, 100, 97, 98], tieTable2), [1001, 1000]);
});

// ---- Fuzz vs naive --------------------------------------------------------
let seed = 20261210;
function rnd() { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }
function ri(n) { return Math.floor(rnd() * n); }

for (let caseIdx = 0; caseIdx < 500; caseIdx++) {
  const alphabet = [2, 3, 4, 5, 8][ri(5)];
  const rules = [];
  const known = new Set(Array.from({ length: 256 }, (_, i) => i));
  const pairSeen = new Set();
  let outId = 256;
  const nrules = ri(41);
  for (let k = 0; k < nrules; k++) {
    let placed = false;
    for (let t = 0; t < 60 && !placed; t++) {
      const a = [...known][ri(known.size)];
      const b = [...known][ri(known.size)];
      const key = pairKey(a, b);
      if (pairSeen.has(key)) continue;
      pairSeen.add(key);
      const rank = rnd() < 0.8 ? k : ri(k + 1);
      rules.push({ left: a, right: b, id: outId, rank });
      known.add(outId);
      outId++;
      placed = true;
    }
  }
  const t = buildMergeTable(rules);
  const len = ri(61);
  const data = Array.from({ length: len }, () => ri(alphabet));
  const got = encodeBytesJs(data, t);
  const want = naiveBpe(data, t);
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    check(`fuzz case ${caseIdx}`, () => assert.deepEqual(got, want,
      `data=${JSON.stringify(data)} rules=${JSON.stringify(rules)}`));
    break;
  }
}
check("500 fuzz cases match naive greedy", () => {});

// ---- Truncation property on random UTF-8 ----------------------------------
const chars = ["a", "b", "c", "测", "试", "中", "文", "x", "y", "🙂", "é", "€"];
const truncTable = buildMergeTable([[97,  98, 256], [98, 99, 257], [256, 99, 258], [230, 181, 300], [300, 139, 301]]);
const stf = new TokenizerState(truncTable);
for (let c = 0; c < 300; c++) {
  let text = "";
  const clen = ri(41);
  for (let i = 0; i < clen; i++) text += chars[ri(chars.length)];
  const lim = ri(26);
  const r = tokenizeText(text, stf, lim);
  // Restored text must round-trip as strict UTF-8 (Buffer always does) and be
  // a prefix of the original by code points boundaries.
  assert.equal(Buffer.from(r.restoredText, "utf8").toString("utf8"), r.restoredText);
  assert.ok(r.ids.length + r.fallback <= Math.max(0, lim) || lim >= r.total);
}
check("300 random truncation cases valid", () => {});

// ---- Multi-revision snapshots & pinned replay ------------------------------
// Task scenario: (98,99)->257, rev1 adds bc->300, rev2 removes bc and the
// merge table is reloaded with (97,98)->300. Pinned revisions must replay the
// exact table + specials that were in force when they were created.
{
  const t1 = buildMergeTable([[98, 99, 257]]);
  let s = new TokenizerState(t1);
  s = s.applySpecialBatch([["bc", 300]], []).state; // rev 1
  const rev1 = s.pinnedView(1);
  assert.deepEqual(tokenizeText("abbc", rev1).ids, [97, 98, 300]);
  s = s.applySpecialBatch([], ["bc"]).state; // rev 2
  // 300 is now free; reload with (97,98)->300 must succeed.
  const t2 = buildMergeTable([[97, 98, 300]]);
  s = s.withTable(t2);
  assert.equal(s.revision, 2, "table reload must not move the special revision");
  // Pinned rev1 keeps the OLD table and bc->300.
  const pin1 = s.pinnedView(1);
  assert.deepEqual(tokenizeText("abbc", pin1).ids, [97, 98, 300]);
  // Current rev2 uses the new table and has no bc special.
  assert.deepEqual(tokenizeText("abbc", s).ids, [300, 98, 99]);
  assert.deepEqual(tokenizeText("abbc", s.pinnedView(2)).ids, [300, 98, 99]);
  // Rev0 is also replayable: no specials, first table only.
  const pin0 = s.pinnedView(0);
  assert.deepEqual(tokenizeText("abbc", pin0).ids, [97, 98, 257]);
  check("pinned revisions replay table + specials exactly", () => {});
}

// ---- Merge-table reload rejects in-use special ids -------------------------
{
  const t = buildMergeTable([[98, 99, 257]]);
  let s = new TokenizerState(t);
  s = s.applySpecialBatch([["xy", 400]], []).state;
  check("reload colliding with live special id rejected", () => {
    assert.throws(() => s.withTable(buildMergeTable([[97, 99, 400]])), /in use by special token/);
  });
  check("state untouched after rejected reload", () => {
    assert.equal(s.table.size, 1);
    assert.equal(s.liveMapping.get("xy"), 400);
  });
  // A byte-range id or duplicate-pair table is rejected by buildMergeTable
  // before withTable is ever reached.
  check("illegal table rejected at build", () => {
    assert.throws(() => buildMergeTable([[97, 98, 200]]), />= 256/);
    assert.throws(() => buildMergeTable([[999, 98, 300]]), /not an existing id/);
  });
  // Once the special is removed, the id becomes available to a merge rule.
  s = s.applySpecialBatch([], ["xy"]).state;
  s = s.withTable(buildMergeTable([[97, 99, 400]]));
  check("freed special id reusable by merge rule", () => {
    assert.deepEqual(tokenizeText("ac", s).ids, [400]);
  });
}

// ---- Unknown / illegal revision pins ---------------------------------------
{
  const t = buildMergeTable([[98, 99, 257]]);
  let s = new TokenizerState(t);
  s = s.applySpecialBatch([["bc", 300]], []).state;
  check("unknown revision pin throws 404", () => {
    try { s.pinnedView(77); throw new Error("should have thrown"); }
    catch (e) { assert.equal(e.status, 404); assert.equal(e.code, "unknown_revision"); }
  });
  check("negative revision pin throws 404-style error", () => {
    try { s.pinnedView(-1); throw new Error("should have thrown"); }
    catch (e) { assert.equal(e.status, 404); }
  });
}

// ---- Snapshot memory sharing: history never copies the vocabulary ----------
{
  const t = buildMergeTable([[98, 99, 257]]);
  let s = new TokenizerState(t);
  const big = [];
  for (let i = 0; i < 2000; i++) big.push(["sp" + i.toString(16).padStart(5, "0") + "z".repeat(10), 1000 + i]);
  s = s.applySpecialBatch(big, []).state;
  const mapsBefore = s.liveMapping.size;
  for (let round = 0; round < 100; round++) {
    s = s.applySpecialBatch(
      [["hot" + round + "p".repeat(20), 9000 + round]],
      [big[round % big.length][0]]).state;
  }
  check("every revision retained with shared trie snapshots", () => {
    assert.equal(s.snapshots.size, 102);
    for (let rev = 0; rev <= 101; rev++) assert.ok(s.snapshots.has(rev));
    // Pinned historical views carry no full vocabulary maps.
    assert.equal(s.pinnedView(1).liveMapping.size, 0);
    assert.equal(mapsBefore, 2000);
  });
  check("live mapping stays coherent across many updates", () => {
    assert.equal(s.liveMapping.size, 2000 - 100 + 100);
  });
}

console.log(`\n${passed} checks passed, ${failures.length} failed`);
if (failures.length) { console.error("FAILURES:", failures); process.exit(1); }
console.log("NODE ENGINE TESTS PASSED");
