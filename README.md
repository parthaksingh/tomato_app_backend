# Tomato Dispatch Backend

A single-service Node.js backend for order creation, signed payment confirmation, asynchronous rider dispatch, and live order tracking.

The service uses:

- **Express** for the HTTP API
- **PostgreSQL** for durable orders, offers, payment replay protection, dispatch jobs, and event history
- **Redis** for rider GEO search, ready-order queue signals, and recent rider presence
- **Server-Sent Events (SSE)** for live order updates

See [ARCHITECTURE.md](./ARCHITECTURE.md) for component and concurrency details.

## Features

- Customer order creation with `Idempotency-Key`
- Signed `payment.succeeded` webhook processing
- Payment-event replay protection
- Role-based actor authorization
- PostgreSQL-backed dispatch queue
- Redis GEO-based nearby-rider search
- One active offer per order
- Offer timeout and automatic next-rider retry
- Rider capacity reservation
- Order status transitions
- SSE order tracking
- Grounded support answers from database records
- OpenAPI documentation at `/docs`

## Project structure

```text
.
├── Dockerfile
├── docker-compose.yml
├── .env.example
├── openapi.json
├── package.json
├── README.md
├── ARCHITECTURE.md
└── src
    ├── server.js
    └── schema.sql
```

## Requirements

For local Docker development:

- Docker Desktop
- Docker Compose

For direct Node.js development:

- Node.js 20 or newer
- PostgreSQL 16 or newer
- Redis 7 or newer

## Configuration

The application reads environment variables at startup.

| Variable | Required | Default | Purpose |
|---|---:|---|---|
| `PORT` | No | `3000` | HTTP listen port |
| `DATABASE_URL` | Yes in deployed environments | Local Docker URL | PostgreSQL connection string |
| `REDIS_URL` | Yes in deployed environments | Local Redis URL | Redis connection string |
| `JWT_SECRET` | Yes for production | Development-only fallback | HMAC secret for actor JWTs |
| `PAYMENT_WEBHOOK_SECRET` | Yes | Development-only fallback | HMAC secret for payment webhook signatures |
| `ENABLE_EVAL_ACTORS` | No | `false` | Enables `POST /api/eval/actors` when exactly `true` |
| `DISPATCH_RADIUS_KM` | No | `5` | Rider search radius |
| `OFFER_TIMEOUT_SECONDS` | No | `30` | Time before a pending offer expires |

The `.env.example` file is a local-development template. It is not automatically loaded by Node.js and is not used by Render.

For a public deployment:

- Set `ENABLE_EVAL_ACTORS=false`.
- Use a long random `JWT_SECRET`.
- Use a long random `PAYMENT_WEBHOOK_SECRET`.
- Use external PostgreSQL and Redis URLs.

Generate a secret:

```bash
openssl rand -hex 32
```

## Run locally with Docker

Create a local environment file:

```bash
cp .env.example .env
```

Start PostgreSQL, Redis, and the API:

```bash
docker compose up --build
```

The API will be available at:

```text
http://localhost:3000
```

Interactive docs:

```text
http://localhost:3000/docs
```

OpenAPI document:

```text
http://localhost:3000/openapi.json
```

Stop the services:

```bash
docker compose down
```

Remove the local database volume:

```bash
docker compose down -v
```

Do not use `down -v` unless you intentionally want to delete local PostgreSQL data.

## Run without Docker

Install dependencies:

```bash
npm install
```

Start PostgreSQL and Redis locally, then set environment variables:

```bash
export DATABASE_URL="postgres://tomato:tomato@localhost:5432/tomato"
export REDIS_URL="redis://localhost:6379"
export JWT_SECRET="replace-with-a-long-random-secret"
export PAYMENT_WEBHOOK_SECRET="whsec_aiopen_r2_test"
export ENABLE_EVAL_ACTORS="true"
```

Start the API:

```bash
npm start
```

The application executes [src/schema.sql](./src/schema.sql) on startup, creating missing tables and indexes.

## Health check

```bash
curl http://localhost:3000/health
```

Expected response:

```json
{"ok":true}
```

## Main API endpoints

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/health` | Process health check |
| `GET` | `/docs` | Swagger UI |
| `GET` | `/openapi.json` | OpenAPI document |
| `POST` | `/api/eval/actors` | Create test actors and JWTs |
| `POST` | `/api/orders` | Create an order |
| `POST` | `/api/orders/:id/status` | Transition an order |
| `GET` | `/api/orders/:id` | Read an order |
| `GET` | `/api/orders/:id/track` | Subscribe to SSE tracking events |
| `POST` | `/api/payments/webhook` | Process a signed payment event |
| `POST` | `/api/riders/:id/location` | Update a rider location |
| `GET` | `/api/riders/:id/offers` | List pending rider offers |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | Accept a rider offer |
| `POST` | `/api/support/ask` | Ask a grounded order-location/delay question |
| `GET` | `/api/ops/delays` | List heuristic operational delays |

## Request flow

1. When test actor seeding is enabled, call `POST /api/eval/actors`.
2. Use the returned JWT as `Authorization: Bearer <token>`.
3. A customer creates an order with `POST /api/orders` and an `Idempotency-Key`.
4. A payment provider signs the exact raw JSON body and calls `POST /api/payments/webhook`.
5. A valid first payment event changes `PLACED` to `ACCEPTED`.
6. The restaurant changes the order to `READY`.
7. The worker creates a durable dispatch job and searches nearby eligible riders.
8. A rider receives one pending offer and accepts it.
9. The rider changes the order to `PICKED_UP`, then `DELIVERED`.

The order status graph is:

```text
PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED
```

`CANCELLED` is allowed only from `PLACED` or `ACCEPTED`.

## Test actor seeding

This route is intentionally gated by `ENABLE_EVAL_ACTORS=true`.

```bash
curl -X POST http://localhost:3000/api/eval/actors \
  -H 'Content-Type: application/json' \
  -d '{
    "riders": 1,
    "restaurants": 1,
    "customers": 1,
    "near": {"lat": 28.6139, "lng": 77.209},
    "rider_capacity": 2
  }'
```

The response contains actor IDs and signed JWTs.

Set `ENABLE_EVAL_ACTORS=false` after testing. For production identity, issue JWTs with the same claims (`sub`, `role`, and `exp`) through your identity provider.

## Create an order

```bash
curl -X POST http://localhost:3000/api/orders \
  -H 'Authorization: Bearer <CUSTOMER_TOKEN>' \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: order-test-001' \
  -d '{
    "restaurant_id": "<RESTAURANT_ID>",
    "total": 1500,
    "lat": 28.6145,
    "lng": 77.210
  }'
```

`total` is an integer in minor currency units. The `Idempotency-Key` is required and is unique per customer request.

## Confirm payment

The webhook signature is calculated over the exact raw request body:

```text
HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, UTF8(t + ".") || rawBody)
```

The header format is:

```text
X-Signature: t=<unix timestamp>,v1=<hex signature>
```

The timestamp must be within five minutes. Event IDs are unique; replaying an event returns `409 REPLAYED_EVENT`.

Example signing in Node.js:

```js
const crypto = require('node:crypto');

const rawBody = JSON.stringify({
  id: 'payment-001',
  type: 'payment.succeeded',
  data: {
    order_id: '<ORDER_ID>',
    amount: 1500
  }
});

const timestamp = Math.floor(Date.now() / 1000);
const signature = crypto
  .createHmac('sha256', process.env.PAYMENT_WEBHOOK_SECRET)
  .update(`${timestamp}.`)
  .update(rawBody)
  .digest('hex');

console.log(`t=${timestamp},v1=${signature}`);
```

## Authorization and roles

Roles:

- `customer`
- `restaurant`
- `rider`
- `admin`

The JWT must contain:

```json
{
  "sub": "<actor-id>",
  "role": "<role>",
  "exp": 1234567890
}
```

Authorization checks include actor ownership and role-specific transitions. Actors cannot update another actor's order or rider location.

## Error format

All API errors use:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "A readable explanation"
  }
}
```

Common codes include:

- `UNAUTHENTICATED`
- `FORBIDDEN`
- `VALIDATION_ERROR`
- `NOT_FOUND`
- `IDEMPOTENCY_CONFLICT`
- `REPLAYED_EVENT`
- `PAYMENT_AMOUNT_MISMATCH`
- `ILLEGAL_TRANSITION`
- `OFFER_EXPIRED`
- `OFFER_UNAVAILABLE`

## Deploy to Render with Neon and Upstash

This repository is deployable as a Docker web service.

### 1. Create the database

Create a free Neon project and copy the pooled PostgreSQL connection string.

It should resemble:

```text
postgresql://<USER>:<PASSWORD>@<NEON_HOST>/<DATABASE>?sslmode=require
```

### 2. Create Redis

Create an Upstash Redis database and copy the Redis URL.

It should resemble:

```text
rediss://default:<PASSWORD>@<UPSTASH_HOST>:6379
```

Use `rediss://` for TLS.

### 3. Create the Render service

In Render:

1. Create a **Web Service**.
2. Connect the GitHub repository.
3. Select **Docker** as the runtime.
4. Select the free instance when available.
5. Set the health check path to `/health`.

### 4. Configure Render environment variables

Set these in the service's **Environment** page:

| Key | Value |
|---|---|
| `DATABASE_URL` | Complete Neon pooled connection string |
| `REDIS_URL` | Complete Upstash `rediss://` URL |
| `JWT_SECRET` | Long random secret |
| `PAYMENT_WEBHOOK_SECRET` | Long random secret |
| `ENABLE_EVAL_ACTORS` | `false` |
| `DISPATCH_RADIUS_KM` | `5` |
| `OFFER_TIMEOUT_SECONDS` | `30` |
| `NODE_ENV` | `production` |

The value fields must contain only the values. Do not enter `KEY=value` inside a Render value field.

### 5. Deploy and verify

Deploy the service, then test:

```bash
curl https://YOUR-SERVICE.onrender.com/health
```

Expected:

```json
{"ok":true}
```

Open:

```text
https://YOUR-SERVICE.onrender.com/docs
```

Free-tier services may sleep or pause when idle, causing cold-start delays.

## Testing

### Smoke test

```bash
curl https://YOUR-SERVICE.onrender.com/health
```

### End-to-end test

For a complete test:

1. Set `ENABLE_EVAL_ACTORS=true` in Render.
2. Redeploy.
3. Run the test script in the repository or use `/docs`.
4. Set `ENABLE_EVAL_ACTORS=false` and redeploy.

The test should verify:

- Health endpoint
- PostgreSQL startup/schema execution
- Redis connection
- Actor creation
- Order creation
- Signed payment confirmation
- Restaurant `READY` transition
- Rider offer creation
- Rider offer acceptance
- `PICKED_UP` and `DELIVERED` transitions

## Troubleshooting

### `ECONNREFUSED ::1:6379`

`REDIS_URL` is missing or the app is using the local default. Set a complete Upstash URL in Render:

```text
rediss://default:<PASSWORD>@<HOST>:6379
```

### `Invalid URL`

The Render value likely contains `REDIS_URL=` or a CLI prefix. In Render, the key and value are separate:

- Key: `REDIS_URL`
- Value: only the complete URL

### PostgreSQL connection failure

Use a Neon pooled connection string, not the local Docker URL. The deployed value should use a remote Neon hostname and include SSL settings.

### `INVALID_SIGNATURE`

The signing secret and Render environment secret differ, or the signature was calculated over a modified body. Ensure:

- The same secret is used in both places.
- The exact raw JSON body is signed.
- The timestamp is current.
- The header uses `t=<timestamp>,v1=<hex signature>`.

### Render deployment starts but `/health` is unavailable

Check the Render logs for startup errors. The app connects to Redis and initializes PostgreSQL before listening for HTTP requests.

## Security notes

- Do not commit real secrets or connection strings.
- Rotate any credential pasted into a public chat or issue.
- Keep `ENABLE_EVAL_ACTORS=false` in production.
- Use HTTPS for deployed API requests.
- Use a production identity provider to issue JWTs.
- The test actor route is intentionally available only for evaluation.

## License

No license file is currently included.
