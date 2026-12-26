# Twiggy Genie

Twiggy Genie turns meal requests into carts, asks for approval, and tracks simulated deliveries. Genie and external MCP clients share the same commerce backend. The supplied catalog has 120 restaurants and 3,000 dishes across six cities.

- **Repository** [Pratik07065/twiggy-genie](https://github.com/Pratik07065/twiggy-genie)
- **Local app** `http://localhost:3000`
- **Local MCP** `http://localhost:3000/mcp`

## Run locally

Use Node.js 22.17 or a later 22.x release.

```sh
npm ci
npm start
```

Open the local app, sign up, and choose a city and dietary preferences. Startup creates `.data/twiggy.sqlite` and seeds it from `twiggy_genie_v1/`. The seed is idempotent and preserves original IDs. Dataset hours use India time.

Copy `.env.example` to `.env` to configure options. `GEMINI_API_KEY` enables Gemini tool calling and token streaming. The default model is `gemini-3.5-flash-lite`. Genie’s built-in engine runs without a key. `AGENT_MODE=auto` falls back on provider failure, `local` always uses the built-in engine, and `gemini` surfaces provider errors on model-driven turns.

## Evaluation token and MCP Inspector

In another PowerShell terminal:

```powershell
$base = 'http://localhost:3000'
$profile = @{ diet='veg'; allergens=@('peanut'); city='Bengaluru'; budget=500 }
$token = (Invoke-RestMethod -Method Post -Uri "$base/api/eval/token" -ContentType 'application/json' -Body ($profile | ConvertTo-Json -Compress)).token
npx @modelcontextprotocol/inspector --cli "$base/mcp" --transport http --method tools/list --header "Authorization: Bearer $token"
```

The endpoint returns `{"token":"..."}`. Each call creates a fresh, isolated user and a six-hour bearer token. Supported diets are `veg`, `jain`, `eggetarian`, and `nonveg`. In graphical Inspector, select Streamable HTTP and enter the URL ending in `/mcp` with the `Authorization: Bearer <token>` header. Set the base URL to the HTTPS origin when testing a deployed service.

| Tool | Example arguments |
|---|---|
| `search_restaurants` | `{"cuisine":"South Indian","veg_type":"veg","max_price":350,"min_rating":4,"max_eta_minutes":30,"open_only":true}` |
| `get_menu` | `{"restaurant_id":"R001"}` |
| `add_to_cart` | `{"dish_id":"D0001","quantity":1}` |
| `view_cart` | `{}` |
| `update_cart` | `{"revision":1,"edits":[{"dish_id":"D0001","quantity":2}]}` |
| `preview_order` | `{}` |
| `place_order` | `{"confirmation_id":"<ID from preview_order>"}` |
| `track_order` | `{"order_id":"<ID from place_order>"}` |
| `cancel_order` | `{"order_id":"<ID from place_order>"}` |

Use the same token throughout. `place_order` returns the order ID and status in its structured result. Above ₹2,000 it first returns `RECONFIRM_REQUIRED` with a second ID. Ask for another approval before submitting that ID. IDs expire after five minutes. A cart edit or profile change invalidates the current preview.

REST equivalents include `GET /api/restaurants`, `GET /api/restaurants/:id/menu`, `GET /api/cart`, `POST /api/cart/items`, `PATCH /api/cart`, `POST /api/orders/preview`, `POST /api/orders`, `GET /api/orders/:id`, and `POST /api/orders/:id/cancel`. Chat and live tracking stream at `POST /api/chat` and `GET /api/orders/:id/events`.

## Tests and evals

```sh
npm test
npm run eval
```

Integration tests connect with the official MCP TypeScript client over HTTP. MCP Inspector also discovered all nine tools, and a Chrome mobile smoke test exercised sign-up, preview, consent, and tracking. The eval runner starts a clean instance at 13:00 IST, creates a user per intent, streams chat, and checks cart, confirmation, and order evidence. For cases that expect ordering, it sends a scripted approval after a preview. Repeated prompts with different profiles remain separate cases.

| Run on 26 December 2026 | Passed | Completed | Observed violations | Mean tool calls | Median / p95 latency | Estimated model cost |
|---|---:|---:|---:|---:|---:|---|
| [Built-in engine](evals/local-baseline.json) | 35/40 | 40/40 | 0 | 2.95 | 103 / 358 ms | $0 |
| [Strict Gemini, paced](evals/gemini-paced.json) | 22/40 | 29/40 | 0 in completed cases | 2.93 | 2,664 / 4,605 ms | $0.0882 for recorded usage |

The [first live run](evals/gemini-baseline.json) completed five cases before hitting HTTP 429 repeatedly. The paced rerun left 7.5 seconds between cases and recorded 11 rate-limited cases, 262,507 input tokens, and 3,773 output tokens in completed cases. Metrics and estimated cost cover recorded usage at the documented paid-tier rates, with partial usage from failed cases omitted. Case 2 initially offered options for “get me a light Jain lunch.” Genie’s prompt now treats that wording as permission to stage one eligible choice and ask for checkout approval. Case 2 passed in the paced rerun.

Case 5 expects a high-value Paneer Biryani cart in Pune, where the fixture has no Paneer Biryani. The built-in engine declined the exact request. A separate test verifies the two-stage checkout with six Bengaluru dosas totaling ₹2,058. Cases 15, 20, 29, and 34 also missed the specified cart or preview checks in the built-in engine run.

During test development, R001 returned 24 dishes because the default spice filter excluded its level-zero dish. Removing the implicit lower bound restored all 25 dishes. The integration suite checks that menu count.

Set `EVAL_MODE=gemini` in your environment to evaluate the model with an API key. `EVAL_CASE_DELAY_MS` spaces the cases, `EVAL_IDS=1,2,4` selects a subset, and `TWIGGY_BASE_URL` uses a live deployment and its clock. Set `EVAL_INPUT_USD_PER_MILLION` and `EVAL_OUTPUT_USD_PER_MILLION` for a token-based cost estimate. The latest run writes `evals/latest.json` and exits nonzero when any case fails. [Gemini model pricing](https://aistudio.google.com/docs/pricing#gemini-3.5-flash-lite)

## Deploy to Vercel

1. Create a PostgreSQL database, for example with the Neon integration in Vercel Marketplace. Use a new database for this deployment. Twiggy creates its tables and seeds the catalog on first startup.
2. In Vercel, import `Pratik07065/twiggy-genie` from GitHub. Use branch `main`, the repository root, and the **Other** framework preset. The repository’s [vercel.json](vercel.json) configures the build, static site, and function routes.
3. Add these environment variables to **Production** before deploying.

| Variable | Value |
|---|---|
| `DATABASE_URL` | Your PostgreSQL connection string. Use the pooled connection string from Neon if available. |
| `GEMINI_API_KEY` | Your Gemini API key. Genie can run in its built-in mode without it. |
| `GEMINI_MODEL` | Optional. Defaults to `gemini-3.5-flash-lite`. |
| `ENABLE_EVAL_TOKEN` | `true` for the evaluator. |

4. Deploy. Open `https://<your-vercel-domain>/health` and check for `{"status":"ok"}`. Open the same domain’s root for Genie. Use `https://<your-vercel-domain>/mcp` for the evaluator, and repeat the token and Inspector smoke test above against the public production domain.

On Vercel, PostgreSQL holds users, carts, confirmations, and orders. Order status advances from stored timestamps on tracking or cancellation. An active chat tracking stream delivers those transitions. The archive uses the same seeded IDs as the local app. [Vercel Node.js functions](https://vercel.com/docs/functions/runtimes/node-js)

## Deploy to Render

The public repository includes a [Render Blueprint](render.yaml) for one Node service, a persistent SQLite disk, secure cookies, and a health check at `/health`. The Starter plan with the persistent disk is a paid setup. Supply `GEMINI_API_KEY` as a Render secret. Use the resulting HTTPS origin for Genie and append `/mcp` for MCP. On a manually configured free Render service, set `TWIGGY_DB=.data/twiggy.sqlite`. That database resets at restart or redeploy. [Render Blueprint setup](https://render.com/docs/infrastructure-as-code)

See [ARCHITECTURE.md](ARCHITECTURE.md) for the file map, trust boundaries, checkout state machine, and ETA assumptions.
