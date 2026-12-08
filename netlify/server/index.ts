import { getWebSockets, onHealthCheck, onShutdown, onStart, upgradeWebSocket } from '@netlify/server';
import type { Config, Context, WebSocket } from '@netlify/server';
import { Hub, newBucket, startFixedClock, takeToken } from '../../src/server/hub.ts';
import type { HubSocket } from '../../src/server/hub.ts';
import { consoleLog } from '../../src/server/log.ts';
import { RecordingPool, blobsKV } from '../../src/server/pool.ts';
import { healthReport, openStorage } from '../../src/server/storage.ts';
import type { StorageMode } from '../../src/server/storage.ts';
import { CLOSE_RESTART, parseConnectParams, validVisitorId } from '../../src/shared/protocol.ts';

/*
 * Thin adapter: Netlify request handling, lifecycle hooks and the WebSocket wrapper. Game logic
 * lives in the hub. The hub is created on the first request, because the Blobs store name depends
 * on the deploy context, which only a request carries.
 */

/** Seconds without a pong before a silent client is dropped (its seat is then held, as for any drop). */
const PING_IDLE_SEC = 20;
const AFTERLIFE_PER_SEC = 20;
const NO_STORE = { 'cache-control': 'no-store' };

let startedAtMs = Date.now();
let services: { hub: Hub; pool: RecordingPool; storage: StorageMode } | null = null;
let latestWaitUntil: ((p: Promise<unknown>) => void) | null = null;
const afterlifeBucket = newBucket(AFTERLIFE_PER_SEC, Date.now());
const helloBucket = newBucket(AFTERLIFE_PER_SEC, Date.now());

onStart(() => {
  startedAtMs = Date.now();
  console.log(JSON.stringify({ evt: 'instance.start' }));
});

onShutdown(async () => {
  const hub = services?.hub;
  // The hub writes lastActivity before it closes its sockets, so nothing may close them first.
  await hub?.stop();
  // Sockets that upgraded but never reached the hub.
  for (const socket of getWebSockets()) {
    try {
      socket.close(CLOSE_RESTART, 'Server restarting');
    } catch {
      // Already closing; the rest still get closed and the saves still awaited.
    }
  }
  await hub?.settled();
});

onHealthCheck(() => (services === null ? undefined : { utilization: services.hub.utilization(), namedMetrics: services.hub.stats() }));

function servicesFor(context: Context): { hub: Hub; pool: RecordingPool; storage: StorageMode } {
  if (services !== null) return services;
  const { kv, mode } = openStorage(context?.deploy?.context, blobsKV, consoleLog);
  const pool = new RecordingPool(kv, Math.random, Date.now);
  const hub = new Hub({
    pool,
    kv,
    now: Date.now,
    rng: Math.random,
    startedAtMs,
    startClock: startFixedClock,
    keepAlive: (p) => latestWaitUntil?.(p),
  });
  services = { hub, pool, storage: mode };
  return services;
}

function asMessage(data: unknown): string | Uint8Array | null {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

function adapt(socket: WebSocket): HubSocket {
  return {
    send: (data) => socket.send(data),
    close: (code, reason) => socket.close(code, reason),
    get bufferedAmount() {
      return socket.bufferedAmount;
    },
    onMessage: (cb) =>
      socket.addEventListener('message', (e) => {
        const data = asMessage((e as MessageEvent).data);
        if (data !== null) cb(data);
      }),
    onClose: (cb) => socket.addEventListener('close', () => cb()),
  };
}

function handleSocket(req: Request, context: Context, url: URL): Response {
  if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
    return new Response('Expected a WebSocket upgrade', { status: 426 });
  }
  const params = parseConnectParams(url.searchParams);
  if (params === null) return new Response('Bad request', { status: 400 });
  const { hub } = servicesFor(context);
  const country = context.geo?.country?.name ?? null;
  const { socket, response } = upgradeWebSocket(req, { idleTimeout: PING_IDLE_SEC });
  socket.binaryType = 'arraybuffer';
  socket.addEventListener(
    'open',
    () => {
      hub.connect(adapt(socket), { ...params, country }).catch((err: unknown) => {
        console.error(JSON.stringify({ evt: 'hub.connect.rejected', err: String(err) }));
      });
    },
    { once: true },
  );
  return response;
}

async function handleAfterlife(req: Request, context: Context, url: URL): Promise<Response> {
  if (req.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: { allow: 'GET' } });
  const visitorId = url.searchParams.get('v');
  if (!validVisitorId(visitorId)) return new Response('Bad request', { status: 400 });
  if (!takeToken(afterlifeBucket, Date.now(), AFTERLIFE_PER_SEC)) {
    return new Response('Too many requests', { status: 429, headers: { 'retry-after': '1' } });
  }
  const { hub, pool } = servicesFor(context);
  // The page asks this before anyone presses Skate: a cold instance starts loading strangers now.
  hub.prewarm();
  const afterlife = await pool.afterlife(visitorId);
  if (afterlife === null) return new Response(null, { status: 204, headers: NO_STORE });
  return Response.json(afterlife, { headers: NO_STORE });
}

/** GET /api/hello[?seat=1]: the wake line for the title screen, { wake: string | null }. */
async function handleHello(req: Request, context: Context, url: URL): Promise<Response> {
  if (req.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: { allow: 'GET' } });
  if (!takeToken(helloBucket, Date.now(), AFTERLIFE_PER_SEC)) {
    return new Response('Too many requests', { status: 429, headers: { 'retry-after': '1' } });
  }
  const wake = await servicesFor(context).hub.pageWake(url.searchParams.get('seat') === '1');
  return Response.json({ wake }, { headers: NO_STORE });
}

export default async (req: Request, context: Context): Promise<Response> => {
  latestWaitUntil = (p) => context.waitUntil(p);
  const url = new URL(req.url);
  if (url.pathname === '/ws') return handleSocket(req, context, url);
  if (url.pathname === '/api/afterlife') return handleAfterlife(req, context, url);
  if (url.pathname === '/api/hello') return handleHello(req, context, url);
  if (url.pathname === '/api/health') return Response.json(healthReport(servicesFor(context).storage), { headers: NO_STORE });
  return new Response('Not found', { status: 404 });
};

/*
 * One instance in Ohio, next to Blobs (us-east-2). Ponds, the per-instance rate limits and the wake
 * line all assume a single instance, and the copy says so.
 */
export const config: Config = {
  path: ['/ws', '/api/*'],
  region: 'cmh',
  scale: { max: 1 },
};
