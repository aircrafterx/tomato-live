import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import { pool } from '../src/db/pool.js';
import { signActorToken } from '../src/middleware/auth.js';
import { redis } from '../src/redis/client.js';
import {
  clearOrderMeta,
  clearRiderActiveOrderIfMatches,
  riderAliveKey,
  RIDERS_GEO_KEY,
} from '../src/redis/geo.js';

let server;
let baseUrl;

const createdRiderIds = [];
const createdOrderIds = [];
const createdRestaurantIds = [];
const createdCustomerIds = [];

async function seedOrderAndOffer({ riderCapacity = 1 }) {
  const custRes = await pool.query(`INSERT INTO customers (name) VALUES ('Race Customer') RETURNING id`);
  const customerId = custRes.rows[0].id;
  createdCustomerIds.push(customerId);

  const restRes = await pool.query(
    `INSERT INTO restaurants (name, lat, lng) VALUES ('Race Kitchen', 12.9716, 77.5946) RETURNING id`
  );
  const restaurantId = restRes.rows[0].id;
  createdRestaurantIds.push(restaurantId);

  const riderRes = await pool.query(
    `INSERT INTO riders (name, capacity, active_orders_count) VALUES ('Race Rider', $1, 0) RETURNING id`,
    [riderCapacity]
  );
  const riderId = riderRes.rows[0].id;
  createdRiderIds.push(riderId);

  const orderRes = await pool.query(
    `INSERT INTO orders
       (customer_id, restaurant_id, status, payment_status, total, pickup_lat, pickup_lng, drop_lat, drop_lng, accepted_at, ready_at)
     VALUES ($1, $2, 'READY', 'PAID', 250.00, 12.9716, 77.5946, 12.9800, 77.6000, NOW(), NOW())
     RETURNING id`,
    [customerId, restaurantId]
  );
  const orderId = orderRes.rows[0].id;
  createdOrderIds.push(orderId);

  const offerRes = await pool.query(
    `INSERT INTO offers (order_id, rider_id, status, expires_at)
     VALUES ($1, $2, 'PENDING', NOW() + interval '30 seconds')
     RETURNING id`,
    [orderId, riderId]
  );
  const offerId = offerRes.rows[0].id;

  return { customerId, restaurantId, riderId, orderId, offerId };
}

async function postAccept(riderId, offerId, token) {
  const resp = await fetch(`${baseUrl}/api/riders/${riderId}/offers/${offerId}/accept`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = await resp.json();
  return { status: resp.status, body };
}

describe('G1: Dispatch & Accept Concurrency Guards', () => {
  before(async () => {
    const app = createApp();
    await new Promise((resolve) => {
      server = app.listen(0, () => {
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }

    // Clean up test records in FK-safe order
    if (createdOrderIds.length > 0) {
      await pool.query(`DELETE FROM orders WHERE id = ANY($1::uuid[])`, [createdOrderIds]);
      for (const orderId of createdOrderIds) {
        await clearOrderMeta(orderId);
      }
    }
    if (createdRiderIds.length > 0) {
      await pool.query(`DELETE FROM riders WHERE id = ANY($1::uuid[])`, [createdRiderIds]);
      for (const riderId of createdRiderIds) {
        for (const orderId of createdOrderIds) {
          await clearRiderActiveOrderIfMatches(riderId, orderId);
        }
        await redis.zrem(RIDERS_GEO_KEY, riderId);
        await redis.del(riderAliveKey(riderId));
      }
    }
    if (createdRestaurantIds.length > 0) {
      await pool.query(`DELETE FROM restaurants WHERE id = ANY($1::uuid[])`, [createdRestaurantIds]);
    }
    if (createdCustomerIds.length > 0) {
      await pool.query(`DELETE FROM customers WHERE id = ANY($1::uuid[])`, [createdCustomerIds]);
    }

    await pool.end();
    await redis.quit();
  });

  it('allows only one winner when 10 concurrent accepts hit the same offer', async () => {
    const { riderId, orderId, offerId } = await seedOrderAndOffer({ riderCapacity: 2 });
    const riderToken = signActorToken(riderId, 'rider');

    const results = await Promise.all(
      Array.from({ length: 10 }, () => postAccept(riderId, offerId, riderToken))
    );

    const successes = results.filter((r) => r.status === 200);
    const conflicts = results.filter((r) => r.status === 409);

    assert.equal(successes.length, 1, 'Expected exactly one winning accept');
    assert.equal(conflicts.length, 9, 'Expected remaining 9 requests to fail with 409');
    for (const conflict of conflicts) {
      assert.equal(conflict.body.error.code, 'OFFER_EXPIRED');
    }

    const riderRow = await pool.query(`SELECT active_orders_count FROM riders WHERE id = $1`, [riderId]);
    assert.equal(riderRow.rows[0].active_orders_count, 1);

    const orderRow = await pool.query(`SELECT rider_id FROM orders WHERE id = $1`, [orderId]);
    assert.equal(orderRow.rows[0].rider_id, riderId);

    const acceptedOffers = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM offers WHERE order_id = $1 AND status = 'ACCEPTED'`,
      [orderId]
    );
    assert.equal(acceptedOffers.rows[0].cnt, 1);
  });

  it('prevents rider capacity overflow when accepting two offers simultaneously', async () => {
    const first = await seedOrderAndOffer({ riderCapacity: 1 });
    const riderId = first.riderId;
    const riderToken = signActorToken(riderId, 'rider');

    // Second order offered to the exact same capacity-1 rider
    const secondOrderRes = await pool.query(
      `INSERT INTO orders
         (customer_id, restaurant_id, status, payment_status, total, pickup_lat, pickup_lng, drop_lat, drop_lng, accepted_at, ready_at)
       VALUES ($1, $2, 'READY', 'PAID', 199.00, 12.9716, 77.5946, 12.9820, 77.6020, NOW(), NOW())
       RETURNING id`,
      [first.customerId, first.restaurantId]
    );
    const secondOrderId = secondOrderRes.rows[0].id;
    createdOrderIds.push(secondOrderId);

    const secondOfferRes = await pool.query(
      `INSERT INTO offers (order_id, rider_id, status, expires_at)
       VALUES ($1, $2, 'PENDING', NOW() + interval '30 seconds')
       RETURNING id`,
      [secondOrderId, riderId]
    );
    const secondOfferId = secondOfferRes.rows[0].id;

    const results = await Promise.all([
      postAccept(riderId, first.offerId, riderToken),
      postAccept(riderId, secondOfferId, riderToken),
    ]);

    const successes = results.filter((r) => r.status === 200);
    const conflicts = results.filter((r) => r.status === 409);

    assert.equal(successes.length, 1, 'Expected only one offer accepted for capacity-1 rider');
    assert.equal(conflicts.length, 1, 'Expected the second accept to be rejected');
    assert.equal(conflicts[0].body.error.code, 'CAPACITY_FULL');

    const riderRow = await pool.query(
      `SELECT active_orders_count, capacity FROM riders WHERE id = $1`,
      [riderId]
    );
    assert.equal(riderRow.rows[0].active_orders_count, 1);
    assert.ok(riderRow.rows[0].active_orders_count <= riderRow.rows[0].capacity);

    const assignedRes = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM orders WHERE id = ANY($1::uuid[]) AND rider_id IS NOT NULL`,
      [[first.orderId, secondOrderId]]
    );
    assert.equal(assignedRes.rows[0].cnt, 1, 'Exactly one order should have been assigned');
  });

  it('blocks duplicate active offers for the same order at the database index level', async () => {
    const { orderId, riderId } = await seedOrderAndOffer({ riderCapacity: 2 });

    await assert.rejects(
      async () => {
        await pool.query(
          `INSERT INTO offers (order_id, rider_id, status, expires_at)
           VALUES ($1, $2, 'PENDING', NOW() + interval '30 seconds')`,
          [orderId, riderId]
        );
      },
      (err) => err.code === '23505',
      'Partial unique index uq_one_active_offer_per_order must reject a second live offer'
    );
  });
});
