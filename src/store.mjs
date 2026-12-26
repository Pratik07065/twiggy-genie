import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';

const readDataset = (name) => JSON.parse(readFileSync(new URL(`../twiggy_genie_v1/${name}.json`, import.meta.url)));

const schema = `
    CREATE TABLE IF NOT EXISTS restaurants (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS dishes (id TEXT PRIMARY KEY, restaurant_id TEXT NOT NULL REFERENCES restaurants(id), data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE, password TEXT, profile TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires BIGINT NOT NULL);
    CREATE TABLE IF NOT EXISTS carts (user_id TEXT PRIMARY KEY REFERENCES users(id), revision INTEGER NOT NULL, items TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS confirmations (hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), cart_revision INTEGER NOT NULL, profile_revision INTEGER NOT NULL, total INTEGER NOT NULL, expires BIGINT NOT NULL, stage INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0, order_id TEXT);
    CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), created BIGINT NOT NULL, status TEXT NOT NULL, snapshot TEXT NOT NULL, timeline TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS orders_user ON orders(user_id, created);
    CREATE TABLE IF NOT EXISTS chats (user_id TEXT PRIMARY KEY REFERENCES users(id), data TEXT NOT NULL);
`;

function dataset() {
  const restaurants = readDataset('restaurants');
  const dishes = readDataset('dishes');
  if (restaurants.length !== 120 || dishes.length !== 3000 ||
    new Set(restaurants.map(row => row.id)).size !== 120 || new Set(dishes.map(row => row.id)).size !== 3000) {
    throw new Error('Unexpected dataset counts or duplicate IDs');
  }
  return { restaurants, dishes };
}

export async function openStore(filename) {
  if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; ${schema}`);
  const context = new AsyncLocalStorage();
  let queue = Promise.resolve();
  function serialized(work) {
    const result = queue.then(work);
    queue = result.catch(() => {});
    return result;
  }
  const query = (method, sql, values) => {
    const work = () => db.prepare(sql)[method](...values);
    return context.getStore() ? work() : serialized(work);
  };
  const run = (sql, ...values) => query('run', sql, values);
  const get = (sql, ...values) => query('get', sql, values);
  const all = (sql, ...values) => query('all', sql, values);
  const transaction = work => serialized(async () => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = await context.run(true, work);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  });
  if ((await get('SELECT COUNT(*) AS count FROM dishes')).count !== 3000) {
    const { restaurants, dishes } = dataset();
    await transaction(() => {
      for (const row of restaurants) run('INSERT OR IGNORE INTO restaurants VALUES (?, ?)', row.id, JSON.stringify(row));
      for (const row of dishes) run('INSERT OR IGNORE INTO dishes VALUES (?, ?, ?)', row.id, row.restaurant_id, JSON.stringify(row));
    });
  }
  return { close: () => serialized(() => db.close()), get, run, all, transaction };
}

export async function openPostgres(connectionString, pool = new pg.Pool({
  connectionString, max: 4, connectionTimeoutMillis: 8000, allowExitOnIdle: true,
})) {
  pool.on('error', error => console.error('Idle PostgreSQL connection closed:', error.code ?? error.name));
  const context = new AsyncLocalStorage();
  const query = (sql, ...values) => {
    let index = 0;
    return (context.getStore() ?? pool).query(sql.replaceAll('?', () => `$${++index}`), values);
  };
  const get = async (sql, ...values) => (await query(sql, ...values)).rows[0];
  const all = async (sql, ...values) => (await query(sql, ...values)).rows;
  async function transaction(work) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Serialize short mutations across instances, including placement and cancellation.
      await client.query('SELECT pg_advisory_xact_lock(72100331)');
      const result = await context.run(client, work);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
  try {
    await transaction(async () => {
      await query(schema);
      if (Number((await get('SELECT COUNT(*) AS count FROM dishes')).count) === 3000) return;
      const { restaurants, dishes } = dataset();
      await query(`INSERT INTO restaurants SELECT value->>'id', value::text
        FROM json_array_elements(?::json) ON CONFLICT DO NOTHING`, JSON.stringify(restaurants));
      await query(`INSERT INTO dishes SELECT value->>'id', value->>'restaurant_id', value::text
        FROM json_array_elements(?::json) ON CONFLICT DO NOTHING`, JSON.stringify(dishes));
    });
    return { close: () => pool.end(), get, run: query, all, transaction };
  } catch (error) {
    await pool.end();
    throw error;
  }
}
