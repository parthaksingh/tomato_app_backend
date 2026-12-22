# Tomato Dispatch Backend

Single deployable Node service for Tomato order creation, payment confirmation, asynchronous rider dispatch, and live tracking. PostgreSQL stores durable state and serializes assignment decisions; Redis stores rider coordinates as a GEO index and receives ready-order queue signals. A database-backed dispatch job table is the durable queue source, so a Redis restart does not lose dispatch work.

## Run locally

```sh
cp .env.example .env
docker compose up --build
```

The API is at `http://localhost:3000`; interactive OpenAPI docs are at `/docs`, and the document is at `/openapi.json`. The evaluator actor hook is enabled in the compose development setup. Set `ENABLE_EVAL_ACTORS=false` for a public deployment. Configure a long random `JWT_SECRET`. Configure `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test` for the supplied evaluation webhook signer.

## Request flow

1. Seed actors with `POST /api/eval/actors` while that hook is enabled. It returns signed JWTs. Use `Authorization: Bearer <token>` for API calls.
2. Customer creates an order with `POST /api/orders`, `Idempotency-Key`, `restaurant_id`, integer `total` (minor currency units), and `lat`/`lng` for delivery.
3. Payment provider signs the raw JSON body and posts a `payment.succeeded` event. The event amount must match the order total. A valid first payment event moves `PLACED` to `ACCEPTED`; reused event IDs return `409 REPLAYED_EVENT`.
4. Restaurant advances the paid order to `READY`. This inserts a durable dispatch job and signals Redis. The worker queries nearest riders inside `DISPATCH_RADIUS_KM`; one rider offer is active at a time for `OFFER_TIMEOUT_SECONDS` (30 by default).
5. Rider accepts using the offer ID returned by `GET /api/riders/:id/offers`. An expired offer cannot be accepted. On timeout, reserved rider capacity is released and the worker offers the order to the next eligible rider. Delivery completion releases rider capacity.
6. Customer subscribes to `GET /api/orders/:id/track` using SSE and can also read the current order via `GET /api/orders/:id`.

The status graph is `PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED`; customer or restaurant may cancel only from `PLACED` or `ACCEPTED` (admin may cancel from those states as well). Only the restaurant marks READY, and only the assigned rider marks pickup/delivery. Payment is the only path from PLACED to ACCEPTED.

## Concurrency and location

The dispatcher locks the order row before checking for an active offer and locks the rider row before reserving capacity. Accept locks the offer and order, then assigns only if the order is still READY, unassigned, and the offer has not expired. PostgreSQL constraints and transactions make those checks atomic across concurrent requests and service replicas. Each active offer reserves one rider capacity slot; timeout or cancellation releases it. A rider is eligible only if the database ping is newer than 60 seconds. Coordinates are updated in Redis GEO and in the rider's current-state row; historical pings are not accumulated. Redis is used for proximity ranking, while PostgreSQL remains authoritative for eligibility and assignment.

ETA is a straight-line distance estimate at 20 km/h and is recalculated on rider pings; this is a useful baseline until a road-routing provider is configured. SSE sends status, offers, assignment and location events. The support endpoint queries current order and rider records and says when a location or delay reason is unavailable. `/api/ops/delays` returns state-based operational classifications and labels them as heuristics.

## Payment signing

For exact raw body bytes `B` and Unix timestamp `t`, set:

```text
X-Signature: t=<t>,v1=hex(HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, UTF8(t + ".") || B))
```

Timestamps outside five minutes are rejected. Event IDs are unique and replay attempts return 409.

## API and errors

All API errors use `{ "error": { "code": "...", "message": "..." } }`. Roles are `customer`, `restaurant`, `rider`, and `admin`; actors can access only their own orders/offers. Test actor seeding is the intentionally gated actor onboarding route for this exercise. Production identity onboarding can issue the same JWT claims from the deployment's identity provider.

Main endpoints:

- `POST /api/orders`
- `POST /api/orders/:id/status`
- `POST /api/riders/:id/location`
- `GET /api/riders/:id/offers`
- `POST /api/riders/:id/offers/:offerId/accept`
- `GET /api/orders/:id`
- `GET /api/orders/:id/track` (SSE)
- `POST /api/payments/webhook`
- `POST /api/support/ask`
