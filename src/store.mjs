import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

const readDataset = (name) => JSON.parse(readFileSync(new URL(`../twiggy_genie_v1/${name}.json`, import.meta.url)));

export function openStore(filename) {
  if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS restaurants (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS dishes (id TEXT PRIMARY KEY, restaurant_id TEXT NOT NULL REFERENCES restaurants(id), data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE, password TEXT, profile TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS carts (user_id TEXT PRIMARY KEY REFERENCES users(id), revision INTEGER NOT NULL, items TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS confirmations (hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), cart_revision INTEGER NOT NULL, profile_revision INTEGER NOT NULL, total INTEGER NOT NULL, expires INTEGER NOT NULL, stage INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0, order_id TEXT);
    CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), created INTEGER NOT NULL, status TEXT NOT NULL, snapshot TEXT NOT NULL, timeline TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS orders_user ON orders(user_id, created);
    CREATE TABLE IF NOT EXISTS chats (user_id TEXT PRIMARY KEY REFERENCES users(id), data TEXT NOT NULL);
  `);
  const run = (sql, ...values) => db.prepare(sql).run(...values);
  const get = (sql, ...values) => db.prepare(sql).get(...values);
  const all = (sql, ...values) => db.prepare(sql).all(...values);
  const transaction = (work) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  if (get('SELECT COUNT(*) AS count FROM dishes').count !== 3000) {
    const restaurants = readDataset('restaurants');
    const dishes = readDataset('dishes');
    if (restaurants.length !== 120 || dishes.length !== 3000 ||
      new Set(restaurants.map(row => row.id)).size !== 120 || new Set(dishes.map(row => row.id)).size !== 3000) {
      throw new Error('Unexpected dataset counts or duplicate IDs');
    }
    transaction(() => {
      for (const row of restaurants) run('INSERT OR IGNORE INTO restaurants VALUES (?, ?)', row.id, JSON.stringify(row));
      for (const row of dishes) run('INSERT OR IGNORE INTO dishes VALUES (?, ?, ?)', row.id, row.restaurant_id, JSON.stringify(row));
    });
  }
  return { db, get, run, all, transaction };
}
