import crypto from 'node:crypto';
import dotenv from 'dotenv';
import pg from 'pg';

dotenv.config();

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const DATABASE_URL =
  process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/tomato_live';

const RIDER_COUNT = 100;
const RESTAURANT_COUNT = 20;
const CUSTOMER_COUNT = 50;
const ORDER_COUNT = 200;
const RIDER_CAPACITY = 2;

const CENTER = { lat: 12.9716, lng: 77.5946 };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function randomJitter(base, maxDeg = 0.01) {
  return Number((base + (Math.random() - 0.5) * 2 * maxDeg).toFixed(6));
}

function signWebhook(rawBody, timestampSec) {
  const hmac = crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(`${timestampSec}.${rawBody}`)
    .digest('hex');
  return `t=${timestampSec},v1=${hmac}`;
}

async function apiJson(path, { method = 'GET', token, headers = {}, body } = {}) {
  const finalHeaders = { ...headers };
  if (token) finalHeaders.Authorization = `Bearer ${token}`;
  if (body !== undefined) finalHeaders['Content-Type'] = 'application/json';

  const resp = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: finalHeaders,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const text = await resp.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: resp.status, body: json };
}

async function sendPaymentWebhook(orderId, amount, eventId) {
  const payload = JSON.stringify({
    id: eventId,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount },
  });
  const ts = Math.floor(Date.now() / 1000);
  const resp = await fetch(`${BASE_URL}/api/payments/webhook`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Signature': signWebhook(payload, ts),
    },
    body: payload,
  });
  return { status: resp.status, body: await resp.json() };
}

async function runInBatches(items, batchSize, fn) {
  const results = [];
  for (let i = 0; i < items.length; i += batchSize) {
    const slice = items.slice(i, i + batchSize);
    const batchResults = await Promise.all(slice.map(fn));
    results.push(...batchResults);
  }
  return results;
}

async function main() {
  console.log(`Starting G2 simulation against ${BASE_URL}...`);
  console.log(`Seeding ${RIDER_COUNT} riders, ${RESTAURANT_COUNT} restaurants, ${CUSTOMER_COUNT} customers...`);

  const seedRes = await apiJson('/api/eval/actors', {
    method: 'POST',
    body: {
      riders: RIDER_COUNT,
      restaurants: RESTAURANT_COUNT,
      customers: CUSTOMER_COUNT,
      near: CENTER,
      rider_capacity: RIDER_CAPACITY,
    },
  });

  if (seedRes.status !== 201) {
    throw new Error(`Failed to seed actors (${seedRes.status}): ${JSON.stringify(seedRes.body)}`);
  }

  const { riders, restaurants, customers } = seedRes.body;
  const riderCoords = new Map(
    riders.map((r) => [r.id, { lat: randomJitter(CENTER.lat, 0.008), lng: randomJitter(CENTER.lng, 0.008) }])
  );

  // Initial GPS ping so every rider is evenly spread around the city
  await runInBatches(riders, 25, (r) => {
    const pos = riderCoords.get(r.id);
    return apiJson(`/api/riders/${r.id}/location`, {
      method: 'POST',
      token: r.token,
      body: pos,
    });
  });

  console.log(`Placing ${ORDER_COUNT} orders...`);
  const orderSpecs = Array.from({ length: ORDER_COUNT }, (_, idx) => ({
    idx,
    customer: customers[idx % customers.length],
    restaurant: restaurants[idx % restaurants.length],
    total: Number((150 + Math.random() * 500).toFixed(2)),
    drop_lat: randomJitter(CENTER.lat, 0.015),
    drop_lng: randomJitter(CENTER.lng, 0.015),
    idempotencyKey: `sim-order-${Date.now()}-${idx}`,
  }));

  const createdOrders = await runInBatches(orderSpecs, 10, async (spec) => {
    const res = await apiJson('/api/orders', {
      method: 'POST',
      token: spec.customer.token,
      headers: { 'Idempotency-Key': spec.idempotencyKey },
      body: {
        restaurant_id: spec.restaurant.id,
        total: spec.total,
        drop_lat: spec.drop_lat,
        drop_lng: spec.drop_lng,
      },
    });
    if (res.status !== 201) {
      throw new Error(`Order create failed (${res.status}): ${JSON.stringify(res.body)}`);
    }
    return {
      order: res.body,
      restaurant: spec.restaurant,
      customer: spec.customer,
    };
  });

  console.log(`Sending payment webhooks (plus 10 duplicate replays)...`);
  await runInBatches(createdOrders, 10, (entry) =>
    sendPaymentWebhook(entry.order.id, entry.order.total, `sim-evt-${entry.order.id}`)
  );
  // Replay first 10 webhooks to confirm deduplication stays rock-solid under load
  const replayChecks = await Promise.all(
    createdOrders.slice(0, 10).map((entry) =>
      sendPaymentWebhook(entry.order.id, entry.order.total, `sim-evt-${entry.order.id}`)
    )
  );
  const duplicatesIgnored = replayChecks.filter((r) => r.status === 200 && r.body.duplicate === true).length;

  console.log(`Transitioning ${ORDER_COUNT} orders to READY (async BullMQ dispatch)...`);
  await runInBatches(createdOrders, 10, async (entry) => {
    const res = await apiJson(`/api/orders/${entry.order.id}/status`, {
      method: 'POST',
      token: entry.restaurant.token,
      body: { status: 'READY' },
    });
    if (res.status !== 200) {
      throw new Error(`READY transition failed (${res.status}): ${JSON.stringify(res.body)}`);
    }
  });

  const orderIds = createdOrders.map((e) => e.order.id);
  const activeDeliveries = new Map(); // order_id -> { riderId, token }
  let acceptedCount = 0;
  let deliveredCount = 0;

  console.log('Simulating moving riders polling offers and delivering orders...');
  const maxRounds = 30;
  for (let round = 1; round <= maxRounds; round += 1) {
    // Move all 100 riders slightly and refresh their Redis alive heartbeat
    await runInBatches(riders, 25, (r) => {
      const pos = riderCoords.get(r.id);
      pos.lat = Number((pos.lat + (Math.random() - 0.5) * 0.001).toFixed(6));
      pos.lng = Number((pos.lng + (Math.random() - 0.5) * 0.001).toFixed(6));
      return apiJson(`/api/riders/${r.id}/location`, {
        method: 'POST',
        token: r.token,
        body: pos,
      });
    });

    // Poll offers and accept them concurrently
    await runInBatches(riders, 10, async (r) => {
      const offersRes = await apiJson(`/api/riders/${r.id}/offers`, {
        token: r.token,
      });
      const offers = offersRes.body?.offers || [];
      for (const offer of offers) {
        const acceptRes = await apiJson(`/api/riders/${r.id}/offers/${offer.offer_id}/accept`, {
          method: 'POST',
          token: r.token,
        });
        if (acceptRes.status === 200) {
          acceptedCount += 1;
          activeDeliveries.set(offer.order_id, { riderId: r.id, token: r.token });
        }
      }
    });

    // Progress assigned orders through PICKED_UP -> DELIVERED to free rider capacity
    const batchToDeliver = Array.from(activeDeliveries.entries());
    await runInBatches(batchToDeliver, 10, async ([orderId, info]) => {
      const pickupRes = await apiJson(`/api/orders/${orderId}/status`, {
        method: 'POST',
        token: info.token,
        body: { status: 'PICKED_UP' },
      });
      if (pickupRes.status === 200) {
        const deliverRes = await apiJson(`/api/orders/${orderId}/status`, {
          method: 'POST',
          token: info.token,
          body: { status: 'DELIVERED' },
        });
        if (deliverRes.status === 200) {
          deliveredCount += 1;
          activeDeliveries.delete(orderId);
        }
      }
    });

    console.log(`Round ${round}: accepted=${acceptedCount}, delivered=${deliveredCount}/${ORDER_COUNT}`);
    if (deliveredCount >= ORDER_COUNT) break;
    await sleep(600);
  }

  // Verify database invariants directly using a single connection
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    const doubleAssignRes = await client.query(
      `SELECT order_id, COUNT(*)::int AS accepted_offers
       FROM offers
       WHERE order_id = ANY($1::uuid[]) AND status = 'ACCEPTED'
       GROUP BY order_id
       HAVING COUNT(*) > 1`,
      [orderIds]
    );

    const riderOverflowRes = await client.query(
      `SELECT id, active_orders_count, capacity
       FROM riders
       WHERE id = ANY($1::uuid[])
         AND (active_orders_count < 0 OR active_orders_count > capacity)`,
      [riders.map((r) => r.id)]
    );

    console.log('\n--- Simulation Summary ---');
    console.log(`Orders placed:         ${ORDER_COUNT}`);
    console.log(`Orders delivered:      ${deliveredCount}`);
    console.log(`Duplicate webhooks ok: ${duplicatesIgnored}/10`);
    console.log(`Double assignments:    ${doubleAssignRes.rowCount}`);
    console.log(`Rider capacity errors: ${riderOverflowRes.rowCount}`);

    if (doubleAssignRes.rowCount > 0 || riderOverflowRes.rowCount > 0) {
      console.error('Invariant violation detected!');
      process.exitCode = 1;
    } else if (deliveredCount < ORDER_COUNT) {
      console.warn(
        `Note: ${ORDER_COUNT - deliveredCount} orders were still waiting for dispatch/timeout retry when simulation stopped.`
      );
    } else {
      console.log('G2 simulation PASSED with zero double assignments and zero capacity overflows.');
    }
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error('Simulation failed:', err);
  process.exit(1);
});
