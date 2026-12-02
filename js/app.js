/*
 * TokenScope app wiring: tabs, panel renders, canvas sweep chart and the
 * guided tour. All computation comes from the engine modules in
 * js/engine; this file only reads inputs, calls engines and paints the DOM.
 * No network calls are made anywhere in this file.
 */
(function () {
  'use strict';

  var Fixtures = window.TokenScopeFixtures;
  var Pricing = window.TokenScopePricing;
  var Memory = window.TokenScopeMemory;
  var Queue = window.TokenScopeQueue;
  var Routing = window.TokenScopeRouting;
  var SloLab = window.TokenScopeSloLab;

  /* The lab script is optional: without it the SLO Lab tab and panel hide
     cleanly and the rest of the studio is untouched. */
  var LAB_OK = !!SloLab;

  var TAB_IDS = ['planner', 'memory', 'sim', 'route'];
  var TAB_EL = {
    planner: 'tab-planner',
    memory: 'tab-memory',
    sim: 'tab-sim',
    route: 'tab-route'
  };
  var PANEL_EL = {
    planner: 'panel-planner',
    memory: 'panel-memory',
    sim: 'panel-sim',
    route: 'panel-route'
  };
  if (LAB_OK) {
    TAB_IDS.push('lab');
    TAB_EL.lab = 'tab-lab';
    PANEL_EL.lab = 'panel-lab';
  }

  var SWEEP_RATES = [0.5, 1, 2, 3, 4, 6];
  var CATEGORIES = Fixtures.CATEGORIES;

  /* Chart palette, mirrored from the stylesheet tokens. */
  var CHART = {
    accent: '#3ad6e8',
    ink: 'rgba(233, 237, 242, 0.88)',
    muted: '#9aa4b1',
    faint: '#7d8794',
    grid: 'rgba(148, 163, 184, 0.10)',
    gridStrong: 'rgba(148, 163, 184, 0.22)',
    crosshair: 'rgba(58, 214, 232, 0.45)',
    font: '10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
  };
  var CHART_M = { top: 30, right: 20, bottom: 50, left: 64 };

  var FIXTURE_FIELDS = [
    { key: 'inputPerMillion', step: '0.01', min: '0', label: 'Input, USD per 1M', aria: 'input price in USD per million tokens' },
    { key: 'outputPerMillion', step: '0.01', min: '0', label: 'Output, USD per 1M', aria: 'output price in USD per million tokens' },
    { key: 'ttftMs', step: '1', min: '0', label: 'First token, ms', aria: 'first token latency in milliseconds' },
    { key: 'tokensPerSecond', step: '1', min: '1', label: 'Output, tokens per second', aria: 'output tokens per second' }
  ];

  /*
   * INTEGRATION POINT: NEBIUS. state.models is the single source of pricing
   * and latency fixtures for every panel. A future live build would hydrate
   * this array from a Nebius inference API through a small server side
   * proxy; see README, "Where a Nebius Inference API Key Would Plug In".
   * No such call exists in this build and nothing here touches the network.
   */
  var state = {
    models: clone(Fixtures.MODELS),
    defaultModels: clone(Fixtures.MODELS),
    workload: { inputTokens: 1200, outputTokens: 600, requestsPerDay: 2000, days: 30 },
    rules: [
      { id: 'rule-1', category: 'reason', minInputTokens: 0, targetModelId: 'pro', escalateBelow: 0.8 },
      { id: 'rule-2', category: 'code', minInputTokens: 0, targetModelId: 'core', escalateBelow: 0.75 },
      { id: 'rule-3', category: 'any', minInputTokens: 4000, targetModelId: 'mini', escalateBelow: null }
    ],
    log: Fixtures.makeSyntheticLog(7, 60)
  };

  var currentTab = 'planner';
  var lastSweep = [];
  var ruleCounter = 3;
  var heroIntroDone = false;
  var heroRaf = null;
  var chartHover = null;
  var chartGeo = null;

  /* ---------- helpers ---------- */

  function $(id) {
    return document.getElementById(id);
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function readNum(id, fallback) {
    var v = parseFloat($(id).value);
    return isFinite(v) ? v : fallback;
  }

  function motionOk() {
    return !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  /* Non finite numbers render as n/a, never as $0.00 or "Infinity". */
  function fmtUSD2(v) {
    if (!isFinite(v)) { return 'n/a'; }
    return '$' + v.toFixed(2);
  }

  function fmtSec(v) {
    if (v == null || !isFinite(v)) { return 'n/a'; }
    return v.toFixed(3) + ' s';
  }

  function fmtSec2(v) {
    if (v == null || !isFinite(v)) { return 'n/a'; }
    return v.toFixed(2) + ' s';
  }

  function fmtPct(v) {
    if (!isFinite(v)) { return 'n/a'; }
    return (v * 100).toFixed(1) + '%';
  }

  function pad2(n) {
    return (n < 10 ? '0' : '') + n;
  }

  function debounce(fn, ms) {
    var timer = null;
    return function () {
      window.clearTimeout(timer);
      timer = window.setTimeout(fn, ms);
    };
  }

  function modelName(id) {
    for (var i = 0; i < state.models.length; i++) {
      if (state.models[i].id === id) { return state.models[i].name; }
    }
    return id;
  }

  function tierName(tier) {
    for (var i = 0; i < state.models.length; i++) {
      if (state.models[i].tier === tier) { return state.models[i].name; }
    }
    return 'Tier ' + tier;
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) { node.className = className; }
    if (text != null) { node.textContent = text; }
    return node;
  }

  function statBlock(label, value, modifier) {
    var div = el('div', 'stat' + (modifier ? ' stat-' + modifier : ''));
    div.appendChild(el('span', 'stat-label', label));
    div.appendChild(el('span', 'stat-value', value));
    return div;
  }

  function addBadge(host, text, modifier) {
    var badge = el('span', 'flag' + (modifier ? ' ' + modifier : ''), text);
    host.appendChild(badge);
  }

  /* ---------- tabs ---------- */

  function moveTabIndicator() {
    var rail = $('panel-tabs');
    var ind = $('tab-indicator');
    if (!rail || !ind) { return; }
    var active = rail.querySelector('.tab[aria-selected="true"]');
    if (!active) { return; }
    ind.style.width = active.offsetWidth + 'px';
    ind.style.transform = 'translateX(' + active.offsetLeft + 'px)';
  }

  function activatePanel(name) {
    if (TAB_IDS.indexOf(name) === -1) { name = TAB_IDS[0]; }
    currentTab = name;
    TAB_IDS.forEach(function (tab) {
      var active = tab === name;
      var tabEl = $(TAB_EL[tab]);
      var panelEl = $(PANEL_EL[tab]);
      tabEl.setAttribute('aria-selected', active ? 'true' : 'false');
      tabEl.tabIndex = active ? 0 : -1;
      if (active) {
        panelEl.removeAttribute('hidden');
      } else {
        panelEl.setAttribute('hidden', '');
      }
    });
    moveTabIndicator();
    if (name === 'sim') {
      drawSimChart(lastSweep);
    }
    if (name === 'lab') {
      renderLab();
    }
    updateShareHash();
  }

  function wireTabs() {
    TAB_IDS.forEach(function (tab) {
      $(TAB_EL[tab]).addEventListener('click', function () {
        activatePanel(tab);
      });
    });
    $('panel-tabs').addEventListener('keydown', function (e) {
      var idx = TAB_IDS.indexOf(currentTab);
      var next = null;
      if (e.key === 'ArrowRight') { next = (idx + 1) % TAB_IDS.length; }
      else if (e.key === 'ArrowLeft') { next = (idx - 1 + TAB_IDS.length) % TAB_IDS.length; }
      else if (e.key === 'Home') { next = 0; }
      else if (e.key === 'End') { next = TAB_IDS.length - 1; }
      if (next !== null) {
        e.preventDefault();
        activatePanel(TAB_IDS[next]);
        $(TAB_EL[TAB_IDS[next]]).focus();
      }
    });
  }

  /* ---------- bench readout rail ---------- */

  function runHeroIntro(counters) {
    if (heroRaf) {
      window.cancelAnimationFrame(heroRaf);
      heroRaf = null;
    }
    var t0 = null;
    var DUR = 900;
    function tick(ts) {
      if (t0 === null) { t0 = ts; }
      var p = Math.min(1, (ts - t0) / DUR);
      var eased = 1 - Math.pow(1 - p, 3);
      counters.forEach(function (c) {
        c.el.textContent = c.format(c.target * eased);
      });
      if (p < 1) {
        heroRaf = window.requestAnimationFrame(tick);
      } else {
        heroRaf = null;
      }
    }
    heroRaf = window.requestAnimationFrame(tick);
  }

  function renderHeroReadout(rows, cheapestId, fastestId) {
    var costEl = $('hero-read-cost');
    var latEl = $('hero-read-latency');
    if (!costEl || !latEl) { return; }

    var cheapest = null;
    var fastest = null;
    rows.forEach(function (r) {
      if (r.id === cheapestId) { cheapest = r; }
      if (r.id === fastestId) { fastest = r; }
    });
    if (!cheapest) { return; }

    var costSub = $('hero-read-cost-sub');
    var latSub = $('hero-read-latency-sub');
    if (costSub) { costSub.textContent = 'Lowest Tier, ' + cheapest.name; }
    if (latSub) {
      latSub.textContent = fastest
        ? fastest.name + ' At ' + fastest.tokensPerSecond + ' Tokens Per Second'
        : '';
    }

    if (!heroIntroDone && motionOk()) {
      runHeroIntro([
        { el: costEl, target: cheapest.costPerRequest, format: function (v) { return '$' + v.toFixed(4); } },
        { el: latEl, target: fastest ? fastest.latencySeconds : 0, format: fmtSec2 }
      ]);
    } else {
      if (heroRaf) {
        window.cancelAnimationFrame(heroRaf);
        heroRaf = null;
      }
      costEl.textContent = '$' + cheapest.costPerRequest.toFixed(4);
      latEl.textContent = fmtSec2(fastest ? fastest.latencySeconds : null);
    }
    heroIntroDone = true;
  }

  /* ---------- model planner ---------- */

  function renderPlannerFixtures() {
    var body = $('planner-fixture-body');
    body.innerHTML = '';
    state.models.forEach(function (model) {
      var tr = document.createElement('tr');
      var nameTh = document.createElement('th');
      nameTh.scope = 'row';
      nameTh.textContent = model.name;
      tr.appendChild(nameTh);
      var tierTd = el('td', null, String(model.tier));
      tierTd.setAttribute('data-label', 'Tier');
      tr.appendChild(tierTd);
      FIXTURE_FIELDS.forEach(function (f) {
        var td = document.createElement('td');
        td.setAttribute('data-label', f.label);
        var input = document.createElement('input');
        input.className = 'num-input';
        input.type = 'number';
        input.min = f.min;
        input.step = f.step;
        input.value = model[f.key];
        input.setAttribute('aria-label', model.name + ' ' + f.aria);
        input.dataset.model = model.id;
        input.dataset.field = f.key;
        input.addEventListener('input', onFixtureEdit);
        td.appendChild(input);
        tr.appendChild(td);
      });
      body.appendChild(tr);
    });
  }

  function onFixtureEdit(e) {
    var id = e.target.dataset.model;
    var field = e.target.dataset.field;
    var value = parseFloat(e.target.value);
    state.models.forEach(function (model) {
      /* Fixture quantities are never negative; an impossible value clamps
         to zero so cost and latency math show zero or n/a, not refunds. */
      if (model.id === id && isFinite(value)) {
        model[field] = Math.max(0, value);
      }
    });
    renderPlannerResults();
  }

  function readWorkload() {
    state.workload = {
      inputTokens: readNum('wl-input-tokens', 1200),
      outputTokens: readNum('wl-output-tokens', 600),
      requestsPerDay: readNum('wl-rpd', 2000),
      days: readNum('wl-days', 30)
    };
    return state.workload;
  }

  function tierTicks(tier) {
    var wrap = el('span', 'tier-ticks');
    wrap.setAttribute('role', 'img');
    wrap.setAttribute('aria-label', 'Tier ' + tier + ' of 4');
    for (var i = 0; i <= 4; i++) {
      wrap.appendChild(el('i', i <= tier ? 'tick is-on' : 'tick'));
    }
    return wrap;
  }

  function renderPlannerResults() {
    var workload = readWorkload();
    var rows = Pricing.compareModels(state.models, workload);
    var cheapest = Pricing.cheapestModel(state.models, workload.inputTokens, workload.outputTokens);
    var fastest = Pricing.fastestModel(state.models);
    var cheapestId = cheapest ? cheapest.id : null;
    var fastestId = fastest ? fastest.id : null;
    var host = $('planner-results');
    host.innerHTML = '';

    rows.slice().sort(function (a, b) { return a.costPerRequest - b.costPerRequest; }).forEach(function (row) {
      var card = el('article', 'channel' + (row.id === cheapestId ? ' is-best' : ''));
      var header = el('header', 'channel-head');
      header.appendChild(el('h4', 'channel-name', row.name));
      header.appendChild(tierTicks(row.tier));
      card.appendChild(header);

      var big = el('p', 'channel-cost');
      big.appendChild(el('span', 'channel-cost-value', Pricing.formatUSD(row.costPerRequest)));
      big.appendChild(el('span', 'channel-cost-unit', 'per request'));
      card.appendChild(big);

      var dl = el('dl', 'channel-specs');
      [
        ['Per 1K Requests', Pricing.formatUSD(row.costPer1k)],
        ['Monthly At Workload', fmtUSD2(row.monthlyCost)],
        ['Expected Latency', fmtSec(row.latencySeconds)],
        ['Throughput', row.tokensPerSecond + ' tok/s']
      ].forEach(function (pair) {
        var wrap = document.createElement('div');
        wrap.appendChild(el('dt', null, pair[0]));
        wrap.appendChild(el('dd', null, pair[1]));
        dl.appendChild(wrap);
      });
      card.appendChild(dl);

      var badges = el('p', 'channel-flags');
      if (row.id === cheapestId) { addBadge(badges, 'Lowest Cost', 'flag-accent'); }
      if (row.id === fastestId) { addBadge(badges, 'Highest Throughput', ''); }
      if (badges.childNodes.length) { card.appendChild(badges); }

      host.appendChild(card);
    });

    renderHeroReadout(rows, cheapestId, fastestId);
  }

  function wirePlanner() {
    ['wl-input-tokens', 'wl-output-tokens', 'wl-rpd', 'wl-days'].forEach(function (id) {
      $(id).addEventListener('input', renderPlannerResults);
    });
    $('planner-reset').addEventListener('click', function () {
      state.models = clone(state.defaultModels);
      renderPlannerFixtures();
      renderPlannerResults();
    });
  }

  /* ---------- memory fit ---------- */

  function readMemoryCfg() {
    return {
      paramsBillions: readNum('mem-params', 8),
      layers: readNum('mem-layers', 32),
      kvHeads: readNum('mem-kv-heads', 8),
      headDim: readNum('mem-head-dim', 128),
      contextTokens: readNum('mem-context', 8192),
      weightQuant: $('mem-weight-quant').value,
      kvQuant: $('mem-kv-quant').value,
      budgetGB: readNum('mem-budget', 24)
    };
  }

  function buildProofExpr(expression, isFinal) {
    var p = el('p', 'proof-expr');
    var eq = expression.lastIndexOf('=');
    if (eq === -1) {
      p.appendChild(el('span', 'proof-lhs', expression));
      return p;
    }
    p.appendChild(el('span', 'proof-lhs', expression.slice(0, eq).trim()));
    p.appendChild(el('span', 'proof-eq', '='));
    p.appendChild(el('span', 'proof-result', expression.slice(eq + 1).trim()));
    return p;
  }

  function renderMemory() {
    var cfg = readMemoryCfg();
    var report = Memory.fitReport(cfg);

    var stepsHost = $('mem-steps');
    stepsHost.innerHTML = '';
    var steps = Memory.buildSteps(cfg);
    steps.forEach(function (step, i) {
      var isFinal = i === steps.length - 1;
      var li = el('li', 'proof-step' + (isFinal ? ' proof-final' : ''));
      li.appendChild(el('span', 'proof-index', pad2(i + 1)));
      var text = el('div', 'proof-body');
      text.appendChild(el('p', 'proof-label', step.label));
      text.appendChild(buildProofExpr(step.expression, isFinal));
      li.appendChild(text);
      stepsHost.appendChild(li);
    });

    var host = $('mem-results');
    host.innerHTML = '';
    host.appendChild(statBlock('Weights', report.weightsGB.toFixed(2) + ' GB'));
    host.appendChild(statBlock('KV Per Sequence', report.kvPerSequenceGB.toFixed(2) + ' GB'));
    host.appendChild(statBlock('KV Bytes Per Token', report.kvBytesPerTokenValue.toLocaleString('en-US')));
    host.appendChild(statBlock('Memory Left For KV', report.freeForKvGB.toFixed(2) + ' GB'));
    host.appendChild(statBlock('Max Concurrent Sequences', String(report.maxSequences), 'hero'));

    var verdict = $('mem-verdict');
    if (report.weightsBytes > cfg.budgetGB * 1e9) {
      verdict.className = 'verdict is-over';
      verdict.textContent = 'Over Budget. Weights alone need ' + report.weightsGB.toFixed(2) +
        ' GB, more than the ' + cfg.budgetGB + ' GB budget.';
    } else if (report.maxSequences < 1) {
      verdict.className = 'verdict is-tight';
      verdict.textContent = 'Tight. Weights fit, but the leftover budget covers no full context sequence.';
    } else {
      verdict.className = 'verdict is-ok';
      verdict.textContent = 'Fits. Weights take ' + report.weightsGB.toFixed(2) +
        ' GB and the remaining budget covers ' + report.maxSequences +
        ' concurrent sequence' + (report.maxSequences === 1 ? '' : 's') + ' at full context.';
    }
  }

  function wireMemory() {
    ['mem-params', 'mem-layers', 'mem-kv-heads', 'mem-head-dim', 'mem-context', 'mem-budget'].forEach(function (id) {
      $(id).addEventListener('input', renderMemory);
    });
    ['mem-weight-quant', 'mem-kv-quant'].forEach(function (id) {
      $(id).addEventListener('change', renderMemory);
    });
  }

  /* ---------- batch simulator ---------- */

  function readSimOpts() {
    return {
      arrivalRatePerSec: readNum('sim-rate', 2),
      serviceSecondsPerRequest: readNum('sim-service', 0.35),
      batchSize: readNum('sim-batch', 4),
      maxRequests: readNum('sim-max', 120),
      seed: readNum('sim-seed', 42)
    };
  }

  function renderSimData() {
    var opts = readSimOpts();
    var current = Queue.simulateQueue(opts);
    lastSweep = Queue.sweep(SWEEP_RATES, opts);

    if (chartHover != null && chartHover >= lastSweep.length) {
      chartHover = null;
    }

    var body = $('sim-table-body');
    body.innerHTML = '';
    lastSweep.forEach(function (row) {
      var tr = document.createElement('tr');
      [
        row.arrivalRate.toFixed(1),
        String(row.batchSize),
        String(row.completed),
        fmtSec(row.p50),
        fmtSec(row.p95),
        fmtPct(row.utilization),
        row.throughput.toFixed(2)
      ].forEach(function (text) {
        tr.appendChild(el('td', null, text));
      });
      body.appendChild(tr);
    });

    var detail = $('sim-detail');
    detail.innerHTML = '';
    detail.appendChild(statBlock('Completed', String(current.count)));
    detail.appendChild(statBlock('p50 Latency', fmtSec(current.p50)));
    detail.appendChild(statBlock('p95 Latency', fmtSec(current.p95), 'hero'));
    detail.appendChild(statBlock('Mean Wait', fmtSec(current.meanWait)));
    detail.appendChild(statBlock('Utilization', fmtPct(current.utilization)));
    detail.appendChild(statBlock('Throughput', current.throughput.toFixed(2) + ' per second'));

    drawSimChart(lastSweep);
    updateCrosshairReadout();
  }

  function niceCeil(v) {
    if (!(v > 0)) { return 1; }
    var exp = Math.floor(Math.log(v) / Math.LN10);
    var base = Math.pow(10, exp);
    var f = v / base;
    var nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10;
    return nice * base;
  }

  function drawSimChart(rows) {
    var canvas = $('sim-chart');
    if (!canvas || !canvas.getContext) { return; }
    var cssWidth = canvas.clientWidth;
    if (cssWidth < 60) { return; }
    var dpr = window.devicePixelRatio || 1;
    var height = 300;
    canvas.width = Math.round(cssWidth * dpr);
    canvas.height = Math.round(height * dpr);

    var ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssWidth, height);

    var m = CHART_M;
    var plotW = cssWidth - m.left - m.right;
    var plotH = height - m.top - m.bottom;
    if (plotW < 40 || plotH < 40) { return; }

    var rates = rows.map(function (r) { return r.arrivalRate; });
    chartGeo = { mLeft: m.left, mRight: m.right, cssWidth: cssWidth, rates: rates };

    var peak = 0;
    rows.forEach(function (r) {
      if (r.p50 != null) { peak = Math.max(peak, r.p50); }
      if (r.p95 != null) { peak = Math.max(peak, r.p95); }
    });
    var maxY = niceCeil(peak * 1.06);
    var xMin = Math.min.apply(null, rates);
    var xMax = Math.max.apply(null, rates);

    function xPos(v) {
      if (xMax === xMin) { return m.left + plotW / 2; }
      return m.left + ((v - xMin) / (xMax - xMin)) * plotW;
    }
    function yPos(v) {
      return m.top + plotH - (v / maxY) * plotH;
    }

    ctx.font = CHART.font;

    /* Horizontal grid, axis ticks and y labels. */
    var yDivs = 4;
    for (var g = 0; g <= yDivs; g++) {
      var vy = maxY * g / yDivs;
      var py = yPos(vy);
      ctx.strokeStyle = g === 0 ? CHART.gridStrong : CHART.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(m.left, py);
      ctx.lineTo(m.left + plotW, py);
      ctx.stroke();
      ctx.strokeStyle = CHART.faint;
      ctx.beginPath();
      ctx.moveTo(m.left - 4, py);
      ctx.lineTo(m.left, py);
      ctx.stroke();
      ctx.fillStyle = CHART.muted;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillText(vy.toFixed(2), m.left - 8, py);
    }

    /* Left axis line. */
    ctx.strokeStyle = CHART.gridStrong;
    ctx.beginPath();
    ctx.moveTo(m.left, m.top);
    ctx.lineTo(m.left, m.top + plotH);
    ctx.stroke();

    /* Vertical grid, axis ticks and x labels at each sweep rate. */
    ctx.textBaseline = 'top';
    rows.forEach(function (r) {
      var px = xPos(r.arrivalRate);
      ctx.strokeStyle = CHART.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(px, m.top);
      ctx.lineTo(px, m.top + plotH);
      ctx.stroke();
      ctx.strokeStyle = CHART.faint;
      ctx.beginPath();
      ctx.moveTo(px, m.top + plotH);
      ctx.lineTo(px, m.top + plotH + 4);
      ctx.stroke();
      ctx.fillStyle = CHART.muted;
      ctx.textAlign = 'center';
      ctx.fillText(r.arrivalRate.toFixed(1), px, m.top + plotH + 9);
    });

    /* Axis titles. */
    ctx.fillStyle = CHART.muted;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText('Latency, seconds', m.left, 8);
    ctx.textAlign = 'center';
    ctx.fillText('Arrival rate, requests per second', m.left + plotW / 2, height - 14);

    /* Crosshair sits under the series lines. */
    if (chartHover != null && rows[chartHover]) {
      var cx = xPos(rows[chartHover].arrivalRate);
      ctx.strokeStyle = CHART.crosshair;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(cx, m.top);
      ctx.lineTo(cx, m.top + plotH);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    function drawSeries(key, color, dashed) {
      var pts = rows.filter(function (r) { return r[key] != null; });
      if (pts.length === 0) { return; }
      ctx.save();
      if (dashed) { ctx.setLineDash([5, 4]); }
      ctx.strokeStyle = color;
      ctx.lineWidth = dashed ? 1.5 : 2;
      ctx.globalAlpha = dashed ? 0.85 : 1;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      pts.forEach(function (r, i) {
        var px = xPos(r.arrivalRate);
        var py = yPos(r[key]);
        if (i === 0) { ctx.moveTo(px, py); } else { ctx.lineTo(px, py); }
      });
      ctx.stroke();
      ctx.restore();

      pts.forEach(function (r) {
        var px = xPos(r.arrivalRate);
        var py = yPos(r[key]);
        var isHot = chartHover != null && rows[chartHover] === r;
        ctx.globalAlpha = dashed ? 0.9 : 1;
        if (dashed) {
          ctx.strokeStyle = color;
          ctx.lineWidth = 1.5;
          ctx.strokeRect(px - 2.5, py - 2.5, 5, 5);
        } else {
          ctx.fillStyle = color;
          ctx.fillRect(px - 2.5, py - 2.5, 5, 5);
        }
        if (isHot) {
          ctx.globalAlpha = 1;
          ctx.strokeStyle = dashed ? CHART.ink : color;
          ctx.lineWidth = 1.5;
          ctx.strokeRect(px - 5.5, py - 5.5, 11, 11);
        }
        ctx.globalAlpha = 1;
      });
    }

    drawSeries('p50', CHART.accent, false);
    drawSeries('p95', CHART.ink, true);
  }

  function nearestRateIndex(cssX) {
    if (!chartGeo || !chartGeo.rates.length) { return null; }
    var plotW = chartGeo.cssWidth - chartGeo.mLeft - chartGeo.mRight;
    if (plotW <= 0) { return null; }
    var min = chartGeo.rates[0];
    var max = chartGeo.rates[chartGeo.rates.length - 1];
    var v = min + ((cssX - chartGeo.mLeft) / plotW) * (max - min);
    var best = 0;
    var bestD = Infinity;
    chartGeo.rates.forEach(function (r, i) {
      var d = Math.abs(r - v);
      if (d < bestD) { bestD = d; best = i; }
    });
    return best;
  }

  function updateCrosshairReadout() {
    var read = $('sim-crosshair');
    var live = $('sim-crosshair-live');
    if (!read) { return; }
    if (chartHover == null || !lastSweep[chartHover]) {
      read.textContent = 'Hover the chart, or focus it and use the arrow keys, to read each point.';
      if (live) { live.textContent = ''; }
      return;
    }
    var row = lastSweep[chartHover];
    var text = 'Arrival rate ' + row.arrivalRate.toFixed(1) + ' per second. ' +
      'p50 ' + fmtSec(row.p50) + '. p95 ' + fmtSec(row.p95) + '.';
    read.textContent = text;
    if (live) { live.textContent = text; }
  }

  function setChartHover(idx) {
    if (chartHover === idx) { return; }
    chartHover = idx;
    drawSimChart(lastSweep);
    updateCrosshairReadout();
  }

  function wireSimChart() {
    var canvas = $('sim-chart');
    if (!canvas) { return; }
    canvas.addEventListener('pointermove', function (e) {
      var rect = canvas.getBoundingClientRect();
      setChartHover(nearestRateIndex(e.clientX - rect.left));
    });
    canvas.addEventListener('pointerleave', function () {
      setChartHover(null);
    });
    canvas.addEventListener('keydown', function (e) {
      var n = lastSweep.length;
      if (!n) { return; }
      if (e.key === 'Escape') {
        setChartHover(null);
        e.preventDefault();
        return;
      }
      var cur = chartHover == null ? -1 : chartHover;
      var next = null;
      if (e.key === 'ArrowRight') { next = Math.min(n - 1, cur + 1); }
      else if (e.key === 'ArrowLeft') { next = Math.max(0, cur - 1); }
      else if (e.key === 'Home') { next = 0; }
      else if (e.key === 'End') { next = n - 1; }
      if (next !== null) {
        e.preventDefault();
        if (next !== cur) { setChartHover(next); }
      }
    });
    canvas.addEventListener('focus', function () {
      if (chartHover == null && lastSweep.length) { setChartHover(0); }
    });
    canvas.addEventListener('blur', function () {
      setChartHover(null);
    });
  }

  function wireSim() {
    ['sim-rate', 'sim-batch', 'sim-service', 'sim-max', 'sim-seed'].forEach(function (id) {
      $(id).addEventListener('input', debounce(renderSimData, 160));
    });
    $('sim-run').addEventListener('click', renderSimData);
    wireSimChart();
  }

  /* ---------- route builder ---------- */

  function modelOption(value, label) {
    var opt = document.createElement('option');
    opt.value = value;
    opt.textContent = label;
    return opt;
  }

  function fillModelSelect(select, selectedId) {
    select.innerHTML = '';
    state.models.forEach(function (model) {
      select.appendChild(modelOption(model.id, model.name + ', Tier ' + model.tier));
    });
    select.value = selectedId;
  }

  function renderRouteControls() {
    fillModelSelect($('route-default'), state.models[0] ? state.models[0].id : '');
    renderRuleRows();
  }

  function renderRuleRows() {
    var host = $('route-rules');
    host.innerHTML = '';
    state.rules.forEach(function (rule, i) {
      var row = el('div', 'rule-row');

      var catField = el('div', 'field');
      var catLabel = el('label', null, 'Category');
      catLabel.setAttribute('for', 'rule-cat-' + i);
      var catSelect = document.createElement('select');
      catSelect.id = 'rule-cat-' + i;
      catSelect.appendChild(modelOption('any', 'Any'));
      CATEGORIES.forEach(function (c) {
        catSelect.appendChild(modelOption(c, c.charAt(0).toUpperCase() + c.slice(1)));
      });
      catSelect.value = rule.category;
      catSelect.addEventListener('change', function () { rule.category = catSelect.value; });
      catField.appendChild(catLabel);
      catField.appendChild(catSelect);
      row.appendChild(catField);

      var minField = el('div', 'field');
      var minLabel = el('label', null, 'Min Input Tokens');
      minLabel.setAttribute('for', 'rule-min-' + i);
      var minInput = document.createElement('input');
      minInput.id = 'rule-min-' + i;
      minInput.type = 'number';
      minInput.min = '0';
      minInput.step = '1';
      minInput.value = rule.minInputTokens;
      minInput.setAttribute('aria-label', 'Rule ' + (i + 1) + ' minimum input tokens');
      minInput.addEventListener('input', function () {
        var v = parseFloat(minInput.value);
        rule.minInputTokens = isFinite(v) && v > 0 ? v : 0;
      });
      minField.appendChild(minLabel);
      minField.appendChild(minInput);
      row.appendChild(minField);

      var targetField = el('div', 'field');
      var targetLabel = el('label', null, 'Target Model');
      targetLabel.setAttribute('for', 'rule-target-' + i);
      var targetSelect = document.createElement('select');
      targetSelect.id = 'rule-target-' + i;
      fillModelSelect(targetSelect, rule.targetModelId);
      targetSelect.addEventListener('change', function () { rule.targetModelId = targetSelect.value; });
      targetField.appendChild(targetLabel);
      targetField.appendChild(targetSelect);
      row.appendChild(targetField);

      var thrField = el('div', 'field');
      var thrLabel = el('label', null, 'Escalate Below');
      thrLabel.setAttribute('for', 'rule-thr-' + i);
      var thrInput = document.createElement('input');
      thrInput.id = 'rule-thr-' + i;
      thrInput.type = 'number';
      thrInput.min = '0';
      thrInput.max = '1';
      thrInput.step = '0.05';
      thrInput.placeholder = 'Never';
      if (rule.escalateBelow != null) { thrInput.value = rule.escalateBelow; }
      thrInput.setAttribute('aria-label', 'Rule ' + (i + 1) + ' escalate below confidence, blank means never');
      thrInput.addEventListener('input', function () {
        var v = parseFloat(thrInput.value);
        rule.escalateBelow = isFinite(v) ? Math.min(1, Math.max(0, v)) : null;
      });
      thrField.appendChild(thrLabel);
      thrField.appendChild(thrInput);
      row.appendChild(thrField);

      var removeBtn = el('button', 'btn btn-ghost btn-small', 'Remove');
      removeBtn.type = 'button';
      removeBtn.setAttribute('aria-label', 'Remove Rule ' + (i + 1));
      removeBtn.addEventListener('click', function () {
        state.rules = state.rules.filter(function (r) { return r !== rule; });
        renderRuleRows();
      });
      row.appendChild(removeBtn);

      host.appendChild(row);
    });
  }

  function renderRouteReplay() {
    var thr = readNum('route-threshold', 0.75);
    var opts = {
      defaultModelId: $('route-default').value,
      escalateBelow: isFinite(thr) ? Math.min(1, Math.max(0, thr)) : 0.75,
      jitter: 0,
      seed: 1
    };
    var result = Routing.replayLog(state.log, state.models, state.rules, opts);
    var s = result.summary;

    var summary = $('route-summary');
    summary.innerHTML = '';
    summary.appendChild(statBlock('Total Cost', Pricing.formatUSD(s.totalCost), 'hero'));
    summary.appendChild(statBlock('All Premium Cost', Pricing.formatUSD(s.allPremiumCost)));
    summary.appendChild(statBlock('Savings Vs Premium', s.savingsVsPremiumPct.toFixed(1) + '%'));
    summary.appendChild(statBlock('Success Rate', fmtPct(s.successRate)));
    summary.appendChild(statBlock('Escalation Rate', fmtPct(s.escalationRate)));
    summary.appendChild(statBlock('Attempts Per Request', s.attemptsPerRequest.toFixed(2)));

    var body = $('route-table-body');
    body.innerHTML = '';
    result.rows.forEach(function (row) {
      var tr = document.createElement('tr');

      tr.appendChild(el('td', null, row.id));
      tr.appendChild(el('td', null, row.category));
      tr.appendChild(el('td', null, tierName(row.difficulty) + ' (' + row.difficulty + ')'));

      var routeTd = document.createElement('td');
      row.chain.forEach(function (id, i) {
        if (i > 0) {
          var arrow = el('span', 'route-arrow', '→');
          arrow.setAttribute('aria-hidden', 'true');
          routeTd.appendChild(arrow);
        }
        routeTd.appendChild(document.createTextNode(modelName(id)));
      });
      tr.appendChild(routeTd);

      tr.appendChild(el('td', null, String(row.attempts)));
      tr.appendChild(el('td', null, fmtPct(row.confidence)));
      tr.appendChild(el('td', null, Pricing.formatUSD(row.cost)));

      var verdictTd = el('td', row.success ? 'result-ok' : 'result-miss', row.success ? 'Sufficient' : 'Insufficient');
      tr.appendChild(verdictTd);

      body.appendChild(tr);
    });

    renderLogSummary();
  }

  function renderLogSummary() {
    var host = $('route-log-summary');
    var s = Fixtures.summarizeLog(state.log);
    host.innerHTML = '';

    var totalLine = el('p', null, 'Seeded synthetic log: ' + s.total +
      ' requests, generated locally from seed 7. It regenerates identically on every load.');
    host.appendChild(totalLine);

    var catLine = el('p');
    catLine.appendChild(document.createTextNode('Categories: '));
    CATEGORIES.forEach(function (c, i) {
      if (i > 0) { catLine.appendChild(document.createTextNode(', ')); }
      catLine.appendChild(document.createTextNode(c + ' ' + (s.byCategory[c] || 0)));
    });
    host.appendChild(catLine);

    var diffLine = el('p');
    diffLine.appendChild(document.createTextNode('Difficulty labels: '));
    Object.keys(s.byDifficulty).sort().forEach(function (d, i) {
      if (i > 0) { diffLine.appendChild(document.createTextNode(', ')); }
      diffLine.appendChild(document.createTextNode(tierName(Number(d)) + ' ' + s.byDifficulty[d]));
    });
    host.appendChild(diffLine);
  }

  function wireRoute() {
    $('route-add').addEventListener('click', function () {
      ruleCounter += 1;
      state.rules.push({
        id: 'rule-' + ruleCounter,
        category: 'any',
        minInputTokens: 0,
        targetModelId: state.models[1] ? state.models[1].id : state.models[0].id,
        escalateBelow: 0.8
      });
      renderRuleRows();
    });
    $('route-replay').addEventListener('click', renderRouteReplay);
    $('route-default').addEventListener('change', renderRouteReplay);
    $('route-threshold').addEventListener('input', debounce(renderRouteReplay, 200));
  }

  /* ---------- slo and pareto lab ---------- */

  var SVG_NS = 'http://www.w3.org/2000/svg';
  var LAB_CHART_M = { top: 30, right: 20, bottom: 50, left: 64 };
  var LAB_CHART_W = 720;
  var LAB_CHART_H = 380;

  var labState = LAB_OK ? SloLab.normalizeState({}) : null;
  var labChartFocus = 0;
  var labTestsRan = false;
  var labLastReport = null;

  function updateShareHash() {
    if (!LAB_OK) { return; }
    var withTab = {};
    for (var k in labState) {
      if (Object.prototype.hasOwnProperty.call(labState, k)) { withTab[k] = labState[k]; }
    }
    withTab.tab = currentTab;
    var hash = SloLab.encodeStateHash(withTab, TAB_IDS);
    try {
      window.history.replaceState(null, '', hash);
    } catch (err) { /* file:// or locked history: the link input still shows it */ }
    var share = $('lab-share');
    if (share) {
      share.value = window.location.href.split('#')[0] + hash;
    }
  }

  function restoreShareHash() {
    var decoded = SloLab.decodeStateHash(window.location.hash, TAB_IDS);
    if (decoded) {
      labState = decoded;
      syncLabControls();
      return decoded.tab;
    }
    return null;
  }

  function syncLabControls() {
    if (!LAB_OK) { return; }
    var s = SloLab.normalizeState(labState);
    labState = s;
    $('lab-workload').value = s.workload;
    $('lab-slo').value = s.sloMs;
    $('lab-slo-out').textContent = Math.round(s.sloMs) + ' ms';
    $('lab-mem').value = s.memGB;
    $('lab-mem-out').textContent = s.memGB + ' GB';
    $('lab-target').value = s.targetSeq;
    $('lab-escalate').value = s.escalateBelow;
    $('lab-split').value = s.splitTokens;
  }

  function fillLabWorkloadSelect() {
    var select = $('lab-workload');
    select.innerHTML = '';
    SloLab.WORKLOAD_IDS.forEach(function (id) {
      var w = SloLab.WORKLOADS[id];
      var opt = document.createElement('option');
      opt.value = id;
      opt.textContent = w.name;
      select.appendChild(opt);
    });
  }

  function labRowFor(policyId) {
    var rows = labLastReport ? labLastReport.rows : [];
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].policyId === policyId) { return rows[i]; }
    }
    return null;
  }

  function fmtMs(v) {
    if (v == null || !isFinite(v)) { return 'n/a'; }
    return v.toLocaleString('en-US', { maximumFractionDigits: 0 }) + ' ms';
  }

  function renderLabCliff(report) {
    var c = report.cliff;
    var host = $('lab-cliff-stats');
    host.innerHTML = '';
    host.appendChild(statBlock('Workload p95 Context', c.contextTokens.toLocaleString('en-US') + ' tokens'));
    host.appendChild(statBlock('Memory Left For KV', c.freeForKvGB.toFixed(2) + ' GB'));
    host.appendChild(statBlock('Capacity At Context', c.capacityAtContext.toLocaleString('en-US') + ' seq', 'hero'));
    host.appendChild(statBlock('Cliff Context At Target ' + report.state.targetSeq,
      c.cliffContextTokens > 0 ? c.cliffContextTokens.toLocaleString('en-US') + ' tokens' : 'none'));

    var verdict = $('lab-cliff-verdict');
    if (c.capacityAtContext < 1) {
      verdict.className = 'verdict is-over';
      verdict.textContent = 'Over Budget. At ' + c.freeForKvGB.toFixed(2) +
        ' GB of free KV space not even one full context sequence fits; the cliff context is zero.';
    } else if (c.capacityAtContext < report.state.targetSeq) {
      verdict.className = 'verdict is-tight';
      verdict.textContent = 'Below Target. The budget holds ' + c.capacityAtContext +
        ' concurrent sequences at the workload context, under the target ' + report.state.targetSeq +
        '. Concurrency drops below target once context passes ' + c.cliffContextTokens.toLocaleString('en-US') + ' tokens.';
    } else {
      verdict.className = 'verdict is-ok';
      verdict.textContent = 'Headroom. The budget holds ' + c.capacityAtContext +
        ' concurrent sequences at the workload context and stays at or above the target ' +
        report.state.targetSeq + ' until ' + c.cliffContextTokens.toLocaleString('en-US') + ' tokens.';
    }
  }

  function renderLabTable(report) {
    var body = $('lab-table-body');
    body.innerHTML = '';
    report.rows.forEach(function (row) {
      var tr = document.createElement('tr');
      if (row.policyId === labState.policy) { tr.className = 'is-selected'; }

      var policyTd = document.createElement('td');
      var btn = el('button', 'policy-pick', row.name);
      btn.type = 'button';
      btn.dataset.policy = row.policyId;
      btn.setAttribute('aria-label', 'Select the ' + row.name + ' policy');
      btn.addEventListener('click', function () {
        labState.policy = row.policyId;
        renderLab();
      });
      policyTd.appendChild(btn);
      if (report.pareto.indexOf(row.policyId) !== -1) {
        policyTd.appendChild(el('span', 'pareto-flag', 'Pareto'));
      }
      tr.appendChild(policyTd);

      tr.appendChild(el('td', null, '$' + row.costPerRequest.toFixed(6)));
      tr.appendChild(el('td', null, fmtUSD2(row.monthlyCost)));
      tr.appendChild(el('td', null, fmtMs(row.p50Ms)));
      tr.appendChild(el('td', null, fmtMs(row.p95Ms)));
      tr.appendChild(el('td', null, (row.sloAttainment * 100).toFixed(1) + '%'));
      tr.appendChild(el('td', null, row.savingsVsPremiumPct.toFixed(1) + '%'));
      tr.appendChild(el('td', row.meetsSlo ? 'result-ok' : 'result-miss',
        row.meetsSlo ? 'Yes' : 'No'));
      body.appendChild(tr);
    });
  }

  function labSvg(tag, attrs) {
    var node = document.createElementNS(SVG_NS, tag);
    for (var k in attrs) {
      if (Object.prototype.hasOwnProperty.call(attrs, k)) {
        node.setAttribute(k, attrs[k]);
      }
    }
    return node;
  }

  function labPointText(row) {
    return row.name + ', $' + row.costPerRequest.toFixed(6) +
      ' per request, p95 ' + fmtMs(row.p95Ms) +
      ', SLO attainment ' + (row.sloAttainment * 100).toFixed(1) + '%';
  }

  function setLabReadout(text) {
    var read = $('lab-chart-readout');
    var live = $('lab-chart-live');
    if (read) { read.textContent = text; }
    if (live) { live.textContent = text; }
  }

  function renderLabChart(report) {
    var svg = $('lab-chart');
    svg.innerHTML = '';
    var m = LAB_CHART_M;
    var plotW = LAB_CHART_W - m.left - m.right;
    var plotH = LAB_CHART_H - m.top - m.bottom;

    var costs = report.rows.map(function (r) { return r.costPerRequest; })
      .filter(function (v) { return isFinite(v) && v > 0; });
    var p95s = report.rows.map(function (r) { return r.p95Ms; })
      .filter(function (v) { return isFinite(v); });
    if (!costs.length || !p95s.length) {
      svg.appendChild(labSvg('text', {
        x: m.left, y: m.top + 20, fill: CHART.muted, 'font-size': '12'
      })).textContent = 'No finite points to chart.';
      return;
    }

    var xMin = Math.pow(10, Math.floor(Math.log(Math.min.apply(null, costs)) / Math.LN10));
    var xMax = Math.pow(10, Math.ceil(Math.log(Math.max.apply(null, costs)) / Math.LN10));
    if (xMax <= xMin) { xMax = xMin * 10; }
    var yMax = Math.max(niceCeil(Math.max.apply(null, p95s) * 1.08), report.state.sloMs * 1.05);

    function xPos(cost) {
      var f = (Math.log(cost) / Math.LN10 - Math.log(xMin) / Math.LN10) /
        (Math.log(xMax) / Math.LN10 - Math.log(xMin) / Math.LN10);
      return m.left + f * plotW;
    }
    function yPos(ms) {
      return m.top + plotH - (ms / yMax) * plotH;
    }

    /* Horizontal grid with y labels. */
    var yDivs = 4;
    for (var g = 0; g <= yDivs; g++) {
      var vy = yMax * g / yDivs;
      var py = yPos(vy);
      svg.appendChild(labSvg('line', {
        x1: m.left, y1: py, x2: m.left + plotW, y2: py,
        stroke: g === 0 ? CHART.gridStrong : CHART.grid, 'stroke-width': '1'
      }));
      var yl = labSvg('text', {
        x: m.left - 8, y: py + 3, fill: CHART.muted, 'font-size': '10',
        'text-anchor': 'end'
      });
      yl.textContent = vy >= 1000 ? (vy / 1000).toFixed(1) + 's' : Math.round(vy) + 'ms';
      svg.appendChild(yl);
    }

    /* Log decade grid with x labels. */
    var decades = Math.round(Math.log(xMax / xMin) / Math.LN10);
    for (var d = 0; d <= decades; d++) {
      var cv = xMin * Math.pow(10, d);
      var px = xPos(cv);
      svg.appendChild(labSvg('line', {
        x1: px, y1: m.top, x2: px, y2: m.top + plotH,
        stroke: CHART.grid, 'stroke-width': '1'
      }));
      var xl = labSvg('text', {
        x: px, y: m.top + plotH + 14, fill: CHART.muted, 'font-size': '10',
        'text-anchor': 'middle'
      });
      xl.textContent = '$' + cv.toPrecision(1);
      svg.appendChild(xl);
    }

    /* Axis titles. */
    var xt = labSvg('text', {
      x: m.left + plotW / 2, y: LAB_CHART_H - 8, fill: CHART.muted,
      'font-size': '10', 'text-anchor': 'middle'
    });
    xt.textContent = 'Cost per request, USD (log scale)';
    svg.appendChild(xt);
    var yt = labSvg('text', { x: m.left, y: 14, fill: CHART.muted, 'font-size': '10' });
    yt.textContent = 'p95 latency';
    svg.appendChild(yt);

    /* SLO threshold line. */
    var sloY = yPos(report.state.sloMs);
    svg.appendChild(labSvg('line', {
      x1: m.left, y1: sloY, x2: m.left + plotW, y2: sloY,
      stroke: '#e6b450', 'stroke-width': '1.5', 'stroke-dasharray': '6 4'
    }));
    var sloLabel = labSvg('text', {
      x: m.left + plotW - 4, y: sloY - 6, fill: '#e6b450',
      'font-size': '10', 'text-anchor': 'end'
    });
    sloLabel.textContent = 'SLO ' + fmtMs(report.state.sloMs);
    svg.appendChild(sloLabel);

    /* Pareto hull through frontier points sorted by cost. */
    var hull = report.rows.filter(function (r) {
      return report.pareto.indexOf(r.policyId) !== -1 && isFinite(r.p95Ms) && isFinite(r.costPerRequest) && r.costPerRequest > 0;
    }).sort(function (a, b) { return a.costPerRequest - b.costPerRequest; });
    if (hull.length > 1) {
      var path = hull.map(function (r, i) {
        return (i === 0 ? 'M' : 'L') + xPos(r.costPerRequest).toFixed(1) + ' ' + yPos(r.p95Ms).toFixed(1);
      }).join(' ');
      svg.appendChild(labSvg('path', {
        d: path, fill: 'none', stroke: '#3ad6e8', 'stroke-width': '2',
        'stroke-linejoin': 'round'
      }));
    }

    /* Policy markers, keyboard focusable. */
    report.rows.forEach(function (row, idx) {
      if (!isFinite(row.p95Ms) || !isFinite(row.costPerRequest) || row.costPerRequest <= 0) { return; }
      var onFrontier = report.pareto.indexOf(row.policyId) !== -1;
      var isSel = row.policyId === labState.policy;
      if (isSel) {
        svg.appendChild(labSvg('circle', {
          cx: xPos(row.costPerRequest), cy: yPos(row.p95Ms), r: '11',
          fill: 'none', stroke: '#3ad6e8', 'stroke-width': '1.5',
          'stroke-dasharray': '3 3'
        }));
      }
      var dot = labSvg('circle', {
        cx: xPos(row.costPerRequest), cy: yPos(row.p95Ms), r: '6',
        fill: onFrontier ? '#3ad6e8' : '#10141b',
        stroke: onFrontier ? '#3ad6e8' : '#7d8794', 'stroke-width': '1.5',
        'class': 'pareto-point', tabindex: '0', role: 'button',
        'data-policy': row.policyId, 'data-idx': String(idx),
        'aria-label': labPointText(row) + (isSel ? ', selected' : '')
      });
      dot.addEventListener('click', function () {
        labState.policy = row.policyId;
        labChartFocus = idx;
        renderLab();
      });
      dot.addEventListener('focus', function () {
        labChartFocus = idx;
        setLabReadout(labPointText(row) + '. Press Enter to select this policy.');
      });
      dot.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          labState.policy = row.policyId;
          renderLab();
          var next = svg.querySelector('[data-policy="' + row.policyId + '"]');
          if (next) { next.focus(); }
        }
      });
      svg.appendChild(dot);

      var lbl = labSvg('text', {
        x: xPos(row.costPerRequest) + 9, y: yPos(row.p95Ms) - 7,
        fill: isSel ? '#6ee6f2' : CHART.muted, 'font-size': '10'
      });
      lbl.textContent = row.name;
      svg.appendChild(lbl);
    });
  }

  function renderLabDetail(report) {
    var row = labRowFor(labState.policy) || report.rows[0];
    var host = $('lab-detail');
    host.innerHTML = '';
    if (!row) {
      $('lab-detail-name').textContent = '';
      $('lab-detail-verdict').textContent = '';
      return;
    }
    $('lab-detail-name').textContent = row.name + '. ' + SloLab.POLICIES[row.policyId].blurb;
    host.appendChild(statBlock('Cost Per Request', '$' + row.costPerRequest.toFixed(6), 'hero'));
    host.appendChild(statBlock('Monthly Cost', fmtUSD2(row.monthlyCost)));
    host.appendChild(statBlock('p50 Latency', fmtMs(row.p50Ms)));
    host.appendChild(statBlock('p95 Latency', fmtMs(row.p95Ms)));
    host.appendChild(statBlock('SLO Attainment', (row.sloAttainment * 100).toFixed(1) + '%'));
    host.appendChild(statBlock('Savings Vs Premium', row.savingsVsPremiumPct.toFixed(1) + '%'));
    host.appendChild(statBlock('Escalations', String(row.escalations)));
    host.appendChild(statBlock('Concurrency', row.effectiveConcurrency + ' seq'));

    var verdict = $('lab-detail-verdict');
    if (row.meetsSlo && row.policyId === report.recommendedPolicyId) {
      verdict.className = 'verdict is-ok';
      verdict.textContent = 'Cheapest SLO Pass. ' + row.name + ' holds p95 inside the ' +
        fmtMs(report.state.sloMs) + ' budget at the lowest cost of any policy that passes.';
    } else if (row.meetsSlo) {
      verdict.className = 'verdict is-ok';
      verdict.textContent = 'Inside SLO. p95 ' + fmtMs(row.p95Ms) + ' stays under the ' +
        fmtMs(report.state.sloMs) + ' target, though a cheaper pass exists.';
    } else {
      verdict.className = 'verdict is-over';
      verdict.textContent = 'Outside SLO. p95 ' + fmtMs(row.p95Ms) + ' misses the ' +
        fmtMs(report.state.sloMs) + ' target; attainment is ' +
        (row.sloAttainment * 100).toFixed(1) + '%.';
    }
  }

  function downloadText(name, text, mime) {
    try {
      var blob = new Blob([text], { type: mime || 'text/plain' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    } catch (err) { /* download unsupported: exports still readable in verify */ }
  }

  function renderLabExports(bundle) {
    $('lab-digest').textContent = bundle.sha256;
  }

  function runLabVerifyDemo() {
    var out = $('lab-verify-out');
    out.innerHTML = '';
    var bundle = SloLab.getReportBundle(labState, state.models);
    var clean = SloLab.verifyReport(bundle.json);
    var ok = el('span', clean.valid ? 'verify-ok' : 'verify-caught',
      clean.valid ? 'Verify: digest matches the canonical payload. ' : 'Verify failed: ' + clean.reason + ' ');
    out.appendChild(ok);
    var tampered = JSON.parse(bundle.json);
    if (tampered.policies && tampered.policies[0]) {
      tampered.policies[0].totalCostUsd = tampered.policies[0].totalCostUsd + 1;
    }
    var caught = SloLab.verifyReport(tampered);
    out.appendChild(el('span', caught.valid ? 'verify-ok' : 'verify-caught',
      caught.valid
        ? 'Tamper: edited cost still verified (unexpected).'
        : 'Tamper: one edited cost field was caught by the digest.'));
  }

  function runLabSelfTests() {
    var results = SloLab.runSelfTests(state.models);
    var list = $('lab-tests-list');
    list.innerHTML = '';
    var passed = 0;
    results.forEach(function (r) {
      if (r.pass) { passed++; }
      var li = document.createElement('li');
      li.appendChild(el('span', 'tests-status ' + (r.pass ? 'tests-pass' : 'tests-fail'),
        r.pass ? 'PASS' : 'FAIL'));
      var body = el('span', null, r.name + ' ');
      var detail = el('span', 'tests-detail', r.detail);
      body.appendChild(detail);
      li.appendChild(body);
      list.appendChild(li);
    });
    var count = $('lab-tests-count');
    count.textContent = passed + '/' + results.length + ' checks passing';
    count.className = 'tests-count ' + (passed === results.length ? 'is-clean' : 'is-failing');
    labTestsRan = true;
  }

  function renderLab() {
    if (!LAB_OK) { return; }
    labState = SloLab.normalizeState(labState);
    var bundle = SloLab.getReportBundle(labState, state.models);
    labLastReport = bundle.report;
    renderLabCliff(bundle.report);
    renderLabTable(bundle.report);
    renderLabChart(bundle.report);
    renderLabDetail(bundle.report);
    renderLabExports(bundle);
    updateShareHash();
    if (!labTestsRan) { runLabSelfTests(); }
  }

  function wireLab() {
    if (!LAB_OK) {
      /* Author display rules beat the UA [hidden] rule, so hide inline. */
      var tabBtn = $('tab-lab');
      var panel = $('panel-lab');
      if (tabBtn) { tabBtn.style.display = 'none'; }
      if (panel) { panel.style.display = 'none'; }
      return;
    }
    fillLabWorkloadSelect();
    syncLabControls();

    $('lab-workload').addEventListener('change', function () {
      var id = $('lab-workload').value;
      labState.workload = id;
      labState.sloMs = SloLab.WORKLOADS[id].defaultSloMs;
      syncLabControls();
      renderLab();
    });
    var debouncedLab = debounce(renderLab, 120);
    $('lab-slo').addEventListener('input', function () {
      var v = parseFloat($('lab-slo').value);
      if (isFinite(v)) { labState.sloMs = v; }
      $('lab-slo-out').textContent = Math.round(labState.sloMs) + ' ms';
      debouncedLab();
    });
    $('lab-mem').addEventListener('input', function () {
      var v = parseFloat($('lab-mem').value);
      if (isFinite(v)) { labState.memGB = v; }
      $('lab-mem-out').textContent = labState.memGB + ' GB';
      debouncedLab();
    });
    $('lab-target').addEventListener('input', function () {
      var v = parseFloat($('lab-target').value);
      if (isFinite(v)) { labState.targetSeq = Math.round(v); }
      debouncedLab();
    });
    $('lab-escalate').addEventListener('input', function () {
      var v = parseFloat($('lab-escalate').value);
      if (isFinite(v)) { labState.escalateBelow = Math.min(1, Math.max(0, v)); }
      debouncedLab();
    });
    $('lab-split').addEventListener('input', function () {
      var v = parseFloat($('lab-split').value);
      if (isFinite(v)) { labState.splitTokens = Math.round(v); }
      debouncedLab();
    });

    $('lab-chart').addEventListener('keydown', function (e) {
      var rows = labLastReport ? labLastReport.rows : [];
      if (!rows.length) { return; }
      var next = null;
      if (e.key === 'ArrowRight') { next = (labChartFocus + 1) % rows.length; }
      else if (e.key === 'ArrowLeft') { next = (labChartFocus - 1 + rows.length) % rows.length; }
      if (next !== null) {
        e.preventDefault();
        labChartFocus = next;
        var marker = $('lab-chart').querySelector('[data-idx="' + next + '"]');
        if (marker) { marker.focus(); }
      }
    });

    $('lab-export-json').addEventListener('click', function () {
      var b = SloLab.getReportBundle(labState, state.models);
      downloadText('tokenscope-slo-report.json', b.json, 'application/json');
    });
    $('lab-export-csv').addEventListener('click', function () {
      var b = SloLab.getReportBundle(labState, state.models);
      downloadText('tokenscope-slo-report.csv', b.csv, 'text/csv');
    });
    $('lab-export-md').addEventListener('click', function () {
      var b = SloLab.getReportBundle(labState, state.models);
      downloadText('tokenscope-slo-report.md', b.markdown, 'text/markdown');
    });
    $('lab-verify').addEventListener('click', runLabVerifyDemo);
    $('lab-tests-run').addEventListener('click', runLabSelfTests);
    $('lab-copy-link').addEventListener('click', function () {
      var share = $('lab-share');
      var done = function () {
        share.focus();
        share.select();
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(share.value).then(done, done);
      } else {
        done();
      }
    });
  }

  /* ---------- guided tour ---------- */

  var TOUR_STEPS = [
    {
      panel: null,
      selector: null,
      title: 'Welcome To TokenScope',
      body: 'TokenScope is an inference planning studio for people shipping LLM features. Every number here is an editable fixture and the whole page runs offline. This tour takes about one minute.'
    },
    {
      panel: 'planner',
      selector: '#planner-workload-card',
      title: 'Plan Your Workload',
      body: 'Start with tokens per request and daily volume. The planner turns these into cost and latency estimates for every model tier.'
    },
    {
      panel: 'planner',
      selector: '#planner-fixture-card',
      title: 'Edit The Fixture Table',
      body: 'Prices, first token latency and throughput are fixtures you can edit. Type in any cell and the estimates update instantly. Nothing here quotes a real vendor.'
    },
    {
      panel: 'memory',
      selector: '#mem-steps-card',
      title: 'Check Memory Fit',
      body: 'KV cache and weight memory are computed with the arithmetic shown line by line, so every result can be audited before you trust it.'
    },
    {
      panel: 'sim',
      selector: '#sim-chart-card',
      title: 'Simulate A Queue',
      body: 'A deterministic, seeded simulation shows how p50 and p95 latency react as arrival rate and batch size change. Request counts stay small so it stays instant.'
    },
    {
      panel: 'route',
      selector: '#route-rules-card',
      title: 'Build A Route',
      body: 'Compose cheap model first routing with confidence based escalation, then replay it against a labeled synthetic request log to see cost and quality tradeoffs.'
    },
    {
      panel: 'lab',
      selector: '#lab-chart-card',
      title: 'Compare Serving Policies',
      body: 'The SLO lab replays five serving policies over seeded synthetic workloads, solves the KV cache concurrency cliff exactly, and stamps every export with a verifiable SHA-256 digest you can share as a link.'
    },
    {
      panel: null,
      selector: '#footer-note',
      title: 'Where Live Data Would Go',
      body: 'This build makes no network requests. The README documents exactly where a Nebius inference API key would plug in when you want a live build. That is the tour; enjoy the studio.'
    }
  ];

  if (!LAB_OK) {
    TOUR_STEPS = TOUR_STEPS.filter(function (s) { return s.panel !== 'lab'; });
  }

  var tour = { active: false, step: 0, opener: null };
  var tourEls = {};

  function ensureTourDom() {
    if (tourEls.overlay) { return; }
    var overlay = el('div');
    overlay.id = 'tour-overlay';
    overlay.innerHTML =
      '<div id="tour-spotlight" aria-hidden="true"></div>' +
      '<div id="tour-card" role="dialog" aria-label="Guided Tour" aria-live="polite">' +
      '<p class="tour-progress" id="tour-progress"></p>' +
      '<h2 id="tour-title"></h2>' +
      '<p id="tour-body"></p>' +
      '<div class="tour-actions">' +
      '<button id="tour-back" class="btn btn-ghost btn-small" type="button">Back</button>' +
      '<button id="tour-end" class="btn btn-ghost btn-small" type="button">End Tour</button>' +
      '<button id="tour-next" class="btn btn-primary btn-small" type="button">Next</button>' +
      '</div>' +
      '</div>';
    document.body.appendChild(overlay);
    tourEls.overlay = overlay;
    tourEls.spotlight = $('tour-spotlight');
    tourEls.card = $('tour-card');
    $('tour-back').addEventListener('click', function () { showTourStep(tour.step - 1); });
    $('tour-next').addEventListener('click', function () {
      if (tour.step >= TOUR_STEPS.length - 1) { endTour(); } else { showTourStep(tour.step + 1); }
    });
    $('tour-end').addEventListener('click', endTour);
  }

  function placeTourCard(target) {
    var rect = target.getBoundingClientRect();
    var pad = 10;
    var spot = tourEls.spotlight;
    spot.style.top = (rect.top - pad) + 'px';
    spot.style.left = (rect.left - pad) + 'px';
    spot.style.width = (rect.width + pad * 2) + 'px';
    spot.style.height = (rect.height + pad * 2) + 'px';

    var card = tourEls.card;
    var cardW = Math.min(380, window.innerWidth - 32);
    card.style.width = cardW + 'px';
    var cardH = card.offsetHeight || 200;
    var spaceBelow = window.innerHeight - rect.bottom;
    var top;
    if (spaceBelow > cardH + 28) {
      top = rect.bottom + 14;
    } else if (rect.top > cardH + 28) {
      top = rect.top - cardH - 14;
    } else {
      top = Math.max(16, (window.innerHeight - cardH) / 2);
    }
    var left = Math.min(Math.max(16, rect.left), window.innerWidth - cardW - 16);
    card.style.top = top + 'px';
    card.style.left = left + 'px';
  }

  function positionTour() {
    if (!tour.active) { return; }
    var step = TOUR_STEPS[tour.step];
    var target = step.selector ? document.querySelector(step.selector) : null;
    var card = tourEls.card;
    if (!target) {
      tourEls.spotlight.style.display = 'none';
      card.classList.add('is-centered');
      card.style.top = '';
      card.style.left = '';
      return;
    }
    tourEls.spotlight.style.display = '';
    card.classList.remove('is-centered');
    target.scrollIntoView({ block: 'center' });
    window.requestAnimationFrame(function () {
      window.requestAnimationFrame(function () {
        placeTourCard(target);
      });
    });
  }

  function showTourStep(i) {
    tour.step = Math.max(0, Math.min(i, TOUR_STEPS.length - 1));
    var step = TOUR_STEPS[tour.step];
    if (step.panel) { activatePanel(step.panel); }
    $('tour-progress').textContent = 'Step ' + (tour.step + 1) + ' of ' + TOUR_STEPS.length;
    $('tour-title').textContent = step.title;
    $('tour-body').textContent = step.body;
    $('tour-back').disabled = tour.step === 0;
    $('tour-next').textContent = tour.step === TOUR_STEPS.length - 1 ? 'Finish' : 'Next';
    positionTour();
    $('tour-next').focus({ preventScroll: true });
  }

  /* Geometry only: keeps the spotlight glued to the target while the page
   * scrolls without re-triggering smooth scrolling. */
  function repositionTourCard() {
    if (!tour.active) { return; }
    var step = TOUR_STEPS[tour.step];
    var target = step.selector ? document.querySelector(step.selector) : null;
    if (!target || tourEls.card.classList.contains('is-centered')) { return; }
    placeTourCard(target);
  }

  function startTour() {
    ensureTourDom();
    tour.opener = document.activeElement;
    tour.active = true;
    tourEls.overlay.classList.add('open');
    showTourStep(0);
  }

  function endTour() {
    tour.active = false;
    tourEls.overlay.classList.remove('open');
    if (tour.opener && typeof tour.opener.focus === 'function') {
      tour.opener.focus();
    }
  }

  function wireTour() {
    $('tour-start').addEventListener('click', startTour);
    $('tour-start-hero').addEventListener('click', startTour);
    $('jump-planner').addEventListener('click', function () {
      activatePanel('planner');
      $('panel-planner').scrollIntoView({ block: 'start' });
    });
    document.addEventListener('keydown', function (e) {
      if (!tour.active) { return; }
      if (e.key === 'Escape') { endTour(); return; }
      /* Do not hijack arrows while focus sits inside a control or on the
         canvas; those need their caret, option or crosshair keys. */
      var tag = e.target && e.target.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' ||
          tag === 'CANVAS' || (e.target && e.target.isContentEditable)) { return; }
      if (e.key === 'ArrowRight') { e.preventDefault(); showTourStep(tour.step + 1); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); showTourStep(tour.step - 1); }
    });
    window.addEventListener('scroll', repositionTourCard, true);
  }

  /* ---------- init ---------- */

  function init() {
    wireTabs();
    wirePlanner();
    wireMemory();
    wireSim();
    wireRoute();
    wireTour();
    wireLab();

    renderPlannerFixtures();
    renderPlannerResults();
    renderMemory();
    renderSimData();
    renderRouteControls();
    renderRouteReplay();

    var restoredTab = LAB_OK ? restoreShareHash() : null;
    if (restoredTab) { activatePanel(restoredTab); }
    if (LAB_OK) { updateShareHash(); }
    moveTabIndicator();

    window.addEventListener('resize', debounce(function () {
      drawSimChart(lastSweep);
      moveTabIndicator();
      if (tour.active) { positionTour(); }
    }, 120));
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
