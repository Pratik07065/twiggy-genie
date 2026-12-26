import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { Fault, profileOf } from './policy.mjs';

const derive = promisify(scrypt);
export const secret = () => randomBytes(32).toString('base64url');
export const digest = value => createHash('sha256').update(value).digest('hex');

export function createAuth(store, now) {
  async function session(id, hours) {
    const token = secret();
    await store.run('INSERT INTO sessions VALUES (?, ?, ?)', digest(token), id, now() + hours * 3600_000);
    return token;
  }

  async function createUser(profile, email = null, password = null) {
    const id = randomUUID();
    await store.run('INSERT INTO users (id, email, password, profile) VALUES (?, ?, ?, ?)', id, email, password, JSON.stringify(profile));
    return id;
  }

  function credentials(body) {
    const { email, password } = body;
    if (typeof email !== 'string' || !/^\S+@\S+\.\S+$/.test(email) || email.length > 254 ||
      typeof password !== 'string' || password.length < 10 || password.length > 128) {
      throw new Fault('INVALID_CREDENTIALS', 'Enter an email and a password of 10 to 128 characters');
    }
    return { email: email.toLowerCase(), password };
  }

  return {
    async evalToken(profile) {
      return store.transaction(async () => session(await createUser(profileOf(profile)), 6));
    },
    async signup(body) {
      const { email, password } = credentials(body);
      const profile = profileOf(body.profile);
      const salt = secret();
      const hash = (await derive(password, salt, 64)).toString('hex');
      return store.transaction(async () => {
        if (await store.get('SELECT 1 FROM users WHERE email = ?', email)) throw new Fault('ACCOUNT_EXISTS', 'Email already registered', 409);
        return session(await createUser(profile, email, `${salt}:${hash}`), 168);
      });
    },
    async login(body) {
      const { email, password } = credentials(body);
      const account = await store.get('SELECT id, password FROM users WHERE email = ?', email);
      const [salt, expected] = account?.password?.split(':') ?? ['twiggy-invalid-account', '00'.repeat(64)];
      const actual = await derive(password, salt, 64);
      if (!timingSafeEqual(actual, Buffer.from(expected, 'hex')) || !account) {
        throw new Fault('INVALID_LOGIN', 'Invalid email or password', 401);
      }
      return session(account.id, 168);
    },
    async logout(token) {
      if (token) await store.run('DELETE FROM sessions WHERE hash = ?', digest(token));
    },
    async user(token) {
      const row = typeof token === 'string' && /^[\w-]{43}$/.test(token) && await store.get(
        'SELECT u.id, u.profile, u.revision FROM users u JOIN sessions s ON u.id = s.user_id WHERE s.hash = ? AND s.expires > ?',
        digest(token), now());
      if (!row) throw new Fault('UNAUTHORIZED', 'A valid Twiggy token is required', 401);
      return { ...row, profile: JSON.parse(row.profile) };
    },
    async update(user, body) {
      const profile = profileOf(body);
      await store.transaction(() => store.run('UPDATE users SET profile = ?, revision = revision + 1 WHERE id = ?', JSON.stringify(profile), user.id));
      return profile;
    },
  };
}
