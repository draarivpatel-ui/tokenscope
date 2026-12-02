/*
 * TokenScope: SLO and Cost-Pareto inference lab.
 * A pure, deterministic planning lab that combines the four studio engines:
 *   - routing.js replays each of five serving policies over a synthetic
 *     workload log and prices every attempt through pricing.js.
 *   - queue.js simulates the queue wait under the memory bounded concurrency
 *     that memory.js computes from the KV cache budget.
 *   - per request end to end latency = simulated queue wait + the sum of
 *     attempt latencies (TTFT plus decode) reported by pricing.js.
 * Everything here is a planning estimate on labeled synthetic workloads.
 * No vendor is quoted, no network call exists.
 *
 * The module also carries a self contained FIPS 180-4 SHA-256 (no
 * dependency) so exports can ship an unkeyed tamper detection digest, a
 * formula safe CSV writer, and a strict #ts= URL hash codec.
 *
 * Browser global: TokenScopeSloLab. Node: module.exports.
 */
(function (root, factory) {
  'use strict';
  var api = (typeof module === 'object' && module.exports)
    ? factory(
        require('./random.js'),
        require('./pricing.js'),
        require('./memory.js'),
        require('./queue.js'),
        require('./routing.js'))
    : factory(root.TokenScopeRandom, root.TokenScopePricing,
        root.TokenScopeMemory, root.TokenScopeQueue, root.TokenScopeRouting);
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.TokenScopeSloLab = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this,
function (Random, Pricing, Memory, Queue, Routing) {
  'use strict';

  var REPORT_SCHEMA = 'tokenscope-slo-report/1';
  var HASH_PREFIX = '#ts=';

  /* Fraction of the SLO budget the slo-guarded policy allows for decode
     service time; the rest is reserved for queue wait. */
  var SERVICE_FRACTION = 0.6;

  /* KV model shape fixture shared with the Memory Fit panel defaults. */
  var LAB_SHAPE = {
    paramsBillions: 8,
    layers: 32,
    kvHeads: 8,
    headDim: 128,
    weightQuant: 'fp16',
    kvQuant: 'fp16'
  };

  var LIMITS = {
    sloMs: [250, 120000],
    memGB: [0, 1024],
    targetSeq: [1, 64],
    splitTokens: [256, 65536],
    escalateBelow: [0, 1]
  };

  var TABS = ['planner', 'memory', 'sim', 'route', 'lab'];

  /*
   * The four deterministic synthetic workload regimes. Each generates a
   * labeled request log from its own seed; ranges and volumes are invented
   * planning proxies, stated as such everywhere they appear.
   */
  var WORKLOADS = {
    'chat-interactive': {
      id: 'chat-interactive',
      name: 'Chat Interactive',
      seed: 101, count: 96,
      inMin: 80, inMax: 900, outMin: 40, outMax: 160,
      diffMin: 1, diffMax: 2,
      arrivalRatePerSec: 2, requestsPerDay: 40000, defaultSloMs: 4000,
      blurb: 'Short turns under a tight tail latency budget.'
    },
    'rag-long-context': {
      id: 'rag-long-context',
      name: 'RAG Long Context',
      seed: 202, count: 64,
      inMin: 4000, inMax: 30000, outMin: 150, outMax: 500,
      diffMin: 2, diffMax: 4,
      arrivalRatePerSec: 0.3, requestsPerDay: 6000, defaultSloMs: 20000,
      blurb: 'Retrieval prompts carrying heavy input context.'
    },
    'batch-summarization': {
      id: 'batch-summarization',
      name: 'Batch Summarization',
      seed: 303, count: 80,
      inMin: 800, inMax: 6000, outMin: 100, outMax: 600,
      diffMin: 0, diffMax: 2,
      arrivalRatePerSec: 0.6, requestsPerDay: 120000, defaultSloMs: 20000,
      blurb: 'High volume offline summaries with a loose latency budget.'
    },
    'burst-spike': {
      id: 'burst-spike',
      name: 'Burst Spike',
      seed: 404, count: 120,
      inMin: 100, inMax: 2000, outMin: 40, outMax: 250,
      diffMin: 0, diffMax: 3,
      arrivalRatePerSec: 3, requestsPerDay: 30000, defaultSloMs: 10000,
      blurb: 'A burst traffic spike against a small serving fleet.'
    }
  };
  var WORKLOAD_IDS = ['chat-interactive', 'rag-long-context', 'batch-summarization', 'burst-spike'];

  /*
   * The five serving policies. cascade fields are the confidence
   * escalation threshold handed to the routing engine; a null threshold
   * means never escalate so the billed chain is a single attempt.
   */
  var POLICIES = {
    'all-premium': {
      id: 'all-premium',
      name: 'All Premium',
      blurb: 'Every request is served once on the top tier.'
    },
    'static-mid': {
      id: 'static-mid',
      name: 'Static Mid',
      blurb: 'Every request is served once on the middle tier.'
    },
    'confidence-cascade': {
      id: 'confidence-cascade',
      name: 'Confidence Cascade',
      blurb: 'Start on the cheapest tier, escalate while the confidence proxy sits below 0.8.'
    },
    'length-aware-split': {
      id: 'length-aware-split',
      name: 'Length Aware Split',
      blurb: 'Long prompts start one tier below premium, short ones start near the bottom; both may escalate.'
    },
    'slo-guarded-cascade': {
      id: 'slo-guarded-cascade',
      name: 'SLO Guarded Cascade',
      blurb: 'Start on the cheapest tier fitting the service budget; escalate on confidence only while the whole chain can still fit inside the SLO.'
    }
  };
  var POLICY_IDS = ['all-premium', 'static-mid', 'confidence-cascade', 'length-aware-split', 'slo-guarded-cascade'];

  var REPORT_DISCLAIMERS = [
    'Every cost, latency and capacity figure derives from editable fixture values and seeded synthetic workloads; nothing quotes a real vendor or a measured system.',
    'Queue wait comes from a single server batch simulation with the mean service time of the policy; it is a planning sketch, not a load test.',
    'Confidence and difficulty labels are synthetic proxies, not measured model scores.',
    'The SHA-256 integrity digest detects accidental edits or truncation; it is not a cryptographic signature and does not prove authorship.'
  ];

  function roundTo(value, places) {
    var f = Math.pow(10, places);
    var r = Math.round(value * f) / f;
    return isFinite(r) ? r : value;
  }

  function clamp(v, lo, hi) {
    v = Number(v);
    if (!isFinite(v)) { return lo; }
    return Math.min(hi, Math.max(lo, v));
  }

  function fin(v) {
    return isFinite(v) ? v : null;
  }

  /* ---------- state normalization ---------- */

  /*
   * Normalize a lab state into the canonical shape. Accepts the flat UI
   * state and any partially filled object; hostile or missing fields fall
   * back to defaults, never throw, and never pass through extra keys.
   */
  /* hasOwnProperty lookup: plain obj[key] would let '__proto__' through. */
  function own(obj, key) {
    return typeof key === 'string' &&
      Object.prototype.hasOwnProperty.call(obj, key);
  }

  function normalizeState(raw, validTabs) {
    raw = (raw && typeof raw === 'object') ? raw : {};
    var tabs = validTabs || TABS;
    var workload = own(WORKLOADS, raw.workload) ? raw.workload : 'chat-interactive';
    var policy = own(POLICIES, raw.policy) ? raw.policy : 'slo-guarded-cascade';
    var tab = tabs.indexOf(raw.tab) >= 0 ? raw.tab : 'planner';
    function num(v, def, lo, hi, round) {
      if (v == null || !isFinite(Number(v))) { return def; }
      var c = clamp(Number(v), lo, hi);
      return round ? Math.round(c) : c;
    }
    return {
      workload: workload,
      sloMs: num(raw.sloMs, WORKLOADS[workload].defaultSloMs,
        LIMITS.sloMs[0], LIMITS.sloMs[1]),
      memGB: num(raw.memGB, 24, LIMITS.memGB[0], LIMITS.memGB[1]),
      targetSeq: num(raw.targetSeq, 8, LIMITS.targetSeq[0], LIMITS.targetSeq[1], true),
      splitTokens: num(raw.splitTokens, 2048, LIMITS.splitTokens[0], LIMITS.splitTokens[1], true),
      escalateBelow: num(raw.escalateBelow, 0.8, LIMITS.escalateBelow[0], LIMITS.escalateBelow[1]),
      policy: policy,
      tab: tab
    };
  }

  /* ---------- deterministic workload logs ---------- */

  function randInt(rand, min, max) {
    return Math.floor(rand() * (max - min + 1)) + min;
  }

  /* One labeled synthetic log per regime, reproducible from its seed. */
  function generateWorkloadLog(workloadId) {
    var w = own(WORKLOADS, workloadId) ? WORKLOADS[workloadId] : WORKLOADS['chat-interactive'];
    var rand = Random.mulberry32(w.seed);
    var log = [];
    for (var i = 0; i < w.count; i++) {
      log.push({
        id: w.id.slice(0, 3) + '-' + ('00' + (i + 1)).slice(-3),
        category: 'workload',
        inputTokens: randInt(rand, w.inMin, w.inMax),
        outputTokens: randInt(rand, w.outMin, w.outMax),
        difficulty: randInt(rand, w.diffMin, w.diffMax),
        source: 'synthetic'
      });
    }
    return log;
  }

  /* p95 total tokens (input plus output) sets the KV context length. */
  function workloadContextTokens(log) {
    var totals = log.map(function (e) {
      return e.inputTokens + e.outputTokens;
    }).sort(function (a, b) { return a - b; });
    var p = Queue.percentile(totals, 0.95);
    return p == null ? 0 : Math.ceil(p);
  }

  /* ---------- policy evaluation ---------- */

  function modelsByTier(models) {
    return (models || []).filter(function (m) {
      return m && typeof m === 'object';
    }).slice().sort(function (a, b) { return a.tier - b.tier; });
  }

  function topModel(models) {
    var s = modelsByTier(models);
    return s[s.length - 1] || null;
  }

  /*
   * The SLO guarded start point: cheapest model whose single attempt
   * latency fits the service fraction of the SLO budget. When nothing
   * fits, the fastest decode for this output length wins; the policy
   * fails the SLO openly rather than hiding behind a slow pick.
   */
  function sloGuardedPick(entry, models, ctx) {
    var budgetSec = ctx.sloMs / 1000 * SERVICE_FRACTION;
    var best = null;
    var bestCost = Infinity;
    var fastest = null;
    var fastestLatency = Infinity;
    for (var i = 0; i < models.length; i++) {
      var m = models[i];
      var lat = Pricing.requestLatencySeconds(m, entry.outputTokens);
      if (lat != null && lat < fastestLatency) {
        fastestLatency = lat;
        fastest = m;
      }
      var cost = Pricing.requestCost(m, entry.inputTokens, entry.outputTokens);
      if (lat != null && lat <= budgetSec && cost < bestCost) {
        bestCost = cost;
        best = m;
      }
    }
    var pick = best || fastest;
    return pick ? pick.id : (models[0] ? models[0].id : null);
  }

  /* Rule lists for the four rule driven policies. */
  function policyRules(policyId, models, ctx) {
    var sorted = modelsByTier(models);
    var top = sorted[sorted.length - 1];
    var mid = sorted[Math.floor((sorted.length - 1) / 2)];
    var second = sorted[1] || sorted[0];
    var belowTop = sorted[sorted.length - 2] || top;
    if (policyId === 'all-premium') {
      return {
        defaultModelId: top ? top.id : null,
        rules: [{ id: 'ap', category: 'any', minInputTokens: 0, targetModelId: top ? top.id : null, escalateBelow: null }],
        escalateBelow: 0
      };
    }
    if (policyId === 'static-mid') {
      return {
        defaultModelId: mid ? mid.id : null,
        rules: [{ id: 'sm', category: 'any', minInputTokens: 0, targetModelId: mid ? mid.id : null, escalateBelow: null }],
        escalateBelow: 0
      };
    }
    if (policyId === 'length-aware-split') {
      return {
        defaultModelId: second ? second.id : null,
        rules: [{ id: 'las', category: 'any', minInputTokens: ctx.splitTokens, targetModelId: belowTop ? belowTop.id : null, escalateBelow: ctx.escalateBelow }],
        escalateBelow: ctx.escalateBelow
      };
    }
    /* confidence-cascade and the per entry slo guarded default both start
       on the cheapest tier with the shared confidence threshold. */
    return {
      defaultModelId: sorted[0] ? sorted[0].id : null,
      rules: [],
      escalateBelow: ctx.escalateBelow
    };
  }

  /*
   * The SLO guarded cascade. Starts on the cheapest tier whose decode
   * time fits the service fraction of the SLO (sloGuardedPick), then
   * escalates on the shared confidence threshold only while the entire
   * chain still fits inside the SLO budget. A request whose chain cannot
   * finish in budget stops early instead of burning cost on a response
   * that was already doomed to miss the SLO. Confidence, cost and
   * latency all come from the routing and pricing engines.
   */
  function sloGuardedReplay(entry, models, ctx) {
    var sorted = modelsByTier(models);
    if (!sorted.length) { return null; }
    var byId = {};
    sorted.forEach(function (m) { byId[m.id] = m; });
    var start = byId[sloGuardedPick(entry, models, ctx)] || sorted[0];
    var idx = Math.max(0, sorted.indexOf(start));
    var sloSec = ctx.sloMs / 1000;
    var threshold = ctx.escalateBelow;

    var attempts = [];
    var serviceSec = 0;
    for (;;) {
      var model = sorted[idx];
      var conf = Routing.confidenceFor(model.tier, entry.difficulty);
      var lat = Pricing.requestLatencySeconds(model, entry.outputTokens);
      attempts.push({
        modelId: model.id,
        confidence: conf,
        cost: Pricing.requestCost(model, entry.inputTokens, entry.outputTokens)
      });
      serviceSec += (lat == null ? 0 : lat);
      if (conf >= threshold) { break; }
      if (idx >= sorted.length - 1) { break; }
      var nextLat = Pricing.requestLatencySeconds(sorted[idx + 1], entry.outputTokens);
      if (nextLat == null || serviceSec + nextLat > sloSec) { break; }
      idx += 1;
    }

    var finalAttempt = attempts[attempts.length - 1];
    var finalModel = byId[finalAttempt.modelId];
    var totalCost = roundTo(attempts.reduce(function (s, a) { return s + a.cost; }, 0), 9);
    return {
      id: entry.id,
      category: entry.category,
      difficulty: entry.difficulty,
      initialModelId: start.id,
      finalModelId: finalModel.id,
      chain: attempts.map(function (a) { return a.modelId; }),
      attempts: attempts.length,
      confidence: finalAttempt.confidence,
      cost: totalCost,
      escalated: attempts.length > 1,
      success: finalModel.tier >= entry.difficulty
    };
  }

  /*
   * Replay one policy over the workload log. Returns per request rows in
   * the routing engine's row shape. slo-guarded-cascade replays each
   * entry with its own SLO aware escalation cap; the other four policies
   * go through replayLog in one pass.
   */
  function evaluatePolicy(policyId, log, models, ctx) {
    log = log || [];
    models = modelsByTier(models);
    if (!models.length) { return []; }
    if (policyId === 'slo-guarded-cascade') {
      return log.map(function (entry) {
        return sloGuardedReplay(entry, models, ctx);
      });
    }
    var opts = policyRules(policyId, models, ctx);
    var result = Routing.replayLog(log, models, opts.rules, {
      defaultModelId: opts.defaultModelId,
      escalateBelow: opts.escalateBelow,
      jitter: 0,
      seed: 1
    });
    return result.rows;
  }

  /* ---------- the comparator ---------- */

  /*
   * Memory bounded concurrency for a workload context length under the
   * lab model shape and the chosen budget.
   */
  function capacityReport(state) {
    var cfg = {
      paramsBillions: LAB_SHAPE.paramsBillions,
      layers: LAB_SHAPE.layers,
      kvHeads: LAB_SHAPE.kvHeads,
      headDim: LAB_SHAPE.headDim,
      contextTokens: state._contextTokens,
      weightQuant: LAB_SHAPE.weightQuant,
      kvQuant: LAB_SHAPE.kvQuant,
      budgetGB: state.memGB
    };
    var fit = Memory.fitReport(cfg);
    var kvPerToken = Memory.kvBytesPerToken(cfg);
    return {
      kvPerToken: kvPerToken,
      freeForKvBytes: fit.freeForKvBytes,
      freeForKvGB: fit.freeForKvGB,
      weightsGB: fit.weightsGB,
      maxSequences: fit.maxSequences
    };
  }

  /*
   * Exact KV cache cliff: the largest context length in tokens at which
   * targetSeq full context sequences still fit in the free KV budget.
   * floor(free / (kvPerToken * targetSeq)); below 1 means even one
   * sequence no longer fits.
   */
  function kvCliffContext(freeForKvBytes, kvPerToken, targetSeq) {
    kvPerToken = Number(kvPerToken);
    freeForKvBytes = Number(freeForKvBytes);
    targetSeq = Number(targetSeq);
    if (!(kvPerToken > 0) || !(freeForKvBytes > 0) || !(targetSeq > 0)) {
      return 0;
    }
    return Math.floor(freeForKvBytes / (kvPerToken * targetSeq));
  }

  /*
   * Exact non dominated set of (cost, p95) points. Point A dominates B
   * when cost_A <= cost_B and p95_A <= p95_B with one strict inequality.
   * Points without a finite p95 or cost are excluded from the frontier
   * but reported in the table.
   */
  function paretoFrontier(points) {
    points = Array.isArray(points) ? points : [];
    var clean = points.filter(function (p) {
      return p && isFinite(p.cost) && isFinite(p.p95);
    });
    var frontier = clean.filter(function (p) {
      return !clean.some(function (q) {
        return q !== p && q.cost <= p.cost && q.p95 <= p.p95 &&
          (q.cost < p.cost || q.p95 < p.p95);
      });
    });
    return frontier.sort(function (a, b) {
      return a.cost - b.cost || a.p95 - b.p95;
    }).map(function (p) { return p.policyId; });
  }

  /*
   * Run the five policy comparator on a normalized state. The queue sim
   * uses the mean per request service time of each policy chain and a
   * batch size bounded by the KV capacity, so every number traces back to
   * a real engine call.
   */
  function runComparison(rawState, models) {
    var state = normalizeState(rawState);
    var w = WORKLOADS[state.workload];
    var log = generateWorkloadLog(state.workload);
    var contextTokens = workloadContextTokens(log);
    state._contextTokens = contextTokens;

    var cap = capacityReport(state);
    var effectiveConcurrency = Math.max(1, Math.min(state.targetSeq, cap.maxSequences || 1));
    var premium = topModel(models);
    var sloSec = state.sloMs / 1000;

    var premiumCost = 0;
    log.forEach(function (e) {
      premiumCost += Pricing.requestCost(premium, e.inputTokens, e.outputTokens);
    });
    premiumCost = roundTo(premiumCost, 9);

    var byId = {};
    modelsByTier(models).forEach(function (m) { byId[m.id] = m; });

    var rows = POLICY_IDS.map(function (policyId) {
      var replayRows = evaluatePolicy(policyId, log, models, {
        sloMs: state.sloMs,
        splitTokens: state.splitTokens,
        escalateBelow: state.escalateBelow
      });

      /* Per request service time: sum of attempt latencies for the chain
         the routing engine produced. */
      var services = replayRows.map(function (row, i) {
        var entry = log[i];
        var total = 0;
        for (var j = 0; j < row.chain.length; j++) {
          var lat = Pricing.requestLatencySeconds(byId[row.chain[j]], entry.outputTokens);
          total += (lat == null ? 0 : lat);
        }
        return total;
      });
      var meanService = services.length
        ? services.reduce(function (s, v) { return s + v; }, 0) / services.length
        : 0;

      var sim = Queue.simulateQueue({
        arrivalRatePerSec: w.arrivalRatePerSec,
        serviceSecondsPerRequest: meanService,
        batchSize: effectiveConcurrency,
        maxRequests: log.length,
        seed: w.seed
      });
      var waitById = {};
      sim.completions.forEach(function (c) { waitById[c.id] = c.wait; });

      var e2e = services.map(function (svc, i) {
        return (waitById[i] || 0) + svc;
      }).sort(function (a, b) { return a - b; });
      var n = e2e.length;
      var p50 = n ? fin(roundTo(Queue.percentile(e2e, 0.5) * 1000, 3)) : null;
      var p95 = n ? fin(roundTo(Queue.percentile(e2e, 0.95) * 1000, 3)) : null;
      var attainment = n
        ? e2e.filter(function (v) { return v <= sloSec; }).length / n
        : 0;

      var totalCost = roundTo(replayRows.reduce(function (s, r) { return s + r.cost; }, 0), 9);
      var costPerRequest = n ? roundTo(totalCost / n, 9) : 0;
      var escalations = replayRows.filter(function (r) { return r.escalated; }).length;
      var successes = replayRows.filter(function (r) { return r.success; }).length;

      return {
        policyId: policyId,
        name: POLICIES[policyId].name,
        requests: n,
        totalCost: totalCost,
        costPerRequest: costPerRequest,
        monthlyCost: roundTo(costPerRequest * w.requestsPerDay * 30, 4),
        p50Ms: p50,
        p95Ms: p95,
        meanServiceMs: fin(roundTo(meanService * 1000, 3)),
        sloAttainment: roundTo(attainment, 6),
        meetsSlo: p95 != null && p95 <= state.sloMs,
        savingsVsPremiumPct: premiumCost > 0
          ? roundTo((1 - totalCost / premiumCost) * 100, 4)
          : 0,
        escalations: escalations,
        successRate: n ? roundTo(successes / n, 6) : 0,
        effectiveConcurrency: effectiveConcurrency
      };
    });

    var pareto = paretoFrontier(rows.map(function (r) {
      return { policyId: r.policyId, cost: r.costPerRequest, p95: r.p95Ms };
    }));

    var cliff = {
      contextTokens: contextTokens,
      freeForKvGB: cap.freeForKvGB,
      weightsGB: cap.weightsGB,
      kvPerToken: cap.kvPerToken,
      capacityAtContext: cap.maxSequences,
      cliffContextTokens: kvCliffContext(cap.freeForKvBytes, cap.kvPerToken, state.targetSeq),
      kvFits: cap.maxSequences >= 1
    };

    var candidates = rows.filter(function (r) { return r.meetsSlo; });
    var hasEvidence = rows.some(function (r) { return r.requests > 0; });
    var recommended = null;
    if (hasEvidence && candidates.length) {
      recommended = candidates.reduce(function (a, b) {
        return b.costPerRequest < a.costPerRequest ? b : a;
      });
    } else if (hasEvidence) {
      recommended = rows.reduce(function (a, b) {
        return (b.p95Ms == null ? Infinity : b.p95Ms) < (a.p95Ms == null ? Infinity : a.p95Ms) ? b : a;
      }, rows[0] || null);
    }

    return {
      state: {
        workload: state.workload,
        sloMs: state.sloMs,
        memGB: state.memGB,
        targetSeq: state.targetSeq,
        splitTokens: state.splitTokens,
        escalateBelow: state.escalateBelow,
        policy: state.policy,
        tab: state.tab
      },
      workload: w,
      logCount: log.length,
      contextTokens: contextTokens,
      premiumCost: premiumCost,
      rows: rows,
      pareto: pareto,
      cliff: cliff,
      recommendedPolicyId: recommended ? recommended.policyId : null,
      anyMeetsSlo: candidates.length > 0
    };
  }

  /* ---------- FIPS 180-4 SHA-256 and canonical JSON ---------- */

  /* Deterministic JSON: object keys sorted recursively, arrays in order.
     Null-prototype objects keep a literal __proto__ key from rewriting
     the prototype during the walk. */
  function canonicalJson(value) {
    function walk(v) {
      if (v === null || typeof v !== 'object') { return v; }
      if (Object.prototype.toString.call(v) === '[object Array]') {
        return v.map(walk);
      }
      var out = {};
      var keys = Object.keys(v).sort();
      for (var i = 0; i < keys.length; i++) {
        Object.defineProperty(out, keys[i], {
          value: walk(v[keys[i]]),
          enumerable: true,
          writable: true,
          configurable: true
        });
      }
      return out;
    }
    return JSON.stringify(walk(value));
  }

  /* Small self contained SHA-256 so exports carry an integrity digest
     with zero dependencies. */
  function sha256Hex(text) {
    var K = [
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
      0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
      0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
      0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
      0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
      0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
    ];
    function rr(x, n) { return (x >>> n) | (x << (32 - n)); }
    var bytes = [];
    var i;
    if (typeof TextEncoder !== 'undefined') {
      var u8 = new TextEncoder().encode(text);
      for (i = 0; i < u8.length; i++) { bytes.push(u8[i]); }
    } else {
      var s = unescape(encodeURIComponent(text));
      for (i = 0; i < s.length; i++) { bytes.push(s.charCodeAt(i)); }
    }
    var bitLen = bytes.length * 8;
    bytes.push(0x80);
    while (bytes.length % 64 !== 56) { bytes.push(0); }
    var hi = Math.floor(bitLen / 4294967296);
    var lo = bitLen >>> 0;
    bytes.push((hi >>> 24) & 255, (hi >>> 16) & 255, (hi >>> 8) & 255, hi & 255);
    bytes.push((lo >>> 24) & 255, (lo >>> 16) & 255, (lo >>> 8) & 255, lo & 255);
    var H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
      0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    var w = [];
    for (var blk = 0; blk < bytes.length; blk += 64) {
      for (i = 0; i < 16; i++) {
        w[i] = (bytes[blk + i * 4] << 24) | (bytes[blk + i * 4 + 1] << 16) |
          (bytes[blk + i * 4 + 2] << 8) | bytes[blk + i * 4 + 3];
      }
      for (i = 16; i < 64; i++) {
        var s0 = rr(w[i - 15], 7) ^ rr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
        var s1 = rr(w[i - 2], 17) ^ rr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
      }
      var a = H[0], b = H[1], c = H[2], d = H[3];
      var e = H[4], f = H[5], g = H[6], h = H[7];
      for (i = 0; i < 64; i++) {
        var S1 = rr(e, 6) ^ rr(e, 11) ^ rr(e, 25);
        var ch = (e & f) ^ (~e & g);
        var t1 = (h + S1 + ch + K[i] + w[i]) | 0;
        var S0 = rr(a, 2) ^ rr(a, 13) ^ rr(a, 22);
        var maj = (a & b) ^ (a & c) ^ (b & c);
        var t2 = (S0 + maj) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0;
        d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0;
      H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
      H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0;
      H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
    }
    var out = '';
    for (i = 0; i < 8; i++) {
      out += ('00000000' + (H[i] >>> 0).toString(16)).slice(-8);
    }
    return out;
  }

  /* ---------- audited report export ---------- */

  /*
   * Assemble the deterministic report payload. No wall clock and no
   * randomness: the same lab state always produces the same payload and
   * therefore the same digest.
   */
  function buildReportPayload(report) {
    var st = report.state;
    return {
      schema: REPORT_SCHEMA,
      deterministic: true,
      disclaimers: REPORT_DISCLAIMERS,
      lab: {
        workload: st.workload,
        sloP95TargetMs: st.sloMs,
        memoryBudgetGB: st.memGB,
        targetConcurrentSequences: st.targetSeq,
        splitTokens: st.splitTokens,
        escalateBelow: st.escalateBelow,
        selectedPolicy: st.policy
      },
      workload: {
        id: report.workload.id,
        name: report.workload.name,
        synthetic: true,
        seed: report.workload.seed,
        requests: report.logCount,
        arrivalRatePerSec: report.workload.arrivalRatePerSec,
        requestsPerDay: report.workload.requestsPerDay,
        p95ContextTokens: report.contextTokens
      },
      kvCache: {
        modelShape: LAB_SHAPE,
        freeForKvGB: roundTo(report.cliff.freeForKvGB, 6),
        weightsGB: roundTo(report.cliff.weightsGB, 6),
        kvBytesPerToken: report.cliff.kvPerToken,
        capacityAtContext: report.cliff.capacityAtContext,
        cliffContextTokens: report.cliff.cliffContextTokens
      },
      policies: report.rows.map(function (r) {
        return {
          id: r.policyId,
          name: r.name,
          requests: r.requests,
          totalCostUsd: r.totalCost,
          costPerRequestUsd: r.costPerRequest,
          monthlyCostUsd: r.monthlyCost,
          p50Ms: r.p50Ms,
          p95Ms: r.p95Ms,
          sloAttainment: r.sloAttainment,
          meetsSlo: r.meetsSlo,
          savingsVsPremiumPct: r.savingsVsPremiumPct,
          escalations: r.escalations,
          successRate: r.successRate,
          effectiveConcurrency: r.effectiveConcurrency
        };
      }),
      paretoFrontier: report.pareto.slice(),
      allPremiumCostUsd: report.premiumCost,
      recommendedPolicy: report.recommendedPolicyId,
      anyPolicyMeetsSlo: report.anyMeetsSlo
    };
  }

  /* Stamp a payload: canonical bytes hashed, digest embedded beside it. */
  function stampPayload(payload) {
    var body = {};
    for (var k in payload) {
      if (Object.prototype.hasOwnProperty.call(payload, k)) { body[k] = payload[k]; }
    }
    var canonical = canonicalJson(body);
    body.integrity = { algorithm: 'SHA-256', canonicalJsonSha256: sha256Hex(canonical) };
    return {
      stamped: body,
      canonical: canonical,
      sha256: body.integrity.canonicalJsonSha256,
      json: JSON.stringify(body, null, 2)
    };
  }

  /*
   * Re-verify a digest stamped report from its object or JSON text.
   * Any payload change, truncation or digest edit is caught; a hostile
   * or malformed input returns invalid rather than throwing.
   */
  function verifyReport(reportOrJson) {
    var report = reportOrJson;
    if (typeof reportOrJson === 'string') {
      try { report = JSON.parse(reportOrJson); }
      catch (err) {
        return { valid: false, reason: 'report is not valid JSON', expectedSha: null, actualSha: null };
      }
    }
    if (!report || typeof report !== 'object' || Object.prototype.toString.call(report) === '[object Array]') {
      return { valid: false, reason: 'report payload is missing', expectedSha: null, actualSha: null };
    }
    var integrity = report.integrity;
    if (!integrity || integrity.algorithm !== 'SHA-256' ||
        typeof integrity.canonicalJsonSha256 !== 'string') {
      return { valid: false, reason: 'report carries no SHA-256 integrity digest', expectedSha: null, actualSha: null };
    }
    var body = {};
    var keys = Object.keys(report);
    for (var i = 0; i < keys.length; i++) {
      if (keys[i] !== 'integrity') {
        Object.defineProperty(body, keys[i], {
          value: report[keys[i]], enumerable: true, writable: true, configurable: true
        });
      }
    }
    var actual;
    try { actual = sha256Hex(canonicalJson(body)); }
    catch (err2) {
      return { valid: false, reason: 'payload cannot be canonicalized', expectedSha: null, actualSha: null };
    }
    var expected = integrity.canonicalJsonSha256;
    if (!/^[0-9a-f]{64}$/.test(expected)) {
      return { valid: false, reason: 'embedded digest is malformed', expectedSha: expected, actualSha: actual };
    }
    return {
      valid: actual === expected,
      reason: actual === expected
        ? 'integrity digest matches the canonical payload'
        : 'payload does not match the embedded digest (tampering or truncation)',
      expectedSha: expected,
      actualSha: actual
    };
  }

  /*
   * A text cell starting with =, +, - or @ runs as a formula on
   * spreadsheet import; leading whitespace or control characters smuggle
   * the same effect. Prefixing a single quote marks the cell as text.
   */
  function csvTextCell(value) {
    var s = (value == null) ? '' : String(value);
    if (s === '') { return ''; }
    var out = s.replace(/"/g, '""');
    if (/^[=+\-@\x00-\x20\x7F]/.test(out)) { out = "'" + out; }
    if (/[\r\n"]/.test(s) || s.indexOf(',') !== -1 || out !== s) {
      out = '"' + out + '"';
    }
    return out;
  }

  function csvNum(v, places) {
    return isFinite(v) ? v.toFixed(places == null ? 4 : places) : '';
  }

  /* CSV export: comment provenance header plus one row per policy. */
  function reportCsv(report, sha256) {
    var lines = [
      '# schema tokenscope-slo-report/1',
      '# sha256 ' + sha256,
      '# workload ' + report.state.workload + ' sloP95Ms ' + report.state.sloMs +
        ' memoryGB ' + report.state.memGB + ' deterministic synthetic data',
      'policy,requests,total_cost_usd,cost_per_request_usd,monthly_cost_usd,p50_ms,p95_ms,slo_attainment_pct,meets_slo,savings_vs_premium_pct,escalations,success_rate_pct,effective_concurrency'
    ];
    report.rows.forEach(function (r) {
      lines.push([
        csvTextCell(r.name),
        String(r.requests),
        csvNum(r.totalCost, 6),
        csvNum(r.costPerRequest, 9),
        csvNum(r.monthlyCost, 4),
        r.p50Ms == null ? '' : csvNum(r.p50Ms, 3),
        r.p95Ms == null ? '' : csvNum(r.p95Ms, 3),
        csvNum(r.sloAttainment * 100, 2),
        r.meetsSlo ? 'yes' : 'no',
        csvNum(r.savingsVsPremiumPct, 4),
        String(r.escalations),
        csvNum(r.successRate * 100, 2),
        String(r.effectiveConcurrency)
      ].join(','));
    });
    return lines.join('\n') + '\n';
  }

  function mdEsc(v) {
    return String(v == null ? '' : v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  }

  /* Markdown export: tables plus the digest in a verifiable footer. */
  function reportMarkdown(report, sha256) {
    var st = report.state;
    var lines = [];
    lines.push('# TokenScope SLO And Pareto Lab Report');
    lines.push('');
    for (var i = 0; i < REPORT_DISCLAIMERS.length; i++) {
      lines.push('> ' + mdEsc(REPORT_DISCLAIMERS[i]));
    }
    lines.push('');
    lines.push('## Lab State');
    lines.push('');
    lines.push('| Field | Value |');
    lines.push('| --- | --- |');
    lines.push('| Workload regime | ' + mdEsc(report.workload.name) + ' (synthetic, seed ' + report.workload.seed + ') |');
    lines.push('| SLO p95 target | ' + st.sloMs + ' ms |');
    lines.push('| Memory budget | ' + st.memGB + ' GB |');
    lines.push('| Target concurrent sequences | ' + st.targetSeq + ' |');
    lines.push('| Selected policy | ' + mdEsc(POLICIES[st.policy].name) + ' |');
    lines.push('');
    lines.push('## KV Cache Cliff');
    lines.push('');
    lines.push('| Field | Value |');
    lines.push('| --- | --- |');
    lines.push('| Workload p95 context | ' + report.contextTokens + ' tokens |');
    lines.push('| KV bytes per token | ' + report.cliff.kvPerToken + ' |');
    lines.push('| Memory left for KV | ' + roundTo(report.cliff.freeForKvGB, 3) + ' GB |');
    lines.push('| Capacity at workload context | ' + report.cliff.capacityAtContext + ' sequences |');
    lines.push('| Cliff context for target ' + st.targetSeq + ' | ' + report.cliff.cliffContextTokens + ' tokens |');
    lines.push('');
    lines.push('## Policy Comparison');
    lines.push('');
    lines.push('| Policy | Cost Per Request | Monthly Cost | p50 ms | p95 ms | SLO Attainment | Meets SLO | Savings Vs Premium |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
    report.rows.forEach(function (r) {
      lines.push('| ' + mdEsc(r.name) + ' | $' + csvNum(r.costPerRequest, 6) +
        ' | $' + csvNum(r.monthlyCost, 2) +
        ' | ' + (r.p50Ms == null ? 'n/a' : csvNum(r.p50Ms, 1)) +
        ' | ' + (r.p95Ms == null ? 'n/a' : csvNum(r.p95Ms, 1)) +
        ' | ' + csvNum(r.sloAttainment * 100, 1) + '%' +
        ' | ' + (r.meetsSlo ? 'yes' : 'no') +
        ' | ' + csvNum(r.savingsVsPremiumPct, 2) + '% |');
    });
    lines.push('');
    lines.push('Pareto frontier (cost vs p95 latency): ' +
      (report.pareto.length
        ? report.pareto.map(function (id) { return mdEsc(POLICIES[id].name); }).join(', ')
        : 'none'));
    lines.push('');
    lines.push('## Integrity');
    lines.push('');
    lines.push('- Algorithm: SHA-256 over canonical JSON (key sorted, byte deterministic)');
    lines.push('- Digest: ' + sha256);
    lines.push('- Scope: a checksum that detects accidental edits or truncation; not a signature, there is no secret key, and it does not prove authorship.');
    lines.push('- Replay: recompute canonical JSON of the payload without the integrity block and compare digests.');
    lines.push('');
    return lines.join('\n');
  }

  /*
   * One canonical digest stamped bundle per state key. The on page
   * fingerprint, JSON export, CSV provenance header and Markdown footer
   * all read from this single cached object so they can never disagree.
   */
  var bundleCache = { key: null, bundle: null };

  function getReportBundle(rawState, models) {
    var state = normalizeState(rawState);
    var key = canonicalJson(state) + '|' + canonicalJson(models || []);
    if (bundleCache.key === key && bundleCache.bundle) {
      return bundleCache.bundle;
    }
    var report = runComparison(state, models);
    var payload = buildReportPayload(report);
    var stamped = stampPayload(payload);
    var bundle = {
      key: key,
      state: state,
      report: report,
      payload: payload,
      stamped: stamped.stamped,
      sha256: stamped.sha256,
      json: stamped.json,
      csv: reportCsv(report, stamped.sha256),
      markdown: reportMarkdown(report, stamped.sha256)
    };
    bundleCache = { key: key, bundle: bundle };
    return bundle;
  }

  /* ---------- #ts= URL hash codec ---------- */

  function b64urlEncode(text) {
    var b64;
    if (typeof Buffer !== 'undefined') {
      b64 = Buffer.from(text, 'utf8').toString('base64');
    } else {
      b64 = btoa(unescape(encodeURIComponent(text)));
    }
    return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function b64urlDecode(text) {
    text = String(text);
    if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) { return null; }
    var alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    var rem = text.length % 4;
    if (rem === 2 || rem === 3) {
      var lastValue = alphabet.indexOf(text.charAt(text.length - 1));
      var paddingBits = rem === 2 ? 15 : 3;
      if ((lastValue & paddingBits) !== 0) { return null; }
    }
    var b64 = text.replace(/-/g, '+').replace(/_/g, '/');
    try {
      if (typeof Buffer !== 'undefined') {
        return Buffer.from(b64, 'base64').toString('utf8');
      }
      return decodeURIComponent(escape(atob(b64)));
    } catch (err) { return null; }
  }

  /*
   * Encode the normalized lab state as a #ts= fragment. The input is
   * normalized first so a live state object and a partial one produce the
   * same fragment for the same effective state.
   */
  function encodeStateHash(rawState, validTabs) {
    var s = normalizeState(rawState, validTabs);
    var compact = {
      v: 1,
      w: s.workload,
      slo: Math.round(s.sloMs),
      mem: Math.round(s.memGB * 100) / 100,
      tgt: s.targetSeq,
      spl: s.splitTokens,
      esc: Math.round(s.escalateBelow * 1000) / 1000,
      pol: s.policy,
      tab: s.tab
    };
    return HASH_PREFIX + b64urlEncode(JSON.stringify(compact));
  }

  /*
   * Decode a #ts= fragment into a normalized state, or null on any
   * malformed input. Unknown keys are dropped, values are clamped into
   * the UI ranges, and __proto__ style keys can never escape the
   * whitelist.
   */
  function decodeStateHash(hash, validTabs) {
    if (typeof hash !== 'string' || hash.indexOf(HASH_PREFIX) !== 0) { return null; }
    var payload = hash.slice(HASH_PREFIX.length);
    if (!/^[A-Za-z0-9_-]{8,4000}$/.test(payload)) { return null; }
    var decoded = b64urlDecode(payload);
    if (decoded == null) { return null; }
    var compact;
    try { compact = JSON.parse(decoded); }
    catch (err) { return null; }
    if (!compact || typeof compact !== 'object' ||
        Object.prototype.toString.call(compact) !== '[object Object]' ||
        compact.v !== 1) {
      return null;
    }
    var out = {};
    if (own(WORKLOADS, compact.w)) { out.workload = compact.w; }
    if (isFinite(Number(compact.slo))) { out.sloMs = Number(compact.slo); }
    if (isFinite(Number(compact.mem))) { out.memGB = Number(compact.mem); }
    if (isFinite(Number(compact.tgt))) { out.targetSeq = Number(compact.tgt); }
    if (isFinite(Number(compact.spl))) { out.splitTokens = Number(compact.spl); }
    if (isFinite(Number(compact.esc))) { out.escalateBelow = Number(compact.esc); }
    if (own(POLICIES, compact.pol)) { out.policy = compact.pol; }
    var tabs = validTabs || TABS;
    if (tabs.indexOf(compact.tab) >= 0) { out.tab = compact.tab; }
    return normalizeState(out, tabs);
  }

  /* ---------- in-page deterministic self tests ---------- */

  function runSelfTests(models) {
    var results = [];
    function check(id, name, fn) {
      try {
        var detail = fn();
        results.push({ id: id, name: name, pass: true, detail: String(detail == null ? 'ok' : detail).slice(0, 140) });
      } catch (err) {
        results.push({ id: id, name: name, pass: false, detail: String((err && err.message) || err).slice(0, 140) });
      }
    }
    function must(cond, fail, ok) {
      if (!cond) { throw new Error(fail); }
      return ok == null ? 'ok' : ok;
    }

    var testModels = (models && models.length) ? models : [
      { id: 'nano', name: 'Nano', tier: 0, inputPerMillion: 0.10, outputPerMillion: 0.40, ttftMs: 120, tokensPerSecond: 180 },
      { id: 'mini', name: 'Mini', tier: 1, inputPerMillion: 0.30, outputPerMillion: 1.20, ttftMs: 150, tokensPerSecond: 120 },
      { id: 'core', name: 'Core', tier: 2, inputPerMillion: 0.80, outputPerMillion: 3.00, ttftMs: 220, tokensPerSecond: 70 },
      { id: 'pro', name: 'Pro', tier: 3, inputPerMillion: 2.50, outputPerMillion: 10.00, ttftMs: 350, tokensPerSecond: 40 },
      { id: 'ultra', name: 'Ultra', tier: 4, inputPerMillion: 6.00, outputPerMillion: 24.00, ttftMs: 500, tokensPerSecond: 25 }
    ];

    check('sha256-empty', 'SHA-256 FIPS 180-4 vector: empty message', function () {
      return must(sha256Hex('') === 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
        'digest mismatch', 'digest matches');
    });
    check('sha256-abc', 'SHA-256 FIPS 180-4 vector: abc', function () {
      return must(sha256Hex('abc') === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
        'digest mismatch', 'digest matches');
    });
    check('sha256-448', 'SHA-256 FIPS 180-4 vector: 448 bit message', function () {
      return must(sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq') ===
        '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
        'digest mismatch', 'digest matches');
    });
    check('sha256-million', 'SHA-256 FIPS 180-4 vector: one million a characters', function () {
      var block = '';
      var s = '';
      for (var i = 0; i < 100; i++) { block += 'aaaaaaaaaa'; }
      for (var j = 0; j < 1000; j++) { s += block; }
      return must(s.length === 1000000 &&
        sha256Hex(s) === 'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0',
        'digest mismatch', 'digest matches');
    });
    check('canonical-proto', 'canonical JSON orders keys and survives a literal __proto__ key', function () {
      var parsed = JSON.parse('{"z":1,"a":2,"__proto__":{"x":1}}');
      var out = canonicalJson(parsed);
      return must(out === '{"__proto__":{"x":1},"a":2,"z":1}' && ({}).x === undefined,
        'canonical order or prototype safety failed', 'sorted and unpolluted');
    });
    check('pricing-linear', 'pricing engine cost scales linearly with tokens', function () {
      var a = Pricing.requestCost(testModels[0], 1000, 500);
      var b = Pricing.requestCost(testModels[0], 2000, 1000);
      return must(Math.abs(b - 2 * a) < 1e-9, 'nonlinear cost', 'doubles exactly');
    });
    check('kv-exact', 'KV bytes per token hits the known 131072 byte value', function () {
      var v = Memory.kvBytesPerToken({ layers: 32, kvHeads: 8, headDim: 128, kvQuant: 'fp16' });
      return must(v === 131072, 'expected 131072, got ' + v, '131072 bytes');
    });
    check('kv-cliff', 'KV cliff closed form matches a brute force scan', function () {
      var cfg = { paramsBillions: 8, layers: 32, kvHeads: 8, headDim: 128, contextTokens: 1, weightQuant: 'fp16', kvQuant: 'fp16', budgetGB: 24 };
      var fit = Memory.fitReport(cfg);
      var perToken = Memory.kvBytesPerToken(cfg);
      var target = 8;
      var closed = kvCliffContext(fit.freeForKvBytes, perToken, target);
      var scanned = 0;
      for (var ctx = 1; ctx <= 200000; ctx++) {
        if (Memory.maxConcurrentSequences(perToken * ctx, fit.freeForKvBytes) >= target) {
          scanned = ctx;
        }
      }
      return must(closed === scanned, 'closed ' + closed + ' != scanned ' + scanned, 'cliff at ' + closed + ' tokens');
    });
    check('queue-order', 'queue percentile keeps p95 at or above p50', function () {
      var r = Queue.simulateQueue({ arrivalRatePerSec: 3, serviceSecondsPerRequest: 0.3, batchSize: 4, maxRequests: 80, seed: 7 });
      return must(r.p95 != null && r.p50 != null && r.p95 >= r.p50, 'p95 below p50', 'p95 ' + r.p95 + ' >= p50 ' + r.p50);
    });
    check('routing-conservation', 'routing replay bills exactly the attempts it makes', function () {
      var log = generateWorkloadLog('chat-interactive').slice(0, 20);
      var rows = evaluatePolicy('confidence-cascade', log, testModels, { sloMs: 2500, splitTokens: 2048, escalateBelow: 0.8 });
      var sum = 0;
      rows.forEach(function (r, i) {
        var expect = 0;
        r.chain.forEach(function (id) {
          var m = null;
          for (var j = 0; j < testModels.length; j++) { if (testModels[j].id === id) { m = testModels[j]; } }
          expect += Pricing.requestCost(m, log[i].inputTokens, log[i].outputTokens);
        });
        if (Math.abs(r.cost - expect) > 1e-9) { throw new Error('row ' + i + ' cost drift'); }
        sum += r.cost;
      });
      return 'all ' + rows.length + ' rows conserved';
    });
    check('pareto-dominance', 'Pareto frontier keeps exactly the non dominated points', function () {
      var pts = [
        { policyId: 'a', cost: 1, p95: 10 },
        { policyId: 'b', cost: 2, p95: 5 },
        { policyId: 'c', cost: 2, p95: 9 },
        { policyId: 'd', cost: 3, p95: 1 },
        { policyId: 'e', cost: NaN, p95: 1 }
      ];
      var f = paretoFrontier(pts);
      return must(f.join(',') === 'a,b,d', 'frontier was ' + f.join(','), 'a,b,d survive');
    });
    check('comparator-determinism', 'the five policy comparator is byte deterministic', function () {
      var a = runComparison({ workload: 'chat-interactive', sloMs: 2500, memGB: 24, targetSeq: 8, policy: 'slo-guarded-cascade' }, testModels);
      var b = runComparison({ workload: 'chat-interactive', sloMs: 2500, memGB: 24, targetSeq: 8, policy: 'slo-guarded-cascade' }, testModels);
      return must(canonicalJson(buildReportPayload(a)) === canonicalJson(buildReportPayload(b)),
        'rerun drift', 'identical payload');
    });
    check('comparator-finite', 'every policy reports finite latency and bounded attainment on all regimes', function () {
      var ids = WORKLOAD_IDS;
      for (var i = 0; i < ids.length; i++) {
        var r = runComparison({ workload: ids[i], sloMs: WORKLOADS[ids[i]].defaultSloMs, memGB: 24, targetSeq: 8 }, testModels);
        for (var j = 0; j < r.rows.length; j++) {
          var row = r.rows[j];
          if (!isFinite(row.p50Ms) || !isFinite(row.p95Ms) ||
              !(row.sloAttainment >= 0 && row.sloAttainment <= 1)) {
            return must(false, ids[i] + '/' + row.policyId);
          }
        }
      }
      return '4 regimes x 5 policies finite';
    });
    check('csv-injection', 'CSV cells escape formula injection and quoting', function () {
      return must(csvTextCell('=SUM(1,2)') === '"\'=SUM(1,2)"' &&
        csvTextCell('+cmd') === '"\'+cmd"' &&
        csvTextCell('say "hi"') === '"say ""hi"""' &&
        csvTextCell('plain') === 'plain' &&
        csvTextCell('=CMD()') === '"\'=CMD()"',
        'escape failure', 'formula cells prefixed');
    });
    check('tamper', 'integrity digest verifies clean and fails after one edit', function () {
      var bundle = getReportBundle({ workload: 'chat-interactive', sloMs: 2500, memGB: 24, targetSeq: 8, policy: 'all-premium' }, testModels);
      if (!verifyReport(bundle.json).valid) { return must(false, 'intact report failed verify'); }
      var tampered = JSON.parse(bundle.json);
      tampered.policies[0].totalCostUsd = 0;
      return must(!verifyReport(tampered).valid, 'tampered report passed verify', 'edit caught');
    });
    check('digest-parity', 'one digest stamps page, JSON, CSV and Markdown', function () {
      var bundle = getReportBundle({ workload: 'burst-spike', sloMs: 6000, memGB: 48, targetSeq: 16, policy: 'static-mid' }, testModels);
      var inCsv = bundle.csv.indexOf('# sha256 ' + bundle.sha256) !== -1;
      var inMd = bundle.markdown.indexOf('- Digest: ' + bundle.sha256) !== -1;
      var inJson = bundle.json.indexOf('"canonicalJsonSha256": "' + bundle.sha256 + '"') !== -1;
      return must(inCsv && inMd && inJson, 'digest drift between exports', 'same digest in all three exports');
    });
    check('hash-roundtrip', '#ts= bookmark round trips and rejects hostile input', function () {
      var s = { workload: 'rag-long-context', sloMs: 9000, memGB: 48.5, targetSeq: 12, splitTokens: 4096, escalateBelow: 0.7, policy: 'length-aware-split', tab: 'lab' };
      var d = decodeStateHash(encodeStateHash(s));
      var ok = d && d.workload === s.workload && d.sloMs === 9000 &&
        d.memGB === 48.5 && d.targetSeq === 12 && d.splitTokens === 4096 &&
        d.escalateBelow === 0.7 && d.policy === s.policy && d.tab === 'lab';
      if (!ok) { return must(false, 'round trip dropped a field'); }
      var junk = decodeStateHash('#ts=%%%notb64') === null &&
        decodeStateHash('#ts=' + b64urlEncode('{"v":9}')) === null &&
        decodeStateHash('#ts=' + b64urlEncode('{"v":1,"w":"__proto__","pol":"constructor"}')) !== null;
      return must(junk, 'hostile hash handling failed', 'round trip clean, junk rejected');
    });
    return results;
  }

  return {
    REPORT_SCHEMA: REPORT_SCHEMA,
    HASH_PREFIX: HASH_PREFIX,
    LIMITS: LIMITS,
    TABS: TABS,
    WORKLOADS: WORKLOADS,
    WORKLOAD_IDS: WORKLOAD_IDS,
    POLICIES: POLICIES,
    POLICY_IDS: POLICY_IDS,
    LAB_SHAPE: LAB_SHAPE,
    REPORT_DISCLAIMERS: REPORT_DISCLAIMERS,
    SERVICE_FRACTION: SERVICE_FRACTION,
    roundTo: roundTo,
    normalizeState: normalizeState,
    generateWorkloadLog: generateWorkloadLog,
    workloadContextTokens: workloadContextTokens,
    sloGuardedPick: sloGuardedPick,
    sloGuardedReplay: sloGuardedReplay,
    evaluatePolicy: evaluatePolicy,
    kvCliffContext: kvCliffContext,
    paretoFrontier: paretoFrontier,
    runComparison: runComparison,
    canonicalJson: canonicalJson,
    sha256Hex: sha256Hex,
    buildReportPayload: buildReportPayload,
    stampPayload: stampPayload,
    verifyReport: verifyReport,
    csvTextCell: csvTextCell,
    reportCsv: reportCsv,
    reportMarkdown: reportMarkdown,
    getReportBundle: getReportBundle,
    encodeStateHash: encodeStateHash,
    decodeStateHash: decodeStateHash,
    b64urlEncode: b64urlEncode,
    b64urlDecode: b64urlDecode,
    runSelfTests: runSelfTests
  };
});
