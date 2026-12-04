'use strict';
/* Hostile-input and hardening coverage for the TokenScope engines and the
   index.html surface: numeric sanitization, escalation threshold clamping,
   fail closed behavior, CSP, WCAG, and repository hygiene. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const IDX = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const CSS = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');
const APP = fs.readFileSync(path.join(ROOT, 'js/app.js'), 'utf8');
const Pricing = require('../js/engine/pricing.js');
const Memory = require('../js/engine/memory.js');
const Queue = require('../js/engine/queue.js');
const Fixtures = require('../js/engine/fixtures.js');
const Routing = require('../js/engine/routing.js');
const Random = require('../js/engine/random.js');

const MODELS = Fixtures.MODELS;

/* ---------- pricing guards ---------- */

test('requestCost cleans negative token counts to zero', () => {
  assert.equal(Pricing.requestCost(MODELS[0], -500, -500), 0);
});

test('requestCost cleans NaN and Infinity token counts to zero', () => {
  assert.equal(Pricing.requestCost(MODELS[0], NaN, Infinity), 0);
  assert.equal(Pricing.requestCost(MODELS[0], 'abc', undefined), 0);
});

test('requestCost cleans negative model prices to zero', () => {
  const evil = { inputPerMillion: -5, outputPerMillion: -5 };
  assert.equal(Pricing.requestCost(evil, 1000, 1000), 0);
});

test('requestCost of NaN model prices stays zero', () => {
  assert.equal(Pricing.requestCost({ inputPerMillion: NaN, outputPerMillion: NaN }, 1000, 1000), 0);
});

test('requestLatencySeconds returns null when decode rate is unusable', () => {
  assert.equal(Pricing.requestLatencySeconds({ ttftMs: 100, tokensPerSecond: 0 }, 500), null);
  assert.equal(Pricing.requestLatencySeconds({ ttftMs: 100, tokensPerSecond: -5 }, 500), null);
  assert.equal(Pricing.requestLatencySeconds({ ttftMs: 100, tokensPerSecond: NaN }, 500), null);
  assert.equal(Pricing.requestLatencySeconds({ ttftMs: 100, tokensPerSecond: Infinity }, 500), null);
});

test('requestLatencySeconds clamps negative TTFT and output tokens to zero', () => {
  assert.equal(Pricing.requestLatencySeconds({ ttftMs: -50, tokensPerSecond: 100 }, -10), 0);
});

test('requestLatencySeconds of a valid model is a finite positive', () => {
  const v = Pricing.requestLatencySeconds(MODELS[0], 500);
  assert.ok(isFinite(v) && v > 0);
});

test('monthlyCost cleans negative request rates to zero', () => {
  assert.equal(Pricing.monthlyCost(MODELS[0], -100, 1000, 500, 30), 0);
  assert.equal(Pricing.monthlyCost(MODELS[0], NaN, 1000, 500, 30), 0);
});

test('monthlyCost falls back to thirty days on zero or negative days', () => {
  const a = Pricing.monthlyCost(MODELS[0], 100, 1000, 500, 0);
  const b = Pricing.monthlyCost(MODELS[0], 100, 1000, 500, 30);
  assert.equal(a, b);
  assert.equal(Pricing.monthlyCost(MODELS[0], 100, 1000, 500, -4), b);
});

test('compareModels carries a null latency instead of Infinity', () => {
  const rows = Pricing.compareModels(
    [{ id: 'x', name: 'X', tier: 0, inputPerMillion: 1, outputPerMillion: 1, ttftMs: 10, tokensPerSecond: 0 }],
    { inputTokens: 100, outputTokens: 100, requestsPerDay: 10, days: 30 });
  assert.equal(rows[0].latencySeconds, null);
});

test('formatUSD never leaks NaN into the page', () => {
  assert.equal(Pricing.formatUSD(NaN), 'n/a');
  assert.equal(Pricing.formatUSD(undefined), 'n/a');
  assert.equal(Pricing.formatUSD(1.5), '$1.5000');
});

/* ---------- routing guards ---------- */

test('an above range global threshold clamps to one', () => {
  const log = Fixtures.makeSyntheticLog(7, 3);
  const r = Routing.replayEntry(log[0], MODELS, [], { escalateBelow: 5 });
  assert.ok(r.attempts <= MODELS.length);
});

test('a below range global threshold clamps to zero', () => {
  const log = Fixtures.makeSyntheticLog(7, 3);
  const r = Routing.replayEntry(log[0], MODELS, [], { escalateBelow: -1 });
  assert.equal(r.attempts, 1);
});

test('a NaN global threshold falls back to 0.75', () => {
  const log = Fixtures.makeSyntheticLog(7, 5);
  const a = Routing.replayEntry(log[0], MODELS, [], { escalateBelow: NaN });
  const b = Routing.replayEntry(log[0], MODELS, [], { escalateBelow: 0.75 });
  assert.deepEqual(a.chain, b.chain);
});

test('a non finite rule threshold means never escalate', () => {
  const log = Fixtures.makeSyntheticLog(7, 5);
  const rules = [{ id: 'r1', category: 'any', minInputTokens: 0, targetModelId: 'nano', escalateBelow: NaN }];
  const r = Routing.replayEntry(log[0], MODELS, rules, { escalateBelow: 0.01 });
  assert.equal(r.attempts, 1);
});

test('confidenceFor fails closed on a missing difficulty', () => {
  assert.equal(Routing.confidenceFor(4, NaN), 0);
  assert.equal(Routing.confidenceFor(0, undefined), 0);
  assert.equal(Routing.confidenceFor(0, Infinity), 0);
});

test('a request without a difficulty escalates to the top tier and fails', () => {
  const r = Routing.replayEntry(
    { id: 'x', category: 'any', inputTokens: 10, outputTokens: 10, difficulty: NaN },
    MODELS, [], { escalateBelow: 0.5 });
  assert.equal(r.finalModelId, 'ultra');
  assert.equal(r.success, false);
});

test('replayEntry cleans hostile token counts inside cost', () => {
  const r = Routing.replayEntry(
    { id: 'x', category: 'any', inputTokens: -100, outputTokens: NaN, difficulty: 0 },
    MODELS, [], { escalateBelow: 0.5 });
  assert.ok(isFinite(r.cost) && r.cost >= 0);
});

test('an unknown default model id falls back to the lowest tier', () => {
  const log = Fixtures.makeSyntheticLog(7, 3);
  const r = Routing.replayEntry(log[0], MODELS, [], { defaultModelId: 'nope', escalateBelow: 1 });
  assert.equal(r.initialModelId, 'nano');
});

test('pickRoute skips a rule whose minimum input is not met', () => {
  const route = Routing.pickRoute(
    { category: 'code', inputTokens: 5 },
    [{ id: 'a', category: 'code', minInputTokens: 100, targetModelId: 'pro' }],
    'nano');
  assert.equal(route.reason, 'default');
  assert.equal(route.modelId, 'nano');
});

test('pickRoute matches the first rule in order', () => {
  const route = Routing.pickRoute(
    { category: 'code', inputTokens: 500 },
    [
      { id: 'a', category: 'code', minInputTokens: 0, targetModelId: 'pro' },
      { id: 'b', category: 'code', minInputTokens: 0, targetModelId: 'ultra' }
    ],
    'nano');
  assert.equal(route.modelId, 'pro');
});

test('replayLog summary stays finite on a log with hostile rows', () => {
  const log = [
    { id: 'a', category: 'any', inputTokens: NaN, outputTokens: -5, difficulty: 2 },
    { id: 'b', category: 'any', inputTokens: 100, outputTokens: 50, difficulty: 1 }
  ];
  const s = Routing.replayLog(log, MODELS, [], { escalateBelow: 0.5 }).summary;
  ['totalCost', 'allPremiumCost', 'allCheapCost', 'successRate', 'escalationRate']
    .forEach((k) => assert.ok(isFinite(s[k]), k));
});

test('replays are deterministic for the same seed', () => {
  const log = Fixtures.makeSyntheticLog(9, 10);
  const a = Routing.replayLog(log, MODELS, [], { escalateBelow: 0.7, jitter: 0.1, seed: 3 });
  const b = Routing.replayLog(log, MODELS, [], { escalateBelow: 0.7, jitter: 0.1, seed: 3 });
  assert.deepEqual(a.rows, b.rows);
});

/* ---------- memory guards ---------- */

test('fitReport fails closed on a hostile config', () => {
  const r = Memory.fitReport({ paramsBillions: NaN, layers: NaN, kvHeads: NaN, headDim: NaN, contextTokens: NaN, weightQuant: 'bogus', kvQuant: 'bogus', budgetGB: NaN });
  assert.equal(typeof r.fits, 'boolean');
});

test('fitReport marks an overweight model as not fitting', () => {
  const r = Memory.fitReport({ paramsBillions: 70, layers: 80, kvHeads: 8, headDim: 128, contextTokens: 8192, weightQuant: 'fp16', kvQuant: 'fp16', budgetGB: 24 });
  assert.equal(r.fits, false);
});

test('buildSteps emits labeled arithmetic for a normal config', () => {
  const steps = Memory.buildSteps({ paramsBillions: 7, layers: 32, kvHeads: 8, headDim: 128, contextTokens: 4096, weightQuant: 'fp16', kvQuant: 'fp16', budgetGB: 24 });
  assert.ok(steps.length >= 4);
  steps.forEach((s) => {
    assert.ok(s.label && s.expression.includes('='));
    assert.ok(isFinite(s.value), s.label);
  });
});

test('an unknown quantization label falls back to two bytes', () => {
  const a = Memory.kvBytesPerToken({ layers: 4, kvHeads: 4, headDim: 64, kvQuant: 'weird' });
  const b = Memory.kvBytesPerToken({ layers: 4, kvHeads: 4, headDim: 64, kvQuant: 'fp16' });
  assert.equal(a, b);
});

/* ---------- queue guards ---------- */

test('simulateQueue handles a zero arrival rate without hanging', () => {
  const r = Queue.simulateQueue({ arrivalRatePerSec: 0, serviceSecondsPerRequest: 0.02, batchSize: 4, maxRequests: 10, seed: 1 });
  assert.equal(r.count, 0);
});

test('simulateQueue floors pathological service times at a microsecond', () => {
  const r = Queue.simulateQueue({ arrivalRatePerSec: 1, serviceSecondsPerRequest: -5, batchSize: 1, maxRequests: 5, seed: 1 });
  assert.ok(r.completions.length > 0);
});

test('simulateQueue caps request volume at the hard cap', () => {
  const r = Queue.simulateQueue({ arrivalRatePerSec: 1000, serviceSecondsPerRequest: 0.001, batchSize: 10, maxRequests: 1e9, seed: 1 });
  assert.ok(r.count <= Queue.HARD_REQUEST_CAP);
});

test('simulateQueue clamps a NaN batch size to one', () => {
  const r = Queue.simulateQueue({ arrivalRatePerSec: 2, serviceSecondsPerRequest: 0.01, batchSize: NaN, maxRequests: 20, seed: 1 });
  assert.equal(r.batchSize, 1);
});

test('simulateQueue is deterministic for the same seed', () => {
  const opts = { arrivalRatePerSec: 3, serviceSecondsPerRequest: 0.05, batchSize: 2, maxRequests: 40, seed: 11 };
  const a = Queue.simulateQueue(opts);
  const b = Queue.simulateQueue(opts);
  assert.equal(a.count, b.count);
  assert.equal(a.p95, b.p95);
});

test('percentile interpolates and survives hostile input', () => {
  assert.equal(Queue.percentile([1, 2, 3, 4], 0.5), 2.5);
  assert.equal(Queue.percentile([], 0.5), null);
  assert.equal(Queue.percentile(null, 0.5), null);
  assert.equal(Queue.percentile([7], 0.95), 7);
});

/* ---------- fixtures ---------- */

test('makeSyntheticLog clamps the requested count into [1, 500]', () => {
  assert.equal(Fixtures.makeSyntheticLog(1, 0).length, 60);
  assert.equal(Fixtures.makeSyntheticLog(1, -3).length, 1);
  assert.equal(Fixtures.makeSyntheticLog(1, 999).length, 500);
});

test('makeSyntheticLog is reproducible and well formed', () => {
  const a = Fixtures.makeSyntheticLog(5, 12);
  const b = Fixtures.makeSyntheticLog(5, 12);
  assert.deepEqual(a, b);
  const ids = new Set(a.map((e) => e.id));
  assert.equal(ids.size, a.length);
  a.forEach((e) => {
    assert.ok(isFinite(e.inputTokens) && e.inputTokens > 0);
    assert.ok(Fixtures.CATEGORIES.includes(e.category));
  });
});

test('every fixture model carries the fields the engines need', () => {
  MODELS.forEach((m) => {
    ['id', 'name', 'tier', 'inputPerMillion', 'outputPerMillion', 'ttftMs', 'tokensPerSecond']
      .forEach((k) => assert.ok(m[k] !== undefined, m.id + ' ' + k));
    assert.ok(m.tokensPerSecond > 0);
    assert.ok(m.inputPerMillion >= 0 && m.outputPerMillion >= 0);
  });
});

/* ---------- deterministic rng ---------- */

test('mulberry32 is deterministic and inside the unit interval', () => {
  const a = Random.mulberry32(3), b = Random.mulberry32(3);
  for (let i = 0; i < 100; i++) {
    const v = a();
    assert.equal(v, b());
    assert.ok(v >= 0 && v < 1);
  }
});

test('hashSeed is stable across key types', () => {
  assert.equal(Random.hashSeed(1, 'req-001'), Random.hashSeed(1, 'req-001'));
  assert.notEqual(Random.hashSeed(1, 'a'), Random.hashSeed(1, 'b'));
});

/* ---------- page surface, CSP and WCAG ---------- */

test('index.html declares a restrictive content security policy', () => {
  const m = IDX.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/);
  assert.ok(m, 'no CSP meta');
  const csp = m[1];
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /connect-src 'none'/);
});

/* The canonical social preview tags are the only markup allowed to name the
   published first-party URL. Each must appear exactly once and is removed by
   exact match before the scan, so every other reference still fails it. */
const SOCIAL_CARD_TAGS = [
  '<meta property="og:url" content="https://aariv.xyz/tokenscope/">',
  '<meta property="og:image" content="https://aariv.xyz/tokenscope/docs/og-preview.png">',
  '<meta name="twitter:image" content="https://aariv.xyz/tokenscope/docs/og-preview.png">'
];

function remoteUrls(text) {
  return (text.match(/https?:\/\/[^"'\s<>)]+/g) || [])
    .filter((u) => u !== 'http://www.w3.org/2000/svg');
}

function withoutSocialCardTags(html) {
  let rest = html;
  for (const tag of SOCIAL_CARD_TAGS) {
    assert.equal(html.split(tag).length - 1, 1, tag + ' must appear exactly once');
    rest = rest.replace(tag, '');
  }
  return rest;
}

test('index.html never loads remote resources', () => {
  const urls = remoteUrls(withoutSocialCardTags(IDX));
  assert.equal(urls.length, 0, 'remote url found: ' + urls.join(','));
});

test('the social card exemption is exact: any other remote URL still fails', () => {
  assert.deepEqual(remoteUrls(withoutSocialCardTags(IDX)), []);
  for (const planted of [
    '<meta property="og:image" content="https://example.com/card.png">',
    '<meta property="og:image:secure_url" content="https://aariv.xyz/tokenscope/docs/og-preview.png">',
    '<link rel="stylesheet" href="https://aariv.xyz/tokenscope/styles.css">',
    '<a href="https://aariv.xyz/tokenscope/">planner</a>',
    '<meta name="description" content="Live at https://aariv.xyz/tokenscope/">'
  ]) {
    const tainted = IDX.replace('</head>', '  ' + planted + '\n</head>');
    assert.notDeepEqual(remoteUrls(withoutSocialCardTags(tainted)), [], planted);
  }
});

test('the social preview is a 1200x630 PNG wired to the canonical URL', () => {
  assert.ok(IDX.includes('<meta name="twitter:card" content="summary_large_image">'));
  assert.match(IDX, /<meta property="og:title" content="[^"]+">/);
  assert.match(IDX, /<meta property="og:description" content="[^"]+">/);
  const png = fs.readFileSync(path.join(ROOT, 'docs/og-preview.png'));
  assert.equal(png.subarray(0, 8).toString('latin1'), '\x89PNG\r\n\x1a\n');
  assert.equal(png.toString('latin1', 12, 16), 'IHDR');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1200, 630]);
});

test('every script and stylesheet referenced exists on disk', () => {
  const assets = [
    ...[...IDX.matchAll(/<script\s+src="([^"]+)"/g)].map((m) => m[1]),
    ...[...IDX.matchAll(/<link\s+rel="stylesheet"\s+href="([^"]+)"/g)].map((m) => m[1])
  ];
  assert.ok(assets.length >= 2);
  for (const a of assets) assert.ok(fs.existsSync(path.join(ROOT, a)), a);
});

test('no scroll-behavior smooth remains anywhere in the repo', () => {
  for (const f of ['index.html', 'styles.css', 'js/app.js', 'README.md', 'NOTES.md']) {
    const p = path.join(ROOT, f);
    if (!fs.existsSync(p)) continue;
    const s = fs.readFileSync(p, 'utf8');
    assert.equal(/scroll-behavior\s*:\s*smooth/.test(s), false, f);
  }
});

test('README test-run timing claim matches what the suite can deliver', () => {
  // The full 410-test suite takes seconds, not a fraction of one; keep the
  // docs from promising a sub-second run the suite cannot meet.
  const README = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.equal(/under a second/i.test(README), false);
  assert.match(README, /few seconds/i);
});

test('programmatic scrolling never passes the smooth behavior flag', () => {
  assert.equal(/'smooth'/.test(APP), false);
  assert.equal(/scroll-behavior\s*:\s*smooth/.test(APP), false);
});

test('the hero title stands alone without a tagline or kicker', () => {
  assert.equal(/class="lede"/.test(IDX), false);
  assert.equal(/class="brand-sub"/.test(IDX), false);
  const hero = IDX.slice(IDX.indexOf('class="hero"'), IDX.indexOf('</section>', IDX.indexOf('class="hero"')));
  assert.ok(!/<p[^>]*class="lede"/.test(hero));
  const h1End = hero.indexOf('</h1>');
  assert.ok(!/<p[\s>]/.test(hero.slice(h1End, h1End + 400)));
});

test('dead lede and brand-sub styles were removed with the markup', () => {
  assert.equal(/\.lede\s*\{/.test(CSS), false);
  assert.equal(/\.brand-sub\s*\{/.test(CSS), false);
});

test('a visible focus indicator exists for keyboard users', () => {
  assert.match(CSS, /:focus-visible\s*\{[^}]*outline/);
});

test('the skip link targets the main landmark', () => {
  assert.match(IDX, /class="skip-link" href="#main"/);
  assert.match(IDX, /<main id="main">/);
});

test('tablists carry the tablist role and tabs manage aria-selected', () => {
  assert.match(IDX, /role="tablist"/);
  assert.match(IDX, /role="tab"/);
  assert.match(IDX, /aria-selected=/);
});

test('the guided tour dialog is a labeled live region', () => {
  assert.match(APP, /role="dialog" aria-label="Guided Tour" aria-live="polite"/);
});

test('status readouts are live regions', () => {
  const lives = IDX.match(/aria-live="(polite|assertive)"/g) || [];
  assert.ok(lives.length >= 1, 'no aria-live regions');
});

test('no autofocus or autoplay attributes exist', () => {
  assert.equal(/autofocus/i.test(IDX), false);
  assert.equal(/autoplay/i.test(IDX), false);
});

test('form controls in index.html have associated labels', () => {
  const inputs = [...IDX.matchAll(/<(input|select|textarea)\b[^>]*\bid="([^"]+)"[^>]*>/g)];
  assert.ok(inputs.length > 0);
  for (const m of inputs) {
    const id = m[2];
    const labeled = IDX.includes('for="' + id + '"') || /aria-label="[^"]+"/.test(m[0]) || /aria-labelledby="[^"]+"/.test(m[0]);
    assert.ok(labeled, 'unlabeled control: ' + id);
  }
});

test('no user controllable string is ever written through innerHTML', () => {
  for (const m of APP.matchAll(/innerHTML\s*=\s*([^;]+)/g)) {
    const rhs = m[1].trim();
    const isClear = rhs === "''" || rhs === '""' || rhs === '``';
    const isStaticLiteral = /^'[<a-zA-Z]/.test(rhs);
    assert.ok(isClear || isStaticLiteral, 'dynamic innerHTML write: ' + rhs.slice(0, 60));
  }
  assert.equal(/innerHTML\s*=\s*[^'"`\s]/.test(APP), false);
});

test('user text flows into the DOM only through textContent or createElement', () => {
  assert.match(APP, /opt\.textContent = label/);
  assert.equal(/eval\(/.test(APP), false);
  assert.equal(/document\.write/.test(APP), false);
});

test('index.html has no em dashes en dashes or AI branding', () => {
  var em = String.fromCharCode(0x2014), en = String.fromCharCode(0x2013);
  assert.equal(IDX.includes(em) || IDX.includes(en), false);
  var banned = ['cl' + 'aude', 'chat' + 'gpt', 'open' + 'ai',
    'anthro' + 'pic', 'copi' + 'lot', 'gem' + 'ini'];
  assert.equal(new RegExp(banned.join('|'), 'i').test(IDX), false);
});

test('repo ships no runtime dependency and pins the fuzz-only dev dependency', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(Object.keys(pkg.dependencies || {}).length, 0);
  assert.deepEqual(pkg.devDependencies, { 'fast-check': '4.10.3' });
});

test('npm test enumerates test files instead of a bare tests directory', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.match(pkg.scripts.test, /tests\/\*\.test\.js/);
  assert.equal(/node --test tests\/\s*$/.test(pkg.scripts.test), false);
});

test('the planner tolerates fixtures with no usable throughput', () => {
  assert.match(APP, /var fastest = Pricing\.fastestModel\(state\.models\);/);
  assert.match(APP, /var fastestId = fastest \? fastest\.id : null;/);
  assert.equal(/Pricing\.fastestModel\(state\.models\)\.id/.test(APP), false);
});

/* ---------- adversarial tester regression findings ---------- */

test('negative paramsBillions cannot mint phantom KV budget', () => {
  const r = Memory.fitReport({
    paramsBillions: -8, layers: 32, kvHeads: 8, headDim: 128,
    contextTokens: 8192, weightQuant: 'fp16', kvQuant: 'fp16', budgetGB: 24
  });
  assert.ok(r.weightsGB >= 0);
  assert.ok(r.freeForKvGB <= 24);
  const r100 = Memory.fitReport({
    paramsBillions: -100, layers: 32, kvHeads: 8, headDim: 128,
    contextTokens: 8192, budgetGB: 24
  });
  assert.ok(r100.maxSequences <= r.maxSequences);
});

test('memory dimensions clamp to finite ceilings', () => {
  const r = Memory.fitReport({
    paramsBillions: 1e308, layers: 1e308, kvHeads: 1e308, headDim: 1e308,
    contextTokens: 1e308, budgetGB: 1e308
  });
  for (const k of ['kvBytesPerTokenValue', 'kvPerSequenceBytes', 'weightsGB',
    'freeForKvGB', 'maxSequences']) {
    assert.ok(Number.isFinite(r[k]), k + ' was ' + r[k]);
  }
  const steps = Memory.buildSteps({ paramsBillions: 1e308, budgetGB: 1e308,
    layers: 32, kvHeads: 8, headDim: 128, contextTokens: 8192 });
  for (const s of steps) {
    assert.ok(!s.expression.includes('Infinity'), s.label);
  }
});

test('memory functions never throw on null or missing config', () => {
  assert.equal(Memory.weightBytes(-5, 'fp16'), 0);
  assert.doesNotThrow(() => Memory.fitReport(null));
  assert.doesNotThrow(() => Memory.buildSteps(undefined));
  assert.doesNotThrow(() => Memory.kvBytesPerToken(null));
  assert.doesNotThrow(() => Memory.kvCacheBytes({}));
});

test('roundTo keeps huge finite values instead of Infinity', () => {
  assert.equal(Pricing.roundTo(1e305, 6), 1e305);
  assert.equal(Pricing.roundTo(-1e305, 6), -1e305);
});

test('an unpayable workload never renders as zero dollars', () => {
  const rows = Pricing.compareModels(MODELS, {
    inputTokens: 1e308, outputTokens: 1e308, requestsPerDay: 2000, days: 30
  });
  for (const row of rows) {
    assert.notEqual(Pricing.formatUSD(row.costPerRequest), '$0.0000');
    assert.notEqual(Pricing.formatUSD(row.monthlyCost), '$0.0000');
  }
  assert.equal(Pricing.formatUSD(Infinity), 'n/a');
  assert.equal(Pricing.formatUSD(-Infinity), 'n/a');
});

test('queue metrics stay finite or null for absurd rates and services', () => {
  const slow = Queue.simulateQueue({
    arrivalRatePerSec: 1e-308, serviceSecondsPerRequest: 0.5,
    batchSize: 4, maxRequests: 50, seed: 1
  });
  for (const m of [slow.p50, slow.p95, slow.meanWait, slow.maxWait,
    slow.utilization, slow.throughput]) {
    assert.ok(m === null || Number.isFinite(m), 'metric was ' + m);
  }
  const fast = Queue.simulateQueue({
    arrivalRatePerSec: 50, serviceSecondsPerRequest: 1e308,
    batchSize: 4, maxRequests: 50, seed: 1
  });
  for (const m of [fast.p50, fast.p95, fast.meanWait, fast.maxWait,
    fast.utilization, fast.throughput]) {
    assert.ok(m === null || Number.isFinite(m), 'metric was ' + m);
  }
});

test('maxRequests zero clamps to one not the default', () => {
  const r = Queue.simulateQueue({ maxRequests: 0, arrivalRatePerSec: 10, seed: 1 });
  assert.equal(r.count, 1);
  const d = Queue.simulateQueue({ arrivalRatePerSec: 10, seed: 1 });
  assert.equal(d.count, 120);
});

test('batchSize is capped at the request cap and echoed honestly', () => {
  const r = Queue.simulateQueue({
    arrivalRatePerSec: 10, serviceSecondsPerRequest: 0.1,
    batchSize: 1e9, maxRequests: 50, seed: 1
  });
  assert.equal(r.batchSize, Queue.HARD_REQUEST_CAP);
  const rows = Queue.sweep([1, 2], { batchSize: 1e9, seed: 1 });
  for (const row of rows) assert.equal(row.batchSize, Queue.HARD_REQUEST_CAP);
});

test('confidenceFor honors its documented 0.05 floor', () => {
  assert.equal(Routing.confidenceFor(0, 20), 0.05);
  assert.equal(Routing.confidenceFor(0, 100), 0.05);
  assert.equal(Routing.confidenceFor(5, 1), 0.92);
  assert.equal(Routing.confidenceFor(3, NaN), 0);
});

test('engine functions never throw on null or wrong type arguments', () => {
  assert.doesNotThrow(() => Pricing.requestCost(null, 1, 1));
  assert.doesNotThrow(() => Pricing.requestLatencySeconds(null, 1));
  assert.doesNotThrow(() => Pricing.compareModels(MODELS, null));
  assert.doesNotThrow(() => Routing.replayEntry(Fixtures.makeSyntheticLog(1, 1)[0], [], [], {}));
  assert.doesNotThrow(() => Routing.pickRoute({}, undefined, 'x'));
  assert.doesNotThrow(() => Routing.replayEntry(Fixtures.makeSyntheticLog(1, 1)[0], MODELS, undefined, {}));
  assert.doesNotThrow(() => Queue.sweep(null, {}));
  assert.doesNotThrow(() => Fixtures.summarizeLog(null));
  assert.deepEqual(Queue.sweep(null, {}), []);
  assert.equal(Routing.replayEntry(Fixtures.makeSyntheticLog(1, 1)[0], [], [], {}), null);
  const empty = Routing.replayLog(Fixtures.makeSyntheticLog(1, 1), [], [], {});
  assert.equal(empty.summary.entries, 0);
});

test('fastestModel ignores non numeric throughputs and compares numbers', () => {
  assert.equal(Pricing.fastestModel([{ id: 'bad', tokensPerSecond: NaN },
    { id: 'good', tokensPerSecond: 100 }]).id, 'good');
  assert.equal(Pricing.fastestModel([{ id: 'a', tokensPerSecond: '9' },
    { id: 'b', tokensPerSecond: '10' }]).id, 'b');
  assert.equal(Pricing.fastestModel(null), null);
});

test('percentile clamps out of range p and drops non finite members', () => {
  assert.equal(Queue.percentile([1, 2, 3], -0.5), 1);
  assert.equal(Queue.percentile([1, 2, 3], 1.5), 3);
  assert.equal(Queue.percentile([1, 2, 3], NaN), 1);
  assert.equal(Queue.percentile([1, NaN, 3], 0.5), 2);
  assert.equal(Queue.percentile([NaN, Infinity], 0.5), null);
});

test('tour arrow keys do not hijack controls or the canvas', () => {
  const kb = APP.slice(APP.indexOf("document.addEventListener('keydown'"));
  assert.match(kb, /tagName/);
  assert.match(kb, /'INPUT'/);
  assert.match(kb, /'SELECT'/);
  assert.match(kb, /'CANVAS'/);
  assert.match(kb, /preventDefault\(\)/);
  assert.ok(kb.indexOf('e.key === \'Escape\'') < kb.indexOf('tagName'));
});

test('non finite formatters render n/a across the app', () => {
  assert.match(APP, /function fmtUSD2\(v\) \{\s*if \(!isFinite\(v\)\) \{ return 'n\/a'; \}/);
  assert.match(APP, /function fmtPct\(v\) \{\s*if \(!isFinite\(v\)\) \{ return 'n\/a'; \}/);
});
