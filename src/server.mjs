import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { openPostgres, openStore } from './store.mjs';
import { createAuth } from './auth.mjs';
import { createCommerce } from './commerce.mjs';
import { callMcp, executeTool, serveMcp } from './mcp.mjs';
import { createAgent } from './agent.mjs';
import { Fault } from './policy.mjs';

const web = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
]);
const commerceRoutes = new Map([
  ['GET /api/restaurants', 'search_restaurants'],
  ['GET /api/cart', 'view_cart'],
  ['POST /api/cart/items', 'add_to_cart'],
  ['PATCH /api/cart', 'update_cart'],
  ['POST /api/orders/preview', 'preview_order'],
  ['POST /api/orders', 'place_order'],
]);

function json(res, status, data, headers) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(data));
}

async function readJson(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw new Fault('CONTENT_TYPE', 'Send application/json', 415);
  }
  const supplied = req.body;
  if (supplied !== undefined) {
    if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied)) throw new Fault('INVALID_JSON', 'Expected a JSON object');
    if (Buffer.byteLength(JSON.stringify(supplied)) > 40_000) throw new Fault('BODY_TOO_LARGE', 'Request is too large', 413);
    return supplied;
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 40_000) throw new Fault('BODY_TOO_LARGE', 'Request is too large', 413);
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString());
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Expected object');
    return data;
  } catch {
    throw new Fault('INVALID_JSON', 'Expected a JSON object');
  }
}

function tokenOf(req, bearerOnly = false) {
  return /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1] ??
    (bearerOnly ? undefined : /(?:^|;\s*)twiggy=([\w-]+)/.exec(req.headers.cookie ?? '')?.[1]);
}

function cookie(token, secure) {
  return `twiggy=${token ?? ''}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${token ? 604800 : 0}${secure ? '; Secure' : ''}`;
}

function queryArgs(url) {
  const numbers = ['max_price', 'max_eta_minutes', 'min_spice', 'max_spice', 'min_rating', 'limit'];
  return Object.fromEntries([...url.searchParams].map(([key, value]) => [key,
    numbers.includes(key) ? Number(value) : ['open_only', 'eligible_only'].includes(key) && ['true', 'false'].includes(value)
      ? value === 'true' : key === 'allergens' ? value.split(',') : value]));
}

export async function createHandler(options = {}) {
  const databaseUrl = options.databaseUrl ?? (options.filename === undefined ? process.env.DATABASE_URL : undefined);
  const store = databaseUrl ? await openPostgres(databaseUrl) : await openStore(options.filename ?? process.env.TWIGGY_DB ?? '.data/twiggy.sqlite');
  const now = options.now ?? Date.now;
  const auth = createAuth(store, now);
  const commerce = await createCommerce(store, now, options.simulatorSpeed ?? 1);
  const invokeTool = options.invokeTool ?? (async ({ user, name, args }) => {
    try { return await executeTool(commerce, user, name, args); }
    catch (error) {
      if (!(error instanceof Fault)) throw error;
      return { error: { code: error.code, message: error.message } };
    }
  });
  const agent = createAgent({ store, invokeTool, matchesCatalog: commerce.matchesCatalog,
    apiKey: options.apiKey ?? process.env.GEMINI_API_KEY, model: process.env.GEMINI_MODEL, mode: options.mode ?? process.env.AGENT_MODE });
  const limits = new Map();
  const secure = options.secure ?? process.env.SECURE_COOKIES === 'true';
  const publicUrl = process.env.PUBLIC_ORIGIN ?? process.env.RENDER_EXTERNAL_URL;
  const publicOrigin = publicUrl ? new URL(publicUrl).origin : null;
  const evalEnabled = options.evalEnabled ?? process.env.ENABLE_EVAL_TOKEN !== 'false';
  let lastLimitMinute;
  function limit(key, maximum) {
    const minute = Math.floor(Date.now() / 60_000);
    if (limits.size > 500 || lastLimitMinute !== minute) {
      lastLimitMinute = minute;
      for (const [entryKey, entry] of limits) if (entry.minute !== minute) limits.delete(entryKey);
    }
    const entry = limits.get(key);
    const count = entry?.minute === minute ? entry.count + 1 : 1;
    limits.set(key, { minute, count });
    if (count > maximum) throw new Fault('RATE_LIMITED', 'Try again in a minute', 429);
  }

  const handler = async (req, res) => {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    const route = `${req.method} ${path}`;
    try {
      if (req.method === 'GET' && web.has(path)) {
        const [file, type] = web.get(path);
        res.writeHead(200, { 'content-type': type, 'content-security-policy': "default-src 'self'; object-src 'none'; frame-ancestors 'none'; img-src 'self' data:" });
        return res.end(readFileSync(new URL(`../web/${file}`, import.meta.url)));
      }
      if (route === 'GET /health') return json(res, 200, { status: 'ok' });
      if (req.headers.origin) {
        const origin = new URL(req.headers.origin);
        if (publicOrigin ? origin.origin !== publicOrigin : origin.host !== req.headers.host) {
          throw new Fault('ORIGIN_REJECTED', 'Origin is not allowed', 403);
        }
      }
      const ip = req.socket?.remoteAddress ?? 'unknown';
      if (route === 'POST /api/eval/token') {
        if (!evalEnabled) throw new Fault('NOT_FOUND', 'Evaluation token issuance is disabled', 404);
        limit(`eval:${ip}`, 150);
        return json(res, 200, { token: await auth.evalToken(await readJson(req)) });
      }
      if (route === 'POST /api/signup' || route === 'POST /api/login') {
        limit(`auth:${ip}`, 18);
        const payload = await readJson(req);
        const token = await (path.endsWith('signup') ? auth.signup(payload) : auth.login(payload));
        return json(res, 200, { profile: (await auth.user(token)).profile }, { 'set-cookie': cookie(token, secure) });
      }
      const token = tokenOf(req, path === '/mcp');
      if (route === 'POST /api/logout') {
        await auth.logout(token);
        return json(res, 200, { ok: true }, { 'set-cookie': cookie(null, secure) });
      }
      if (path === '/mcp') res.setHeader('www-authenticate', 'Bearer realm="twiggy"');
      const user = await auth.user(token);
      if (path === '/mcp') {
        limit(`mcp:${user.id}`, 250);
        return await serveMcp(req, res, commerce, user, req.method === 'POST' ? await readJson(req) : undefined);
      }
      if (route === 'GET /api/profile') return json(res, 200, { profile: user.profile });
      if (route === 'PUT /api/profile') return json(res, 200, { profile: await auth.update(user, await readJson(req)) });
      if (commerceRoutes.has(route)) {
        const input = req.method === 'GET' ? queryArgs(url) : await readJson(req);
        return json(res, 200, await executeTool(commerce, user, commerceRoutes.get(route), input));
      }
      const menu = /^\/api\/restaurants\/([^/]+)\/menu$/.exec(path);
      if (req.method === 'GET' && menu) {
        return json(res, 200, await executeTool(commerce, user, 'get_menu', { ...queryArgs(url), restaurant_id: menu[1] }));
      }
      const order = /^\/api\/orders\/([^/]+)(?:\/(cancel|events))?$/.exec(path);
      if (order) {
        const [, order_id, action] = order;
        if (req.method === 'POST' && action === 'cancel') return json(res, 200, await executeTool(commerce, user, 'cancel_order', { order_id }));
        if (req.method === 'GET' && !action) return json(res, 200, await executeTool(commerce, user, 'track_order', { order_id }));
        if (req.method === 'GET' && action === 'events') {
          const initial = await executeTool(commerce, user, 'track_order', { order_id });
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
          let last = '';
          let interval;
          const push = value => {
            if (value.status !== last) res.write(`data: ${JSON.stringify(value)}\n\n`);
            last = value.status;
            if (['CANCELLED', 'DELIVERED'].includes(last)) {
              clearInterval(interval);
              res.end();
            }
          };
          push(initial);
          if (!res.writableEnded) {
            await new Promise(resolve => {
              const finish = () => { clearTimeout(interval); resolve(); };
              const poll = async () => {
                try {
                  const currentUser = await auth.user(token);
                  const latest = await executeTool(commerce, currentUser, 'track_order', { order_id });
                  if (!res.destroyed && !res.writableEnded) push(latest);
                  if (!res.destroyed && !res.writableEnded) interval = setTimeout(poll, 1000);
                } catch { if (!res.writableEnded) res.end(); }
              };
              res.once('close', finish);
              res.once('finish', finish);
              interval = setTimeout(poll, 1000);
            });
          }
          return;
        }
      }
      if (route === 'POST /api/chat') {
        limit(`chat:${user.id}`, 20);
        limit('chat:global', 180);
        const { message } = await readJson(req);
        if (typeof message !== 'string' || !message.trim() || message.length > 1000) throw new Fault('INVALID_MESSAGE', 'Enter a message of 1 to 1,000 characters');
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
        res.flushHeaders();
        const emit = (event, data) => {
          if (!res.destroyed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        try { await agent.turn({ user, token, message, emit }); }
        catch (error) {
          console.error('Chat turn failed:', error.message);
          emit('error', { code: error.status === 429 ? 'MODEL_RATE_LIMITED' : 'CHAT_FAILED',
            message: 'Genie could not finish this turn. Try again.' });
        }
        return res.end();
      }
      throw new Fault('NOT_FOUND', 'Route not found', 404);
    } catch (error) {
      if (res.headersSent || res.destroyed) return res.end();
      if (!(error instanceof Fault)) console.error('Request failed:', error);
      return json(res, error.status ?? 500, {
        code: error.code ?? 'INTERNAL', message: error instanceof Fault ? error.message : 'Request failed',
      });
    }
  };
  return { handler, store, commerce };
}

export async function createApp(options = {}) {
  const app = await createHandler({ ...options, invokeTool: ({ token, name, args }) =>
    callMcp(`http://127.0.0.1:${server.address().port}`, token, name, args) });
  const server = createServer(app.handler);
  server.once('close', () => { void app.store.close(); });
  return { server, ...app };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { server } = await createApp();
  const port = Number(process.env.PORT ?? 3000);
  server.listen(port, '0.0.0.0', () => console.log(`Twiggy Genie listening on port ${port}`));
}
