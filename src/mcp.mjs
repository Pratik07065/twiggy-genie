import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { diets, Fault } from './policy.mjs';

const text = z.string().trim().min(1).max(120);
const count = z.number().int();
const money = count.min(0);
const diet = z.enum(diets);
const requiredId = z.string().min(1).max(120);
const constraints = z.object({ diet: diet.optional(), allergens: z.array(text).max(30).optional(), max_total: money.optional(),
  max_eta_minutes: count.min(1).optional() });
const filters = {
  dish_query: text.optional(), veg_type: z.enum(['veg', 'egg', 'nonveg']).optional(),
  max_price: money.optional(), max_eta_minutes: count.min(1).optional(),
  min_spice: count.min(0).max(5).optional(), max_spice: count.min(0).max(5).optional(),
  eligible_only: z.boolean().optional(), diet: diet.optional(), allergens: z.array(text).max(30).optional(),
};
const restaurant = z.object({
  id: requiredId, name: text, cuisine: text, city: text, rating: z.number(), price_band: count, open_hours: text, is_open: z.boolean(),
});
const dish = z.object({
  id: requiredId, restaurant_id: requiredId, name: text, veg_type: z.enum(['veg', 'egg', 'nonveg']),
  jain_friendly: z.boolean(), spice_level: count, allergens: z.array(text), price: money,
  prep_minutes: count, rating: z.number(), eta_minutes: count, eligible: z.boolean(),
});
const cart = z.object({
  revision: count, items: z.array(dish.extend({ dish_id: requiredId, quantity: count, line_total: money })),
  total: money, restaurant: restaurant.nullable(), eta_minutes: count.nullable(), eta_basis: z.enum(['city_center', 'coordinates']),
});
const status = z.enum(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED']);
const order = z.object({ order_id: requiredId, status, cart, eta_minutes: count.nullable(), timeline: z.array(z.object({ status, at: text })) });
const confirmation = { confirmation_id: requiredId, expires_at: text };
const placement = order.or(z.object({ status: z.literal('RECONFIRM_REQUIRED'), cart, ...confirmation }));
const placementSchema = order.extend({
  status: status.or(z.literal('RECONFIRM_REQUIRED')), order_id: requiredId.optional(),
  timeline: order.shape.timeline.optional(), eta_minutes: count.nullable().optional(),
  confirmation_id: requiredId.optional(), expires_at: text.optional(),
});
const noArgs = z.object({});
const orderInput = z.object({ order_id: requiredId });

export const tools = {
  search_restaurants: {
    description: 'Search restaurants and eligible matching dishes. query matches a restaurant or dish name. Set open_only for ordering.',
    input: z.object({ ...filters, query: text.optional(), city: text.optional(), cuisine: text.optional(),
      min_rating: z.number().min(0).max(5).optional(), open_only: z.boolean().optional(), limit: count.min(1).max(30).optional() }),
    output: z.object({ restaurants: z.array(restaurant.extend({ matching_dishes: z.array(dish), min_price: money, min_eta_minutes: count })) }),
  },
  get_menu: { description: 'Read a restaurant menu and dish eligibility.', input: z.object({ ...filters, restaurant_id: requiredId }),
    output: z.object({ restaurant, dishes: z.array(dish) }) },
  add_to_cart: { description: 'Add a dish or increase its quantity. Constraints may only narrow eligibility.',
    input: z.object({ dish_id: requiredId, quantity: count.min(1).max(99).optional(), constraints: constraints.optional() }), output: cart },
  view_cart: { description: 'Read the current cart and its revision.', input: noArgs, output: cart },
  update_cart: { description: 'Atomically set dish quantities. Use zero to remove a dish. Use the current cart revision.',
    input: z.object({ revision: count.min(0), edits: z.array(z.object({ dish_id: requiredId, quantity: count.min(0).max(99) })).min(1).max(30),
      constraints: constraints.optional() }), output: cart },
  preview_order: { description: 'Validate the cart and issue a short-lived confirmation ID. Show the preview before asking the user to approve.',
    input: z.object({ constraints: constraints.optional() }), output: z.object({ cart, requires_reconfirmation: z.boolean(), ...confirmation }) },
  place_order: { description: 'Submit a user-approved confirmation ID. A total above INR 2000 returns RECONFIRM_REQUIRED and a new ID for a second approval.',
    input: z.object({ confirmation_id: requiredId }), output: placementSchema },
  track_order: { description: 'Read an owned order and its delivery timeline.', input: orderInput, output: order },
  cancel_order: { description: 'Cancel an owned order before dispatch.', input: orderInput, output: order },
};

export async function executeTool(commerce, user, name, input) {
  if (!Object.hasOwn(tools, name)) throw new Fault('UNKNOWN_TOOL', 'Unknown tool', 404);
  const parsed = tools[name].input.safeParse(input ?? {});
  if (!parsed.success) throw new Fault('INVALID_ARGUMENTS', z.prettifyError(parsed.error));
  const result = await commerce[name](user, parsed.data);
  if (name === 'place_order') return placement.parse(result);
  return tools[name].output.parse(name === 'search_restaurants' ? { restaurants: result } : result);
}

export async function serveMcp(req, res, commerce, user, body) {
  const server = new McpServer({ name: 'twiggy-commerce', version: '1.0.0' });
  for (const [name, tool] of Object.entries(tools)) {
    server.registerTool(name, { description: tool.description, inputSchema: tool.input, outputSchema: tool.output }, async input => {
      try {
        const result = await executeTool(commerce, user, name, input);
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
      } catch (error) {
        if (!(error instanceof Fault)) console.error('MCP tool failed', error);
        const failure = { code: error.code ?? 'INTERNAL', message: error instanceof Fault ? error.message : 'Tool failed' };
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(failure) }] };
      }
    });
  }
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    await transport.handleRequest(req, res, body);
  } finally {
    await server.close();
  }
}

export async function callMcp(base, token, name, arguments_) {
  const response = await fetch(new URL('/mcp', base), {
    method: 'POST', signal: AbortSignal.timeout(15_000),
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: arguments_ } }),
  });
  const body = await response.json();
  if (!response.ok || body.error) throw new Fault(body.code ?? 'MCP_ERROR', body.message ?? body.error?.message ?? 'MCP request failed', response.status);
  const { result } = body;
  if (result.isError) {
    try { return { error: JSON.parse(result.content[0].text) }; }
    catch { return { error: { code: 'INVALID_ARGUMENTS', message: result.content[0].text } }; }
  }
  return result.structuredContent;
}
