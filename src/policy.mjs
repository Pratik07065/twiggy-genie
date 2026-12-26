export class Fault extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export const cities = {
  Bengaluru: [12.9716, 77.5946], Mumbai: [19.076, 72.8777], Delhi: [28.6139, 77.209],
  Hyderabad: [17.385, 78.4867], Chennai: [13.0827, 80.2707], Pune: [18.5204, 73.8567],
};
export const diets = ['veg', 'jain', 'eggetarian', 'nonveg'];
export const normalize = value => value.trim().toLowerCase().replace(/[\s-]+/g, '_');
const aliases = { peanuts: 'peanut', milk: 'dairy', eggs: 'egg', soya: 'soy', wheat: 'gluten', tree_nuts: 'tree_nut' };
export const allergensOf = values => [...new Set(values.map(value => aliases[normalize(value)] ?? normalize(value)))];

export function profileOf(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Fault('INVALID_PROFILE', 'Expected a profile object');
  const { diet = 'nonveg', allergens = [], city, budget = 500, address = '', lat, lng } = input;
  if (!diets.includes(diet) || typeof city !== 'string' || !Object.hasOwn(cities, city) ||
    !Array.isArray(allergens) || allergens.length > 30 || allergens.some(item => typeof item !== 'string' || !item.trim() || item.length > 50) ||
    !Number.isSafeInteger(budget) || budget < 1 || typeof address !== 'string' || address.length > 500 ||
    ((lat !== undefined || lng !== undefined) && (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180))) {
    throw new Fault('INVALID_PROFILE', 'Supply a supported city, diet, allergens and positive budget');
  }
  return { diet, allergens: allergensOf(allergens), city, budget, address, lat, lng };
}

export function dietAllows(diet, dish) {
  if (diet === 'jain') return dish.veg_type === 'veg' && dish.jain_friendly;
  if (diet === 'veg') return dish.veg_type === 'veg';
  if (diet === 'eggetarian') return ['egg', 'veg'].includes(dish.veg_type);
  return ['veg', 'egg', 'nonveg'].includes(dish.veg_type);
}

export function eligibility(profile, dish, constraints = {}) {
  if (!dietAllows(profile.diet, dish) || (constraints.diet && !dietAllows(constraints.diet, dish))) return 'DIET_CONFLICT';
  const allergens = allergensOf([...profile.allergens, ...(constraints.allergens ?? [])]);
  if (allergensOf(dish.allergens).some(item => allergens.includes(item))) return 'ALLERGEN_CONFLICT';
  return null;
}

export function isOpen(restaurant, now) {
  if (!restaurant.is_open) return false;
  const india = new Date(now + 330 * 60_000);
  const minute = india.getUTCHours() * 60 + india.getUTCMinutes();
  const [start, end] = restaurant.open_hours.split('-').map(time => {
    const [hour, minutes] = time.split(':').map(Number);
    return hour * 60 + minutes;
  });
  return start <= end ? minute >= start && minute < end : minute >= start || minute < end;
}

export function travelMinutes(restaurant, profile) {
  const [lat, lng] = profile.lat === undefined ? cities[profile.city] : [profile.lat, profile.lng];
  const radians = degrees => degrees * Math.PI / 180;
  const haversine = Math.sin(radians(restaurant.lat - lat) / 2) ** 2 +
    Math.cos(radians(lat)) * Math.cos(radians(restaurant.lat)) * Math.sin(radians(restaurant.lng - lng) / 2) ** 2;
  const distance = 6371 * 2 * Math.asin(Math.sqrt(Math.min(1, haversine)));
  return Math.ceil(distance * 60 / 22);
}
