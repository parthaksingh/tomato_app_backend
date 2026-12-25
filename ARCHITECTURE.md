# Architecture

## Overview

Tomato Dispatch Backend is a single Node.js service with PostgreSQL and Redis dependencies. The service owns HTTP handling, authentication, state transitions, dispatch processing, and SSE event delivery.

```text
Client
  |
  | HTTP / SSE
  v
Express API (src/server.js)
  |                 |
  | SQL             | Redis commands
  v                 v
PostgreSQL        Redis
```

PostgreSQL is the authoritative system of record. Redis provides fast proximity ranking and queue signaling, but PostgreSQL remains authoritative for rider eligibility, capacity, offers, and order assignment.

## Runtime components

### Express API

`src/server.js` contains:

- HTTP routing
- Actor JWT verification
- Role and ownership authorization
- Request validation
- Transaction management
- Payment signature verification
- Dispatch worker logic
- SSE tracking streams
- Support and operations endpoints

The service listens on `PORT`, defaulting to `3000`.

### PostgreSQL

PostgreSQL stores:

- Actors and roles
- Orders and status
- Rider capacity and current location
- Pending and accepted offers
- Payment event IDs for replay protection
- Durable dispatch jobs
- Order event history

`src/schema.sql` is executed during startup. Missing tables and indexes are created with `IF NOT EXISTS`.

### Redis

Redis stores:

- `riders:geo`: rider coordinates in a GEO index
- `rider:<id>:seen`: recent rider presence timestamp
- `dispatch:ready`: ready-order queue signal

The Redis list is currently written as an intended ready-order signal, but the worker does not consume it. The worker polls the `dispatch_jobs` PostgreSQL table every 300 ms, so PostgreSQL is the durable and effective dispatch queue.

### Worker

A timer invokes `workerTick()` every 300 ms.

The worker:

1. Expires pending offers.
2. Releases rider capacity for expired offers.
3. Inserts a durable dispatch job for the expired order.
4. Reads pending dispatch jobs.
5. Searches nearby riders through Redis GEO.
6. Locks and validates the order and rider in PostgreSQL.
7. Creates one pending offer.

## Request lifecycle

### Order creation

1. The customer sends a JWT and `Idempotency-Key`.
2. The service validates coordinates, total, and restaurant.
3. A transaction inserts the order with status `PLACED`.
4. `ON CONFLICT` handles repeated idempotency keys.
5. An `order.status` event is recorded.

The idempotency key is unique in PostgreSQL. A reused key from another customer is rejected.

### Payment confirmation

1. The service validates the `X-Signature` header.
2. It checks the timestamp against the current time.
3. It computes HMAC-SHA256 over `timestamp + "." + exact raw body`.
4. It verifies the event ID is not already present.
5. It locks the order row.
6. It verifies the payment amount matches the order total.
7. It changes `PLACED` to `ACCEPTED`.

Payment event IDs provide replay protection. A replay returns `409 REPLAYED_EVENT`.

### Ready and dispatch

1. The restaurant changes `ACCEPTED` to `READY`.
2. The service inserts a row into `dispatch_jobs`.
3. It pushes the order ID into the Redis ready list.
4. The worker reads the durable job from PostgreSQL.
5. Redis GEO returns nearby riders sorted by distance.
6. PostgreSQL validates rider freshness and capacity.
7. A pending offer reserves one rider capacity slot.

The Redis queue signal is best-effort. PostgreSQL dispatch jobs survive Redis restart or loss.

### Offer acceptance

1. The rider requests pending offers.
2. The rider accepts a specific offer.
3. The service locks the offer and order.
4. It verifies the offer is pending and unexpired.
5. It verifies the order is still `READY` and unassigned.
6. It marks the offer accepted.
7. It assigns the rider to the order.
8. It removes other pending offers for that order.
9. It removes the durable dispatch job.

The transaction prevents concurrent acceptance from assigning the same order twice.

### Offer expiration

The worker periodically finds expired pending offers.

For each expired offer:

1. The offer status changes to `EXPIRED`.
2. One reserved capacity slot is released.
3. A durable dispatch job is reinserted for the order.
4. An expiration event is recorded.

The next worker pass can offer the order to another eligible rider.

## Concurrency and locking

The service uses PostgreSQL transactions and `SELECT ... FOR UPDATE`.

Key locked resources:

- Order rows when dispatching or accepting
- Rider rows when reserving capacity
- Offer rows when accepting

This protects against:

- Two riders accepting the same order
- A rider exceeding capacity
- Dispatch after an order has already been assigned
- Payment replay and duplicate processing

PostgreSQL constraints add database-level protection for:

- Valid role and status values
- Non-negative capacity and active order counts
- Unique idempotency keys
- Unique order/rider offer pairs
- Unique payment event IDs
- One durable dispatch job per order

## Data model

### `actors`

Stores customers, restaurants, riders, and admins.

Riders have:

- `capacity`
- `active_orders`
- Current `lat`, `lng`
- `location_at`

### `orders`

Stores:

- Customer and restaurant IDs
- Status
- Total
- Delivery coordinates
- Assigned rider
- Idempotency key
- Creation and update timestamps

### `offers`

Stores one offer per order/rider pair:

- Pending, accepted, expired, or rejected status
- Expiration timestamp

### `payment_events`

Stores processed payment event IDs and their order IDs.

### `dispatch_jobs`

Stores one durable job per ready order. This table is the durable dispatch queue source.

### `order_events`

Stores JSON event history for order status, offers, assignment, expiration, and location updates.

## Live tracking

`GET /api/orders/:id/track` opens an SSE stream.

The service sends events for:

- Order status changes
- Rider offers
- Assignment
- Offer expiration
- Rider location
- Estimated arrival

The stream is maintained in memory by the current process. It is suitable for a single instance or development. For multiple replicas, use a shared pub/sub system or database polling for cross-instance delivery.

## Location and ETA

Rider location updates are written to:

- PostgreSQL for authoritative current state
- Redis GEO for nearby-rider search

The service uses a straight-line distance estimate at 20 km/h. It is not road-routing or live traffic data.

A rider is eligible for dispatch only when `location_at` is newer than 60 seconds.

## Support and operations

`POST /api/support/ask` answers location and delay questions from order and rider records.

It:

- Requires a customer or admin actor
- Restricts customers to their own orders
- Reports when rider location is unavailable
- Reports no recorded delay reason when the database does not contain one

`GET /api/ops/delays` is admin-only and classifies orders that have remained in a state for more than 15 minutes. These classifications are explicitly labeled heuristics because they are inferred from state and timestamps rather than a causal delay event.

## Failure behavior

### PostgreSQL unavailable

The service fails startup because PostgreSQL is required to initialize the schema and process requests.

### Redis unavailable

The service fails startup because Redis connection is required. A Redis failure after startup may affect GEO search and queue signaling.

### Redis GEO failure

The dispatch worker logs a GEO query error and continues. The durable dispatch job is retained for a later worker pass.

### Redis queue signal failure

The order transition can still insert a durable dispatch job. The worker periodically processes pending jobs, so the Redis signal is not required for eventual dispatch.

### Worker failure

The worker catches errors at its timer boundary and logs them. Durable jobs remain in PostgreSQL.

## Deployment topology

A typical free-tier deployment is:

```text
Render Web Service
  ├── Node.js API container
  ├── DATABASE_URL -> Neon PostgreSQL
  └── REDIS_URL -> Upstash Redis
```

Render runs the Docker image. Neon stores durable application state. Upstash provides Redis.

## Scaling considerations

The current service is designed for a small deployment:

- SSE streams are process-local.
- The worker timer runs in every service process.
- PostgreSQL locking coordinates assignment across replicas.
- Redis is shared by replicas.
- The worker can process the same durable job from multiple replicas; PostgreSQL row locks and transaction checks prevent duplicate assignment.

For higher scale:

- Move SSE fan-out to Redis Pub/Sub or another shared broker.
- Add a dedicated dispatch worker process.
- Add structured metrics and distributed tracing.
- Add a road-routing provider for ETA.
- Add a production identity provider.
- Add automated tests and CI.
