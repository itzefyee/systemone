/**
 * SystemOne Workbench UI (Operate Mode)
 * - Zero external dependencies, zero render-blocking assets
 * - Interactive Snap (decision routing + calibration slider), Sift (inline span grounding + p_null + compute),
 *   and Live Benchmark Telemetry view
 */
export function renderWorkbenchHtml(defaultPreset = 'agy-hydrogen'): string {
  const safeDefault = defaultPreset.replace(/[^a-zA-Z0-9_-]/g, '');
  const opt = (val: string, label: string) =>
    `<option value="${val}"${val === safeDefault ? ' selected' : ''}>${label}</option>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>SystemOne Workbench - Snap &amp; Sift</title>
  <meta name="description" content="Fast System One decision routing (Snap) and grounded structured extraction (Sift) workbench across Antigravity, Kiro, ILMU GLM-5.3-Flash, and OpenAI Luna.">
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 20 20' fill='none'%3E%3Crect x='2' y='2' width='16' height='16' rx='4' fill='%230f5c5c'/%3E%3Cpath d='M6 10.5L9 13.5L14.5 7' stroke='%23fff' stroke-width='1.9' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E">
  <style>
    :root {
      --bg: #f6f5f0;
      --surface: #ffffff;
      --surface-alt: #efede6;
      --border: #dcd9ce;
      --border-strong: #c4c0b2;
      --ink: #181816;
      --ink-muted: #52514b;
      --accent: #0f5c5c;
      --accent-hover: #0b4747;
      --accent-soft: #e4f1f0;
      --ok: #116b45;
      --ok-soft: #e6f5ee;
      --warn: #8a5308;
      --warn-soft: #fcf3e3;
      --err: #a32020;
      --err-soft: #fdecec;
      --span-hl: #fde68a;
      --radius: 6px;
      --font-sans: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      --font-mono: ui-monospace, "Cascadia Code", "JetBrains Mono", Consolas, monospace;
    }

    *, *::before, *::after { box-sizing: border-box; }

    ::selection { background: var(--accent-soft); color: var(--ink); }

    html, body {
      margin: 0;
      padding: 0;
      background: var(--bg);
      color: var(--ink);
      font-family: var(--font-sans);
      font-size: 14px;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
      caret-color: var(--accent);
    }

    :focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }

    .topbar {
      position: sticky;
      top: 0;
      z-index: 10;
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      padding: 10px 20px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
    }

    .brand h1 {
      margin: 0;
      font-size: 16px;
      font-weight: 650;
      letter-spacing: -0.02em;
    }

    .tabs {
      display: flex;
      gap: 4px;
      background: var(--surface-alt);
      padding: 3px;
      border-radius: var(--radius);
      border: 1px solid var(--border);
    }

    .tab {
      border: 0;
      background: transparent;
      color: var(--ink-muted);
      font: inherit;
      font-weight: 550;
      padding: 5px 12px;
      border-radius: 4px;
      cursor: pointer;
      transition: background 150ms ease, color 150ms ease;
    }

    .tab:hover { color: var(--ink); }
    .tab[aria-selected="true"] {
      background: var(--surface);
      color: var(--ink);
      box-shadow: 0 1px 2px rgba(24, 24, 22, 0.08);
    }

    .controls {
      display: flex;
      align-items: center;
      gap: 10px;
    }

    .controls label {
      font-size: 12px;
      font-weight: 600;
      color: var(--ink-muted);
    }

    select, input[type="number"], textarea {
      font-family: inherit;
      font-size: 13px;
      color: var(--ink);
      background: var(--surface);
      border: 1px solid var(--border-strong);
      border-radius: var(--radius);
    }

    select {
      padding: 5px 10px;
      min-width: 170px;
      cursor: pointer;
    }

    .shell {
      max-width: 1320px;
      margin: 0 auto;
      padding: 20px;
    }

    .split {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(0, 1.05fr);
      gap: 20px;
      align-items: start;
    }

    @media (max-width: 900px) {
      .split { grid-template-columns: 1fr; }
    }

    .pane {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 18px;
      box-shadow: 0 2px 6px rgba(24, 24, 22, 0.04);
    }

    .pane-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 14px;
      padding-bottom: 10px;
      border-bottom: 1px solid var(--border);
    }

    .pane-head h2 {
      margin: 0;
      font-size: 15px;
      font-weight: 650;
      letter-spacing: -0.01em;
    }

    .field {
      display: flex;
      flex-direction: column;
      gap: 6px;
      margin-bottom: 14px;
    }

    .field label {
      font-size: 12px;
      font-weight: 600;
      color: var(--ink-muted);
      display: flex;
      justify-content: space-between;
      align-items: center;
    }

    textarea {
      width: 100%;
      padding: 10px 12px;
      resize: vertical;
      line-height: 1.45;
    }

    textarea.code {
      font-family: var(--font-mono);
      font-size: 12px;
      background: #faf9f5;
    }

    .btn-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-top: 6px;
    }

    .btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      border: 1px solid transparent;
      border-radius: var(--radius);
      padding: 7px 14px;
      font: inherit;
      font-weight: 600;
      cursor: pointer;
      transition: background 150ms ease, border-color 150ms ease;
    }

    .btn-primary {
      background: var(--accent);
      color: #ffffff;
    }
    .btn-primary:hover:not(:disabled) { background: var(--accent-hover); }
    .btn-primary:disabled { opacity: 0.55; cursor: wait; }

    .btn-ghost {
      background: var(--surface-alt);
      color: var(--ink);
      border-color: var(--border);
      padding: 5px 10px;
      font-size: 12px;
    }
    .btn-ghost:hover { background: var(--border); }

    .meta-strip {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-bottom: 14px;
      font-family: var(--font-mono);
      font-size: 12px;
      font-variant-numeric: tabular-nums;
    }

    .pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 8px;
      border-radius: 4px;
      background: var(--surface-alt);
      color: var(--ink-muted);
      border: 1px solid var(--border);
    }

    .pill.ok { background: var(--ok-soft); color: var(--ok); border-color: #b7e1ce; }
    .pill.warn { background: var(--warn-soft); color: var(--warn); border-color: #ebd09e; }
    .pill.err { background: var(--err-soft); color: var(--err); border-color: #f0bcbc; }

    .answer-group {
      border-top: 1px solid var(--border);
      padding: 12px 0;
    }
    .answer-group:first-of-type { border-top: 0; padding-top: 0; }

    .answer-header {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      gap: 8px;
      margin-bottom: 8px;
    }

    .answer-key {
      font-weight: 650;
      font-size: 13px;
    }

    .answer-val {
      font-family: var(--font-mono);
      font-size: 13px;
      font-weight: 600;
      color: var(--accent);
      font-variant-numeric: tabular-nums;
    }

    .bar-row {
      display: grid;
      grid-template-columns: 110px 1fr 56px;
      align-items: center;
      gap: 10px;
      margin: 4px 0;
      font-size: 12px;
    }

    .bar-track {
      height: 8px;
      background: var(--surface-alt);
      border-radius: 4px;
      overflow: hidden;
    }

    .bar-fill {
      width: 100%;
      height: 100%;
      background: var(--accent);
      border-radius: 4px;
      transform-origin: left center;
      transition: transform 200ms cubic-bezier(0.22, 1, 0.36, 1);
    }

    .num {
      font-family: var(--font-mono);
      text-align: right;
      font-variant-numeric: tabular-nums;
    }

    .span-box {
      background: #faf9f5;
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 10px 12px;
      font-size: 13px;
      line-height: 1.6;
      margin-bottom: 14px;
      white-space: pre-wrap;
      word-break: break-word;
    }

    .span-box mark {
      background: var(--span-hl);
      color: var(--ink);
      padding: 1px 3px;
      border-radius: 3px;
    }

    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12.5px;
    }

    th, td {
      text-align: left;
      padding: 8px 10px;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
    }

    th {
      font-weight: 600;
      color: var(--ink-muted);
      background: var(--surface-alt);
      font-size: 11.5px;
    }

    td.mono {
      font-family: var(--font-mono);
      font-variant-numeric: tabular-nums;
    }

    .empty {
      color: var(--ink-muted);
      font-size: 13px;
      padding: 20px 0;
      max-width: 65ch;
    }

    .error-banner {
      background: var(--err-soft);
      color: var(--err);
      border: 1px solid #f0bcbc;
      border-radius: var(--radius);
      padding: 10px 12px;
      font-size: 13px;
      margin-bottom: 12px;
    }

    .hidden { display: none !important; }

    .range-inline {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 12px;
      color: var(--ink-muted);
      font-family: var(--font-mono);
      font-variant-numeric: tabular-nums;
    }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="brand">
      <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
        <rect x="2" y="2" width="16" height="16" rx="4" stroke="#0f5c5c" stroke-width="1.75"/>
        <path d="M6 10.5L9 13.5L14.5 7" stroke="#0f5c5c" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>
      <h1>SystemOne Workbench</h1>
    </div>

    <nav class="tabs" role="tablist" aria-label="Workbench mode">
      <button class="tab" role="tab" id="tab-snap" aria-selected="true" aria-controls="panel-snap">Snap (Decide)</button>
      <button class="tab" role="tab" id="tab-sift" aria-selected="false" aria-controls="panel-sift">Sift (Extract)</button>
      <button class="tab" role="tab" id="tab-bench" aria-selected="false" aria-controls="panel-bench">Live Benchmarks</button>
    </nav>

    <div class="controls">
      <label for="model-select">Backend</label>
      <select id="model-select" aria-label="Select model preset">
        ${opt('agy-hydrogen', 'agy-hydrogen (Antigravity sub)')}
        ${opt('kiro-haiku', 'kiro-haiku (Kiro sub 0.06x)')}
        ${opt('kiro-qwen', 'kiro-qwen (Kiro sub 0.05x)')}
        ${opt('kiro-luna', 'kiro-luna (Kiro sub 0.60x)')}
        ${opt('agy-carbon', 'agy-carbon (Antigravity sub)')}
        ${opt('ilmu-glm-flash', 'ilmu-glm-flash (ILMU API)')}
        ${opt('ilmu-mini', 'ilmu-mini (ILMU API)')}
        ${opt('luna', 'luna (OpenAI Logprobs)')}
        ${opt('haiku', 'haiku (Anthropic API)')}
        ${opt('mock', 'mock (offline preview)')}
      </select>
    </div>
  </header>

  <main class="shell">
    <!-- SNAP PANEL -->
    <section id="panel-snap" role="tabpanel" aria-labelledby="tab-snap" class="split">
      <div class="pane">
        <div class="pane-head">
          <h2>Decision Input</h2>
          <div style="display:flex;gap:6px;">
            <button type="button" class="btn btn-ghost" id="snap-preset-outage">Outage sample</button>
            <button type="button" class="btn btn-ghost" id="snap-preset-invoice">Billing sample</button>
          </div>
        </div>

        <div class="field">
          <label for="snap-state">State (text or JSON)</label>
          <textarea id="snap-state" rows="4">URGENT: Our Stripe checkout endpoint started returning HTTP 500 errors 12 minutes ago and all customer payments are blocked.</textarea>
        </div>

        <div class="field">
          <label for="snap-questions">Questions Schema (JSON: noul, choice, score)</label>
          <textarea id="snap-questions" class="code" rows="11">{
  "outage": {
    "type": "noul",
    "instructions": "Is a production service currently down?"
  },
  "team": {
    "type": "choice",
    "instructions": "Which team should own this ticket?",
    "criteria": {
      "billing": "Invoice questions, refunds, pricing",
      "engineering": "Production outages, 500 errors, broken endpoints",
      "sales": "New quotes or product demos"
    }
  },
  "urgency": {
    "type": "score",
    "instructions": "How urgent is this issue?",
    "criteria": ["Can wait", "This week", "Immediate outage"]
  }
}</textarea>
        </div>

        <div class="btn-row">
          <div class="range-inline">
            <label for="snap-temp">Calibration T:</label>
            <input id="snap-temp" type="range" min="0.2" max="3.0" step="0.1" value="1.0">
            <span id="snap-temp-val">1.0</span>
          </div>
          <button type="button" class="btn btn-primary" id="run-snap">Run Snap</button>
        </div>
      </div>

      <div class="pane" aria-live="polite">
        <div class="pane-head">
          <h2>Calibrated Decision Output</h2>
          <span class="pill" id="snap-status">Ready</span>
        </div>
        <div id="snap-error" class="error-banner hidden" role="alert"></div>
        <div id="snap-meta" class="meta-strip hidden"></div>
        <div id="snap-output">
          <p class="empty">Run a Snap query to inspect typed decisions, calibrated probability bars, strategy selection, cache hits, and token usage.</p>
        </div>
      </div>
    </section>

    <!-- SIFT PANEL -->
    <section id="panel-sift" role="tabpanel" aria-labelledby="tab-sift" class="split hidden">
      <div class="pane">
        <div class="pane-head">
          <h2>Extraction Input</h2>
          <div style="display:flex;gap:6px;">
            <button type="button" class="btn btn-ghost" id="sift-preset-invoice">Invoice sample</button>
            <button type="button" class="btn btn-ghost" id="sift-preset-ci">CI log sample</button>
          </div>
        </div>

        <div class="field">
          <label for="sift-state">Unstructured State</label>
          <textarea id="sift-state" rows="4">Invoice #INV-2026-884 from Northwind Supply Co. Issued 2026-09-02. Subtotal: $1,080.00. Daily order volume over the past 5 days: 41, 44, 43, 47, 49.</textarea>
        </div>

        <div class="field">
          <label for="sift-fields">Typed Fields Schema (JSON)</label>
          <textarea id="sift-fields" class="code" rows="12">{
  "vendor": { "type": "text", "source_only": true, "instructions": "Vendor company name" },
  "issued": { "type": "date", "source_only": true },
  "subtotal": { "type": "number", "decimals": 2, "source_only": true },
  "tracking_number": { "type": "text", "source_only": true, "instructions": "Shipping tracking number if present" },
  "tax_8pct": { "type": "compute", "decimals": 2, "instructions": "Compute 8% sales tax on subtotal" },
  "next_day_orders": { "type": "estimate", "min": 0, "max": 200, "step": 1 },
  "three_day_forecast": { "type": "forecast", "min": 0, "max": 200, "horizon": 3, "interval": "day" }
}</textarea>
        </div>

        <div class="btn-row">
          <label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--ink-muted);cursor:pointer;">
            <input type="checkbox" id="sift-parallel"> Isolate fields in parallel passes
          </label>
          <button type="button" class="btn btn-primary" id="run-sift">Run Sift</button>
        </div>
      </div>

      <div class="pane" aria-live="polite">
        <div class="pane-head">
          <h2>Grounded Extraction Output</h2>
          <span class="pill" id="sift-status">Ready</span>
        </div>
        <div id="sift-error" class="error-banner hidden" role="alert"></div>
        <div id="sift-meta" class="meta-strip hidden"></div>
        <div id="sift-spans" class="span-box hidden"></div>
        <div id="sift-output">
          <p class="empty">Run Sift to see typed field values, highlighted source-text character spans, independent p_null scores, deterministic compute expressions, and 80% forecast intervals.</p>
        </div>
      </div>
    </section>

    <!-- BENCHMARKS PANEL -->
    <section id="panel-bench" role="tabpanel" aria-labelledby="tab-bench" class="pane hidden">
      <div class="pane-head">
        <h2>Measured Live Subscription &amp; API Benchmarks</h2>
        <button type="button" class="btn btn-ghost" id="reload-bench">Refresh</button>
      </div>
      <div id="bench-content">
        <p class="empty">Loading live benchmark data...</p>
      </div>
    </section>
  </main>

  <script defer>
    (function () {
      const $ = (id) => document.getElementById(id);
      const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

      // Tabs
      const tabs = [
        ['tab-snap', 'panel-snap'],
        ['tab-sift', 'panel-sift'],
        ['tab-bench', 'panel-bench'],
      ];
      tabs.forEach(([tabId, panelId]) => {
        $(tabId).addEventListener('click', () => {
          tabs.forEach(([t, p]) => {
            $(t).setAttribute('aria-selected', t === tabId ? 'true' : 'false');
            $(p).classList.toggle('hidden', p !== panelId);
          });
          if (panelId === 'panel-bench') loadBenchmarks();
        });
      });

      // Calibration slider readout
      $('snap-temp').addEventListener('input', (e) => {
        $('snap-temp-val').textContent = Number(e.target.value).toFixed(1);
      });

      // Sample buttons
      $('snap-preset-outage').addEventListener('click', () => {
        $('snap-state').value = 'URGENT: Our Stripe checkout endpoint started returning HTTP 500 errors 12 minutes ago and all customer payments are blocked.';
      });
      $('snap-preset-invoice').addEventListener('click', () => {
        $('snap-state').value = 'Hi there, could you please email a PDF copy of last month invoice #1042 for our bookkeeper when you have a chance?';
      });
      $('sift-preset-invoice').addEventListener('click', () => {
        $('sift-state').value = 'Invoice #INV-2026-884 from Northwind Supply Co. Issued 2026-09-02. Subtotal: $1,080.00. Daily order volume over the past 5 days: 41, 44, 43, 47, 49.';
      });
      $('sift-preset-ci').addEventListener('click', () => {
        $('sift-state').value = '2026-12-03T10:11:02Z Checkout PR #4821\\nFAIL tests/billing/stripe-webhook.test.ts\\nAssertionError: expected 409 to be 200 at src/billing/webhook-handler.ts:142:19\\nTest Files 1 failed | 147 passed (148)';
        $('sift-fields').value = JSON.stringify({
          pr_number: { type: 'number', integer: true, source_only: true },
          failing_file: { type: 'text', source_only: true, instructions: 'Source file and line number' },
          expected_code: { type: 'number', integer: true },
          actual_code: { type: 'number', integer: true },
          missing_owner: { type: 'text', source_only: true, instructions: 'Assigned on-call engineer name if stated' }
        }, null, 2);
      });

      function renderMeta(container, pills) {
        container.innerHTML = pills.map(([label, cls]) => '<span class="pill ' + (cls || '') + '">' + esc(label) + '</span>').join('');
        container.classList.remove('hidden');
      }

      // Run Snap
      $('run-snap').addEventListener('click', async () => {
        const btn = $('run-snap');
        const errBox = $('snap-error');
        errBox.classList.add('hidden');
        btn.disabled = true;
        $('snap-status').textContent = 'Running...';
        try {
          const questions = JSON.parse($('snap-questions').value);
          const res = await fetch('/v1/snap', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: $('model-select').value,
              state: $('snap-state').value,
              questions,
              options: {
                calibrationTemperature: Number($('snap-temp').value),
              },
            }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error?.message || 'Request failed');

          renderMeta($('snap-meta'), [
            ['model: ' + data.model],
            ['strategy: ' + data.meta.strategy, data.meta.strategy === 'logprobs' ? 'ok' : ''],
            [data.meta.latency_ms + ' ms'],
            [data.meta.cached ? 'LRU cache hit' : 'passes: ' + data.usage.passes, data.meta.cached ? 'ok' : ''],
            ['tokens: ' + data.usage.total_tokens],
          ]);

          const html = Object.entries(data.answers).map(([qId, ans]) => {
            if (ans.type === 'noul') {
              const pT = (ans.noul * 100).toFixed(1);
              const pF = ((1 - ans.noul) * 100).toFixed(1);
              return '<div class="answer-group"><div class="answer-header"><span class="answer-key">' + esc(qId) + ' (noul)</span><span class="answer-val">' + String(ans.value) + ' (' + pT + '%)</span></div>' +
                '<div class="bar-row"><span>true</span><div class="bar-track"><div class="bar-fill" style="transform:scaleX(' + ans.noul.toFixed(4) + ')"></div></div><span class="num">' + pT + '%</span></div>' +
                '<div class="bar-row"><span>false</span><div class="bar-track"><div class="bar-fill" style="transform:scaleX(' + (1 - ans.noul).toFixed(4) + ');opacity:0.45"></div></div><span class="num">' + pF + '%</span></div></div>';
            }
            if (ans.type === 'choice') {
              const rows = Object.entries(ans.probabilities).map(([k, p]) => {
                const pct = (p * 100).toFixed(1);
                return '<div class="bar-row"><span>' + esc(k) + '</span><div class="bar-track"><div class="bar-fill" style="transform:scaleX(' + p.toFixed(4) + ')"></div></div><span class="num">' + pct + '%</span></div>';
              }).join('');
              return '<div class="answer-group"><div class="answer-header"><span class="answer-key">' + esc(qId) + ' (choice)</span><span class="answer-val">' + esc(ans.choice) + ' (' + (ans.confidence * 100).toFixed(1) + '%)</span></div>' + rows + '</div>';
            }
            const rows = Object.entries(ans.probabilities).map(([k, p]) => {
              const pct = (p * 100).toFixed(1);
              return '<div class="bar-row"><span>' + esc(k + ': ' + ans.legend[k]) + '</span><div class="bar-track"><div class="bar-fill" style="transform:scaleX(' + p.toFixed(4) + ')"></div></div><span class="num">' + pct + '%</span></div>';
            }).join('');
            return '<div class="answer-group"><div class="answer-header"><span class="answer-key">' + esc(qId) + ' (score)</span><span class="answer-val">E[score] = ' + ans.score.toFixed(2) + '</span></div>' + rows + '</div>';
          }).join('');

          $('snap-output').innerHTML = html;
          $('snap-status').textContent = 'Done';
        } catch (err) {
          errBox.textContent = err.message || String(err);
          errBox.classList.remove('hidden');
          $('snap-status').textContent = 'Error';
        } finally {
          btn.disabled = false;
        }
      });

      // Highlight non-overlapping spans inside source state text
      function renderHighlightedState(text, answers) {
        const spans = [];
        Object.entries(answers).forEach(([k, ans]) => {
          if (Array.isArray(ans.span) && ans.span.length === 2) {
            spans.push({ start: ans.span[0], end: ans.span[1], key: k });
          }
        });
        if (spans.length === 0) return null;
        spans.sort((a, b) => a.start - b.start);
        let cursor = 0;
        let out = '';
        for (const s of spans) {
          if (s.start < cursor) continue;
          out += esc(text.slice(cursor, s.start));
          out += '<mark title="Matched field: ' + esc(s.key) + '">' + esc(text.slice(s.start, s.end)) + '</mark>';
          cursor = s.end;
        }
        out += esc(text.slice(cursor));
        return out;
      }

      // Run Sift
      $('run-sift').addEventListener('click', async () => {
        const btn = $('run-sift');
        const errBox = $('sift-error');
        errBox.classList.add('hidden');
        btn.disabled = true;
        $('sift-status').textContent = 'Running...';
        try {
          const fields = JSON.parse($('sift-fields').value);
          const stateText = $('sift-state').value;
          const res = await fetch('/v1/sift', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: $('model-select').value,
              state: stateText,
              fields,
              options: {
                include_quantiles: true,
                parallel_fields: $('sift-parallel').checked,
              },
            }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error?.message || 'Request failed');

          renderMeta($('sift-meta'), [
            ['model: ' + data.model],
            [data.meta.latency_ms + ' ms'],
            [data.meta.cached ? 'LRU cache hit' : 'passes: ' + data.usage.passes, data.meta.cached ? 'ok' : ''],
            ['tokens: ' + data.usage.total_tokens],
          ]);

          const hl = renderHighlightedState(stateText, data.answers);
          const spanBox = $('sift-spans');
          if (hl) {
            spanBox.innerHTML = hl;
            spanBox.classList.remove('hidden');
          } else {
            spanBox.classList.add('hidden');
          }

          const rows = Object.entries(data.answers).map(([name, ans]) => {
            let valDisplay = ans.value === null ? 'null' : JSON.stringify(ans.value);
            if (ans.type === 'estimate' && ans.interval_80) {
              valDisplay = ans.value + '  [p10: ' + ans.interval_80[0] + ', p90: ' + ans.interval_80[1] + ']';
            } else if (ans.type === 'forecast' && Array.isArray(ans.steps) && ans.steps.length) {
              valDisplay = ans.steps.map((s) => 't+' + s.step + ': ' + s.value + ' (' + s.interval_80[0] + '-' + s.interval_80[1] + ')').join(' | ');
            } else if (ans.expression) {
              valDisplay = ans.value + '  (' + ans.expression + ')';
            }
            const statusCls = !ans.valid ? 'err' : ans.value === null ? 'warn' : 'ok';
            const statusTxt = !ans.valid ? 'rejected' : ans.value === null ? 'null' : (ans.span ? 'span [' + ans.span[0] + ':' + ans.span[1] + ']' : ans.grounded ? 'verified' : 'ok');
            return '<tr><td><strong>' + esc(name) + '</strong><br><span style="color:var(--ink-muted);font-size:11px;">' + esc(ans.type) + '</span></td>' +
              '<td class="mono">' + esc(valDisplay) + '</td>' +
              '<td class="mono">' + (ans.p_null * 100).toFixed(0) + '%</td>' +
              '<td class="mono">' + (ans.confidence * 100).toFixed(0) + '%</td>' +
              '<td><span class="pill ' + statusCls + '">' + esc(statusTxt) + '</span></td></tr>';
          }).join('');

          $('sift-output').innerHTML = '<table><thead><tr><th>Field</th><th>Value / Interval</th><th>p_null</th><th>Conf</th><th>Grounding</th></tr></thead><tbody>' + rows + '</tbody></table>';
          $('sift-status').textContent = 'Done';
        } catch (err) {
          errBox.textContent = err.message || String(err);
          errBox.classList.remove('hidden');
          $('sift-status').textContent = 'Error';
        } finally {
          btn.disabled = false;
        }
      });

      // Load Live Benchmarks
      async function loadBenchmarks() {
        const target = $('bench-content');
        try {
          const res = await fetch('/v1/benchmarks');
          const data = await res.json();
          if (!data.results || data.results.length === 0) {
            target.innerHTML = '<p class="empty">No live benchmark file recorded yet. Run <code>npm run eval:live</code> to record real model measurements.</p>';
            return;
          }
          const rows = data.results.map((r) =>
            '<tr>' +
            '<td><strong>' + esc(r.preset) + '</strong><br><span style="color:var(--ink-muted);font-size:11px;">' + esc(r.model) + '</span></td>' +
            '<td class="mono">' + esc(r.snapAccuracy) + '</td>' +
            '<td class="mono">' + r.snapColdMs + ' ms / ' + r.snapWarmMs + ' ms</td>' +
            '<td class="mono">' + r.snapWarmCachedTokens + '</td>' +
            '<td class="mono">' + esc(r.siftAccuracy) + '</td>' +
            '<td class="mono">' + r.siftMs + ' ms</td>' +
            '<td><span class="pill ' + (r.siftNullHonesty ? 'ok' : 'err') + '">' + (r.siftNullHonesty ? 'honest null' : 'hallucinated') + '</span></td>' +
            '<td><span class="pill ' + (r.siftComputeExact ? 'ok' : 'warn') + '">' + (r.siftComputeExact ? 'exact 86.4' : 'mismatch') + '</span></td>' +
            '<td class="mono">' + r.ciCompressionPct + '%</td>' +
            '</tr>'
          ).join('');
          target.innerHTML =
            '<p style="margin:0 0 12px;color:var(--ink-muted);font-size:12px;">Recorded: ' + esc(data.timestamp) + '</p>' +
            '<table><thead><tr><th>Preset</th><th>Snap Acc</th><th>Cold / Warm</th><th>Cached Tok</th><th>Sift Acc</th><th>Sift Latency</th><th>Null Honesty</th><th>Compute Math</th><th>CI Shrink</th></tr></thead><tbody>' + rows + '</tbody></table>';
        } catch (err) {
          target.innerHTML = '<div class="error-banner">' + esc(err.message || String(err)) + '</div>';
        }
      }

      $('reload-bench').addEventListener('click', loadBenchmarks);
    })();
  </script>
</body>
</html>`;
}
