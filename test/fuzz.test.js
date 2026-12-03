'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');

const Memory = require('../js/engine/memory.js');
const Pricing = require('../js/engine/pricing.js');
const Queue = require('../js/engine/queue.js');
const Random = require('../js/engine/random.js');
const Routing = require('../js/engine/routing.js');

const DEFAULT_FUZZ_SEED = 20261127;

function fuzzSeed() {
  const raw = process.env.FUZZ_SEED;
  if (raw === undefined) return DEFAULT_FUZZ_SEED;
  if (!/^-?\d+$/.test(raw)) throw new Error('FUZZ_SEED must be an integer');
  const seed = Number(raw);
  if (!Number.isSafeInteger(seed)) throw new Error('FUZZ_SEED must be a safe integer');
  return seed;
}

function close(actual, expected, tolerance = 1e-9) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} differs from ${expected}`);
}

test('fast-check seeded random streams are deterministic and stay inside [0, 1)', () => {
  fc.assert(fc.property(fc.integer({ min: 0, max: 0xffffffff }), (seed) => {
    const first = Random.mulberry32(seed);
    const second = Random.mulberry32(seed);
    for (let index = 0; index < 12; index += 1) {
      const value = first();
      assert.equal(value, second());
      assert.ok(value >= 0 && value < 1, `generator emitted ${value}`);
    }
  }), { seed: fuzzSeed(), numRuns: 100 });
});

test('fast-check hostile pricing quantities never mint negative or non-finite costs', () => {
  const hostileQuantity = fc.oneof(
    fc.integer({ min: -1000000, max: 1000000 }),
    fc.constant(Number.NaN),
    fc.constant(Number.POSITIVE_INFINITY),
    fc.constant(Number.NEGATIVE_INFINITY)
  );
  fc.assert(fc.property(hostileQuantity, hostileQuantity, hostileQuantity, hostileQuantity,
    (inputPrice, outputPrice, inputTokens, outputTokens) => {
      const cost = Pricing.requestCost(
        { inputPerMillion: inputPrice, outputPerMillion: outputPrice },
        inputTokens,
        outputTokens
      );
      assert.ok(Number.isFinite(cost), `cost was not finite: ${cost}`);
      assert.ok(cost >= 0, `cost was negative: ${cost}`);
    }
  ), { seed: fuzzSeed(), numRuns: 100 });

  fc.assert(fc.property(
    fc.integer({ min: 0, max: 100000 }),
    fc.integer({ min: 1, max: 100000 }),
    fc.integer({ min: 0, max: 100000 }),
    fc.integer({ min: 0, max: 1000 }),
    (inputTokens, extraTokens, outputTokens, inputPrice) => {
      const model = { inputPerMillion: inputPrice, outputPerMillion: 0 };
      const cheaper = Pricing.requestCost(model, inputTokens, outputTokens);
      const dearer = Pricing.requestCost(model, inputTokens + extraTokens, outputTokens);
      assert.ok(dearer >= cheaper, `cost decreased as tokens increased: ${cheaper} -> ${dearer}`);
    }
  ), { seed: fuzzSeed(), numRuns: 100 });
});

test('fast-check memory fit reports stay finite, nonnegative and internally consistent', () => {
  const dimension = fc.integer({ min: 0, max: 512 });
  const quant = fc.constantFrom('fp16', 'bf16', 'int8', 'int4', 'unknown');
  fc.assert(fc.property(
    fc.integer({ min: 0, max: 200 }),
    dimension,
    dimension,
    dimension,
    fc.integer({ min: 0, max: 100000 }),
    quant,
    quant,
    fc.integer({ min: 0, max: 2000 }),
    (paramsBillions, layers, kvHeads, headDim, contextTokens, weightQuant, kvQuant, budgetGB) => {
      const report = Memory.fitReport({
        paramsBillions, layers, kvHeads, headDim, contextTokens, weightQuant, kvQuant, budgetGB
      });
      for (const [key, value] of Object.entries({
        kvBytesPerTokenValue: report.kvBytesPerTokenValue,
        kvPerSequenceBytes: report.kvPerSequenceBytes,
        weightsBytes: report.weightsBytes,
        freeForKvBytes: report.freeForKvBytes,
        maxSequences: report.maxSequences
      })) {
        assert.ok(Number.isFinite(value), `${key} was not finite`);
        assert.ok(value >= 0, `${key} was negative`);
      }
      const budgetBytes = budgetGB * 1e9;
      close(report.freeForKvBytes, Math.max(0, budgetBytes - report.weightsBytes), 1e-6);
      assert.equal(Number.isInteger(report.maxSequences), true);
      assert.equal(report.fits, report.weightsBytes <= budgetBytes && report.maxSequences >= 1);
    }
  ), { seed: fuzzSeed(), numRuns: 100 });
});

test('fast-check queue simulations are deterministic and preserve timing invariants', () => {
  fc.assert(fc.property(
    fc.integer({ min: 1, max: 50 }),
    fc.integer({ min: 1, max: 200 }),
    fc.integer({ min: 1, max: 4 }),
    fc.integer({ min: 1, max: 20 }),
    fc.integer({ min: 0, max: 0xffffffff }),
    (rateTenths, serviceHundredths, batchSize, maxRequests, seed) => {
      const service = serviceHundredths / 100;
      const options = {
        arrivalRatePerSec: rateTenths / 10,
        serviceSecondsPerRequest: service,
        batchSize,
        maxRequests,
        seed
      };
      const first = Queue.simulateQueue(options);
      const second = Queue.simulateQueue(options);
      assert.deepEqual(first, second);
      assert.ok(first.count <= maxRequests);
      for (const completion of first.completions) {
        assert.ok(completion.start >= completion.arrival - 1e-9, 'service started before arrival');
        close(completion.end - completion.start, service, 1e-9);
        assert.ok(completion.wait >= -1e-9, 'negative queue wait');
        close(completion.sojourn - completion.wait, service, 1e-9);
      }
      if (first.count > 1) {
        assert.ok(first.p50 <= first.p95 + 1e-9, `p50 ${first.p50} exceeded p95 ${first.p95}`);
      }
      if (first.utilization !== null) {
        assert.ok(first.utilization >= 0 && first.utilization <= 1 + 1e-9, `bad utilization ${first.utilization}`);
      }
      if (first.throughput !== null) assert.ok(first.throughput >= 0);
    }
  ), { seed: fuzzSeed(), numRuns: 100 });
});

test('fast-check route replay chains only escalate upward and preserve cost and success invariants', () => {
  const models = [
    { id: 'lite', tier: 1, inputPerMillion: 10, outputPerMillion: 20, tokensPerSecond: 80 },
    { id: 'mid', tier: 2, inputPerMillion: 30, outputPerMillion: 60, tokensPerSecond: 50 },
    { id: 'max', tier: 3, inputPerMillion: 90, outputPerMillion: 180, tokensPerSecond: 25 }
  ];
  const byId = Object.fromEntries(models.map((model) => [model.id, model]));
  fc.assert(fc.property(
    fc.integer({ min: 0, max: 5000 }),
    fc.integer({ min: 0, max: 2000 }),
    fc.integer({ min: 0, max: 4 }),
    fc.integer({ min: 0, max: 0xffffffff }),
    fc.constantFrom('qa', 'code', 'math'),
    (inputTokens, outputTokens, difficulty, seed, category) => {
      const entry = { id: `entry-${seed}`, category, difficulty, inputTokens, outputTokens };
      const options = { defaultModelId: 'lite', escalateBelow: 0.75, jitter: 0, seed };
      const row = Routing.replayEntry(entry, models, [], options);
      const repeat = Routing.replayEntry(entry, models, [], options);
      assert.deepEqual(row, repeat);
      assert.ok(row.attempts >= 1 && row.attempts <= models.length);
      assert.equal(row.chain.length, row.attempts);
      let previousTier = 0;
      let expectedCost = 0;
      for (const modelId of row.chain) {
        const model = byId[modelId];
        assert.ok(model, `unknown routed model ${modelId}`);
        assert.ok(model.tier >= previousTier, 'route escalated to a lower tier');
        previousTier = model.tier;
        expectedCost += Pricing.requestCost(model, inputTokens, outputTokens);
      }
      close(row.cost, expectedCost, 2e-9);
      assert.equal(row.success, byId[row.finalModelId].tier >= difficulty);
      assert.ok(row.confidence >= 0.01 && row.confidence <= 0.99, `bad confidence ${row.confidence}`);
    }
  ), { seed: fuzzSeed(), numRuns: 100 });
});
