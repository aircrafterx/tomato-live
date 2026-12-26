# Tomato Live — Order Dispatch & Live Tracking API

Backend service built with Node.js (ESM), Express, PostgreSQL (`pg`, raw SQL with explicit transactions and row-level locks), Redis 5.0.14.1 (`ioredis` + `GEORADIUS`), and BullMQ.

## Features

- **Idempotent order creation** via `order_transactions` ledger (`Idempotency-Key` header + body hash check)
- **Strict order state machine** with audit trail in `order_statuses`
- **Async rider dispatch & 30s offer timeout sweeper** using BullMQ (`dispatch` and `offer-timeout` queues)
- **Deadlock-free atomic offer acceptance** locking in consistent order (`offer -> rider -> order` with `SELECT ... FOR UPDATE`), backed by a partial unique index (`uq_one_active_offer_per_order`) and rider capacity `CHECK` constraint
- **Pure-Redis live rider GPS tracking** using `GEORADIUS` (compatible with Redis 5.0.14.1 on Windows), 60s alive heartbeats, Haversine ETA, and SSE streaming via Redis Pub/Sub
- **HMAC-verified idempotent payment webhooks** with raw body signature validation, 300s replay window, `crypto.timingSafeEqual`, and `payments.event_id` deduplication
- **Grounded AI support assistant** reading live Postgres + Redis data with deterministic delay classification (`ON_TIME`, `PAYMENT_PENDING`, `RESTAURANT_PREP_DELAY`, `NO_RIDER_AVAILABLE`, `TRAFFIC_OR_ROUTE_DELAY`) and optional OpenAI / Gemini tool-calling
- **OpenAPI / Swagger UI** at `/docs`

## Prerequisites

- Node.js 20+
- PostgreSQL 13+ (or 10+ with `pgcrypto`)
- Redis **5.0.14.1** running locally on `127.0.0.1:6379` (uses `GEORADIUS`, never `GEOSEARCH`)

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```

2. Create your `.env` from `.env.example`:
   ```powershell
   Copy-Item .env.example .env
   ```
   Update `DATABASE_URL` and `REDIS_URL` to match your local setup.

3. Create the PostgreSQL database (if it does not exist yet):
   ```sql
   CREATE DATABASE tomato_live;
   ```

4. Initialize the 8 core tables and constraints:
   ```bash
   npm run db:init
   ```

## Running the Server (with local Redis 5.0.14.1)

Make sure Redis 5.0.14.1 is running locally (for example `redis-server.exe`), then start the API + background BullMQ workers in a single process:

```bash
npm start
# or for auto-reload during development:
npm run dev
```

- Health check: `GET http://localhost:3000/health`
- Swagger UI: `http://localhost:3000/docs`
- Raw OpenAPI JSON: `http://localhost:3000/docs.json`

## Running Tests & Simulator

### G1: Concurrent Accept Race Test
Tests 10 simultaneous accepts on the same offer, simultaneous accepts against a capacity-1 rider, and the partial unique index in PostgreSQL:

```bash
npm test
```

### G2: 100-Rider / 200-Order Simulation
With the API server running (`ENABLE_EVAL_HOOKS=true`), run:

```bash
npm run simulate
```

This seeds 100 moving riders, 20 restaurants, and 50 customers, places 200 orders, sends HMAC-signed payment webhooks (plus duplicate replays), dispatches asynchronously via BullMQ, progresses orders through `PICKED_UP` and `DELIVERED`, and asserts zero double assignments and zero rider capacity overflows.

## Database Schema (8 Tables)

1. `customers`
2. `restaurants`
3. `riders` (with `CHECK (active_orders_count >= 0 AND active_orders_count <= capacity)`)
4. `orders`
5. `order_statuses`
6. `offers` (with partial unique index `uq_one_active_offer_per_order`)
7. `payments` (with unique `event_id`)
8. `order_transactions` (with unique `(customer_id, idempotency_key)`)

Live rider GPS pings are stored strictly in Redis (`riders:geo`, `rider:alive:<id>`).
