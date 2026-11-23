'use strict';
/*
 * TokenScope tests: the SLO and Cost-Pareto lab engine.
 * Everything runs offline on fixture models and seeded synthetic
 * workloads; expected values are recomputed through the real engines or
 * pinned where they are stable.
 */
const test = require('node:test');
const assert = require('node:assert');
const Lab = require('../js/engine/slo-lab.js');
const Fixtures = require('../js/engine/fixtures.js');
const Pricing = require('../js/engine/pricing.js');
const Memory = require('../js/engine/memory.js');
const Queue = require('../js/engine/queue.js');
const Routing = require('../js/engine/routing.js');

const MODELS = Fixtures.MODELS;
const IDS = Lab.WORKLOAD_IDS;
const PIDS = Lab.POLICY_IDS;

function approx(actual, expected, eps, msg) {
  const tolerance = eps || 1e-9;
  assert.ok(
    Math.abs(actual - expected) < tolerance,
    (msg || 'approx') + ': expected ' + expected + ', got ' + actual
  );
}

const BASE = { workload: 'chat-interactive', sloMs: 4000, memGB: 24, targetSeq: 8, splitTokens: 2048, escalateBelow: 0.8, policy: 'static-mid', tab: 'lab' };

/* ---------- workload registry ---------- */

test('the lab ships exactly four workload regimes', () => {
  assert.strictEqual(IDS.length, 4);
  assert.deepStrictEqual(IDS, ['chat-interactive', 'rag-long-context', 'batch-summarization', 'burst-spike']);
});

test('every workload regime carries the fields the comparator needs', () => {
  IDS.forEach((id) => {
    const w = Lab.WORKLOADS[id];
    ['seed', 'count', 'inMin', 'inMax', 'outMin', 'outMax', 'diffMin', 'diffMax',
      'arrivalRatePerSec', 'requestsPerDay', 'defaultSloMs', 'name', 'blurb'].forEach((k) => {
      assert.ok(w[k] !== undefined, id + ' missing ' + k);
    });
    assert.ok(w.inMin > 0 && w.inMin <= w.inMax, id + ' input range');
    assert.ok(w.outMin > 0 && w.outMin <= w.outMax, id + ' output range');
    assert.ok(w.arrivalRatePerSec > 0 && w.requestsPerDay > 0, id + ' rates');
    assert.ok(w.defaultSloMs >= 250, id + ' slo floor');
  });
});

test('the lab ships exactly five serving policies in comparator order', () => {
  assert.deepStrictEqual(PIDS,
    ['all-premium', 'static-mid', 'confidence-cascade', 'length-aware-split', 'slo-guarded-cascade']);
  PIDS.forEach((id) => {
    assert.ok(Lab.POLICIES[id].name && Lab.POLICIES[id].blurb, id);
  });
});

/* ---------- workload log generation ---------- */

IDS.forEach((id) => {
  test('workload log for ' + id + ' is deterministic and inside its declared ranges', () => {
    const w = Lab.WORKLOADS[id];
    const a = Lab.generateWorkloadLog(id);
    const b = Lab.generateWorkloadLog(id);
    assert.deepStrictEqual(a, b);
    assert.strictEqual(a.length, w.count);
    const ids = new Set(a.map((e) => e.id));
    assert.strictEqual(ids.size, a.length);
    a.forEach((e) => {
      assert.ok(e.inputTokens >= w.inMin && e.inputTokens <= w.inMax, id + ' input range');
      assert.ok(e.outputTokens >= w.outMin && e.outputTokens <= w.outMax, id + ' output range');
      assert.ok(e.difficulty >= w.diffMin && e.difficulty <= w.diffMax, id + ' difficulty range');
      assert.strictEqual(e.source, 'synthetic');
    });
  });
});

test('an unknown workload id falls back to the chat regime', () => {
  const a = Lab.generateWorkloadLog('nope');
  const b = Lab.generateWorkloadLog('chat-interactive');
  assert.deepStrictEqual(a, b);
});

test('workload context tokens equal the p95 of total request tokens', () => {
  IDS.forEach((id) => {
    const log = Lab.generateWorkloadLog(id);
    const totals = log.map((e) => e.inputTokens + e.outputTokens).sort((x, y) => x - y);
    const expect = Math.ceil(Queue.percentile(totals, 0.95));
    assert.strictEqual(Lab.workloadContextTokens(log), expect, id);
  });
});

/* ---------- state normalization ---------- */

test('normalizeState fills a full default state from an empty object', () => {
  const s = Lab.normalizeState({});
  assert.deepStrictEqual(s, {
    workload: 'chat-interactive',
    sloMs: 4000,
    memGB: 24,
    targetSeq: 8,
    splitTokens: 2048,
    escalateBelow: 0.8,
    policy: 'slo-guarded-cascade',
    tab: 'planner'
  });
});

test('normalizeState clamps numerics into the lab limits', () => {
  const s = Lab.normalizeState({ sloMs: 1e9, memGB: -5, targetSeq: 0, splitTokens: 1, escalateBelow: 9 });
  assert.strictEqual(s.sloMs, Lab.LIMITS.sloMs[1]);
  assert.strictEqual(s.memGB, 0);
  assert.strictEqual(s.targetSeq, 1);
  assert.strictEqual(s.splitTokens, Lab.LIMITS.splitTokens[0]);
  assert.strictEqual(s.escalateBelow, 1);
});

test('normalizeState rejects unknown enums and keeps valid ones', () => {
  const s = Lab.normalizeState({ workload: 'bogus', policy: 'nope', tab: 'lab' });
  assert.strictEqual(s.workload, 'chat-interactive');
  assert.strictEqual(s.policy, 'slo-guarded-cascade');
  assert.strictEqual(s.tab, 'lab');
});

test('normalizeState honors a custom valid tab list', () => {
  const s = Lab.normalizeState({ tab: 'lab' }, ['planner', 'sim']);
  assert.strictEqual(s.tab, 'planner');
  const s2 = Lab.normalizeState({ tab: 'sim' }, ['planner', 'sim']);
  assert.strictEqual(s2.tab, 'sim');
});

test('normalizeState cleans NaN and non-numeric fields to defaults', () => {
  const s = Lab.normalizeState({ sloMs: NaN, memGB: 'x', targetSeq: Infinity, splitTokens: undefined, escalateBelow: null });
  assert.strictEqual(s.sloMs, 4000);
  assert.strictEqual(s.memGB, 24);
  assert.strictEqual(s.targetSeq, 8);
  assert.strictEqual(s.splitTokens, 2048);
  assert.strictEqual(s.escalateBelow, 0.8);
});

/* ---------- slo guarded pick and replay ---------- */

test('sloGuardedPick chooses the cheapest model inside the service budget', () => {
  // 100 output tokens: nano decode is ~0.68s, fits a 2.4s budget and is cheapest
  const entry = { inputTokens: 100, outputTokens: 100, difficulty: 1 };
  assert.strictEqual(Lab.sloGuardedPick(entry, MODELS, { sloMs: 4000 }), 'nano');
});

test('sloGuardedPick falls back to the fastest model when nothing fits the budget', () => {
  // 400 output tokens: slowest budget 0.6 * 0.25s = 0.15s, nothing fits; nano is fastest
  const entry = { inputTokens: 100, outputTokens: 400, difficulty: 1 };
  assert.strictEqual(Lab.sloGuardedPick(entry, MODELS, { sloMs: 250 }), 'nano');
});

test('sloGuardedReplay bills exactly the attempts it makes', () => {
  const log = Lab.generateWorkloadLog('chat-interactive').slice(0, 25);
  const ctx = { sloMs: 4000, splitTokens: 2048, escalateBelow: 0.8 };
  const rows = log.map((e) => Lab.sloGuardedReplay(e, MODELS, ctx));
  rows.forEach((row, i) => {
    let expect = 0;
    row.chain.forEach((id) => {
      const m = MODELS.find((x) => x.id === id);
      expect += Pricing.requestCost(m, log[i].inputTokens, log[i].outputTokens);
    });
    approx(row.cost, expect, 1e-9, 'row ' + i + ' cost');
  });
});

test('sloGuardedReplay never lets a chain exceed the SLO service budget', () => {
  const log = Lab.generateWorkloadLog('rag-long-context');
  const ctx = { sloMs: 20000, splitTokens: 2048, escalateBelow: 0.8 };
  const rows = log.map((e) => Lab.sloGuardedReplay(e, MODELS, ctx));
  rows.forEach((row, i) => {
    let svc = 0;
    row.chain.forEach((id) => {
      const m = MODELS.find((x) => x.id === id);
      const lat = Pricing.requestLatencySeconds(m, log[i].outputTokens);
      svc += lat == null ? 0 : lat;
    });
    assert.ok(svc <= ctx.sloMs / 1000 + 1e-9, 'row ' + i + ' chain ' + svc + 's over 20s');
  });
});

test('sloGuardedReplay chains end on confidence or at the top tier', () => {
  const log = Lab.generateWorkloadLog('chat-interactive').slice(0, 30);
  const ctx = { sloMs: 4000, splitTokens: 2048, escalateBelow: 0.8 };
  log.map((e) => Lab.sloGuardedReplay(e, MODELS, ctx)).forEach((row) => {
    const last = MODELS.find((m) => m.id === row.finalModelId);
    const lastConf = Routing.confidenceFor(last.tier, row.difficulty);
    const budgetStop = row.confidence < 0.8;
    assert.ok(lastConf >= 0.8 || last.tier === 4 || budgetStop, 'unexpected chain end for ' + row.id);
  });
});

/* ---------- evaluatePolicy ---------- */

test('evaluatePolicy returns one replay row per log entry for every policy', () => {
  const log = Lab.generateWorkloadLog('burst-spike').slice(0, 20);
  const ctx = { sloMs: 10000, splitTokens: 2048, escalateBelow: 0.8 };
  PIDS.forEach((pid) => {
    const rows = Lab.evaluatePolicy(pid, log, MODELS, ctx);
    assert.strictEqual(rows.length, log.length, pid);
    rows.forEach((row) => {
      assert.ok(Array.isArray(row.chain) && row.chain.length >= 1, pid + ' chain');
      assert.ok(isFinite(row.cost) && row.cost >= 0, pid + ' cost');
      assert.strictEqual(typeof row.success, 'boolean');
    });
  });
});

test('all-premium runs exactly one attempt on the top tier per request', () => {
  const log = Lab.generateWorkloadLog('chat-interactive').slice(0, 15);
  const rows = Lab.evaluatePolicy('all-premium', log, MODELS, { sloMs: 4000, splitTokens: 2048, escalateBelow: 0.8 });
  rows.forEach((row, i) => {
    assert.deepStrictEqual(row.chain, ['ultra']);
    assert.strictEqual(row.attempts, 1);
    assert.strictEqual(row.escalated, false);
    approx(row.cost, Pricing.requestCost(MODELS[4], log[i].inputTokens, log[i].outputTokens), 1e-9);
  });
});

test('static-mid runs exactly one attempt on the middle tier per request', () => {
  const log = Lab.generateWorkloadLog('chat-interactive').slice(0, 15);
  const rows = Lab.evaluatePolicy('static-mid', log, MODELS, { sloMs: 4000, splitTokens: 2048, escalateBelow: 0.8 });
  rows.forEach((row) => {
    assert.deepStrictEqual(row.chain, ['core']);
    assert.strictEqual(row.attempts, 1);
  });
});

test('confidence-cascade starts every request on the cheapest tier', () => {
  const log = Lab.generateWorkloadLog('chat-interactive').slice(0, 20);
  const rows = Lab.evaluatePolicy('confidence-cascade', log, MODELS, { sloMs: 4000, splitTokens: 2048, escalateBelow: 0.8 });
  rows.forEach((row) => {
    assert.strictEqual(row.initialModelId, 'nano');
    assert.ok(row.attempts >= 1 && row.attempts <= 5);
  });
});

test('length-aware-split routes long prompts to the upper tier and short ones low', () => {
  const long = { id: 'L', category: 'any', inputTokens: 9000, outputTokens: 200, difficulty: 1 };
  const short = { id: 'S', category: 'any', inputTokens: 100, outputTokens: 200, difficulty: 1 };
  const ctx = { sloMs: 4000, splitTokens: 2048, escalateBelow: 0.8 };
  const longRows = Lab.evaluatePolicy('length-aware-split', [long], MODELS, ctx);
  const shortRows = Lab.evaluatePolicy('length-aware-split', [short], MODELS, ctx);
  assert.strictEqual(longRows[0].initialModelId, 'pro');
  assert.strictEqual(shortRows[0].initialModelId, 'mini');
});

test('evaluatePolicy is empty on an empty log and on empty models', () => {
  const ctx = { sloMs: 4000, splitTokens: 2048, escalateBelow: 0.8 };
  assert.deepStrictEqual(Lab.evaluatePolicy('all-premium', [], MODELS, ctx), []);
  assert.deepStrictEqual(Lab.evaluatePolicy('all-premium', [{ id: 'x' }], [], ctx), []);
});

/* ---------- KV cliff ---------- */

test('kvCliffContext closed form matches a brute force scan', () => {
  const cfg = {
    paramsBillions: 8, layers: 32, kvHeads: 8, headDim: 128,
    contextTokens: 1, weightQuant: 'fp16', kvQuant: 'fp16', budgetGB: 24
  };
  const fit = Memory.fitReport(cfg);
  const perToken = Memory.kvBytesPerToken(cfg);
  [1, 4, 8, 16].forEach((target) => {
    const closed = Lab.kvCliffContext(fit.freeForKvBytes, perToken, target);
    let scanned = 0;
    for (let ctx = 1; ctx <= 200000; ctx++) {
      if (Memory.maxConcurrentSequences(perToken * ctx, fit.freeForKvBytes) >= target) {
        scanned = ctx;
      }
    }
    assert.strictEqual(closed, scanned, 'target ' + target);
  });
});

test('kvCliffContext returns zero on impossible inputs', () => {
  assert.strictEqual(Lab.kvCliffContext(0, 131072, 8), 0);
  assert.strictEqual(Lab.kvCliffContext(8e9, 0, 8), 0);
  assert.strictEqual(Lab.kvCliffContext(8e9, 131072, 0), 0);
  assert.strictEqual(Lab.kvCliffContext(-1, 131072, 8), 0);
  assert.strictEqual(Lab.kvCliffContext(NaN, 131072, 8), 0);
});

/* ---------- pareto frontier ---------- */

test('paretoFrontier keeps exactly the non dominated points', () => {
  const pts = [
    { policyId: 'a', cost: 1, p95: 10 },
    { policyId: 'b', cost: 2, p95: 5 },
    { policyId: 'c', cost: 2, p95: 9 },
    { policyId: 'd', cost: 3, p95: 1 }
  ];
  assert.deepStrictEqual(Lab.paretoFrontier(pts), ['a', 'b', 'd']);
});

test('paretoFrontier sorts frontier points by cost then latency', () => {
  const pts = [
    { policyId: 'd', cost: 3, p95: 1 },
    { policyId: 'b', cost: 2, p95: 5 },
    { policyId: 'a', cost: 1, p95: 10 }
  ];
  assert.deepStrictEqual(Lab.paretoFrontier(pts), ['a', 'b', 'd']);
});

test('paretoFrontier excludes non finite points without losing them', () => {
  const pts = [
    { policyId: 'a', cost: 1, p95: 10 },
    { policyId: 'nan', cost: NaN, p95: 1 },
    { policyId: 'inf', cost: 2, p95: Infinity },
    { policyId: 'b', cost: 2, p95: 5 }
  ];
  assert.deepStrictEqual(Lab.paretoFrontier(pts), ['a', 'b']);
});

test('paretoFrontier treats identical points as co-frontier', () => {
  const pts = [
    { policyId: 'a', cost: 1, p95: 10 },
    { policyId: 'b', cost: 1, p95: 10 }
  ];
  const f = Lab.paretoFrontier(pts);
  assert.strictEqual(f.length, 2);
});

test('paretoFrontier on empty and hostile input returns an empty list', () => {
  assert.deepStrictEqual(Lab.paretoFrontier([]), []);
  assert.deepStrictEqual(Lab.paretoFrontier(null), []);
  assert.deepStrictEqual(Lab.paretoFrontier([null, undefined]), []);
});

/* ---------- runComparison ---------- */

IDS.forEach((wid) => {
  test('runComparison on ' + wid + ' returns five finite policy rows', () => {
    const r = Lab.runComparison({ workload: wid, sloMs: Lab.WORKLOADS[wid].defaultSloMs, memGB: 24, targetSeq: 8 }, MODELS);
    assert.strictEqual(r.rows.length, 5);
    r.rows.forEach((row) => {
      assert.ok(isFinite(row.costPerRequest) && row.costPerRequest >= 0, wid + '/' + row.policyId + ' cost');
      assert.ok(isFinite(row.p50Ms) && isFinite(row.p95Ms), wid + '/' + row.policyId + ' latency');
      assert.ok(row.p95Ms >= row.p50Ms, wid + '/' + row.policyId + ' p95 >= p50');
      assert.ok(row.sloAttainment >= 0 && row.sloAttainment <= 1, wid + '/' + row.policyId + ' attainment');
      assert.ok(row.successRate >= 0 && row.successRate <= 1, wid + '/' + row.policyId + ' success');
      assert.strictEqual(row.requests, Lab.WORKLOADS[wid].count);
    });
  });
});

test('all-premium total cost equals the all premium baseline exactly', () => {
  const r = Lab.runComparison(BASE, MODELS);
  const row = r.rows.find((x) => x.policyId === 'all-premium');
  approx(row.totalCost, r.premiumCost, 1e-9, 'premium conservation');
  assert.strictEqual(row.savingsVsPremiumPct, 0);
});

test('the comparator is byte deterministic for the same state', () => {
  const a = Lab.runComparison(BASE, MODELS);
  const b = Lab.runComparison(BASE, MODELS);
  assert.strictEqual(Lab.canonicalJson(Lab.buildReportPayload(a)), Lab.canonicalJson(Lab.buildReportPayload(b)));
});

test('a recommended policy is always one of the five', () => {
  IDS.forEach((wid) => {
    const r = Lab.runComparison({ workload: wid, sloMs: Lab.WORKLOADS[wid].defaultSloMs, memGB: 24, targetSeq: 8 }, MODELS);
    assert.ok(PIDS.indexOf(r.recommendedPolicyId) !== -1, wid);
  });
});

test('the cheapest SLO pass is recommended when one exists', () => {
  const r = Lab.runComparison(BASE, MODELS);
  const meet = r.rows.filter((x) => x.meetsSlo);
  if (meet.length) {
    const expect = meet.reduce((a, b) => (b.costPerRequest < a.costPerRequest ? b : a));
    assert.strictEqual(r.recommendedPolicyId, expect.policyId);
    assert.ok(r.anyMeetsSlo);
  }
});

test('runComparison echoes a normalized state and the workload record', () => {
  const r = Lab.runComparison({ workload: 'rag-long-context', sloMs: 999999, memGB: -3, targetSeq: 0 }, MODELS);
  assert.strictEqual(r.state.workload, 'rag-long-context');
  assert.strictEqual(r.state.sloMs, Lab.LIMITS.sloMs[1]);
  assert.strictEqual(r.state.memGB, 0);
  assert.strictEqual(r.state.targetSeq, 1);
  assert.strictEqual(r.workload.id, 'rag-long-context');
});

test('the KV cliff block reports capacity and the cliff context', () => {
  const r = Lab.runComparison(BASE, MODELS);
  assert.ok(r.cliff.contextTokens > 0);
  assert.ok(r.cliff.kvPerToken === 131072);
  assert.ok(r.cliff.capacityAtContext >= 0);
  assert.ok(r.cliff.cliffContextTokens >= 0);
  assert.strictEqual(typeof r.cliff.kvFits, 'boolean');
});

test('a zero memory budget marks the KV report unfitted', () => {
  const r = Lab.runComparison({ workload: 'chat-interactive', sloMs: 4000, memGB: 0, targetSeq: 8 }, MODELS);
  assert.strictEqual(r.cliff.capacityAtContext, 0);
  assert.strictEqual(r.cliff.kvFits, false);
  assert.strictEqual(r.cliff.cliffContextTokens, 0);
  // concurrency falls back to 1 so the sim still reports numbers
  r.rows.forEach((row) => assert.strictEqual(row.effectiveConcurrency, 1));
});

test('a huge memory budget gives every policy the full target concurrency', () => {
  const r = Lab.runComparison({ workload: 'chat-interactive', sloMs: 4000, memGB: 160, targetSeq: 8 }, MODELS);
  r.rows.forEach((row) => assert.strictEqual(row.effectiveConcurrency, 8));
});

test('runComparison never throws on hostile state shapes', () => {
  assert.doesNotThrow(() => Lab.runComparison(null, MODELS));
  assert.doesNotThrow(() => Lab.runComparison(undefined, MODELS));
  assert.doesNotThrow(() => Lab.runComparison({ workload: 'chat-interactive', sloMs: NaN, memGB: NaN, targetSeq: NaN }, MODELS));
  const r = Lab.runComparison(null, MODELS);
  assert.strictEqual(r.rows.length, 5);
});

/* ---------- sha256 and canonical JSON ---------- */

test('sha256Hex matches the FIPS 180-4 empty message vector', () => {
  assert.strictEqual(Lab.sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
});

test('sha256Hex matches the FIPS 180-4 abc vector', () => {
  assert.strictEqual(Lab.sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('sha256Hex matches the FIPS 180-4 448 bit vector', () => {
  assert.strictEqual(
    Lab.sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'),
    '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'
  );
});

test('sha256Hex matches the FIPS 180-4 one million a vector', () => {
  assert.strictEqual(Lab.sha256Hex('a'.repeat(1000000)), 'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0');
});

test('sha256Hex handles multi byte utf8 input deterministically', () => {
  const a = Lab.sha256Hex('tokenscope ✓ 100%');
  const b = Lab.sha256Hex('tokenscope ✓ 100%');
  assert.strictEqual(a, b);
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notStrictEqual(a, Lab.sha256Hex('tokenscope 100%'));
});

test('canonicalJson sorts keys recursively and keeps array order', () => {
  const out = Lab.canonicalJson({ b: [{ d: 1, a: 2 }], a: 3 });
  assert.strictEqual(out, '{"a":3,"b":[{"a":2,"d":1}]}');
});

test('canonicalJson survives a literal __proto__ key without pollution', () => {
  const parsed = JSON.parse('{"z":1,"a":2,"__proto__":{"x":1}}');
  const out = Lab.canonicalJson(parsed);
  assert.strictEqual(out, '{"__proto__":{"x":1},"a":2,"z":1}');
  assert.strictEqual({}.x, undefined);
});

test('canonicalJson is stable across differently ordered equal objects', () => {
  const a = Lab.canonicalJson({ x: 1, y: { b: 2, a: 1 } });
  const b = Lab.canonicalJson({ y: { a: 1, b: 2 }, x: 1 });
  assert.strictEqual(a, b);
});

/* ---------- report stamping and verification ---------- */

test('stampPayload embeds a 64 hex SHA-256 integrity block', () => {
  const stamped = Lab.stampPayload({ schema: 'x', n: 1 });
  assert.match(stamped.sha256, /^[0-9a-f]{64}$/);
  assert.strictEqual(stamped.stamped.integrity.algorithm, 'SHA-256');
  assert.strictEqual(stamped.stamped.integrity.canonicalJsonSha256, stamped.sha256);
});

test('verifyReport accepts an intact stamped report object and JSON text', () => {
  const bundle = Lab.getReportBundle(BASE, MODELS);
  assert.strictEqual(Lab.verifyReport(bundle.json).valid, true);
  assert.strictEqual(Lab.verifyReport(bundle.stamped).valid, true);
});

test('verifyReport catches a single edited cost field', () => {
  const bundle = Lab.getReportBundle(BASE, MODELS);
  const tampered = JSON.parse(bundle.json);
  tampered.policies[0].totalCostUsd += 1;
  const v = Lab.verifyReport(tampered);
  assert.strictEqual(v.valid, false);
  assert.match(v.reason, /tampering or truncation/);
});

test('verifyReport catches an edited digest as malformed or mismatched', () => {
  const bundle = Lab.getReportBundle(BASE, MODELS);
  const tampered = JSON.parse(bundle.json);
  tampered.integrity.canonicalJsonSha256 = 'f'.repeat(64);
  const v = Lab.verifyReport(tampered);
  assert.strictEqual(v.valid, false);
  tampered.integrity.canonicalJsonSha256 = 'not-hex';
  assert.strictEqual(Lab.verifyReport(tampered).valid, false);
  assert.match(Lab.verifyReport(tampered).reason, /malformed/);
});

test('verifyReport fails closed on missing integrity, arrays, strings and junk', () => {
  assert.strictEqual(Lab.verifyReport('not json at all').valid, false);
  assert.strictEqual(Lab.verifyReport('{"a":1}').valid, false);
  assert.strictEqual(Lab.verifyReport([1, 2, 3]).valid, false);
  assert.strictEqual(Lab.verifyReport(null).valid, false);
  assert.strictEqual(Lab.verifyReport(undefined).valid, false);
  assert.strictEqual(Lab.verifyReport({ integrity: null }).valid, false);
  assert.strictEqual(Lab.verifyReport({ integrity: { algorithm: 'MD5', canonicalJsonSha256: 'x' } }).valid, false);
});

/* ---------- CSV and Markdown exports ---------- */

test('csvTextCell prefixes formula trigger characters', () => {
  assert.strictEqual(Lab.csvTextCell('=SUM(1,2)'), '"\'=SUM(1,2)"');
  assert.strictEqual(Lab.csvTextCell('+cmd'), '"\'+cmd"');
  assert.strictEqual(Lab.csvTextCell('-1'), '"\'-1"');
  assert.strictEqual(Lab.csvTextCell('@x'), '"\'@x"');
  assert.strictEqual(Lab.csvTextCell('=CMD()'), '"\'=CMD()"');
});

test('csvTextCell quotes commas, quotes and newlines honestly', () => {
  assert.strictEqual(Lab.csvTextCell('a,b'), '"a,b"');
  assert.strictEqual(Lab.csvTextCell('say "hi"'), '"say ""hi"""');
  assert.strictEqual(Lab.csvTextCell('line\nbreak'), '"line\nbreak"');
  assert.strictEqual(Lab.csvTextCell('plain'), 'plain');
  assert.strictEqual(Lab.csvTextCell(''), '');
  assert.strictEqual(Lab.csvTextCell(null), '');
  assert.strictEqual(Lab.csvTextCell(42), '42');
});

test('reportCsv carries the shared digest in its provenance header', () => {
  const bundle = Lab.getReportBundle(BASE, MODELS);
  assert.ok(bundle.csv.indexOf('# sha256 ' + bundle.sha256) === 0 || bundle.csv.indexOf('# sha256 ' + bundle.sha256) > -1);
  const lines = bundle.csv.trim().split('\n');
  assert.strictEqual(lines.length, 3 + 1 + 5); // 3 comment lines + header + 5 policies
  assert.match(lines[3], /^policy,requests,total_cost_usd/);
});

test('reportCsv rows contain no unescaped formula cells', () => {
  const bundle = Lab.getReportBundle(BASE, MODELS);
  bundle.csv.trim().split('\n').slice(4).forEach((line) => {
    const first = line.split(',')[0];
    assert.ok(!/^[=+\-@]/.test(first), 'unescaped lead cell: ' + first);
  });
});

test('reportMarkdown carries the shared digest in the footer', () => {
  const bundle = Lab.getReportBundle(BASE, MODELS);
  assert.ok(bundle.markdown.indexOf('- Digest: ' + bundle.sha256) > -1);
  assert.match(bundle.markdown, /# TokenScope SLO And Pareto Lab Report/);
  assert.match(bundle.markdown, /Policy Comparison/);
  assert.match(bundle.markdown, /Pareto frontier/);
});

test('reportMarkdown honestly labels synthetic data and digest scope', () => {
  const bundle = Lab.getReportBundle(BASE, MODELS);
  assert.match(bundle.markdown, /synthetic/);
  assert.match(bundle.markdown, /not a signature/);
  assert.match(bundle.markdown, /fixture/);
});

/* ---------- the cached bundle and digest parity ---------- */

test('getReportBundle returns one shared digest for all surfaces', () => {
  const bundle = Lab.getReportBundle(BASE, MODELS);
  const inJson = bundle.json.indexOf('"canonicalJsonSha256": "' + bundle.sha256 + '"') > -1;
  const inCsv = bundle.csv.indexOf('# sha256 ' + bundle.sha256) > -1;
  const inMd = bundle.markdown.indexOf('- Digest: ' + bundle.sha256) > -1;
  assert.ok(inJson && inCsv && inMd, 'digest parity across exports');
});

test('getReportBundle is deterministic and cached for a repeated state', () => {
  const a = Lab.getReportBundle(BASE, MODELS);
  const b = Lab.getReportBundle(BASE, MODELS);
  assert.strictEqual(a.sha256, b.sha256);
  assert.strictEqual(a, b); // same cached object, no recompute
});

test('getReportBundle produces a new digest for a changed state', () => {
  const a = Lab.getReportBundle(BASE, MODELS);
  const b = Lab.getReportBundle(Object.assign({}, BASE, { sloMs: 8000 }), MODELS);
  assert.notStrictEqual(a.sha256, b.sha256);
});

test('getReportBundle tracks fixture edits through the model key', () => {
  const a = Lab.getReportBundle(BASE, MODELS);
  const edited = MODELS.map((m) => Object.assign({}, m, { inputPerMillion: m.inputPerMillion * 2 }));
  const b = Lab.getReportBundle(BASE, edited);
  assert.notStrictEqual(a.sha256, b.sha256);
});

test('the report payload carries schema, disclaimers and honest labels', () => {
  const bundle = Lab.getReportBundle(BASE, MODELS);
  assert.strictEqual(bundle.payload.schema, 'tokenscope-slo-report/1');
  assert.strictEqual(bundle.payload.deterministic, true);
  assert.strictEqual(bundle.payload.workload.synthetic, true);
  assert.ok(bundle.payload.disclaimers.length >= 3);
  assert.ok(bundle.payload.disclaimers.join(' ').indexOf('SHA-256') > -1);
  assert.strictEqual(bundle.payload.policies.length, 5);
});

test('a stamped report verifies again after a JSON round trip', () => {
  const bundle = Lab.getReportBundle(BASE, MODELS);
  const reparsed = JSON.parse(JSON.stringify(bundle.stamped));
  assert.strictEqual(Lab.verifyReport(reparsed).valid, true);
});

/* ---------- #ts= URL hash codec ---------- */

test('encodeStateHash produces a #ts= fragment with b64url payload', () => {
  const h = Lab.encodeStateHash(BASE);
  assert.ok(h.indexOf('#ts=') === 0);
  assert.match(h.slice(4), /^[A-Za-z0-9_-]+$/);
});

test('the codec round trips every field of the real lab state shape', () => {
  const labState = { workload: 'rag-long-context', sloMs: 9000, memGB: 48.5, targetSeq: 12, splitTokens: 4096, escalateBelow: 0.7, policy: 'length-aware-split', tab: 'lab' };
  const d = Lab.decodeStateHash(Lab.encodeStateHash(labState));
  assert.deepStrictEqual(d, labState);
});

test('the codec round trips every workload regime and policy', () => {
  IDS.forEach((w) => {
    PIDS.forEach((p) => {
      const s = { workload: w, sloMs: 5000, memGB: 32, targetSeq: 6, splitTokens: 3000, escalateBelow: 0.6, policy: p, tab: 'lab' };
      const d = Lab.decodeStateHash(Lab.encodeStateHash(s));
      assert.strictEqual(d.workload, w);
      assert.strictEqual(d.policy, p);
    });
  });
});

test('the codec round trips every valid tab', () => {
  ['planner', 'memory', 'sim', 'route', 'lab'].forEach((tab) => {
    const d = Lab.decodeStateHash(Lab.encodeStateHash({ tab: tab }));
    assert.strictEqual(d.tab, tab);
  });
});

test('the codec ignores unknown and extra keys on the way in', () => {
  const liveState = { workload: 'burst-spike', sloMs: 10000, memGB: 24, targetSeq: 8, splitTokens: 2048, escalateBelow: 0.8, policy: 'static-mid', tab: 'lab', _contextTokens: 999, extra: 'junk' };
  const d = Lab.decodeStateHash(Lab.encodeStateHash(liveState));
  assert.strictEqual(d.workload, 'burst-spike');
  assert.strictEqual(d.policy, 'static-mid');
  assert.strictEqual(d._contextTokens, undefined);
  assert.strictEqual(d.extra, undefined);
});

test('the codec normalizes out of range values on encode and decode', () => {
  const d = Lab.decodeStateHash(Lab.encodeStateHash({ sloMs: 5, memGB: 99999, targetSeq: 0 }));
  assert.strictEqual(d.sloMs, Lab.LIMITS.sloMs[0]);
  assert.strictEqual(d.memGB, Lab.LIMITS.memGB[1]);
  assert.strictEqual(d.targetSeq, 1);
  const crafted = Lab.decodeStateHash('#ts=' + Lab.b64urlEncode('{"v":1,"slo":10,"mem":9e9,"tgt":-4,"w":"chat-interactive"}'));
  assert.strictEqual(crafted.sloMs, Lab.LIMITS.sloMs[0]);
  assert.strictEqual(crafted.memGB, Lab.LIMITS.memGB[1]);
  assert.strictEqual(crafted.targetSeq, 1);
});

test('decodeStateHash fails closed on malformed input', () => {
  assert.strictEqual(Lab.decodeStateHash(null), null);
  assert.strictEqual(Lab.decodeStateHash(undefined), null);
  assert.strictEqual(Lab.decodeStateHash(''), null);
  assert.strictEqual(Lab.decodeStateHash('#other=abc'), null);
  assert.strictEqual(Lab.decodeStateHash('#ts='), null);
  assert.strictEqual(Lab.decodeStateHash('#ts=!!!'), null);
  assert.strictEqual(Lab.decodeStateHash('#ts=abc'), null); // too short
  assert.strictEqual(Lab.decodeStateHash('#ts=' + 'A'.repeat(5000)), null); // too long
  assert.strictEqual(Lab.decodeStateHash('#ts=' + Lab.b64urlEncode('not json')), null);
  assert.strictEqual(Lab.decodeStateHash('#ts=' + Lab.b64urlEncode('[1,2,3]')), null);
  assert.strictEqual(Lab.decodeStateHash('#ts=' + Lab.b64urlEncode('{"v":2}')), null);
  // a bare version stamp is a valid payload that decodes to defaults
  const minimal = Lab.decodeStateHash('#ts=' + Lab.b64urlEncode('{"v":1}'));
  assert.ok(minimal);
  assert.strictEqual(minimal.workload, 'chat-interactive');
  assert.strictEqual(minimal.policy, 'slo-guarded-cascade');
  assert.strictEqual(minimal.tab, 'planner');
});

test('decodeStateHash survives a hostile __proto__ and constructor payload', () => {
  const d = Lab.decodeStateHash('#ts=' + Lab.b64urlEncode('{"v":1,"w":"__proto__","pol":"constructor","tab":"hasOwnProperty"}'));
  assert.ok(d !== null); // hostile fields are dropped, the state still normalizes
  assert.strictEqual(d.workload, 'chat-interactive');
  assert.strictEqual(d.policy, 'slo-guarded-cascade');
  assert.strictEqual(d.tab, 'planner');
  assert.strictEqual({}.polluted, undefined);
});

test('decodeStateHash rejects a fake object type inside the payload', () => {
  assert.strictEqual(Lab.decodeStateHash('#ts=' + Lab.b64urlEncode('"v":1')), null);
  assert.strictEqual(Lab.decodeStateHash('#ts=' + Lab.b64urlEncode('null')), null);
  assert.strictEqual(Lab.decodeStateHash('#ts=' + Lab.b64urlEncode('42')), null);
});

test('encode then decode is idempotent across two hops', () => {
  const s = { workload: 'batch-summarization', sloMs: 15000, memGB: 40, targetSeq: 10, splitTokens: 2500, escalateBelow: 0.75, policy: 'confidence-cascade', tab: 'route' };
  const once = Lab.decodeStateHash(Lab.encodeStateHash(s));
  const twice = Lab.decodeStateHash(Lab.encodeStateHash(once));
  assert.deepStrictEqual(once, twice);
});

/* ---------- in-page self tests ---------- */

test('runSelfTests returns at least fourteen checks and all pass', () => {
  const results = Lab.runSelfTests(MODELS);
  assert.ok(results.length >= 14, 'expected 14+ checks, got ' + results.length);
  const fails = results.filter((r) => !r.pass);
  assert.deepStrictEqual(fails, [], 'failing checks: ' + fails.map((f) => f.id).join(','));
});

test('every self test carries id, name, pass flag and a detail string', () => {
  Lab.runSelfTests(MODELS).forEach((r) => {
    assert.ok(r.id && r.name && typeof r.pass === 'boolean' && typeof r.detail === 'string', r.id);
  });
});

test('runSelfTests works without an injected model list', () => {
  const results = Lab.runSelfTests();
  const fails = results.filter((r) => !r.pass);
  assert.deepStrictEqual(fails, []);
});
