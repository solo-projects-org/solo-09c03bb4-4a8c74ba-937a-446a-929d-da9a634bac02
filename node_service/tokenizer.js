// Byte-level BPE tokenizer engine (Node.js, zero dependencies).
//
// Semantics are kept identical to the Python reference in ../app/engine.py:
//   * bytes 0..255 are base ids
//   * merge rules are validated in load order: inputs must already exist
//     (bytes or earlier outputs), output ids are >= 256 and unique
//   * special tokens match first, left-to-right / earliest start / longest
//     at the same start, non-overlapping
//   * ordinary byte segments are rewritten by repeatedly merging the adjacent
//     pair with the smallest rank; equal rank -> leftmost current pair
//   * a limit cuts the token prefix and rolls back whole tokens that intersect
//     the trailing incomplete UTF-8 sequence
//
// The whole pipeline runs on the UTF-8 byte buffer, so multibyte handling and
// byte intervals are exact and there is no UTF-16 surrogate ambiguity.

"use strict";

const BYTE_COUNT = 256;
const MIN_NEW_ID = 256;
const PAIR_BASE = 0x100000000; // 2^32, exact for ids < 2^21

function pairKey(a, b) {
  return a * PAIR_BASE + b;
}

class TokenizerError extends Error {
  constructor(message, status = 400, code = "invalid") {
    super(message);
    this.name = "TokenizerError";
    this.status = status;
    this.code = code;
  }
}

// ---------------------------------------------------------------- merge table

function asInt(value, what) {
  if (typeof value === "boolean") {
    throw new TokenizerError(`${what} must be an integer, got boolean`, 400, "bad_type");
  }
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string") {
    const s = value.trim();
    let n;
    if (/^0x[0-9a-f]+$/i.test(s)) n = parseInt(s, 16);
    else if (/^-?\d+$/.test(s)) n = parseInt(s, 10);
    else if (s !== "" && Number.isFinite(Number(s))) n = Math.trunc(Number(s));
    else throw new TokenizerError(`${what} is not an integer: ${String(value)}`, 400, "bad_type");
    return n;
  }
  throw new TokenizerError(`${what} must be an integer, got ${typeof value}`, 400, "bad_type");
}

const LEFT_KEYS = ["left", "l", "a", "x", "first", "lhs_left", "left_id"];
const RIGHT_KEYS = ["right", "r", "b", "y", "second", "lhs_right", "right_id"];
const OUT_KEYS = ["id", "out", "output", "to", "new_id", "new", "result", "out_id", "output_id"];
const RANK_KEYS = ["rank", "priority", "order", "weight", "score", "r"];
const PAIR_KEYS = ["pair", "p", "lhs", "inputs", "tuple"];

function pickKey(obj, keys) {
  for (const k of keys) if (obj[k] !== undefined && obj[k] !== null) return obj[k];
  return undefined;
}

const RULE_TEXT_RE = /\((\d+)\s*,\s*(\d+)\)\s*(?:->|=>|→|=)\s*(\d+)(?:\s*(?:rank|#)?\s*(\d+))?/i;

function parseRuleText(line, index) {
  const s = String(line).trim();
  if (!s || s.startsWith("#")) {
    throw new TokenizerError(`merge rule #${index + 1}: empty line`, 400, "bad_rule");
  }
  const m = RULE_TEXT_RE.exec(s);
  if (m) {
    return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ? Number(m[4]) : null];
  }
  const nums = s.match(/\d+/g);
  if (nums && nums.length >= 3) {
    return [Number(nums[0]), Number(nums[1]), Number(nums[2]), nums.length >= 4 ? Number(nums[3]) : null];
  }
  throw new TokenizerError(`merge rule #${index + 1}: cannot parse ${JSON.stringify(line)}`, 400, "bad_rule");
}

function extractRuleParts(rule, index) {
  const prefix = `merge rule #${index + 1}`;
  if (Array.isArray(rule)) {
    if (rule.length === 2 && Array.isArray(rule[0])) {
      return [asInt(rule[0][0], `${prefix}.left`), asInt(rule[0][1], `${prefix}.right`),
        asInt(rule[1], `${prefix}.id`), null];
    }
    if (rule.length >= 3) {
      return [asInt(rule[0], `${prefix}.left`), asInt(rule[1], `${prefix}.right`),
        asInt(rule[2], `${prefix}.id`), rule.length >= 4 && rule[3] !== null && rule[3] !== undefined
          ? asInt(rule[3], `${prefix}.rank`) : null];
    }
    throw new TokenizerError(`${prefix}: expected [left, right, id], got ${JSON.stringify(rule)}`, 400, "bad_rule");
  }
  if (rule !== null && typeof rule === "object") {
    let pair = pickKey(rule, PAIR_KEYS);
    let a, b;
    if (pair !== undefined) {
      if (Array.isArray(pair) && pair.length >= 2) {
        a = pair[0]; b = pair[1];
      } else if (pair !== null && typeof pair === "object") {
        a = pickKey(pair, LEFT_KEYS); b = pickKey(pair, RIGHT_KEYS);
      } else {
        throw new TokenizerError(`${prefix}: bad pair ${JSON.stringify(pair)}`, 400, "bad_rule");
      }
    } else {
      a = pickKey(rule, LEFT_KEYS);
      b = pickKey(rule, RIGHT_KEYS);
    }
    const out = pickKey(rule, OUT_KEYS);
    if (a === undefined || b === undefined || out === undefined) {
      throw new TokenizerError(`${prefix}: need left/right/output ids, got keys ${Object.keys(rule).join(",")}`,
        400, "bad_rule");
    }
    let rank = null;
    for (const k of RANK_KEYS) {
      if (rule[k] !== undefined && rule[k] !== null) { rank = rule[k]; break; }
    }
    return [asInt(a, `${prefix}.left`), asInt(b, `${prefix}.right`), asInt(out, `${prefix}.id`),
      rank === null ? null : asInt(rank, `${prefix}.rank`)];
  }
  if (typeof rule === "string") return parseRuleText(rule, index);
  throw new TokenizerError(`${prefix}: unsupported rule type ${typeof rule}`, 400, "bad_rule");
}

class MergeTable {
  constructor(rules) {
    this.rules = rules; // [{left,right,out,rank,order}]
    this.rankByPair = new Map();
    this.outByPair = new Map();
    this.outputIds = new Set(rules.map((r) => r.out));
    for (const r of rules) {
      const key = pairKey(r.left, r.right);
      if (!this.outByPair.has(key)) {
        this.rankByPair.set(key, r.rank);
        this.outByPair.set(key, r.out);
      }
    }
  }
  get size() { return this.rules.length; }
  toJSON() {
    return this.rules.map((r) => ({ left: r.left, right: r.right, id: r.out, rank: r.rank }));
  }
}

function buildMergeTable(rawRules) {
  let raw = rawRules;
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw) && typeof raw === "object") {
    for (const w of ["rules", "merge_table", "merges", "merge_rules", "table", "data", "items"]) {
      if (raw[w] !== undefined) { raw = raw[w]; break; }
    }
    if (raw === rawRules) {
      if ("left" in raw || "pair" in raw) raw = [rawRules];
      else if (typeof raw.text === "string") raw = raw.text.split(/\r?\n/);
      else throw new TokenizerError("merge table payload must be a list of rules", 400, "bad_table");
    }
  }
  if (typeof raw === "string") {
    raw = raw.split(/\r?\n/).filter((ln) => ln.trim() && !ln.trim().startsWith("#"));
  }
  if (!Array.isArray(raw)) {
    throw new TokenizerError("merge table must be a list of rules", 400, "bad_table");
  }

  const rules = [];
  const known = new Set();
  for (let i = 0; i < BYTE_COUNT; i++) known.add(i);
  const seenPairs = new Map();

  for (let i = 0; i < raw.length; i++) {
    const [a, b, out, rankRaw] = extractRuleParts(raw[i], i);
    if (a < 0 || b < 0 || out < 0) {
      throw new TokenizerError(`merge rule #${i + 1}: ids must be non-negative`, 400, "bad_rule");
    }
    if (!known.has(a)) {
      throw new TokenizerError(
        `merge rule #${i + 1} (${a},${b})->${out}: left id ${a} is not an existing id ` +
        `(bytes 0..255 or an earlier rule output)`, 409, "unknown_reference");
    }
    if (!known.has(b)) {
      throw new TokenizerError(
        `merge rule #${i + 1} (${a},${b})->${out}: right id ${b} is not an existing id`,
        409, "unknown_reference");
    }
    if (out < MIN_NEW_ID) {
      throw new TokenizerError(`merge rule #${i + 1}: new output id ${out} must be >= ${MIN_NEW_ID}`,
        409, "bad_output_id");
    }
    if (known.has(out)) {
      throw new TokenizerError(
        `merge rule #${i + 1}: output id ${out} already exists (byte or earlier rule)`,
        409, "duplicate_id");
    }
    const key = pairKey(a, b);
    if (seenPairs.has(key)) {
      throw new TokenizerError(
        `merge rule #${i + 1}: pair (${a},${b}) already mapped by rule #${seenPairs.get(key) + 1}`,
        409, "duplicate_pair");
    }
    const rank = rankRaw === null ? i : rankRaw;
    rules.push({ left: a, right: b, out, rank, order: i });
    known.add(out);
    seenPairs.set(key, i);
  }
  return new MergeTable(rules);
}

// ---------------------------------------------------------------- persistent byte trie
//
// Hot updates run thousands of times against a vocabulary of tens of thousands
// of specials.  Building a fresh trie and copying every snapshot per batch was
// O(vocab) per update and made memory grow by a full vocabulary copy per
// revision.  Instead the trie is persistent: insert/remove clone only the nodes
// on the affected byte path (~12..32 nodes) and share every other node with
// the previous root, so a revision snapshot costs O(token length) regardless
// of vocabulary size.
//
// A node is a Map keyed by byte values (0..255); the terminal marker is the
// numeric key -1 mapped to the token id.  Map nodes are essential here: plain
// objects keyed by decimal byte strings grow indexed-elements backing stores
// sized to the largest key, which made a 16k-token trie cost ~8x more memory.
const TERMINAL = -1;

function trieInsert(root, bytes, id) {
  // Returns a new root with the bytes -> id path added.
  const newRoot = new Map(root);
  let node = newRoot;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    const child = new Map(node.get(b));
    node.set(b, child);
    node = child;
  }
  node.set(TERMINAL, id);
  return newRoot;
}

function trieRemove(root, bytes) {
  // Returns a new root with the bytes terminal removed.  The (now empty)
  // suffix nodes are simply dropped; shared prefixes stay shared.
  const newRoot = new Map(root);
  let node = newRoot;
  for (let i = 0; i < bytes.length; i++) {
    const copy = new Map(node.get(bytes[i]));
    node.set(bytes[i], copy);
    node = copy;
  }
  node.delete(TERMINAL);
  return newRoot;
}

// ---------------------------------------------------------------- special index

class SpecialIndex {
  // Live index: backed by the mutable maps plus a persistent trie root.
  // Pinned/historical indexes pass the same constructor with null maps.
  constructor(revision, root, size, maxBytes, mapping = null, idToText = null) {
    this.revision = revision;
    this.trieRoot = root;
    this._size = size;
    this.maxBytes = maxBytes;
    this.mapping = mapping; // Map<text, id> for the live revision, else null
    this.idToText = idToText; // Map<id, text> for the live revision, else null
  }

  static build(revision, mappingObj) {
    const mapping = new Map(Object.entries(mappingObj).map(([k, v]) => [k, Number(v)]));
    const idToText = new Map();
    let root = new Map();
    let maxBytes = 0;
    for (const [text, id] of mapping) {
      idToText.set(id, text);
      const buf = Buffer.from(text, "utf8");
      if (buf.length > maxBytes) maxBytes = buf.length;
      root = trieInsert(root, buf, id);
    }
    return new SpecialIndex(revision, root, mapping.size, maxBytes, mapping, idToText);
  }

  // Longest special match starting at byte position pos in buf.
  // Returns {end, id} or null.
  matchAt(buf, pos) {
    let node = this.trieRoot;
    let bestEnd = -1;
    let bestId = null;
    const n = buf.length;
    let j = pos;
    while (j < n) {
      node = node.get(buf[j]);
      if (!node) break;
      j++;
      const tid = node.get(TERMINAL);
      if (tid !== undefined) { bestEnd = j; bestId = tid; }
    }
    if (bestId === null) return null;
    return { end: bestEnd, id: bestId };
  }
  get size() { return this._size; }
  toObject() { return this.mapping ? Object.fromEntries(this.mapping) : {}; }
}

// ---------------------------------------------------------------- special batch normalization

function addEntry(adds, token, tid) {
  if (token !== null && typeof token === "object" && !Array.isArray(token)) {
    const d = token;
    const name = pickKey(d, ["token", "text", "name", "value", "word", "special_token", "string"]);
    let idv = pickKey(d, ["id", "token_id", "tid", "new_id", "value", "tokenId"]);
    addEntry(adds, name, idv);
    return;
  }
  if (Array.isArray(token)) {
    if (token.length >= 2) addEntry(adds, token[0], token[1]);
    else if (token.length === 1) addEntry(adds, token[0], null);
    else throw new TokenizerError("special token entry must be [text, id] or {token, id}", 400, "bad_special");
    return;
  }
  if (token === null || token === undefined) {
    throw new TokenizerError("special token text is required", 400, "empty_special");
  }
  const name = typeof token === "string" ? token : String(token);
  if (name === "") throw new TokenizerError("special token text must be non-empty", 400, "empty_special");
  let idInt = null;
  if (tid !== null && tid !== undefined) idInt = asInt(tid, `special token ${JSON.stringify(name)} id`);
  adds.push([name, idInt]);
}

function removeEntry(removes, token) {
  if (token !== null && typeof token === "object" && !Array.isArray(token)) {
    const name = pickKey(token, ["token", "text", "name", "value", "word", "special_token"]);
    removeEntry(removes, name);
    return;
  }
  if (Array.isArray(token)) { removeEntry(removes, token[0]); return; }
  if (token === null || token === undefined || typeof token !== "string" || token === "") {
    throw new TokenizerError("removed special token must be a non-empty string", 400, "empty_special");
  }
  removes.push(token);
}

function normalizeSpecialEntries(raw) {
  const adds = [];
  const removes = [];

  if (Array.isArray(raw)) {
    for (const e of raw) {
      if (e !== null && typeof e === "object" && !Array.isArray(e) &&
          ("op" in e || "action" in e || "type" in e)) {
        const action = String(e.op || e.action || e.type || "add").toLowerCase();
        if (["remove", "delete", "del", "rm"].includes(action)) removeEntry(removes, e);
        else addEntry(adds, e);
      } else {
        addEntry(adds, e);
      }
    }
    return { adds, removes };
  }
  if (raw === null || typeof raw !== "object") {
    throw new TokenizerError("special-token batch payload must be an object or list", 400, "bad_special_batch");
  }

  for (const opKey of ["operations", "ops", "changes", "batch", "items"]) {
    if (Array.isArray(raw[opKey])) {
      for (const op of raw[opKey]) {
        if (op === null || typeof op !== "object") {
          throw new TokenizerError("each operation must be an object", 400, "bad_batch");
        }
        const action = String(op.op || op.action || op.type || "add").toLowerCase();
        if (["remove", "delete", "del", "rm"].includes(action)) removeEntry(removes, op);
        else addEntry(adds, op);
      }
      return { adds, removes };
    }
  }

  let handled = false;
  for (const addKey of ["add", "adds", "upsert", "put", "set", "create"]) {
    if (raw[addKey] !== undefined) {
      handled = true;
      const payload = raw[addKey];
      if (Array.isArray(payload)) {
        for (const e of payload) addEntry(adds, e);
      } else if (payload !== null && typeof payload === "object") {
        const entries = Object.entries(payload);
        const allNumeric = entries.every(([, v]) => typeof v === "number" || typeof v === "string");
        if (allNumeric) {
          for (const [name, tid] of entries) addEntry(adds, name, tid);
        } else {
          for (const [name, spec] of entries) {
            if (spec !== null && typeof spec === "object") addEntry(adds, { ...spec, token: spec.token ?? name });
            else addEntry(adds, name, spec);
          }
        }
      } else {
        throw new TokenizerError(`${addKey} must be a mapping or list`, 400, "bad_special_batch");
      }
      break;
    }
  }
  for (const rmKey of ["remove", "removes", "delete", "deletes", "rm", "drop"]) {
    if (raw[rmKey] !== undefined) {
      handled = true;
      const payload = raw[rmKey];
      if (typeof payload === "string") removeEntry(removes, payload);
      else if (Array.isArray(payload)) for (const e of payload) removeEntry(removes, e);
      else throw new TokenizerError(`${rmKey} must be a string or list`, 400, "bad_special_batch");
      break;
    }
  }
  if (!handled) {
    let mappingPayload = raw;
    for (const mapKey of ["special_tokens", "specials", "tokens", "special", "specialToken", "special_tokens_map"]) {
      if (raw[mapKey] !== undefined) { mappingPayload = raw[mapKey]; break; }
    }
    if (Array.isArray(mappingPayload)) {
      for (const e of mappingPayload) addEntry(adds, e);
    } else if (mappingPayload !== null && typeof mappingPayload === "object") {
      for (const [name, tid] of Object.entries(mappingPayload)) {
        if (tid !== null && typeof tid === "object") addEntry(adds, { ...tid, token: tid.token ?? name });
        else addEntry(adds, name, tid);
      }
    } else {
      throw new TokenizerError("special batch must contain add/remove or a token mapping", 400, "bad_special_batch");
    }
  }
  return { adds, removes };
}

// ---------------------------------------------------------------- state
//
// Every revision gets an immutable Snapshot { revision, table, specials }.
// Specials are a persistent trie so consecutive snapshots share almost all
// their nodes; the table is an immutable MergeTable and is referenced, not
// copied.  Merge-table reloads only re-point the *current* revision's snapshot
// at the new table, so pinned historical revisions keep replaying the table
// and specials that were in force when they were created.

class Snapshot {
  constructor(revision, table, specials) {
    this.revision = revision;
    this.table = table;
    this.specials = specials; // SpecialIndex (persistent trie root)
  }
}

class TokenizerState {
  constructor(table = new MergeTable([]), specials = null, revision = 0) {
    this.table = table;
    this.revision = revision;
    const live = specials || SpecialIndex.build(0, {});
    this.specials = live;
    // Mutable live maps are the working set for validation and for the
    // /api/state response.  History is carried only by persistent trie roots
    // inside the per-revision snapshots, so old revisions never retain copies
    // of the full vocabulary maps.
    this.liveMapping = live.mapping || new Map();
    this.liveIdToText = live.idToText || new Map();
    this.liveRoot = live.trieRoot;
    this.maxBytes = live.maxBytes;
    this._lenCounts = null; // lazily built histogram of token byte lengths
    this.snapshots = new Map([[revision, new Snapshot(revision, table, live)]]);
  }

  // -- merge-table reload --------------------------------------------------
  // Atomic: the new table has already been fully validated by buildMergeTable.
  // Reject any output id that is occupied by a live special token, and never
  // touch historical revision snapshots.
  withTable(table) {
    for (const outId of table.outputIds) {
      const owner = this.liveIdToText.get(outId);
      if (owner !== undefined) {
        throw new TokenizerError(
          `merge table rejected: output id ${outId} is in use by special token ${JSON.stringify(owner)}`,
          409, "id_conflict");
      }
    }
    // Re-point only the current revision's snapshot; older snapshots keep the
    // table that was in force when they were created.  The stored snapshot is
    // trie-only; the live index keeps the vocabulary maps.
    const live = new SpecialIndex(this.revision, this.liveRoot, this.liveMapping.size,
      this.maxBytes, this.liveMapping, this.liveIdToText);
    const snapSpecials = new SpecialIndex(this.revision, this.liveRoot,
      this.liveMapping.size, this.maxBytes);
    this.snapshots.set(this.revision, new Snapshot(this.revision, table, snapSpecials));
    this.table = table;
    this.specials = live;
    return this;
  }

  _lengthHistogram() {
    if (this._lenCounts) return this._lenCounts;
    const counts = new Map();
    for (const text of this.liveMapping.keys()) {
      const len = Buffer.byteLength(text, "utf8");
      counts.set(len, (counts.get(len) || 0) + 1);
    }
    this._lenCounts = counts;
    return counts;
  }

  // Immutable view replaying exactly the table + specials of one revision.
  pinnedView(rev) {
    const snap = this.snapshots.get(rev);
    if (!snap) {
      throw new TokenizerError(
        `unknown revision ${rev}; current service revision is ${this.revision}`,
        404, "unknown_revision");
    }
    return new TokenizerState(snap.table, snap.specials, rev);
  }

  applySpecialBatch(adds, removes) {
    const currentMap = this.liveMapping;
    const mergeIds = this.table.outputIds;

    // ---- Phase 1: validate everything against the live maps.  No state is
    // mutated until every check has passed, so a rejected batch leaves both
    // the revision and the vocabulary atomically untouched.
    const usedIds = new Set(this.liveIdToText.keys());
    for (const id of mergeIds) usedIds.add(id);
    for (let i = 0; i < BYTE_COUNT; i++) usedIds.add(i);
    let autoId = MIN_NEW_ID;
    while (usedIds.has(autoId)) autoId++;

    const seenRm = new Set();
    for (const name of removes) {
      if (seenRm.has(name)) {
        throw new TokenizerError(`duplicate removal of special token ${JSON.stringify(name)}`, 409, "conflict");
      }
      seenRm.add(name);
      if (!currentMap.has(name)) {
        throw new TokenizerError(`cannot remove special token ${JSON.stringify(name)}: not present`, 409, "not_found");
      }
    }

    const seenAddNames = new Map(); // name -> id
    const seenAddIds = new Map();  // id -> name
    for (const [name, tidRaw] of adds) {
      let tid = tidRaw;
      if (seenAddNames.has(name)) {
        const prev = seenAddNames.get(name);
        if (tid !== null && tid !== undefined && tid !== prev) {
          throw new TokenizerError(
            `special token ${JSON.stringify(name)} added twice with conflicting ids ${prev} and ${tid}`,
            409, "conflict");
        }
        tid = prev;
      }
      if (tid === null || tid === undefined) {
        tid = autoId;
        while (usedIds.has(tid)) tid++;
        autoId = tid + 1;
      }
      if (tid < MIN_NEW_ID) {
        throw new TokenizerError(
          `special token ${JSON.stringify(name)} id ${tid} collides with reserved byte id range 0..255`,
          409, "conflict");
      }
      if (mergeIds.has(tid)) {
        throw new TokenizerError(
          `special token ${JSON.stringify(name)} id ${tid} conflicts with a merge-rule output id`,
          409, "id_conflict");
      }
      if (seenAddIds.has(tid) && seenAddIds.get(tid) !== name) {
        throw new TokenizerError(
          `special id ${tid} assigned to both ${JSON.stringify(seenAddIds.get(tid))} and ${JSON.stringify(name)}`,
          409, "id_conflict");
      }
      const existing = currentMap.get(name);
      if (existing !== undefined && existing !== tid) {
        throw new TokenizerError(
          `special token ${JSON.stringify(name)} already exists with id ${existing}; ` +
          `cannot change to ${tid} in a batch (remove it first)`, 409, "conflict");
      }
      const existingText = this.liveIdToText.get(tid);
      if (existingText !== undefined && existingText !== name) {
        throw new TokenizerError(
          `special id ${tid} already used by special token ${JSON.stringify(existingText)}`,
          409, "id_conflict");
      }
      seenAddNames.set(name, tid);
      seenAddIds.set(tid, name);
    }

    // ---- Phase 2: commit.  Derive the new persistent trie via path copying
    // (only the touched byte paths allocate), then update the live maps in
    // place.  No failure path exists from here onward.
    const appliedAdds = [];
    const appliedRemoves = [];
    let root = this.liveRoot;
    let maxBytes = this.maxBytes;
    const lenCounts = new Map(this._lengthHistogram());

    for (const name of removes) {
      const buf = Buffer.from(name, "utf8");
      root = trieRemove(root, buf);
      const tid = currentMap.get(name);
      currentMap.delete(name);
      this.liveIdToText.delete(tid);
      const c = (lenCounts.get(buf.length) || 0) - 1;
      if (c <= 0) lenCounts.delete(buf.length);
      else lenCounts.set(buf.length, c);
      appliedRemoves.push(name);
    }
    for (const [name, tid] of seenAddNames) {
      if (currentMap.has(name) && currentMap.get(name) === tid) {
        appliedAdds.push({ token: name, id: tid }); // idempotent re-add
        continue;
      }
      const oldTid = currentMap.get(name);
      if (oldTid !== undefined) this.liveIdToText.delete(oldTid);
      currentMap.set(name, tid);
      this.liveIdToText.set(tid, name);
      const buf = Buffer.from(name, "utf8");
      root = trieInsert(root, buf, tid);
      lenCounts.set(buf.length, (lenCounts.get(buf.length) || 0) + 1);
      if (buf.length > maxBytes) maxBytes = buf.length;
      appliedAdds.push({ token: name, id: tid });
    }
    if (lenCounts.size === 0) maxBytes = 0;
    else if (maxBytes > 0 && !lenCounts.has(maxBytes)) maxBytes = Math.max(...lenCounts.keys());

    const newRevision = this.revision + 1;
    // The stored snapshot is trie-only: historical revisions must not retain
    // the live vocabulary maps.  The live SpecialIndex keeps those maps for
    // validation and /api/state.
    const snapSpecials = new SpecialIndex(newRevision, root, currentMap.size, maxBytes);
    const liveSpecials = new SpecialIndex(newRevision, root, currentMap.size,
      maxBytes, currentMap, this.liveIdToText);
    this.revision = newRevision;
    this.liveRoot = root;
    this.maxBytes = maxBytes;
    this._lenCounts = lenCounts;
    this.specials = liveSpecials;
    this.snapshots.set(newRevision, new Snapshot(newRevision, this.table, snapSpecials));
    return { state: this, revision: newRevision, appliedAdds, appliedRemoves };
  }
}

// ---------------------------------------------------------------- BPE core

// Min-heap entries are [rank, leftNodeIndex].  The right endpoint and the
// current pair ids are recomputed at pop time from the linked list; stale
// entries stay small and are rejected by the current-rank check.
function heapLess(x, y) {
  return x[0] < y[0] || (x[0] === y[0] && x[1] < y[1]);
}
function heapPush(h, e) {
  h.push(e);
  let i = h.length - 1;
  while (i > 0) {
    const p = (i - 1) >> 1;
    if (heapLess(h[i], h[p])) { const t = h[i]; h[i] = h[p]; h[p] = t; i = p; }
    else break;
  }
}
function heapPop(h) {
  const top = h[0];
  const last = h.pop();
  if (h.length > 0) {
    h[0] = last;
    let i = 0;
    const n = h.length;
    for (;;) {
      const l = (i << 1) + 1;
      const r = l + 1;
      let m = i;
      if (l < n && heapLess(h[l], h[m])) m = l;
      if (r < n && heapLess(h[r], h[m])) m = r;
      if (m === i) break;
      const t = h[i]; h[i] = h[m]; h[m] = t;
      i = m;
    }
  }
  return top;
}

// Encode a byte segment `buf[segStart..segEnd)`. Returns array of
// [id, localStart, localEnd] intervals into the segment view.
function bpeEncodeSegment(buf, segStart, segEnd, table) {
  const n = segEnd - segStart;
  if (n === 0) return [];
  if (n === 1 || table.rules.length === 0) {
    const out = new Array(n);
    for (let i = 0; i < n; i++) out[i] = [buf[segStart + i], i, i + 1];
    return out;
  }

  const tid = new Array(n);
  for (let i = 0; i < n; i++) tid[i] = buf[segStart + i];
  const prv = new Array(n);
  const nxt = new Array(n);
  const beg = new Array(n);
  const end = new Array(n);
  for (let i = 0; i < n; i++) {
    prv[i] = i - 1;
    nxt[i] = i + 1;
    beg[i] = i;
    end[i] = i + 1;
  }
  nxt[n - 1] = -1;
  const alive = new Uint8Array(n).fill(1);

  const rankByPair = table.rankByPair;
  const outByPair = table.outByPair;
  const heap = [];

  for (let i = 0; i < n - 1; i++) {
    const rank = rankByPair.get(pairKey(tid[i], tid[i + 1]));
    if (rank !== undefined) heapPush(heap, [rank, i]);
  }

  while (heap.length > 0) {
    const e = heapPop(heap);
    const wantRank = e[0];
    const u = e[1];
    if (!alive[u]) continue;
    const v = nxt[u];
    if (v === -1 || !alive[v] || prv[v] !== u) continue;
    const key = pairKey(tid[u], tid[v]);
    const rank = rankByPair.get(key);
    if (rank === undefined || rank !== wantRank) continue;
    const out = outByPair.get(key);
    if (out === undefined) continue;

    alive[v] = 0;
    tid[u] = out;
    end[u] = end[v];
    const after = nxt[v];
    nxt[u] = after;
    if (after !== -1) prv[after] = u;

    const p = prv[u];
    if (p !== -1) {
      const nr = rankByPair.get(pairKey(tid[p], tid[u]));
      if (nr !== undefined) heapPush(heap, [nr, p]);
    }
    if (after !== -1) {
      const nr = rankByPair.get(pairKey(tid[u], tid[after]));
      if (nr !== undefined) heapPush(heap, [nr, u]);
    }
  }

  const result = [];
  let i = 0; // node 0 is always the surviving head
  while (i !== -1) {
    if (alive[i]) result.push([tid[i], beg[i], end[i]]);
    i = nxt[i];
  }
  return result;
}

// ---------------------------------------------------------------- full text

// Scan the UTF-8 prefix [0, len) and return the end offset of the longest
// complete UTF-8 sequence prefix (character boundary). Input is a prefix of
// valid UTF-8, so at most one trailing sequence is incomplete.
function utf8ValidPrefixEnd(buf, len) {
  let i = 0;
  while (i < len) {
    const b0 = buf[i];
    let L;
    if (b0 < 0x80) L = 1;
    else if ((b0 & 0xe0) === 0xc0) L = 2;
    else if ((b0 & 0xf0) === 0xe0) L = 3;
    else if ((b0 & 0xf8) === 0xf0) L = 4;
    else return i; // stray continuation / invalid lead
    if (i + L > len) return i; // truncated trailing sequence
    // Validate continuation bytes defensively.
    for (let k = 1; k < L; k++) {
      const cb = buf[i + k];
      if ((cb & 0xc0) !== 0x80) return i;
    }
    i += L;
  }
  return len;
}

function tokenizeText(text, state, limit = null, byteLimit = null) {
  if (typeof text !== "string") throw new TokenizerError("text must be a string", 400, "bad_text");
  if (typeof limit === "boolean") {
    throw new TokenizerError("limit must be a non-negative integer", 400, "bad_limit");
  }
  if (limit !== null && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 0)) {
    throw new TokenizerError("limit must be a non-negative integer", 400, "bad_limit");
  }
  if (byteLimit !== null && (typeof byteLimit !== "number" || !Number.isInteger(byteLimit) || byteLimit < 0)) {
    throw new TokenizerError("byte_limit must be a non-negative integer", 400, "bad_limit");
  }

  const bytes = Buffer.from(text, "utf8");
  const specials = state.specials;
  const table = state.table;

  // Records partition the byte buffer: {id, s, e} global byte intervals.
  const records = [];
  const n = bytes.length;
  let pos = 0;
  let ordinaryStart = 0;
  const hasSpecials = specials.size > 0;

  const flushOrdinary = (endChar) => {
    if (endChar <= ordinaryStart) return;
    const seg = bpeEncodeSegment(bytes, ordinaryStart, endChar, table);
    for (const [tid, b, e] of seg) {
      records.push({ id: tid, s: ordinaryStart + b, e: ordinaryStart + e });
    }
  };

  while (pos < n) {
    const m = hasSpecials ? specials.matchAt(bytes, pos) : null;
    if (!m) { pos++; continue; }
    flushOrdinary(pos);
    records.push({ id: m.id, s: pos, e: m.end });
    pos = m.end;
    ordinaryStart = pos;
  }
  flushOrdinary(n);

  const total = records.length;
  const inputChars = Array.from(text).length; // code points (matches Python len)
  const inputBytes = n;

  let ids;
  let fallback = 0;
  let restoredText;
  let effectiveLimit = limit;
  let byteLimited = false;

  if (limit === null && byteLimit === null) {
    ids = records.map((r) => r.id);
    restoredText = bytes.toString("utf8", 0, n);
  } else if (byteLimit !== null && limit === null) {
    byteLimited = true;
    const kept = [];
    let used = 0;
    for (const r of records) {
      const ln = r.e - r.s;
      if (used + ln > byteLimit) break;
      kept.push(r);
      used += ln;
    }
    const candEnd = kept.length ? kept[kept.length - 1].e : 0;
    const validEnd = utf8ValidPrefixEnd(bytes, candEnd);
    let keepCount = kept.length;
    if (validEnd < candEnd) {
      let firstBad = kept.length;
      for (let i = 0; i < kept.length; i++) {
        if (kept[i].e > validEnd) { firstBad = i; break; }
      }
      keepCount = firstBad;
      fallback = kept.length - keepCount;
    }
    ids = kept.slice(0, keepCount).map((r) => r.id);
    restoredText = bytes.toString("utf8", 0, keepCount ? kept[keepCount - 1].e : 0);
    effectiveLimit = null;
  } else {
    const capped = Math.max(0, Math.min(limit, total));
    const candidate = records.slice(0, capped);
    const candEnd = candidate.length ? candidate[candidate.length - 1].e : 0;
    const validEnd = utf8ValidPrefixEnd(bytes, candEnd);
    let keepCount = candidate.length;
    if (validEnd < candEnd) {
      let firstBad = candidate.length;
      for (let i = 0; i < candidate.length; i++) {
        if (candidate[i].e > validEnd) { firstBad = i; break; }
      }
      keepCount = firstBad;
      fallback = candidate.length - keepCount;
    }
    ids = candidate.slice(0, keepCount).map((r) => r.id);
    restoredText = bytes.toString("utf8", 0, keepCount ? candidate[keepCount - 1].e : 0);
  }

  return {
    total, ids, fallback, restoredText, limit: effectiveLimit, byteLimited,
    inputChars, inputBytes,
  };
}

function resultToDict(r, index = 0, fullAliases = false) {
  const d = {
    index,
    // Canonical contract fields (always present, single copy of the id array).
    total: r.total,
    ids: r.ids,
    fallback: r.fallback,
    text: r.restoredText,
    // Cheap scalar aliases for clients using other common field names.
    total_tokens: r.total,
    token_total: r.total,
    length: r.total,
    input_chars: r.inputChars,
    char_total: r.inputChars,
    input_bytes: r.inputBytes,
    byte_total: r.inputBytes,
    fallback_count: r.fallback,
    rolled_back: r.fallback,
    rollback: r.fallback,
    restored_text: r.restoredText,
    restore_text: r.restoredText,
    decoded_text: r.restoredText,
    limit: r.limit,
  };
  // Heavy array aliases are only emitted for small / contract-style responses
  // so that the 32 x 32KiB performance batch stays fast and memory-bounded.
  if (fullAliases) {
    d.token_ids = r.ids;
    d.tokens = r.ids;
    d.retained_ids = r.ids;
  }
  return d;
}

module.exports = {
  TokenizerError, MergeTable, SpecialIndex, TokenizerState,
  buildMergeTable, normalizeSpecialEntries, tokenizeText, resultToDict,
  bpeEncodeSegment, pairKey, utf8ValidPrefixEnd,
};
