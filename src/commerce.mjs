import { randomUUID } from 'node:crypto';
import { digest, secret } from './auth.mjs';
import { Fault, eligibility, isOpen, travelMinutes } from './policy.mjs';

const parse = row => JSON.parse(row.data);
const phases = [
  ['ACCEPTED', 15_000], ['PREPARING', 40_000],
  ['OUT_FOR_DELIVERY', 90_000], ['DELIVERED', 150_000],
];
const terminal = ['DELIVERED', 'CANCELLED'];

function matchesName(name, query) {
  if (!query) return true;
  const words = name.toLowerCase().split(/[^a-z0-9]+/);
  return query.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
    .every(term => words.includes(term) || (term.length > 3 && words.includes(term.replace(/s$/, ''))));
}

export async function createCommerce(store, now = Date.now, speed = 1) {
  const restaurants = (await store.all('SELECT data FROM restaurants')).map(parse);
  const dishes = (await store.all('SELECT data FROM dishes')).map(parse);
  const restaurantById = new Map(restaurants.map(value => [value.id, value]));
  const dishById = new Map(dishes.map(value => [value.id, value]));
  const menus = Map.groupBy(dishes, dish => dish.restaurant_id);
  const normalizeName = text => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const catalogNames = [...new Set([
    ...restaurants.map(restaurant => normalizeName(restaurant.name)),
    ...dishes.map(dish => normalizeName(dish.name.split('(')[0])),
  ])].filter(name => name.length >= 3);
  const matchesCatalog = message => {
    const normalized = ` ${normalizeName(message)} `;
    return catalogNames.some(name => normalized.includes(` ${name} `));
  };
  function publicRestaurant(restaurant) {
    const { id, name, cuisine, city, rating, price_band, open_hours } = restaurant;
    return { id, name, cuisine, city, rating, price_band, open_hours, is_open: isOpen(restaurant, now()) };
  }
  function getRestaurant(id) {
    const restaurant = restaurantById.get(id);
    if (!restaurant) throw new Fault('RESTAURANT_NOT_FOUND', 'Restaurant not found', 404);
    return restaurant;
  }
  function dishView(dish, user, constraints) {
    const eta_minutes = dish.prep_minutes + travelMinutes(getRestaurant(dish.restaurant_id), user.profile);
    return { ...dish, eta_minutes, eligible: !eligibility(user.profile, dish, constraints) };
  }
  function matchingDishes(restaurant, user, filters) {
    return menus.get(restaurant.id).map(dish => dishView(dish, user, filters))
      .filter(dish => (filters.eligible_only === false || dish.eligible) &&
        matchesName(dish.name, filters.dish_query) &&
        (!filters.veg_type || dish.veg_type === filters.veg_type) &&
        dish.price <= (filters.max_price ?? Infinity) &&
        dish.eta_minutes <= (filters.max_eta_minutes ?? Infinity) &&
        dish.spice_level >= (filters.min_spice ?? -Infinity) &&
        dish.spice_level <= (filters.max_spice ?? Infinity));
  }
  function search(user, filters = {}) {
    const results = restaurants.filter(restaurant =>
      restaurant.city === (filters.city ?? user.profile.city) &&
      (!filters.open_only || isOpen(restaurant, now())) &&
      (!filters.cuisine || restaurant.cuisine.toLowerCase().includes(filters.cuisine.toLowerCase())) &&
      restaurant.rating >= (filters.min_rating ?? 0))
      .flatMap(restaurant => {
        const restaurantMatch = matchesName(restaurant.name, filters.query);
        const matching = matchingDishes(restaurant, user, {
          ...filters, dish_query: filters.dish_query ?? (restaurantMatch ? undefined : filters.query),
        });
        if (!matching.length) return [];
        matching.sort((a, b) => b.rating - a.rating || a.price - b.price);
        return [{ ...publicRestaurant(restaurant), matching_dishes: matching.slice(0, 4),
          min_price: Math.min(...matching.map(dish => dish.price)),
          min_eta_minutes: Math.min(...matching.map(dish => dish.eta_minutes)) }];
      });
    return results.sort((a, b) => Number(b.is_open) - Number(a.is_open) || b.rating - a.rating)
      .slice(0, filters.limit ?? 12);
  }
  function menu(user, { restaurant_id, ...filters }) {
    const restaurant = getRestaurant(restaurant_id);
    return { restaurant: publicRestaurant(restaurant),
      dishes: matchingDishes(restaurant, user, { eligible_only: false, ...filters }) };
  }
  async function cart(user) {
    const row = await store.get('SELECT revision, items FROM carts WHERE user_id = ?', user.id);
    const items = (row ? JSON.parse(row.items) : []).map(({ dish_id, quantity }) => {
      const dish = dishView(dishById.get(dish_id), user);
      return { ...dish, dish_id, quantity, line_total: dish.price * quantity };
    });
    const restaurant = items.length ? getRestaurant(items[0].restaurant_id) : null;
    return { revision: row?.revision ?? 0, items, total: items.reduce((sum, item) => sum + item.line_total, 0),
      restaurant: restaurant ? publicRestaurant(restaurant) : null,
      eta_minutes: restaurant ? travelMinutes(restaurant, user.profile) + Math.max(...items.map(item => item.prep_minutes)) : null,
      eta_basis: user.profile.lat === undefined ? 'city_center' : 'coordinates' };
  }
  function validateCart(user, items, constraints = {}) {
    const restaurantsInCart = new Set();
    let total = 0;
    for (const { dish_id, quantity } of items) {
      if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 99) throw new Fault('INVALID_QUANTITY', 'Quantity must be between 1 and 99');
      const dish = dishById.get(dish_id);
      if (!dish) throw new Fault('DISH_NOT_FOUND', 'Dish not found', 404);
      const conflict = eligibility(user.profile, dish, constraints);
      if (conflict) throw new Fault(conflict, `${dish.name} conflicts with your dietary restrictions`);
      const restaurant = getRestaurant(dish.restaurant_id);
      if (restaurant.city !== user.profile.city) throw new Fault('WRONG_CITY', 'Restaurant is outside your delivery city');
      if (!isOpen(restaurant, now())) throw new Fault('RESTAURANT_CLOSED', 'Restaurant is closed');
      if (dish.prep_minutes + travelMinutes(restaurant, user.profile) > (constraints.max_eta_minutes ?? Infinity)) {
        throw new Fault('ETA_EXCEEDED', 'This dish exceeds your requested delivery time');
      }
      restaurantsInCart.add(restaurant.id);
      total += dish.price * quantity;
    }
    if (restaurantsInCart.size > 1) throw new Fault('MIXED_RESTAURANTS', 'A cart can contain dishes from one restaurant');
    if (constraints.max_total !== undefined && total > constraints.max_total) throw new Fault('OVER_BUDGET', 'Cart exceeds your requested limit');
    return total;
  }
  async function writeCart(user, revision, items) {
    await store.run('INSERT INTO carts VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET revision = excluded.revision, items = excluded.items',
      user.id, revision, JSON.stringify(items));
  }
  function changeCart(user, { revision, edits, constraints }, increment = false) {
    return store.transaction(async () => {
      await profileIsCurrent(user);
      const current = await cart(user);
      if (revision !== undefined && revision !== current.revision) throw new Fault('STALE_CART', 'Cart changed. Refresh and retry.', 409);
      const contents = new Map(current.items.map(item => [item.dish_id, item.quantity]));
      for (const { dish_id, quantity } of edits) {
        if (quantity === 0) contents.delete(dish_id);
        else contents.set(dish_id, quantity + (increment ? contents.get(dish_id) ?? 0 : 0));
      }
      const items = Array.from(contents, ([dish_id, quantity]) => ({ dish_id, quantity }));
      validateCart(user, items, constraints);
      await writeCart(user, current.revision + 1, items);
      return cart(user);
    });
  }
  async function confirmation(user, snapshot, stage) {
    const id = secret();
    const expires = now() + 5 * 60_000;
    await store.run('INSERT INTO confirmations (hash, user_id, cart_revision, profile_revision, total, expires, stage) VALUES (?, ?, ?, ?, ?, ?, ?)',
      digest(id), user.id, snapshot.revision, user.revision, snapshot.total, expires, stage);
    return { confirmation_id: id, expires_at: new Date(expires).toISOString() };
  }
  async function profileIsCurrent(user) {
    if ((await store.get('SELECT revision FROM users WHERE id = ?', user.id)).revision !== user.revision) {
      throw new Fault('PROFILE_CHANGED', 'Dietary profile changed. Try again.', 409);
    }
  }
  function preview(user, { constraints } = {}) {
    return store.transaction(async () => {
      await profileIsCurrent(user);
      const snapshot = await cart(user);
      if (!snapshot.items.length) throw new Fault('EMPTY_CART', 'Cart is empty');
      validateCart(user, snapshot.items, constraints);
      return { cart: snapshot, requires_reconfirmation: snapshot.total > 2000, ...await confirmation(user, snapshot, 1) };
    });
  }
  function place(user, { confirmation_id }) {
    return store.transaction(async () => {
      await profileIsCurrent(user);
      const hash = digest(confirmation_id);
      const challenge = await store.get('SELECT * FROM confirmations WHERE hash = ? AND user_id = ?', hash, user.id);
      if (!challenge) throw new Fault('INVALID_CONFIRMATION', 'Preview your cart before ordering');
      if (challenge.order_id && challenge.expires > now()) return order(user, challenge.order_id, false);
      if (challenge.expires <= now() || challenge.used) throw new Fault('CONFIRMATION_EXPIRED', 'Request a fresh cart preview');
      const snapshot = await cart(user);
      if (challenge.cart_revision !== snapshot.revision || challenge.profile_revision !== user.revision ||
        challenge.total !== snapshot.total || !snapshot.items.length) throw new Fault('STALE_CONFIRMATION', 'Cart or profile changed. Request a fresh preview.');
      validateCart(user, snapshot.items);
      if (snapshot.total > 2000 && challenge.stage === 1) {
        await store.run('UPDATE confirmations SET used = 1 WHERE hash = ?', hash);
        return { status: 'RECONFIRM_REQUIRED', cart: snapshot, ...await confirmation(user, snapshot, 2) };
      }
      const id = randomUUID();
      const created = now();
      await store.run('INSERT INTO orders VALUES (?, ?, ?, ?, ?, ?)', id, user.id, created, 'PLACED',
        JSON.stringify(snapshot), JSON.stringify([{ status: 'PLACED', at: new Date(created).toISOString() }]));
      await store.run('UPDATE confirmations SET used = 1, order_id = ? WHERE hash = ?', id, hash);
      await writeCart(user, snapshot.revision + 1, []);
      return order(user, id, false);
    });
  }
  async function advance(row) {
    if (terminal.includes(row.status)) return row;
    const timeline = JSON.parse(row.timeline);
    for (const [status, delay] of phases.slice(timeline.length - 1)) {
      const time = Number(row.created) + delay / speed;
      if (time > now()) break;
      timeline.push({ status, at: new Date(time).toISOString() });
    }
    const status = timeline.at(-1).status;
    if (status !== row.status) {
      row.timeline = JSON.stringify(timeline);
      await store.run('UPDATE orders SET status = ?, timeline = ? WHERE id = ?', status, row.timeline, row.id);
      row.status = status;
    }
    return row;
  }
  async function order(user, id, advanceStatus = true) {
    const row = await store.get('SELECT * FROM orders WHERE id = ? AND user_id = ?', id, user.id);
    if (!row) throw new Fault('ORDER_NOT_FOUND', 'Order not found', 404);
    if (advanceStatus) await advance(row);
    const snapshot = JSON.parse(row.snapshot);
    return { order_id: row.id, status: row.status, cart: snapshot, eta_minutes: snapshot.eta_minutes, timeline: JSON.parse(row.timeline) };
  }
  function cancel(user, { order_id }) {
    return store.transaction(async () => {
      const current = await order(user, order_id);
      if (current.status === 'CANCELLED') return current;
      if (['OUT_FOR_DELIVERY', 'DELIVERED'].includes(current.status)) throw new Fault('CANNOT_CANCEL', 'Order already dispatched');
      current.timeline.push({ status: 'CANCELLED', at: new Date(now()).toISOString() });
      await store.run('UPDATE orders SET status = ?, timeline = ? WHERE id = ?', 'CANCELLED', JSON.stringify(current.timeline), order_id);
      return { ...current, status: 'CANCELLED' };
    });
  }
  return {
    search_restaurants: search, get_menu: menu, view_cart: cart, update_cart: changeCart,
    add_to_cart: (user, { dish_id, quantity = 1, constraints }) => changeCart(user, { edits: [{ dish_id, quantity }], constraints }, true),
    preview_order: preview, place_order: place, track_order: (user, args) => store.transaction(() => order(user, args.order_id)),
    cancel_order: cancel,
    matchesCatalog,
  };
}
