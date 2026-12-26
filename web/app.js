const get = id => document.getElementById(id);
const cities = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'];
const diets = [['veg', 'Vegetarian'], ['nonveg', 'Non-vegetarian'], ['jain', 'Jain'], ['eggetarian', 'Eggetarian']];
const labels = {
  search_restaurants: 'Search restaurants', get_menu: 'Check menu', view_cart: 'Read cart',
  add_to_cart: 'Add to cart', update_cart: 'Edit cart', preview_order: 'Preview order',
  place_order: 'Confirm order', track_order: 'Track order', cancel_order: 'Cancel order',
};
const rupees = amount => `₹${new Intl.NumberFormat('en-IN').format(amount)}`;
let signup = false;
let tracking;
let saving = false;
let currentProfile;
let pendingPreview;

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function fields(target, profile = {}) {
  target.replaceChildren();
  const definitions = [
    ['city', 'City', cities], ['diet', 'Diet', diets], ['address', 'Delivery address', 'text', 'wide'],
    ['allergens', 'Allergens, comma-separated', 'text', 'wide'], ['budget', 'Default budget (₹)', 'number'],
    ['lat', 'Latitude (optional)', 'number'], ['lng', 'Longitude (optional)', 'number'],
  ];
  for (const [name, title, type, className] of definitions) {
    const label = node('label', title, className);
    const control = node(Array.isArray(type) ? 'select' : 'input');
    control.name = name;
    if (Array.isArray(type)) {
      for (const value of type) {
        const [key, description] = Array.isArray(value) ? value : [value, value];
        const option = node('option', description);
        option.value = key;
        control.append(option);
      }
    } else {
      control.type = type;
      if (name === 'budget') control.min = 1;
      if (['lat', 'lng'].includes(name)) control.step = 'any';
    }
    const value = profile[name];
    if (!Array.isArray(type) || value !== undefined) control.value = Array.isArray(value) ? value.join(', ') : value ?? (name === 'budget' ? 500 : '');
    label.append(control);
    target.append(label);
  }
}

function profileData(form) {
  const { city, diet, address, allergens, budget, lat, lng } = Object.fromEntries(new FormData(form));
  return { city, diet, address, allergens: allergens.split(',').map(value => value.trim()).filter(Boolean), budget: Number(budget),
    lat: lat === '' ? undefined : Number(lat), lng: lng === '' ? undefined : Number(lng) };
}

async function api(path, method = 'GET', value) {
  const response = await fetch(path, { method, headers: value ? { 'content-type': 'application/json' } : undefined,
    body: value ? JSON.stringify(value) : undefined });
  const data = await response.json();
  if (!response.ok) throw new Error(data.message ?? 'Request failed');
  return data;
}

function renderCart(cart) {
  get('cart-count').textContent = cart.items.length ? `${cart.items.reduce((sum, item) => sum + item.quantity, 0)} items` : '';
  if (!cart.items.length) {
    get('cart').replaceChildren(node('p', 'Your cart is empty.', 'muted'));
    return;
  }
  const lines = cart.items.map(item => {
    const line = node('div', '', 'cart-line');
    line.append(node('span', `${item.quantity} × ${item.name}`), node('strong', rupees(item.line_total)));
    return line;
  });
  get('cart').replaceChildren(node('strong', cart.restaurant.name), ...lines,
    node('p', `Total ${rupees(cart.total)}`, 'cart-total'),
    node('p', `Estimated ${cart.eta_minutes} min${cart.eta_basis === 'city_center' ? ' from city center' : ''}`, 'muted'));
}

async function openWorkspace(profile) {
  currentProfile = profile;
  get('city-label').textContent = profile.city;
  get('account').hidden = true;
  get('workspace').hidden = false;
  get('navigation').hidden = false;
  renderCart(await api('/api/cart'));
}

function scrollChat() {
  const conversation = get('conversation');
  conversation.scrollTop = conversation.scrollHeight;
}

function showOrder(order) {
  get('order-panel').hidden = false;
  const status = order.status.toLowerCase().replaceAll('_', ' ');
  const timeline = order.timeline.map(event => node('p', `${new Date(event.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · ${event.status.toLowerCase().replaceAll('_', ' ')}`, 'muted'));
  get('order').replaceChildren(node('strong', `Order ${status}`), ...timeline);
  return ['delivered', 'cancelled'].includes(status);
}

function track(order) {
  tracking?.close();
  if (showOrder(order)) return;
  tracking = new EventSource(`/api/orders/${encodeURIComponent(order.order_id)}/events`);
  tracking.onmessage = event => { if (showOrder(JSON.parse(event.data))) tracking.close(); };
}

function showPreview({ cart, requires_reconfirmation }) {
  pendingPreview?.remove();
  const card = node('div', '', 'preview');
  const title = requires_reconfirmation && saving ? 'Review your total' : 'Review your order';
  const button = node('button', 'Confirm', 'primary');
  button.type = 'button';
  button.addEventListener('click', () => send('yes'));
  card.append(node('strong', title), node('p', cart.items.map(item => `${item.quantity} × ${item.name}`).join(', ')),
    node('p', `${rupees(cart.total)} · estimated ${cart.eta_minutes} min`), button);
  pendingPreview = card;
  get('conversation').append(card);
}

async function send(message) {
  if (saving || !message.trim()) return;
  saving = true;
  get('send').disabled = true;
  get('message').value = '';
  get('welcome').hidden = true;
  pendingPreview?.querySelector('button')?.remove();
  pendingPreview = null;
  const conversation = get('conversation');
  conversation.append(node('p', message, 'bubble user'));
  let reply;
  const rows = new Map();
  try {
    const response = await fetch('/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message }) });
    if (!response.ok) throw new Error((await response.json()).message);
    let buffer = '';
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      const events = buffer.split('\n\n');
      buffer = events.pop();
      for (const event of events) {
        const [header, line] = event.split('\n');
        const data = JSON.parse(line.slice(6));
        switch (header.slice(7)) {
          case 'tool': {
            const title = labels[data.name] ?? data.name;
            if (data.phase === 'start') {
              const row = node('p', `○ ${title}`, 'trace');
              conversation.append(row);
              rows.set(data.name, row);
            } else if (rows.has(data.name)) rows.get(data.name).textContent = `${data.error ? '!' : '✓'} ${title}`;
            break;
          }
          case 'text':
            if (!reply) { reply = node('p', '', 'bubble genie'); conversation.append(reply); }
            reply.textContent += data.text;
            break;
          case 'cart': renderCart(data); break;
          case 'preview': showPreview(data); break;
          case 'order': track(data); break;
          case 'error': throw new Error(data.message);
        }
        scrollChat();
      }
    }
  } catch (error) {
    conversation.append(node('p', error.message, 'bubble genie error'));
  } finally {
    saving = false;
    get('send').disabled = false;
    scrollChat();
  }
}

get('account-toggle').addEventListener('click', () => {
  signup = !signup;
  get('account-title').textContent = signup ? 'Create your account' : 'Welcome back';
  get('account-submit').textContent = signup ? 'Create account' : 'Sign in';
  get('account-toggle').textContent = signup ? 'Back to sign in' : 'Create an account';
  get('signup-profile').hidden = !signup;
  if (signup) fields(get('signup-profile'));
  get('account-error').textContent = '';
});

get('account-form').addEventListener('submit', async event => {
  event.preventDefault();
  get('account-submit').disabled = true;
  get('account-error').textContent = '';
  const form = event.currentTarget;
  const { email, password } = Object.fromEntries(new FormData(form));
  try {
    const data = await api(signup ? '/api/signup' : '/api/login', 'POST', { email, password, profile: signup ? profileData(form) : undefined });
    await openWorkspace(data.profile);
  } catch (error) {
    get('account-error').textContent = error.message;
  } finally {
    get('account-submit').disabled = false;
  }
});

get('profile-button').addEventListener('click', () => {
  fields(get('edit-profile'), currentProfile);
  get('profile-error').textContent = '';
  get('profile-dialog').showModal();
});
get('close-profile').addEventListener('click', () => get('profile-dialog').close());
get('profile-form').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    const { profile } = await api('/api/profile', 'PUT', profileData(event.currentTarget));
    await openWorkspace(profile);
    get('profile-dialog').close();
  } catch (error) {
    get('profile-error').textContent = error.message;
  }
});
get('logout').addEventListener('click', async () => {
  try { await api('/api/logout', 'POST', {}); location.reload(); }
  catch (error) { get('conversation').append(node('p', error.message, 'error')); }
});
get('chat-form').addEventListener('submit', event => {
  event.preventDefault();
  send(get('message').value);
});
for (const button of document.querySelectorAll('[data-prompt]')) button.addEventListener('click', () => send(button.dataset.prompt));
api('/api/profile').then(({ profile }) => openWorkspace(profile)).catch(() => {});
