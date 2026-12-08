# Spike A: Netlify Server go/no-go

Status: skeleton runs locally. Production numbers are still to be measured (no Netlify project exists yet).

## What the spike contains

- `netlify/server/index.ts`: handler. `GET /ws` upgrades with `upgradeWebSocket`, `/api/health` returns `{ok:true}`, anything else is 404. `config.path = ['/ws', '/api/*']`, so static files come from the CDN.
- `src/server/spike.ts` (replaced by `src/server/hub.ts` in Task 11): one global loop per instance, 200-byte binary snapshot at 20 Hz (f64 server ms, u32 seq, f32 tick drift ms), replies `pong:<clientTs>:<serverTs>` to `ping:<clientTs>`, logs `context.geo.country` on upgrade, sends a `hello` text frame with the start time and country, and closes sockets with 1012 on shutdown.
- `src/client/main.ts`: connected to `/ws`, pinged every 500 ms and showed the live numbers below (replaced by the game client in Task 12; the protocol no longer has a ping).

## Run locally

```bash
npm install
npm run build          # the dev server serves ./dist as static files
npx netlify dev --port 8899
# open http://localhost:8899
```

`netlify dev` hands the server every request nothing else handles, ignoring `path`. Static assets therefore must exist in `dist`, which is why the local flow builds first (the Vite dev server cannot sit behind it). Edits under `netlify/server/` reload the server, but edits to `src/server/` or `src/shared/` need a `netlify dev` restart. The server entry is loaded by Node directly locally, so relative imports carry `.ts` extensions.

## Commands for Arief: create, set public, deploy

Netlify CLI must be 27.17.0 or later; use the project copy via `npx netlify` (global 23.15.1 is too old).

```bash
cd ~/Documents/GitHub/echo-pond
npx netlify login
npx netlify sites:create --name echo-pond      # pick the team; try another name if taken
npx netlify link --name echo-pond
```

Then set the project public (the plan requires it): in the Netlify UI, Project configuration, Access and security, Project visibility, Public. Then:

```bash
npm run build
npx netlify deploy --prod
```

Open the deployed URL from Jakarta and read the live panel. Netlify Server is in Early Access on credit-based plans. If deploy says it is unavailable on the plan, stop and tell Arief.

## Measurement checklist (production, from Jakarta)

Let the page run at least 2 minutes per run. For cold start, wait more than 5 minutes idle first (instances stop after 5 minutes without connections), then load the page and read "first message after connect"; also note wall-clock time from page load to `status open`.

| Metric | Gate | Result |
|---|---|---|
| RTT p50 (ms) | none | |
| RTT p95 (ms) | none | |
| Snapshot gap p50 (ms, ideal 50) | none | |
| Snapshot gap p95 (ms) | < 120 | |
| Cold start, time to first message (ms) | < 8000 | |
| Server tick drift mean / max (ms) | note only | |
| `context.geo` country returned (code) | note only | |

Local baseline (not production, `netlify dev`): RTT p50 1.5 ms, gap p50 49.8 / p95 54.3 ms, drift mean 3.0 / max 5.7 ms, first message about 8 ms, geo returned `US` (probably a local mock).

## Gate A

Pass if snapshot gap p95 < 120 ms and cold start < 8 s. If gaps fail, switch snapshots to 15 Hz and add 150 ms interpolation delay. If Netlify Server is unavailable on the free plan, stop.

Decision: ______
