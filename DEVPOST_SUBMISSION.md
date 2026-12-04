# TokenScope

## Elevator pitch

TokenScope is an offline inference planning studio that turns cost, memory, queueing, routing and SLO tradeoffs into transparent math a team can inspect before shipping. Every workload is editable or synthetic, every calculation is local, and every lab export carries a verifiable integrity digest.

## Links

- Live demo: https://draarivpatel-ui.github.io/tokenscope/
- Repository: https://github.com/draarivpatel-ui/tokenscope

## 60-second judge demo script

1. **0-8 seconds:** Open the live demo and choose **Start The Guided Tour** for the eight-stop orientation, or **Open The Model Planner** to jump straight into the math.
2. **8-16 seconds:** In **Model Planner**, change **Input Tokens Per Request**, **Output Tokens Per Request** or **Requests Per Day**. The Estimates panel recomputes cost and latency across the editable fixture pricing table; **Reset Fixtures** restores the defaults.
3. **16-24 seconds:** Open **Memory Fit**. Change **Context Tokens** or **Memory Budget (GB)** and read the worked derivation: bytes per token, bytes per sequence, weight memory, remaining budget, maximum concurrent sequences and the Fits, Tight or Over Budget verdict.
4. **24-33 seconds:** Open **Batch Simulator**. Keep Seed `42`, adjust **Arrival Rate** or **Batch Size**, then choose **Run Simulation**. Read p50 and p95 latency in the sweep table and hover the chart, or focus it and use the arrow keys, for the same values.
5. **33-43 seconds:** Open **Route Builder** and choose **Replay Synthetic Log**. The summary reports total cost, all-premium comparison, savings, success rate, escalation rate and attempts per request over the seeded 60-request log.
6. **43-53 seconds:** Open **SLO Lab**. Switch **Workload Regime** between Chat Interactive, RAG Long Context, Batch Summarization and Burst Spike. Adjust **SLO Target, p95 Latency** or **Memory Budget (GB)** and compare All Premium, Static Mid, Confidence Cascade, Length Aware Split and SLO Guarded Cascade in the table and Pareto chart.
7. **53-60 seconds:** In **Audited Report Export**, choose **Verify Then Tamper** and watch the digest verification catch the mutation. Finish with **Run Self-Tests** or **Copy Share Link** to show the `#ts=` bookmark.

## Inspiration

Inference features often reach production with cost and capacity guesses scattered across spreadsheets, vendor pages and chat threads. TokenScope was inspired by a simpler standard: before choosing a model tier or routing policy, a small team should be able to see the assumptions, edit them, replay them and share the exact state that produced the answer.

## What it does

- Compares five generic model tiers in the Model Planner using editable input cost, output cost, first-token latency and throughput fixtures.
- Computes KV cache and weight memory line by line from parameters, layers, KV heads, head dimension, context length, precision and memory budget.
- Runs a deterministic seeded batch queueing simulation with p50 latency, p95 latency, utilization, throughput, a sweep chart and a full data table.
- Replays routing rules against a labeled 60-request synthetic log, pricing every escalation attempt and reporting quality against the labels.
- Compares five serving policies over four seeded workload regimes in the SLO and Pareto Lab.
- Solves the exact KV cache context cliff for a memory budget and target concurrency, then connects that capacity bound to queue wait and end-to-end latency.
- Exports JSON, CSV and Markdown reports stamped with one canonical SHA-256 integrity digest, with in-page verification and tamper demonstration.
- Encodes lab state in a `#ts=` share link and includes an accessible guided tour, keyboard-navigable tabs and keyboard-operable charts.

## How we built it

TokenScope is one static HTML page with vanilla CSS and JavaScript. Separate dependency-free engines handle seeded randomness, fixture data, pricing, memory math, queue simulation, route replay and the SLO lab. The SLO lab reuses those engines rather than duplicating formulas: routing prices the policy chains, memory computes concurrency, queueing estimates wait, and pricing supplies per-request decode latency. A self-contained FIPS 180-4 SHA-256 implementation stamps canonical report exports, and the `#ts=` codec normalizes bookmarked state fail closed.

## Challenges

- Making the planning math transparent without overwhelming first-time users, solved with a guided tour, worked derivations, tables and matching accessible chart readouts.
- Keeping every workload honest: model prices are editable fixtures, request logs are seeded synthetic data, and difficulty or confidence labels are explicitly marked as proxies.
- Connecting memory capacity to queueing without pretending the result is a production load test.
- Maintaining a strict offline content security policy and zero network requests while still providing charts, exports, sharing and self-tests.
- Designing keyboard and screen-reader alternatives for interactive canvas and SVG chart surfaces.

## Accomplishments

- The entire studio runs offline as a static page with no build step and no runtime dependency.
- The SLO lab combines five independently tested engines into one policy comparison rather than presenting disconnected calculators.
- Cost, latency, memory, routing and Pareto outputs are reproducible from visible fixture and seed inputs.
- The checked-in suite contains 416 passing tests across pricing, memory, queueing, routing, fixtures, the SLO lab, digest parity, hash codecs and hostile input handling.
- Accessibility is part of the interface rather than an afterthought: semantic tabs, labeled controls, focus rings, live regions, table equivalents and keyboard-operable charts are included.

## What we learned

The most important product decision was not a model tier; it was the honesty boundary. Once every fixture is editable and every synthetic workload is labeled, the tool can be useful without pretending to quote a vendor or measure a real deployment. We also learned that digest-stamped exports are a practical way to make planning artifacts reviewable after they leave the page.

## What's next

- Add a small server-side integration path for live provider metadata while keeping secrets out of the static page.
- Import measured latency and cost traces so teams can compare fixture assumptions with observed production data.
- Add multi-model context and quantization presets while preserving editable fixture transparency.
- Expand export comparison so two digest-stamped reports can be diffed assumption by assumption.

## AI assistance disclosure

AI-assisted coding tools helped draft and refactor portions of the implementation and documentation. Aariv Patel directed the work, reviewed and edited the output, and takes responsibility for the final submission. Verification claims are anchored in the checked-in test suites.

## Local verification

```sh
npm test
```

The checked-in `npm test` script runs `node --test tests/*.test.js`. The fuzz-only suite is available separately as `npm run test:fuzz`.
