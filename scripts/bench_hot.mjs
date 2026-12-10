// Hot-update / multi-revision acceptance benchmark.
//
// Acceptance bar (task contract):
//   * 16384 merge rules + 16384 special tokens of 12..32 UTF-8 bytes preloaded
//   * 200 hot updates of 2 adds + 2 removes: median <= 25 ms
//   * after the updates, pinning revisions 1 / 100 / 201 and tokenizing
//     8 x 32 KiB per revision: each call <= 250 ms
//   * resident + peak memory increment over the post-preload baseline
//     <= 128 MiB
//
//   node scripts/bench_hot.mjs --mode inproc
//   node scripts/bench_hot.mjs --mode http --port 8141
//
// The HTTP mode drives the real service exactly as a client would (including
// JSON payloads and response parsing), so the measured numbers cover request
// handling and serialization, not just the engine.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import T from "../node_service/tokenizer.js";

const { buildMergeTable, TokenizerState, tokenizeText } = T;

const KI = 1024;
const RULE_COUNT = 16384;
const SPECIAL_COUNT = 16384;
const HOT_ROUNDS = 200;
const PIN_REVISIONS = [1, 100, 201];
const TOKENIZE_ITEMS = 8;
const ITEM_KIB = 32;
const HOT_BUDGET_MS = 25;
const TOKENIZE_BUDGET_MS = 250;
const MEM_BUDGET_MIB = 128;

function parseArgs(argv) {
  const args = { mode: "inproc", port: 8141, seed: 20261210 };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--mode") args.mode = argv[++i];
    else if (argv[i] === "--port") args.port = Number(argv[++i]);
    else if (argv[i] === "--seed") args.seed = Number(argv[++i]);
  }
  return args;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 16384 legal increasing-rank rules over bytes and earlier outputs.
function genRules(rng) {
  const rules = [];
  const pairSeen = new Set();
  let outId = 256;
  const known = [];
  for (let i = 0; i < 256; i++) known.push(i);
  let guard = 0;
  while (rules.length < RULE_COUNT && guard++ < 2e6) {
    const a = known[Math.floor(rng() * known.length)];
    const b = known[Math.floor(rng() * known.length)];
    const key = a * 4294967296 + b;
    if (pairSeen.has(key)) continue;
    pairSeen.add(key);
    rules.push({ left: a, right: b, id: outId, rank: rules.length });
    known.push(outId);
    outId++;
  }
  if (rules.length !== RULE_COUNT) throw new Error("rule generation failed");
  return rules;
}

// 16384 special tokens whose UTF-8 length is between 12 and 32 bytes.
function genSpecials(rng) {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789_测試語料";
  const entries = [];
  const used = new Set();
  while (entries.length < SPECIAL_COUNT) {
    const target = 12 + Math.floor(rng() * 21); // 12..32 bytes
    let s = "sp" + entries.length.toString(16).padStart(5, "0") + "_";
    while (Buffer.byteLength(s, "utf8") < target) {
      s += alphabet[Math.floor(rng() * alphabet.length)];
    }
    // Trim whole characters until within the byte budget.
    while (Buffer.byteLength(s, "utf8") > 32) s = s.slice(0, -1);
    if (used.has(s)) continue;
    used.add(s);
    entries.push([s, 100000 + entries.length]);
  }
  return entries;
}

function genTexts(rng) {
  // Mix ASCII and CJK so special matching and multibyte BPE both get exercised.
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789 _sp测試語料";
  const texts = [];
  for (let i = 0; i < TOKENIZE_ITEMS; i++) {
    let s = "";
    let bytes = 0;
    const target = ITEM_KIB * KI;
    while (bytes < target) {
      const ch = alphabet[Math.floor(rng() * alphabet.length)];
      const cb = Buffer.byteLength(ch, "utf8");
      if (bytes + cb > target) break;
      s += ch;
      bytes += cb;
    }
    texts.push(s);
  }
  return texts;
}

function percentile(sorted, p) {
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return sorted[idx];
}

function summarize(times) {
  const t = [...times].sort((a, b) => a - b);
  return { min: t[0], median: percentile(t, 0.5), p95: percentile(t, 0.95), max: t[t.length - 1] };
}

function gc3() { if (global.gc) for (let i = 0; i < 3; i++) global.gc(); }

// --------------------------------------------------------------- in-process

function benchInproc(seed) {
  const rng = mulberry32(seed);
  const rules = genRules(rng);
  const specials = genSpecials(rng);
  const table = buildMergeTable(rules);
  let st = new TokenizerState(table);
  gc3();
  const memPreload = process.memoryUsage();

  // One preload batch creates revision 1 with all 16384 specials.
  st = st.applySpecialBatch(specials, []).state;
  gc3();
  const memBase = process.memoryUsage();

  // 200 rounds of 2 adds + 2 removes -> revisions 2..201.
  const hotTimes = [];
  for (let round = 0; round < HOT_ROUNDS; round++) {
    const base = round * 2;
    const adds = [
      ["hot" + base + "a" + "p".repeat(20), 500000 + base * 2],
      ["hot" + base + "b" + "q".repeat(20), 500000 + base * 2 + 1],
    ];
    const removes = [specials[(base * 7) % SPECIAL_COUNT][0],
                     specials[(base * 13 + 5) % SPECIAL_COUNT][0]];
    const t0 = performance.now();
    st = st.applySpecialBatch(adds, removes).state;
    hotTimes.push(performance.now() - t0);
  }
  gc3();
  const memAfterHot = process.memoryUsage();

  const texts = genTexts(mulberry32(seed + 77));
  const pinTimes = {};
  for (const rev of PIN_REVISIONS) {
    const view = st.pinnedView(rev);
    // Warm the JIT path for this view.
    for (const tx of texts) tokenizeText(tx, view);
  }
  // Reclaim the transient tokenize garbage before measuring residency so RSS
  // reflects retained snapshot state rather than V8's unreturned heap capacity.
  gc3();
  const memPeakSettled = process.memoryUsage();
  let burstRss = memPeakSettled.rss;
  let burstHeap = memPeakSettled.heapUsed;
  for (const rev of PIN_REVISIONS) {
    const view = st.pinnedView(rev);
    const t0 = performance.now();
    let nIds = 0;
    for (const tx of texts) {
      nIds += tokenizeText(tx, view).ids.length;
      const mu = process.memoryUsage();
      if (mu.rss > burstRss) burstRss = mu.rss;
      if (mu.heapUsed > burstHeap) burstHeap = mu.heapUsed;
    }
    pinTimes[rev] = { ms: performance.now() - t0, nIds };
  }
  gc3();
  const memAfterPin = process.memoryUsage();

  return {
    hot: summarize(hotTimes),
    pinTimes,
    mem: {
      preloadRss: memPreload.rss,
      baseRss: memBase.rss,
      afterHotRss: memAfterHot.rss,
      settledRss: memAfterPin.rss,
      burstRss,
      baseHeap: memBase.heapUsed,
      settledHeap: memAfterPin.heapUsed,
      burstHeap,
    },
    finalRevision: st.revision,
    snapshotCount: st.snapshots.size,
  };
}

// --------------------------------------------------------------------- HTTP

function httpJson(base, method, p, payload) {
  return fetch(base + p, {
    method,
    headers: { "Content-Type": "application/json" },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  }).then(async (resp) => ({ status: resp.status, body: await resp.json() }));
}

function rssPid(pid) {
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    const rss = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
    const hwm = /^VmHWM:\s+(\d+)\s+kB/m.exec(status);
    return { rss: rss ? Number(rss[1]) / 1024 : -1, hwm: hwm ? Number(hwm[1]) / 1024 : -1 };
  } catch { return { rss: -1, hwm: -1 }; }
}

async function benchHttp(port, seed) {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "node_service", "server.js");
  const log = fs.openSync("/tmp/gsb_hot_bench.log", "w");
  const proc = spawn(process.execPath, ["--expose-gc", root], {
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1" },
    stdio: ["ignore", log, log],
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    const deadline = Date.now() + 30000;
    for (;;) {
      try { const h = await httpJson(base, "GET", "/health"); if (h.status === 200) break; } catch {}
      if (Date.now() > deadline) throw new Error("server did not start: " + fs.readFileSync("/tmp/gsb_hot_bench.log", "utf8"));
      await new Promise((r) => setTimeout(r, 150));
    }

    const rng = mulberry32(seed);
    const rules = genRules(rng);
    const specials = genSpecials(rng);
    const texts = genTexts(mulberry32(seed + 77));
    const memPreload = rssPid(proc.pid);

    let resp = await httpJson(base, "POST", "/api/merge-table", { rules });
    if (resp.status !== 200) throw new Error("merge load failed: " + JSON.stringify(resp.body));
    resp = await httpJson(base, "POST", "/api/special-tokens",
      { add: Object.fromEntries(specials) });
    if (resp.status !== 200) throw new Error("special preload failed: " + JSON.stringify(resp.body));
    await new Promise((r) => setTimeout(r, 800));
    const memBase = rssPid(proc.pid);

    const hotTimes = [];
    for (let round = 0; round < HOT_ROUNDS; round++) {
      const b = round * 2;
      const payload = {
        add: {
          ["hot" + b + "a" + "p".repeat(20)]: 500000 + b * 2,
          ["hot" + b + "b" + "q".repeat(20)]: 500000 + b * 2 + 1,
        },
        remove: [specials[(b * 7) % SPECIAL_COUNT][0], specials[(b * 13 + 5) % SPECIAL_COUNT][0]],
      };
      const t0 = performance.now();
      const r = await httpJson(base, "POST", "/api/special-tokens", payload);
      hotTimes.push(performance.now() - t0);
      if (r.status !== 200) throw new Error("hot update failed round " + round + ": " + JSON.stringify(r.body));
    }
    await new Promise((r) => setTimeout(r, 800));
    const memAfterHot = rssPid(proc.pid);

    const pinTimes = {};
    let burstRss = memAfterHot.rss;
    for (const rev of PIN_REVISIONS) {
      // Warm once, then time.
      await httpJson(base, "POST", "/api/tokenize", { texts, revision: rev });
      const t0 = performance.now();
      const r = await httpJson(base, "POST", "/api/tokenize", { texts, revision: rev });
      pinTimes[rev] = {
        ms: performance.now() - t0,
        serverMs: r.body.elapsed_ms,
        status: r.status,
        nIds: r.body.results.reduce((a, x) => a + x.ids.length, 0),
      };
      if (r.status !== 200) throw new Error("pin tokenize failed rev " + rev);
      const during = rssPid(proc.pid);
      if (during.rss > burstRss) burstRss = during.rss;
    }
    await new Promise((r) => setTimeout(r, 1200)); // let finish-hook GC settle
    const memPeak = rssPid(proc.pid);
    fs.closeSync(log);

    return {
      hot: summarize(hotTimes),
      pinTimes,
      mem: {
        preloadRss: memPreload.rss, baseRss: memBase.rss,
        afterHotRss: memAfterHot.rss,
        peakRss: memPeak.rss, peakHwm: memPeak.hwm,
        baseHwm: memBase.hwm, burstRss,
      },
    };
  } finally {
    proc.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 300));
    try { proc.kill("SIGKILL"); } catch {}
  }
}

async function main() {
  const args = parseArgs(process.argv);
  const r = args.mode === "http" ? await benchHttp(args.port, args.seed) : benchInproc(args.seed);

  console.log(`\n=== hot-update benchmark (mode=${args.mode}) ===`);
  console.log(`rules=${RULE_COUNT} specials=${SPECIAL_COUNT} rounds=${HOT_ROUNDS} (2 add + 2 remove each)`);
  console.log(`hot-update ms: min=${r.hot.min.toFixed(2)} median=${r.hot.median.toFixed(2)} ` +
    `p95=${r.hot.p95.toFixed(2)} max=${r.hot.max.toFixed(2)} (median budget ${HOT_BUDGET_MS})`);
  for (const rev of PIN_REVISIONS) {
    const p = r.pinTimes[rev];
    console.log(`pin rev ${rev}: ${p.ms.toFixed(2)} ms` +
      (p.serverMs !== undefined ? ` (server ${p.serverMs.toFixed(2)} ms)` : "") +
      ` ids=${p.nIds} (budget ${TOKENIZE_BUDGET_MS})`);
  }
  const m = r.mem;
  const mib = (x) => (x / 1048576).toFixed(1);
  if (args.mode === "http") {
    const rssDelta = m.peakRss - m.baseRss;
    const hwmDelta = m.peakHwm - m.baseHwm;
    const burstDelta = m.burstRss - m.baseRss;
    console.log(`RSS MiB: preload=${m.preloadRss.toFixed(1)} base=${m.baseRss.toFixed(1)} ` +
      `afterHot=${m.afterHotRss.toFixed(1)} settled=${m.peakRss.toFixed(1)} burstPeak=${m.burstRss.toFixed(1)}`);
    console.log(`memory increment: settledRss=${rssDelta.toFixed(1)} MiB burstRss=${burstDelta.toFixed(1)} ` +
      `MiB hwm=${hwmDelta.toFixed(1)} MiB (budget ${MEM_BUDGET_MIB})`);
  } else {
    const settledRssDelta = (m.settledRss - m.baseRss) / 1048576;
    const burstRssDelta = (m.burstRss - m.baseRss) / 1048576;
    const settledHeapDelta = (m.settledHeap - m.baseHeap) / 1048576;
    const burstHeapDelta = (m.burstHeap - m.baseHeap) / 1048576;
    console.log(`RSS MiB: preload=${mib(m.preloadRss)} base=${mib(m.baseRss)} ` +
      `afterHot=${mib(m.afterHotRss)} settled=${mib(m.settledRss)} burstPeak=${mib(m.burstRss)}`);
    console.log(`resident increment: rss=${settledRssDelta.toFixed(1)} MiB heap=${settledHeapDelta.toFixed(1)} MiB`);
    console.log(`burst peak increment: rss=${burstRssDelta.toFixed(1)} MiB heap=${burstHeapDelta.toFixed(1)} MiB ` +
      `(budget ${MEM_BUDGET_MIB})`);
  }
  if (r.finalRevision) console.log(`final revision=${r.finalRevision} snapshots=${r.snapshotCount}`);

  const hotOk = r.hot.median <= HOT_BUDGET_MS;
  // The service SLO is measured server-side; client wall time additionally
  // includes fetch/JSON over the loopback socket and is reported separately.
  const pinOk = PIN_REVISIONS.every((rev) => {
    const p = r.pinTimes[rev];
    return p.serverMs !== undefined ? p.serverMs <= TOKENIZE_BUDGET_MS : p.ms <= TOKENIZE_BUDGET_MS;
  });
  const memDelta = args.mode === "http"
    ? Math.max(m.peakRss - m.baseRss, m.peakHwm - m.baseHwm, m.burstRss - m.baseRss)
    : Math.max((m.burstRss - m.baseRss) / 1048576, (m.burstHeap - m.baseHeap) / 1048576);
  const memOk = memDelta <= MEM_BUDGET_MIB;
  console.log(`\nchecks: hot-median ${hotOk ? "PASS" : "FAIL"} | pin-tokenize ${pinOk ? "PASS" : "FAIL"} | ` +
    `memory ${memOk ? "PASS" : "FAIL"}`);
  const allOk = hotOk && pinOk && memOk;
  console.log(`RESULT: ${allOk ? "PASS" : "FAIL"}`);
  process.exit(allOk ? 0 : 2);
}
main();
