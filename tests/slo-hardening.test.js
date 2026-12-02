'use strict';
/*
 * TokenScope hostile-input tests for the SLO and Pareto lab.
 * Every public lab function is probed with adversarial values:
 * NaN, Infinity, -0, negative prices, __proto__ keys, formula-injection
 * strings, and malformed #ts= hashes. Nothing may throw, hang, or
 * produce executable spreadsheet output.
 */
const test = require('node:test');
const assert = require('node:assert');
const Lab = require('../js/engine/slo-lab.js');
const Fixtures = require('../js/engine/fixtures.js');
const Pricing = require('../js/engine/pricing.js');
const Memory = require('../js/engine/memory.js');

const MODELS = Fixtures.MODELS;
const BASE = { workload: 'chat-interactive', sloMs: 4000, memGB: 24, targetSeq: 8, splitTokens: 2048, escalateBelow: 0.8, policy: 'static-mid', tab: 'lab' };

const POISON_NUMBERS = [NaN, Infinity, -Infinity, -0, -1, 0, 1e308, -1e308, 'abc', null, undefined, {}, [], true];
const POISON_STRINGS = ['', 'x', '__proto__', 'constructor', '=CMD()', '"]};</script><script>alert(1)</script>', '\n\r\t', '💣'];

/* ---------- normalizeState never throws ---------- */

POISON_NUMBERS.forEach((v) => {
  test('normalizeState survives ' + JSON.stringify(String(v)) + ' as a whole state', () => {
    assert.doesNotThrow(() => Lab.normalizeState(v));
    const s = Lab.normalizeState(v);
    Lab.POLICY_IDS.forEach(() => {}); // no-op keeps structure
    assert.strictEqual(typeof s, 'object');
  });
});

POISON_NUMBERS.forEach((v) => {
  test('normalizeState cleans ' + JSON.stringify(String(v)) + ' in every numeric field', () => {
    const s = Lab.normalizeState({ sloMs: v, memGB: v, targetSeq: v, splitTokens: v, escalateBelow: v });
    ['sloMs', 'memGB', 'targetSeq', 'splitTokens', 'escalateBelow'].forEach((k) => {
      assert.ok(isFinite(s[k]), k + ' not finite for ' + String(v));
      assert.ok(s[k] >= 0, k + ' negative for ' + String(v));
    });
    assert.ok(!Object.is(s.sloMs, -0) || s.sloMs >= 0);
  });
});

POISON_STRINGS.forEach((v) => {
  test('normalizeState rejects ' + JSON.stringify(v) + ' as workload, policy and tab', () => {
    const s = Lab.normalizeState({ workload: v, policy: v, tab: v });
    assert.ok(Lab.WORKLOAD_IDS.indexOf(s.workload) !== -1);
    assert.ok(Lab.POLICY_IDS.indexOf(s.policy) !== -1);
    assert.strictEqual(s.tab, 'planner');
  });
});

test('normalizeState rejects object and array enum values', () => {
  const s = Lab.normalizeState({ workload: { id: 'x' }, policy: [1], tab: { toString: function () { return 'lab'; } } });
  assert.strictEqual(s.workload, 'chat-interactive');
  assert.strictEqual(s.policy, 'slo-guarded-cascade');
  assert.strictEqual(s.tab, 'planner');
});

/* ---------- runComparison on hostile states ---------- */

test('runComparison produces finite rows for every poison sloMs', () => {
  POISON_NUMBERS.forEach((v) => {
    const r = Lab.runComparison({ workload: 'chat-interactive', sloMs: v, memGB: 24, targetSeq: 8 }, MODELS);
    r.rows.forEach((row) => {
      assert.ok(isFinite(row.costPerRequest), 'cost not finite at slo=' + String(v));
      assert.ok(isFinite(row.p95Ms), 'p95 not finite at slo=' + String(v));
      assert.ok(row.sloAttainment >= 0 && row.sloAttainment <= 1);
    });
  });
});

test('runComparison produces finite rows for every poison memGB', () => {
  POISON_NUMBERS.forEach((v) => {
    const r = Lab.runComparison({ workload: 'chat-interactive', sloMs: 4000, memGB: v, targetSeq: 8 }, MODELS);
    r.rows.forEach((row) => {
      assert.ok(isFinite(row.p95Ms), 'p95 not finite at mem=' + String(v));
      assert.ok(row.effectiveConcurrency >= 1, 'concurrency < 1 at mem=' + String(v));
    });
  });
});

test('runComparison survives zero requests per day and hostile token counts', () => {
  assert.doesNotThrow(() => Lab.runComparison({ workload: 'chat-interactive', sloMs: 4000, memGB: 24, targetSeq: 8, splitTokens: -9 }, MODELS));
  const r = Lab.runComparison({ workload: 'chat-interactive', sloMs: 4000, memGB: 24, targetSeq: 8 }, []);
  // no models: empty rows, no crash
  assert.ok(Array.isArray(r.rows));
});

test('runComparison with negative priced models never yields NaN costs', () => {
  const weird = MODELS.map((m) => Object.assign({}, m, { inputPerMillion: -5, outputPerMillion: -7 }));
  const r = Lab.runComparison(BASE, weird);
  r.rows.forEach((row) => {
    assert.ok(isFinite(row.totalCost), row.policyId);
    assert.ok(isFinite(row.savingsVsPremiumPct), row.policyId);
  });
});

test('runComparison with missing tier and latency fields stays finite', () => {
  const sparse = [{ id: 'ghost', name: 'Ghost' }];
  const r = Lab.runComparison(BASE, sparse);
  r.rows.forEach((row) => {
    assert.ok(isFinite(row.p95Ms) || row.p95Ms === 0, row.policyId + ' p95');
  });
});

/* ---------- evaluatePolicy on hostile entries ---------- */

test('evaluatePolicy never throws on hostile log entries', () => {
  const ctx = { sloMs: 4000, splitTokens: 2048, escalateBelow: 0.8 };
  const hostile = [
    { id: 'a', inputTokens: NaN, outputTokens: Infinity, difficulty: -1 },
    { id: 'b', inputTokens: -0, outputTokens: -0, difficulty: 99 },
    { id: 'c', inputTokens: null, outputTokens: 'x', difficulty: NaN },
    { id: 'd', inputTokens: 1e12, outputTokens: 1e12, difficulty: 0 }
  ];
  Lab.POLICY_IDS.forEach((pid) => {
    assert.doesNotThrow(() => Lab.evaluatePolicy(pid, hostile, MODELS, ctx), pid);
  });
});

test('sloGuardedReplay never throws on hostile entries and hostile ctx', () => {
  const entries = [
    { inputTokens: NaN, outputTokens: NaN, difficulty: NaN },
    { inputTokens: -5, outputTokens: -5, difficulty: -5 },
    null, undefined, {}
  ];
  entries.forEach((e) => {
    assert.doesNotThrow(() => Lab.sloGuardedReplay(e || {}, MODELS, { sloMs: NaN, escalateBelow: NaN }));
  });
});

test('sloGuardedPick handles hostile entries and empty model lists', () => {
  assert.strictEqual(Lab.sloGuardedPick({ outputTokens: NaN }, MODELS, { sloMs: NaN }), 'nano');
  assert.strictEqual(Lab.sloGuardedPick({ outputTokens: 1e12 }, MODELS, { sloMs: 1e12 }), 'nano');
  assert.strictEqual(Lab.sloGuardedPick({}, [], { sloMs: 4000 }), null);
});

/* ---------- codec abuse ---------- */

const BAD_HASHES = [
  null, undefined, '', '#', '#ts', '#ts=', '#ts= ', '#ts==',
  'ts=abc', '##ts=abc', '#ts=a'.repeat(3),
  '#ts=' + 'A'.repeat(10000),
  '#ts=!!!!****',
  '#ts=' + Buffer.from('{"v":1').toString('base64'),
  '#ts=' + Buffer.from('\x00\x01\x02').toString('base64')
];

BAD_HASHES.forEach((h, i) => {
  test('decodeStateHash fails closed on bad hash ' + i, () => {
    assert.strictEqual(Lab.decodeStateHash(h), null);
  });
});

test('decodeStateHash drops hostile keys but keeps the defaults', () => {
  const payload = { v: 1, w: '=CMD()', pol: '__proto__', tab: '<script>', slo: 'NaN' };
  const d = Lab.decodeStateHash('#ts=' + Lab.b64urlEncode(JSON.stringify(payload)));
  assert.ok(d);
  assert.strictEqual(d.workload, 'chat-interactive');
  assert.strictEqual(d.policy, 'slo-guarded-cascade');
  assert.strictEqual(d.tab, 'planner');
  assert.ok(isFinite(d.sloMs));
});

test('the codec never throws on a hostile state object at encode time', () => {
  assert.doesNotThrow(() => Lab.encodeStateHash({ sloMs: { a: 1 }, policy: function () {}, tab: Symbol ? undefined : 'x' }));
  assert.doesNotThrow(() => Lab.encodeStateHash(null));
  assert.doesNotThrow(() => Lab.encodeStateHash(new Set([1, 2, 3])));
  const h = Lab.encodeStateHash({ workload: 'bogus', tab: 'bogus' });
  const d = Lab.decodeStateHash(h);
  assert.strictEqual(d.workload, 'chat-interactive');
  assert.strictEqual(d.tab, 'planner');
});

/* ---------- formula injection in exports ---------- */

test('a formula-injection policy name cannot break out of its CSV cell', () => {
  const r = Lab.runComparison(BASE, MODELS);
  r.rows[0].name = '=CMD()';
  const csv = Lab.reportCsv(r, 'a'.repeat(64));
  const line = csv.trim().split('\n').find((l) => l.indexOf('CMD') > -1);
  assert.ok(line.indexOf('\'=CMD') > -1, 'formula cell not quoted: ' + line);
});

test('formula-injection strings inside the digest header stay inert', () => {
  const bundle = Lab.getReportBundle(BASE, MODELS);
  bundle.csv.split('\n').forEach((line) => {
    assert.ok(!/^[=+\-@](?!\')/.test(line), 'line starts with formula char: ' + line);
  });
});

test('csvTextCell prefixes control-smuggled formula triggers', () => {
  assert.strictEqual(Lab.csvTextCell('\x01=cmd'), '"\'\x01=cmd"');
  assert.strictEqual(Lab.csvTextCell('\x1f+sum(1,2)'), '"\'\x1f+sum(1,2)"');
  assert.strictEqual(Lab.csvTextCell('\x7f@x'), '"\'\x7f@x"');
});

test('markdown export escapes pipes in workload names', () => {
  const r = Lab.runComparison(BASE, MODELS);
  r.workload = Object.assign({}, r.workload, { name: 'Bad | Name' });
  const md = Lab.reportMarkdown(r, 'a'.repeat(64));
  assert.ok(md.indexOf('Bad \\| Name') > -1, 'pipe not escaped');
});

/* ---------- verifyReport structural abuse ---------- */

test('verifyReport rejects wrong typed integrity fields', () => {
  assert.strictEqual(Lab.verifyReport({ integrity: { algorithm: 5, canonicalJsonSha256: 'x' } }).valid, false);
  assert.strictEqual(Lab.verifyReport({ integrity: { algorithm: 'SHA-256' } }).valid, false);
  assert.strictEqual(Lab.verifyReport({ integrity: 'SHA-256' }).valid, false);
  assert.strictEqual(Lab.verifyReport({ integrity: [] }).valid, false);
});

test('verifyReport on an array stamped object fails closed', () => {
  const bundle = Lab.getReportBundle(BASE, MODELS);
  const bad = Object.assign([], bundle.stamped);
  assert.strictEqual(Lab.verifyReport(bad).valid, false);
});

test('verifyReport survives a payload embedding its own nested integrity key', () => {
  const bundle = Lab.getReportBundle(BASE, MODELS);
  const tampered = JSON.parse(bundle.json);
  tampered.workload = { integrity: { algorithm: 'SHA-256', canonicalJsonSha256: 'x' } };
  assert.strictEqual(Lab.verifyReport(tampered).valid, false);
});

test('verifyReport does not mutate the input object', () => {
  const bundle = Lab.getReportBundle(BASE, MODELS);
  const copy = JSON.parse(bundle.json);
  const before = JSON.stringify(copy);
  Lab.verifyReport(copy);
  assert.strictEqual(JSON.stringify(copy), before);
});

/* ---------- paretoFrontier abuse ---------- */

test('paretoFrontier never throws on hostile point lists', () => {
  [[undefined], [null], [{ policyId: 'x' }], [{ cost: 'a', p95: 'b', policyId: 'c' }],
    [{ cost: -5, p95: -5, policyId: 'd' }], 'nope', 42].forEach((pts, i) => {
    assert.doesNotThrow(() => Lab.paretoFrontier(pts), 'case ' + i);
  });
  assert.deepStrictEqual(Lab.paretoFrontier([{ cost: -5, p95: -5, policyId: 'd' }]), ['d']);
});

/* ---------- sha256Hex and helpers on hostile input ---------- */

test('sha256Hex coerces non string input without throwing', () => {
  assert.doesNotThrow(() => Lab.sha256Hex(null));
  assert.doesNotThrow(() => Lab.sha256Hex(undefined));
  assert.doesNotThrow(() => Lab.sha256Hex(12345));
  assert.doesNotThrow(() => Lab.sha256Hex({ a: 1 }));
  assert.strictEqual(Lab.sha256Hex(null), Lab.sha256Hex('null'));
});

test('b64url round trip survives unicode and control characters', () => {
  const s = '{"v":1,"w":"\u00e9\u2014\u0001"}';
  assert.strictEqual(Lab.b64urlDecode(Lab.b64urlEncode(s)), s);
  assert.strictEqual(Lab.b64urlDecode('!!notb64!!'), null);
  assert.strictEqual(Lab.b64urlDecode(''), '');
  assert.strictEqual(Lab.b64urlDecode('a'), null); // invalid length class
});

test('b64url rejects noncanonical trailing bits', () => {
  assert.strictEqual(Lab.b64urlDecode('QQ'), 'A');
  assert.strictEqual(Lab.b64urlDecode('YWI'), 'ab');
  assert.strictEqual(Lab.b64urlDecode('QR'), null);
  assert.strictEqual(Lab.b64urlDecode('YWJ'), null);
});

test('canonicalJson handles cycles only as far as JSON.stringify does', () => {
  const cyc = {};
  cyc.self = cyc;
  assert.throws(() => Lab.canonicalJson(cyc));
});

/* ---------- engine file hygiene ---------- */

test('slo-lab.js contains no network calls, eval or innerHTML', () => {
  const fs = require('fs');
  const src = fs.readFileSync(__dirname + '/../js/engine/slo-lab.js', 'utf8');
  assert.ok(!/fetch\s*\(|XMLHttpRequest|import\s*\(|eval\s*\(|innerHTML|http:\/\//.test(src), 'forbidden construct in slo-lab.js');
});

test('slo-lab.js contains no em or en dashes', () => {
  const fs = require('fs');
  const src = fs.readFileSync(__dirname + '/../js/engine/slo-lab.js', 'utf8');
  assert.ok(src.indexOf('\u2014') === -1 && src.indexOf('\u2013') === -1, 'dash found in slo-lab.js');
});

test('index.html includes the lab script before app.js', () => {
  const fs = require('fs');
  const html = fs.readFileSync(__dirname + '/../index.html', 'utf8');
  const labIdx = html.indexOf('js/engine/slo-lab.js');
  const appIdx = html.indexOf('js/app.js');
  assert.ok(labIdx > -1, 'lab script missing');
  assert.ok(appIdx > labIdx, 'app.js must load after slo-lab.js');
});

test('index.html hosts every lab DOM id app.js renders into', () => {
  const fs = require('fs');
  const html = fs.readFileSync(__dirname + '/../index.html', 'utf8');
  const app = fs.readFileSync(__dirname + '/../js/app.js', 'utf8');
  const ids = new Set();
  const re = /\$\('(lab-[a-z-]+)'\)/g;
  let m;
  while ((m = re.exec(app)) !== null) { ids.add(m[1]); }
  ids.forEach((id) => {
    assert.ok(html.indexOf('id="' + id + '"') > -1, 'missing #' + id + ' in index.html');
  });
  assert.ok(ids.size >= 20, 'expected at least 20 lab ids, got ' + ids.size);
});

test('app.js still contains no em or en dashes after the lab wiring', () => {
  const fs = require('fs');
  const src = fs.readFileSync(__dirname + '/../js/app.js', 'utf8');
  assert.ok(src.indexOf('\u2014') === -1 && src.indexOf('\u2013') === -1);
});
