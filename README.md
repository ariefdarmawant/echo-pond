# Echo Pond

Echo Pond is a real-time multiplayer ice-heist game for the browser, running on Netlify Server. You skate a small frozen pond, scoop presents, and carry them back to your sled. Every present is worth 1 point, and one golden present is worth 5. Ice sags and cracks under weight, so a heavy sack is a risk. You can tug a laden rival and let go to fling them, and ice you wear thin can drop someone else in.

A set is three loops of 35 seconds. In loop 2 your loop 1 plays back as an echo, and in loop 3 you share the pond with two of your past selves. Your echoes score, tug and drown like anyone else, and the ice is never rewound within a set. The other seats are real recordings of earlier players or bots. Each rival is labelled for what it is: a recording says when it was recorded, a bot is called a bot, and a person who is there with you is called a real player.

## How to play

- Keyboard: WASD or the arrow keys steer, hold Space to grab.
- Touch: drag anywhere to steer, and hold the GRAB button (or a second finger) to grab.
- After a set you can sign your recording with three initials.

## Run locally

```bash
npm install
npm run build
npx netlify dev --port 8899
```

Open http://localhost:8899. `netlify dev` serves `dist/`, so rebuild after changing client code. Edits under `netlify/server/` reload the server; edits under `src/server/` or `src/shared/` need a restart of `netlify dev`. If Blobs is unavailable, the server falls back to an in-memory store and logs it.

## Test

```bash
npx vitest run
npx tsc --noEmit
```

## Architecture

- One Netlify Server handler (`netlify/server/index.ts`) serves `/ws` (WebSocket) and `/api/*`; the client is a static Vite build on the CDN.
- One process holds every pond in memory: up to 6 people per pond, 12 ponds per process. A single 30 Hz fixed-step loop drives all ponds and sends binary snapshots at 20 Hz.
- Simulation code in `src/shared/` is shared by the server and the client, which predicts your own skater.
- A recording is one 35 s run of a real player, sampled at 10 Hz plus timed events. Recordings and per-visitor afterlife counters live in Netlify Blobs; the store name includes the deploy context.
- The wake line on the title screen is computed from a last-activity timestamp in Blobs, and only says the pond slept when this visit started the instance.
- Deploys and restarts close sockets with code 1012; clients reconnect with a seat token, and a dropped seat is held for 15 s.

The `/how.html` page explains these in plain language.
