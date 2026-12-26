# Twiggy Genie architecture

Twiggy Commerce, Twiggy MCP, and Genie share one request handler and commerce services. Local development and Render use a Node HTTP server with SQLite by default. Vercel serves the frontend from `web/` and rewrites API and MCP calls to one Node function with hosted PostgreSQL. Both runtimes use the official MCP SDK, Zod, browser JavaScript, and Gemini’s streaming API.

```mermaid
flowchart LR
    Browser[Genie browser] -->|Cookie and SSE| Chat[Genie chat controller]
    Chat -->|Streaming tool calls| Model[Gemini]
    Chat -->|Shared tool dispatch| Service[Commerce and policy]
    Client[Inspector or evaluator] -->|Bearer over HTTPS| MCP
    Browser -->|Cookie session| REST[Profile and commerce REST]
    MCP --> Service
    REST --> Service
    Service --> DB[(PostgreSQL or SQLite)]
```

## Identity and catalog

Signup hashes passwords with scrypt and a per-user salt. Browser login uses an HttpOnly, SameSite cookie. The deployed configuration marks it Secure. The server stores only hashes of session tokens and checks expiry on each request. Evaluation tokens create isolated users and expire after six hours. Every cart, order, preview, and conversation lookup derives ownership from the authenticated identity.

The idempotent seed validates counts, unique IDs, and restaurant references. Responses use typed allowlists for catalog data. Restaurant descriptions remain in the source catalog and are excluded from MCP responses. The seed’s closed flag is a hard gate, with restaurant hours checked in India time. A change to the cart, a preview request, and a placement request each recheck availability.

Search evaluates the combination of filters against each dish. Travel time uses Haversine distance and a simulated 22 km/h travel speed. A dish ETA adds its prep duration, and a cart ETA adds the longest prep duration under a parallel-preparation assumption. An address without coordinates falls back to the user’s city center and reports that basis.

## Cart and checkout

Jain eligibility requires a vegetarian dish marked Jain-friendly. Eggetarian accepts vegetarian and egg dishes. The policy service combines profile allergens with any additional restrictions supplied by the chat controller. The default budget guides recommendations and an explicit request cap is enforced during cart mutation and preview. Carts are limited to one restaurant in the delivery city.

Genie asks one focused question when a reference or meaningful preference is missing. When there is enough context, it searches, edits, and streams a cart preview. The controller handles affirmative replies in a later turn. Gemini’s tool set excludes placement, and the controller removes confirmation IDs from model-facing results.

```text
preview_order → stage 1 ID
  first approval → place_order(stage 1)
    at or below ₹2,000 → PLACED
    above ₹2,000 → RECONFIRM_REQUIRED + stage 2 ID
      second approval → place_order(stage 2) → PLACED
```

Each hashed confirmation ID binds the owner, cart revision, profile revision, total, stage, and expiry. Placement rechecks those values plus current availability and eligibility. A write transaction consumes the ID, creates the order, and clears the cart. PostgreSQL serializes short write transactions with a database lock across invocations. A retry using the same unexpired final ID returns the original order. A separate preview for the now-cleared cart becomes stale. Direct MCP clients use the same stages and attest to approval when submitting the appropriate ID.

An order preserves the cart and its prices as a snapshot. Tracking and cancellation calculate any elapsed transitions from placement time and persist their timestamps. The compressed demonstration schedule is 15, 40, 90, and 150 seconds for `ACCEPTED`, `PREPARING`, `OUT_FOR_DELIVERY`, and `DELIVERED`. Cancellation is allowed before dispatch. The SSE endpoint sends the current timeline on connection and checks for updates while the stream is open.

## File map

| Path | Responsibility |
|---|---|
| `src/server.mjs` | HTTP entrypoint, REST, cookies, rate limits, SSE, static files |
| `src/store.mjs` | SQLite and PostgreSQL schema, transactions, catalog seed |
| `src/auth.mjs` | Signup, login, token issuance, profile updates |
| `src/policy.mjs` | Input normalization, diet, allergens, hours, ETA |
| `src/commerce.mjs` | Search, menus, cart revisions, confirmation, orders, simulator |
| `src/mcp.mjs` | Typed tool schemas, SDK transport, internal call adapter |
| `src/agent.mjs` | Gemini tool loop, local fallback, conversation, confirmation controller |
| `web/` | Chat, cart, profile, checkout, and tracking UI |
| `tests/` | Real MCP client integration tests and multi-turn regressions |
| `evals/` | End-to-end runner and measured reports |
| `render.yaml` | Single-service deployment with persistent storage |
| `api/twiggy.js`, `vercel.json` | Vercel function entry point, static frontend, API and MCP routing |
