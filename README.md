# SystemOne - Snap & Sift

Fast, cheap System One decision (**Snap**) and grounded structured extraction (**Sift**) tooling designed to run **subscription-first** on your existing **Antigravity** and **Kiro** subscriptions, with optional API backends for **ILMU GLM-5.3-Flash** (`ilmu-glm-5.3-flash`), **ILMU Mini** (`ilmu-mini-v3.3`), **OpenAI Luna**, and **Anthropic Haiku**.

Built as a zero-bloat TypeScript package (`zod` is the only runtime dependency) shipping five interfaces from one core engine:

- **TypeScript SDK** (`snap`, `sift`, `pruneTools`, `shrinkContext`, `routeWithEscalation`)
- **Drop-in HTTP API** (`POST /v1/systemone`, `POST /v1/snap`, `POST /v1/sift`, `POST /v1/prune-tools`, `POST /v1/shrink`)
- **Interactive Workbench UI** (`GET /` - Lighthouse 100/100/100/100, Brotli/Gzip + ETag, live Snap probability bars, Sift inline source-span highlighting, and measured benchmark table)
- **Stdio MCP Server** (`s1_snap`, `s1_sift`, `s1_prune_tools`, `s1_shrink_context`)
- **CLI** (`systemone snap | sift | serve | mcp | presets | connect`)

## Install

### Option 1: Install Globally From GitHub Releases (Recommended)

```bash
npm install -g https://github.com/itzefyee/systemone/releases/download/v0.2.0/systemone-0.2.0.tgz
systemone presets
systemone connect
```

### Option 2: Download Portable Zip Bundle

Download `systemone-v0.2.0-portable.zip` from the [GitHub Releases](https://github.com/itzefyee/systemone/releases) page, unzip it anywhere (requires Node.js >= 20), and run:

```bash
node dist/cli.js serve --port 3000 --snap-model kiro-haiku --sift-model agy-hydrogen --prewarm
```

### Option 3: From Source

```bash
git clone https://github.com/itzefyee/systemone.git
cd systemone
npm ci
npm run build
npm run check
```

## Recommended Production Setups

| Setup                                                   | Recommended Flags / Config                                            | Why                                                                                                                                                                                                                                                            |
| :------------------------------------------------------ | :-------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Subscription-First (Zero Extra API Spend)**           | `--snap-model kiro-haiku --sift-model agy-hydrogen --prewarm`         | Uses persistent warm `kiro-cli acp` (`1.93s` warm Snap at `0.06x` Kiro credits) + persistent warm `agy stream-json` (`6.06s` Sift with `12k+` cached tokens) + in-memory LRU cache (`<1ms` repeat hits).                                                       |
| **ILMU Sovereign AI API (High-Concurrency Production)** | `ILMU_API_KEY=... --snap-model ilmu-mini --sift-model ilmu-glm-flash` | True concurrent stateless HTTP scaling on `https://api.ilmu.ai/v1`; `ilmu-mini-v3.3` disables thinking (`reasoning_effort: "none"`) and `ilmu-glm-5.3-flash` handles up to 1M-token contexts cheaply (`RM 0.55` in / `RM 0.10` cached / `RM 1.85` out per 1M). |
| **True 1-Token Logprobs Calibration**                   | `OPENAI_API_KEY=... --snap-model luna --sift-model ilmu-glm-flash`    | Uses `gpt-6-luna` with `reasoning_effort: "none"`, `max_tokens: 1`, `logprobs: true`, and `top_logprobs: 20` for raw model-native logit probabilities with `softmax(logits / T)` calibration.                                                                  |

## Measured Live Subscription Benchmarks

Recorded with `npm run eval:live -- --models agy-hydrogen,kiro-haiku` (full data in `benchmarks-live.json`):

| Preset                       | Underlying Model           | Snap Acc | Cold -> Warm       | Cached Tokens | Sift Acc    | Null Honesty  | Compute Math (`86.4`) | Span Grounding | CI Shrink     |
| :--------------------------- | :------------------------- | :------- | :----------------- | :------------ | :---------- | :------------ | :-------------------- | :------------- | :------------ |
| `kiro-haiku` (ACP)           | `claude-haiku-5.5` (0.06x) | 3/3      | 16.6s -> **1.93s** | 0             | 6/6 (8.58s) | Honest `null` | Exact                 | Grounded       | 6.34s (83.2%) |
| `agy-hydrogen` (stream-json) | `gemini-4-hydrogen-low`    | 3/3      | 7.90s -> **3.48s** | **12,469**    | 6/6 (6.06s) | Honest `null` | Exact                 | Grounded       | 8.92s (83.2%) |

## Workflow Integration

### 1. Shared Local Warm Daemon (Desktop Apps, VS Code Extensions, Scripts)

Run one local daemon so every tool shares the warm persistent workers and LRU cache:

```bash
systemone serve --port 3000 --snap-model kiro-haiku --sift-model agy-hydrogen --prewarm
```

Open `http://127.0.0.1:3000/` for the interactive Workbench UI, or call the HTTP API:

```bash
curl http://127.0.0.1:3000/v1/snap \
  -H "Content-Type: application/json" \
  -d '{
    "state": "Checkout started returning 500 errors and orders are blocked.",
    "questions": {
      "outage": { "type": "noul", "instructions": "Is a production service down?" },
      "team": { "type": "choice", "criteria": { "billing": "Invoices", "engineering": "Outages and bugs" } }
    }
  }'
```

### 2. MCP Server (Antigravity, Kiro, VS Code, Cursor, Claude Code, Codex, OpenCode)

```json
{
  "mcpServers": {
    "systemone": {
      "command": "systemone",
      "args": ["mcp", "--snap-model", "kiro-haiku", "--sift-model", "agy-hydrogen"]
    }
  }
}
```

### 3. TypeScript SDK

```ts
import { createSystemOne } from 'systemone';

const s1 = createSystemOne({
  snapModel: 'kiro-haiku',
  siftModel: 'agy-hydrogen',
});

const decision = await s1.snap({
  state: 'Invoice #1042 double-charged on card ending 4242.',
  questions: {
    team: {
      type: 'choice',
      criteria: { billing: 'Payments and invoices', engineering: 'Bugs and outages' },
    },
    urgent: { type: 'noul', instructions: 'Needs immediate attention?' },
  },
});

const extracted = await s1.sift({
  state: 'Invoice from Northwind Supply Co. Issued 2026-09-02. Subtotal: $1,080.00.',
  fields: {
    vendor: { type: 'text', source_only: true },
    issued: { type: 'date', source_only: true },
    subtotal: { type: 'number', decimals: 2, source_only: true },
    tax: { type: 'compute', decimals: 2, instructions: '8% sales tax on subtotal' },
    tracking_number: { type: 'text', source_only: true },
  },
});

s1.dispose();
```

## License

MIT - see [LICENSE](LICENSE).
