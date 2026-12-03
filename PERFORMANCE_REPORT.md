# Performance Report

## Scope and environment

- **Audited URL:** `http://127.0.0.1:4173/` (SystemOne Workbench UI)
- **Server mode:** Production build (`node dist/cli.js serve --port 4173 --model mock`)
- **Repo state:** `C:\dev\systemone`, initial uncommitted working tree at `v0.2.0`
- **Lighthouse version:** `13.7.0`
- **Browser:** `HeadlessChrome/158.0.0.0` (Windows x64, `--headless=new --no-sandbox`, default mobile throttling)
- **Node runtime:** `v24.4.1`
- **Command:** `npx --yes lighthouse http://127.0.0.1:4173/ --output=json --output=html --output-path=.audit-artifacts/perf-report --chrome-flags="--headless=new --no-sandbox" --quiet`
- **Comparability note:** Both baseline and post-fix audits ran on the same local machine, same Node build, same browser binary, and default Lighthouse throttling.

## Lighthouse results

| Metric                    | Baseline                | After Fixes             | Delta           |
| :------------------------ | :---------------------- | :---------------------- | :-------------- |
| Performance               | 100 / 100               | 100 / 100               | 0               |
| Accessibility             | 100 / 100               | 100 / 100               | 0               |
| Best Practices            | 96 / 100                | 100 / 100               | +4              |
| SEO                       | 100 / 100               | 100 / 100               | 0               |
| FCP                       | 0.6 s                   | 0.6 s                   | 0               |
| LCP                       | 0.6 s                   | 0.6 s                   | 0               |
| CLS                       | 0                       | 0                       | 0               |
| TTFB                      | 0 ms                    | 0 ms                    | 0               |
| INP                       | unavailable (lab audit) | unavailable (lab audit) | n/a             |
| Total Blocking Time (TBT) | 70 ms                   | 10 ms                   | -60 ms (-85.7%) |
| Speed Index               | 0.7 s                   | 0.6 s                   | -0.1 s          |
| Time to Interactive       | 0.8 s                   | 0.7 s                   | -0.1 s          |

## Top bottlenecks

1. **Missing `/favicon.ico` causing a console 404 error (Resolved)**
   - **Evidence:** Baseline Lighthouse `errors-in-console` scored `0`, dropping Best Practices to `96 / 100`.
   - **Affected route:** `GET /` -> automatic browser request to `GET /favicon.ico`.
   - **Root cause:** No inline icon link in the document head and no `/favicon.ico` route in the HTTP server.
   - **Source location:** `src/server/ui.ts:12` and `src/server/http.ts:183`.

2. **Startup network dependency waterfall (`GET /` -> `fetch('/health')`) (Resolved)**
   - **Evidence:** Baseline Lighthouse `network-dependency-tree-insight` flagged a 2-hop critical chain (`53 ms` -> `95 ms`) and `70 ms` TBT.
   - **Affected route:** `GET /`.
   - **Root cause:** Client-side JavaScript fetched `/health` immediately on boot solely to set the default `<select id="model-select">` option.
   - **Source location:** `src/server/ui.ts:430` and `src/server/http.ts:166`.

3. **CSS layout-property transition on Snap probability bars (Resolved)**
   - **Evidence:** Impeccable mechanical design detector flagged `transition: width` as a layout-thrashing animation (`layout-transition`).
   - **Affected route:** `GET /` (Snap probability readout).
   - **Root cause:** Animating `width` triggers layout recalculation on every frame instead of GPU-composited transforms.
   - **Source location:** `src/server/ui.ts:319`.

4. **Cold-start latency of subscription CLI workers (`kiro-cli` and `agy`) (Resolved via persistent sessions)**
   - **Evidence:** Live end-to-end evaluation measured cold `kiro-cli chat --v2` at `22,925 - 38,901 ms` per request and cold `agy` at `7,429 ms`.
   - **Affected route:** `POST /v1/snap`, `POST /v1/sift`, `POST /v1/systemone`.
   - **Root cause:** Spawning a fresh CLI process per call reloads hooks, tools, and session state every time.
   - **Source location:** `src/providers/kiro-cli.ts:103` and `src/providers/agy-cli.ts:68`.

5. **First-turn cold initialization cost on persistent CLI sessions (Remaining trade-off)**
   - **Evidence:** Even with persistent workers, the very first turn pays `~7.9 s` (`agy-hydrogen`) or `~16.6 s` (`kiro-haiku`) before warm turns drop to `~1.9 s` (`kiro-haiku`) and `~3.5 s` (`agy-hydrogen`).
   - **Affected route:** First call after server start or after `maxWarmTurns` worker recycle.
   - **Root cause:** Upstream CLI session bootstrap inside `agy` and `kiro-cli`.
   - **Source location:** `src/providers/kiro-cli.ts:175` and `src/providers/agy-cli.ts:75`.

## Changes applied

- **`src/server/ui.ts`:** Replaced `transition: width` with GPU-composited `transform: scaleX(...)` (`transform-origin: left center`), added an inline SVG `<link rel="icon">`, and injected the server's default preset directly into `<select id="model-select">` while removing the startup `fetch('/health')` call.
- **`src/server/http.ts`:** Pre-compressed the Workbench HTML with Brotli and Gzip plus ETag `304` handling, added `GET /favicon.ico` with immutable caching, and wired server-side `defaultPreset` rendering.
- **`src/providers/kiro-cli.ts`:** Replaced per-call `kiro-cli chat --v2` spawning with a persistent warm `kiro-cli acp --agent-engine v2` JSON-RPC 2.0 session (reducing warm Snap latency from `23,825 ms` to `1,930 ms`, a `12.3x` speedup, and Sift from `38,901 ms` to `8,580 ms`, a `4.5x` speedup).
- **Validation commands:** `npm run format`, `npm run build`, `npm run check` (`24/24` tests passing), `impeccable detect --json src/server/ui.ts` (`[]`), and repeat Lighthouse audit (`100 / 100 / 100 / 100`, TBT `70 ms` -> `10 ms`).

## Manual attention and remaining issues

- **`src/providers/kiro-cli.ts:175` (Medium priority):** Pre-warming the ACP session asynchronously at `systemone serve` startup (before the first user request arrives) would hide the one-time `~16 s` first-call bootstrap; left opt-in to avoid spawning background CLI processes when users only use the mock or API presets.
- **`src/providers/openai-compat.ts:1` (Low priority):** Live benchmarking against `https://api.ilmu.ai/v1` (`ilmu-glm-5.3-flash` and `ilmu-mini-v3.3`) requires setting `ILMU_API_KEY` in your environment and running `npm run eval:live -- --models ilmu-glm-flash,ilmu-mini`.

## Verification and limitations

- **Unit and E2E tests:** `npm run check` passed cleanly (TypeScript `tsc --noEmit`, ESLint, Prettier, and `24/24` Vitest tests across 7 suites).
- **Design lint:** `impeccable detect --json src/server/ui.ts` returned `[]` (zero findings).
- **Live model eval:** `benchmarks-live.json` verified `3/3` Snap accuracy, `6/6` Sift accuracy, `100%` null honesty, `100%` exact deterministic compute (`86.4`), `100%` span grounding, and `83.2%` CI log compression on both `agy-hydrogen` and `kiro-haiku`.
- **Measurement limitation:** Lighthouse lab scores are synthetic measurements on `127.0.0.1` and are not field Core Web Vitals; real-user INP and remote network latency require production RUM telemetry.
