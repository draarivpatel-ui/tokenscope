'use strict';
/*
 * November 2026 revamp regression probes. Each test pins a boundary or
 * integrity behavior that the original suite did not cover.
 */
const test = require('node:test');
const assert = require('node:assert');
const Pricing = require('../js/engine/pricing.js');
const SloLab = require('../js/engine/slo-lab.js');
const Fixtures = require('../js/engine/fixtures.js');

const MODELS = Fixtures.MODELS;
const BASE = {
  workload: 'chat-interactive', sloMs: 4000, memGB: 24,
  targetSeq: 8, splitTokens: 2048, escalateBelow: 0.8,
  policy: 'slo-guarded-cascade', tab: 'lab'
};

test('fastestModel refuses throughput values that cannot produce a latency', () => {
  const invalid = [
    { id: 'negative', name: 'Negative', tier: 0, tokensPerSecond: -10 },
    { id: 'zero', name: 'Zero', tier: 1, tokensPerSecond: 0 },
    { id: 'infinite', name: 'Infinite', tier: 2, tokensPerSecond: Infinity }
  ];
  assert.strictEqual(Pricing.fastestModel(invalid), null);
});

test('sloGuardedReplay returns null instead of crashing with no usable models', () => {
  assert.strictEqual(
    SloLab.sloGuardedReplay({ inputTokens: 100, outputTokens: 20, difficulty: 1 }, [], { sloMs: 4000, escalateBelow: 0.8 }),
    null
  );
});

test('runComparison ignores null model entries instead of crashing', () => {
  const mixed = [null, MODELS[0], undefined, MODELS[1]];
  assert.doesNotThrow(() => SloLab.runComparison(BASE, mixed));
  const report = SloLab.runComparison(BASE, mixed);
  assert.ok(report.rows.every((row) => row.requests > 0));
});

test('runComparison makes no recommendation when there are no models or requests', () => {
  const report = SloLab.runComparison(BASE, []);
  assert.ok(report.rows.every((row) => row.requests === 0));
  assert.strictEqual(report.recommendedPolicyId, null);
});

test('verifyReport rejects an added top level __proto__ property', () => {
  const bundle = SloLab.getReportBundle(BASE, MODELS);
  const tamperedText = '{"__proto__":{"injected":true},' + bundle.json.trim().slice(1);
  const checked = SloLab.verifyReport(tamperedText);
  assert.strictEqual(checked.valid, false);
});

test('share hashes round trip a nondefault length aware split threshold', () => {
  const state = Object.assign({}, BASE, { splitTokens: 4096, policy: 'length-aware-split' });
  const decoded = SloLab.decodeStateHash(SloLab.encodeStateHash(state));
  assert.strictEqual(decoded.splitTokens, 4096);
});

test('the length aware split threshold is exposed as a labeled page control', () => {
  const fs = require('node:fs');
  const html = fs.readFileSync(__dirname + '/../index.html', 'utf8');
  const app = fs.readFileSync(__dirname + '/../js/app.js', 'utf8');
  assert.match(html, /<label for="lab-split">/);
  assert.match(html, /id="lab-split"/);
  assert.ok(app.includes("$('lab-split')"));
});
