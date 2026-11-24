/*
 * TokenScope: pricing math for the Model Planner.
 * All price and latency inputs are fixture values supplied by the caller
 * (the editable table in the UI). No vendor is quoted anywhere.
 *
 * INTEGRATION POINT: a live pricing source would replace the fixture models
 * with the same object shape; see "Where a Nebius Key Would Plug In" in the
 * README. This module never performs network requests.
 *
 * Browser global: TokenScopePricing. Node: module.exports.
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.TokenScopePricing = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function roundTo(value, places) {
    var f = Math.pow(10, places);
    var r = Math.round(value * f) / f;
    return isFinite(r) ? r : value;
  }

  /* Negative or non finite quantities are meaningless here, not negative
     money: they clean to zero so hostile inputs can never mint refunds. */
  function cleanQty(v) {
    v = Number(v);
    return (isFinite(v) && v > 0) ? v : 0;
  }

  /*
   * Cost of one request in USD:
   *   (input tokens / 1e6) * input price per 1M
   * + (output tokens / 1e6) * output price per 1M
   */
  function requestCost(model, inputTokens, outputTokens) {
    model = model || {};
    var input = (cleanQty(inputTokens) / 1000000) * cleanQty(model.inputPerMillion);
    var output = (cleanQty(outputTokens) / 1000000) * cleanQty(model.outputPerMillion);
    return roundTo(input + output, 9);
  }

  function costPer1kRequests(model, inputTokens, outputTokens) {
    return roundTo(requestCost(model, inputTokens, outputTokens) * 1000, 6);
  }

  function monthlyCost(model, requestsPerDay, inputTokens, outputTokens, days) {
    var d = (typeof days === 'number' && isFinite(days) && days > 0) ? days : 30;
    return roundTo(requestCost(model, inputTokens, outputTokens) * cleanQty(requestsPerDay) * d, 6);
  }

  /* Expected wall clock seconds for one response: TTFT plus decode time.
     Returns null when the fixture has no usable decode rate; the caller
     renders the value as n/a instead of Infinity. */
  function requestLatencySeconds(model, outputTokens) {
    model = model || {};
    var tps = Number(model.tokensPerSecond);
    if (!(tps > 0) || !isFinite(tps)) return null;
    return cleanQty(model.ttftMs) / 1000 + cleanQty(outputTokens) / tps;
  }

  function cheapestModel(models, inputTokens, outputTokens) {
    models = models || [];
    var best = null;
    for (var i = 0; i < models.length; i++) {
      if (!best || requestCost(models[i], inputTokens, outputTokens) < requestCost(best, inputTokens, outputTokens)) {
        best = models[i];
      }
    }
    return best;
  }

  function fastestModel(models) {
    models = models || [];
    var best = null;
    var bestTps = -Infinity;
    for (var i = 0; i < models.length; i++) {
      var tps = Number((models[i] || {}).tokensPerSecond);
      if (!isFinite(tps) || tps <= 0) { continue; }
      if (!best || tps > bestTps) {
        best = models[i];
        bestTps = tps;
      }
    }
    return best;
  }

  /*
   * One comparison row per model for the planner results grid.
   * workload: { inputTokens, outputTokens, requestsPerDay, days }
   */
  function compareModels(models, workload) {
    models = models || [];
    workload = workload || {};
    return models.map(function (model) {
      return {
        id: model.id,
        name: model.name,
        tier: model.tier,
        costPerRequest: requestCost(model, workload.inputTokens, workload.outputTokens),
        costPer1k: costPer1kRequests(model, workload.inputTokens, workload.outputTokens),
        monthlyCost: monthlyCost(model, workload.requestsPerDay, workload.inputTokens, workload.outputTokens, workload.days),
        latencySeconds: requestLatencySeconds(model, workload.outputTokens),
        tokensPerSecond: model.tokensPerSecond
      };
    });
  }

  /* A cost that cannot be computed finitely is reported, never hidden
     behind a $0.0000 that would claim the request is free. */
  function formatUSD(value) {
    return isFinite(Number(value)) ? '$' + Number(value).toFixed(4) : 'n/a';
  }

  return {
    roundTo: roundTo,
    requestCost: requestCost,
    costPer1kRequests: costPer1kRequests,
    monthlyCost: monthlyCost,
    requestLatencySeconds: requestLatencySeconds,
    cheapestModel: cheapestModel,
    fastestModel: fastestModel,
    compareModels: compareModels,
    formatUSD: formatUSD
  };
});
