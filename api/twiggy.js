import { createHandler } from '../src/server.mjs';

let application;

export default async function handler(req, res) {
  if (!process.env.DATABASE_URL) {
    res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({ code: 'DATABASE_NOT_CONFIGURED', message: 'Set DATABASE_URL in Vercel.' }));
  }
  if (!application) {
    application = createHandler({ databaseUrl: process.env.DATABASE_URL, secure: true })
      .catch(error => { application = undefined; throw error; });
  }
  let app;
  try {
    app = await application;
  } catch (error) {
    console.error('Twiggy database initialization failed:', error.code ?? error.name);
    res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({ code: 'DATABASE_UNAVAILABLE', message: 'Check the PostgreSQL connection.' }));
  }
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/api/twiggy') {
    const route = url.searchParams.get('__twiggyRoute');
    if (route === '/mcp' || route === '/health' || route?.startsWith('/api/')) url.pathname = route;
  }
  url.searchParams.delete('__twiggyRoute');
  req.url = url.pathname + url.search;
  return app.handler(req, res);
}
