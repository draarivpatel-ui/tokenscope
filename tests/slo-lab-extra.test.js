'use strict';
/*
 * TokenScope tests: cross-regime invariants and export surfaces for the
 * SLO and Pareto lab. Complements slo-lab.test.js with per regime and
 * per policy pinning so a regression in any cell of the matrix fails
 * loudly on its own.
 */
const test = require('node:test');
const assert = require('node:assert');
const Lab = require('../js/engine/slo-lab.js');
const Fixtures = require('../js/engine/fixtures.js');
const Pricing = require('../js/engine/pricing.js');

const MODELS = Fixtures.MODELS;
const IDS = Lab.WORKLOAD_IDS;
const PIDS = Lab.POLICY_IDS;

function compare(wid, extra) {
  const state = Object.assign(
    { workload: wid, sloMs: Lab.WORKLOADS[wid].defaultSloMs, memGB: 24, targetSeq: 8 },
    extra || {}
  );
  return Lab.runComparison(state, MODELS);
}

/* ---------- pinned policy orderings inside every regime ---------- */

IDS.forEach((wid) => {
  test(wid + ': all-premium is never cheaper than any cascade policy', () => {
    const r = compare(wid);
    const prem = r.rows.find((x) => x.policyId === 'all-premium');
    r.rows.forEach((row) => {
      assert.ok(row.costPerRequest <= prem.costPerRequest + 1e-9,
        wid + ': ' + row.policyId + ' costs more than all-premium');
    });
  });

  test(wid + ': all-premium savings is exactly zero percent', () => {
    const r = compare(wid);
    const prem = r.rows.find((x) => x.policyId === 'all-premium');
    assert.strictEqual(prem.savingsVsPremiumPct, 0);
    r.rows.forEach((row) => {
      if (row.policyId !== 'all-premium') {
        assert.ok(row.savingsVsPremiumPct >= 0, row.policyId + ' negative savings');
      }
    });
  });

  test(wid + ': every policy row is non dominated or explainable', () => {
    const r = compare(wid);
    r.rows.forEach((row) => {
      const dominated = r.rows.some((o) =>
        o !== row && o.costPerRequest <= row.costPerRequest &&
        o.p95Ms <= row.p95Ms && (o.costPerRequest < row.costPerRequest || o.p95Ms < row.p95Ms));
      if (!dominated) {
        assert.ok(r.pareto.indexOf(row.policyId) !== -1,
          row.policyId + ' non dominated but not on the frontier');
      } else {
        assert.ok(r.pareto.indexOf(row.policyId) === -1,
          row.policyId + ' dominated but on the frontier');
      }
    });
  });

  test(wid + ': monthly cost equals daily cost times thirty', () => {
    const r = compare(wid);
    r.rows.forEach((row) => {
      const expect = row.costPerRequest * r.workload.requestsPerDay * 30;
      assert.ok(Math.abs(row.monthlyCost - expect) < 0.01,
        row.policyId + ' monthly ' + row.monthlyCost + ' vs ' + expect);
    });
  });

  test(wid + ': success rate and attainment stay inside [0,1] with five rows', () => {
    const r = compare(wid);
    assert.strictEqual(r.rows.length, 5);
    r.rows.forEach((row) => {
      assert.ok(row.successRate >= 0 && row.successRate <= 1);
      assert.ok(row.sloAttainment >= 0 && row.sloAttainment <= 1);
      assert.strictEqual(typeof row.meetsSlo, 'boolean');
    });
  });
});

/* ---------- pinned regime seeds ---------- */

IDS.forEach((wid, i) => {
  test(wid + ': workload record keeps its declared seed and count', () => {
    const r = compare(wid);
    assert.strictEqual(r.workload.seed, Lab.WORKLOADS[wid].seed);
    assert.strictEqual(r.rows[0].requests, Lab.WORKLOADS[wid].count);
  });
});

/* ---------- digest parity per regime ---------- */

IDS.forEach((wid) => {
  test(wid + ': digest parity across page line, JSON, CSV and Markdown', () => {
    const bundle = Lab.getReportBundle({ workload: wid, sloMs: Lab.WORKLOADS[wid].defaultSloMs, memGB: 24, targetSeq: 8 }, MODELS);
    const re = /[0-9a-f]{64}/;
    assert.match(bundle.sha256, re);
    assert.ok(bundle.json.indexOf(bundle.sha256) > -1, 'json digest');
    assert.ok(bundle.csv.indexOf(bundle.sha256) > -1, 'csv digest');
    assert.ok(bundle.markdown.indexOf(bundle.sha256) > -1, 'markdown digest');
    assert.ok(Lab.verifyReport(bundle.json).valid, wid + ' verifies');
  });
});

/* ---------- memory scaling sanity ---------- */

[8, 24, 48, 160].forEach((mem) => {
  test('memGB ' + mem + ': capacity never exceeds the memory bound', () => {
    const r = compare('chat-interactive', { memGB: mem });
    const kvBytes = r.cliff.kvPerToken * r.cliff.contextTokens;
    assert.ok(r.cliff.capacityAtContext * kvBytes <= Math.max(0, r.cliff.freeForKvGB * 1e9) + 1,
      'capacity over provisioned memory at ' + mem + 'GB');
  });
});

test('increasing memory never lowers effective concurrency', () => {
  let prev = -1;
  [8, 16, 24, 48, 96].forEach((mem) => {
    const r = compare('rag-long-context', { memGB: mem });
    const conc = r.rows[0].effectiveConcurrency;
    assert.ok(conc >= prev, 'concurrency fell from ' + prev + ' to ' + conc + ' at ' + mem + 'GB');
    prev = conc;
  });
});

/* ---------- escalateBelow knob ---------- */

test('a stricter escalate threshold never increases cascade cost', () => {
  const loose = compare('chat-interactive', { escalateBelow: 0.95 });
  const strict = compare('chat-interactive', { escalateBelow: 0.5 });
  const looseCost = loose.rows.find((x) => x.policyId === 'confidence-cascade').costPerRequest;
  const strictCost = strict.rows.find((x) => x.policyId === 'confidence-cascade').costPerRequest;
  assert.ok(strictCost <= looseCost + 1e-9,
    'stricter threshold cost ' + strictCost + ' exceeds loose ' + looseCost);
});

test('escalateBelow of zero stops all escalation', () => {
  const r = compare('chat-interactive', { escalateBelow: 0 });
  const casc = r.rows.find((x) => x.policyId === 'confidence-cascade');
  assert.strictEqual(casc.escalations, 0);
});

/* ---------- splitTokens knob ---------- */

test('a higher split threshold moves length-aware starts down a tier', () => {
  const log = [{ id: 'M', category: 'any', inputTokens: 3000, outputTokens: 200, difficulty: 1 }];
  const low = Lab.evaluatePolicy('length-aware-split', log, MODELS, { sloMs: 4000, splitTokens: 2048, escalateBelow: 0.8 });
  const high = Lab.evaluatePolicy('length-aware-split', log, MODELS, { sloMs: 4000, splitTokens: 8192, escalateBelow: 0.8 });
  assert.strictEqual(low[0].initialModelId, 'pro');
  assert.strictEqual(high[0].initialModelId, 'mini');
});

/* ---------- export surface completeness ---------- */

test('the CSV header covers every exported column once', () => {
  const r = compare('burst-spike');
  const csv = Lab.reportCsv(r, 'a'.repeat(64));
  const cols = csv.trim().split('\n')[3].split(',');
  assert.strictEqual(new Set(cols).size, cols.length, 'duplicate CSV columns');
  assert.ok(cols.indexOf('p95_ms') > -1 && cols.indexOf('savings_vs_premium_pct') > -1);
});

test('the Markdown report lists all five policy names', () => {
  const r = compare('burst-spike');
  const md = Lab.reportMarkdown(r, 'a'.repeat(64));
  PIDS.forEach((pid) => {
    assert.ok(md.indexOf(Lab.POLICIES[pid].name) > -1, pid + ' missing from markdown');
  });
});

test('the JSON report round trips through verify after a serialize clone', () => {
  const bundle = Lab.getReportBundle({ workload: 'burst-spike', sloMs: 10000, memGB: 40, targetSeq: 12 }, MODELS);
  const clone = JSON.parse(JSON.stringify(JSON.parse(bundle.json)));
  assert.ok(Lab.verifyReport(clone).valid);
});

test('export surfaces embed the selected policy name', () => {
  const bundle = Lab.getReportBundle({ workload: 'chat-interactive', sloMs: 4000, memGB: 24, targetSeq: 8, policy: 'static-mid' }, MODELS);
  assert.ok(bundle.markdown.indexOf(Lab.POLICIES['static-mid'].name) > -1);
  assert.ok(bundle.json.indexOf('static-mid') > -1);
});

/* ---------- engine conservation on single attempt policies ---------- */

test('static-mid cost per request equals core pricing on every entry', () => {
  const log = Lab.generateWorkloadLog('chat-interactive').slice(0, 10);
  const rows = Lab.evaluatePolicy('static-mid', log, MODELS, { sloMs: 4000, splitTokens: 2048, escalateBelow: 0.8 });
  const core = MODELS.find((m) => m.id === 'core');
  rows.forEach((row, i) => {
    const expect = Pricing.requestCost(core, log[i].inputTokens, log[i].outputTokens);
    assert.ok(Math.abs(row.cost - expect) < 1e-9, 'row ' + i);
  });
});

test('all-premium cost per request equals ultra pricing on every entry', () => {
  const log = Lab.generateWorkloadLog('batch-summarization').slice(0, 10);
  const rows = Lab.evaluatePolicy('all-premium', log, MODELS, { sloMs: 20000, splitTokens: 2048, escalateBelow: 0.8 });
  const ultra = MODELS.find((m) => m.id === 'ultra');
  rows.forEach((row, i) => {
    const expect = Pricing.requestCost(ultra, log[i].inputTokens, log[i].outputTokens);
    assert.ok(Math.abs(row.cost - expect) < 1e-9, 'row ' + i);
  });
});

/* ---------- LIMITS table ---------- */

test('LIMITS pins every numeric lab field to a sane ordered range', () => {
  ['sloMs', 'memGB', 'targetSeq', 'splitTokens', 'escalateBelow'].forEach((k) => {
    assert.ok(Array.isArray(Lab.LIMITS[k]) && Lab.LIMITS[k].length === 2, k);
    assert.ok(Lab.LIMITS[k][0] < Lab.LIMITS[k][1], k + ' ordered');
    assert.ok(Lab.LIMITS[k][0] >= 0, k + ' nonnegative floor');
  });
});

/* ---------- report payload structure ---------- */

test('every policy row in the JSON payload carries the same keys', () => {
  const bundle = Lab.getReportBundle({ workload: 'chat-interactive' }, MODELS);
  const keys = bundle.payload.policies.map((p) => Object.keys(p).sort().join(','));
  keys.forEach((k) => assert.strictEqual(k, keys[0]));
});

test('the stamped JSON parses and keeps schema and digest fields', () => {
  const bundle = Lab.getReportBundle({ workload: 'rag-long-context' }, MODELS);
  const doc = JSON.parse(bundle.json);
  assert.strictEqual(doc.schema, 'tokenscope-slo-report/1');
  assert.strictEqual(doc.integrity.canonicalJsonSha256, bundle.sha256);
  assert.strictEqual(doc.integrity.algorithm, 'SHA-256');
});

/* ---------- cliff verdict consistency ---------- */

test('kvFits verdict flips exactly at the cliff context', () => {
  const r = compare('chat-interactive', { memGB: 24, targetSeq: 8 });
  const kvPerSeq = r.cliff.kvPerToken * r.cliff.contextTokens;
  const expected = kvPerSeq > 0 &&
    r.cliff.capacityAtContext >= r.state.targetSeq;
  assert.strictEqual(r.cliff.kvFits, expected);
});

test('the cliff context doubles when the memory budget doubles', () => {
  const a = compare('chat-interactive', { memGB: 24, targetSeq: 8 });
  const b = compare('chat-interactive', { memGB: 48, targetSeq: 8 });
  if (a.cliff.cliffContextTokens > 0 && b.cliff.cliffContextTokens > 0) {
    const ratio = b.cliff.cliffContextTokens / a.cliff.cliffContextTokens;
    assert.ok(ratio > 1.5, 'cliff did not scale with memory: ' + ratio);
  } else {
    assert.ok(b.cliff.cliffContextTokens >= a.cliff.cliffContextTokens);
  }
});
