import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../db/pool.js';
import { computeOrderEtaSeconds } from '../domain/eta.js';
import {
  assertValidTransition,
  getStatusTimestampColumn,
  isTerminalStatus,
  ORDER_STATUSES,
} from '../domain/stateMachine.js';
import { authenticate } from '../middleware/auth.js';
import { AppError, asyncHandler } from '../middleware/errorHandler.js';
import { validate } from '../middleware/validate.js';
import { createSubscriber } from '../redis/client.js';
import {
  clearOrderMeta,
  clearRiderActiveOrderIfMatches,
  getRiderPosition,
  orderTrackChannel,
  publishOrderTrack,
  setOrderMeta,
} from '../redis/geo.js';
import { enqueueDispatch } from '../workers/dispatchWorker.js';

const router = Router();

const createOrderSchema = z.object({
  restaurant_id: z.string().uuid(),
  customer_id: z.string().uuid().optional(),
  total: z.number().nonnegative().optional(),
  items: z
    .array(
      z.object({
        name: z.string().min(1).optional(),
        price: z.number().nonnegative(),
        qty: z.number().int().positive().default(1),
      })
    )
    .optional(),
  pickup_lat: z.number().min(-90).max(90).optional(),
  pickup_lng: z.number().min(-180).max(180).optional(),
  drop_lat: z.number().min(-90).max(90),
  drop_lng: z.number().min(-180).max(180),
});

const statusUpdateSchema = z.object({
  status: z.enum(ORDER_STATUSES),
});

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function hashPayload(payload) {
  return crypto.createHash('sha256').update(stableStringify(payload)).digest('hex');
}

function formatOrder(row) {
  return {
    id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    status: row.status,
    payment_status: row.payment_status,
    total: Number(row.total),
    pickup_lat: Number(row.pickup_lat),
    pickup_lng: Number(row.pickup_lng),
    drop_lat: Number(row.drop_lat),
    drop_lng: Number(row.drop_lng),
    created_at: row.created_at,
    accepted_at: row.accepted_at,
    ready_at: row.ready_at,
    picked_up_at: row.picked_up_at,
    delivered_at: row.delivered_at,
    cancelled_at: row.cancelled_at,
  };
}

function canViewOrder(user, order) {
  if (user.role === 'admin') return true;
  if (user.role === 'customer' && order.customer_id === user.id) return true;
  if (user.role === 'restaurant' && order.restaurant_id === user.id) return true;
  if (user.role === 'rider' && order.rider_id === user.id) return true;
  return false;
}

function assertRoleCanChangeStatus(user, order, nextStatus) {
  if (user.role === 'admin') return;

  if (user.role === 'restaurant') {
    if (order.restaurant_id !== user.id) {
      throw new AppError(403, 'FORBIDDEN', 'This order does not belong to your restaurant');
    }
    if (!['ACCEPTED', 'READY', 'CANCELLED'].includes(nextStatus)) {
      throw new AppError(403, 'FORBIDDEN', `Restaurants cannot move orders to ${nextStatus}`);
    }
    return;
  }

  if (user.role === 'rider') {
    if (order.rider_id !== user.id) {
      throw new AppError(403, 'FORBIDDEN', 'You are not assigned to this order');
    }
    if (!['PICKED_UP', 'DELIVERED'].includes(nextStatus)) {
      throw new AppError(403, 'FORBIDDEN', `Riders cannot move orders to ${nextStatus}`);
    }
    return;
  }

  if (user.role === 'customer') {
    if (order.customer_id !== user.id) {
      throw new AppError(403, 'FORBIDDEN', 'This order does not belong to you');
    }
    if (nextStatus !== 'CANCELLED') {
      throw new AppError(403, 'FORBIDDEN', 'Customers can only cancel eligible orders');
    }
    return;
  }

  throw new AppError(403, 'FORBIDDEN', 'You do not have permission to update order status');
}

// POST /api/orders
router.post(
  '/',
  authenticate(),
  validate(createOrderSchema),
  asyncHandler(async (req, res) => {
    if (req.user.role !== 'customer' && req.user.role !== 'admin') {
      throw new AppError(403, 'FORBIDDEN', 'Only customers or admins can place orders');
    }

    const idempotencyKey = (req.headers['idempotency-key'] || '').toString().trim();
    if (!idempotencyKey) {
      throw new AppError(400, 'MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header is required');
    }

    const customerId = req.user.role === 'admin' ? req.body.customer_id : req.user.id;
    if (!customerId) {
      throw new AppError(400, 'VALIDATION_ERROR', 'customer_id is required for admin order creation');
    }

    let total = req.body.total;
    if (total === undefined && Array.isArray(req.body.items) && req.body.items.length > 0) {
      total = req.body.items.reduce((sum, item) => sum + item.price * item.qty, 0);
    }
    if (total === undefined) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Provide either total or a non-empty items array');
    }
    total = Number(total.toFixed(2));

    const requestHash = hashPayload({ ...req.body, customer_id: customerId, total });

    // Fast path: return cached response if this idempotency key was already processed
    const existingRes = await pool.query(
      `SELECT request_hash, status_code, response_body
       FROM order_transactions
       WHERE customer_id = $1 AND idempotency_key = $2`,
      [customerId, idempotencyKey]
    );
    if (existingRes.rowCount > 0) {
      const existing = existingRes.rows[0];
      if (existing.request_hash !== requestHash) {
        throw new AppError(
          422,
          'IDEMPOTENCY_KEY_REUSED',
          'Idempotency-Key was already used with a different request payload'
        );
      }
      return res.status(existing.status_code).json(existing.response_body);
    }

    let outcome;
    try {
      outcome = await withTransaction(async (client) => {
        const restaurantRes = await client.query(
          `SELECT id, lat, lng FROM restaurants WHERE id = $1`,
          [req.body.restaurant_id]
        );
        if (restaurantRes.rowCount === 0) {
          throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
        }
        const restaurant = restaurantRes.rows[0];

        const pickupLat = req.body.pickup_lat ?? Number(restaurant.lat);
        const pickupLng = req.body.pickup_lng ?? Number(restaurant.lng);

        const orderRes = await client.query(
          `INSERT INTO orders
             (customer_id, restaurant_id, status, payment_status, total, pickup_lat, pickup_lng, drop_lat, drop_lng)
           VALUES ($1, $2, 'PLACED', 'PENDING', $3, $4, $5, $6, $7)
           RETURNING *`,
          [customerId, restaurant.id, total, pickupLat, pickupLng, req.body.drop_lat, req.body.drop_lng]
        );
        const order = orderRes.rows[0];

        await client.query(
          `INSERT INTO order_statuses (order_id, status, changed_by_role)
           VALUES ($1, 'PLACED', $2)`,
          [order.id, req.user.role]
        );

        const responseBody = formatOrder(order);
        const statusCode = 201;

        await client.query(
          `INSERT INTO order_transactions
             (customer_id, idempotency_key, request_hash, status_code, response_body)
           VALUES ($1, $2, $3, $4, $5::jsonb)`,
          [customerId, idempotencyKey, requestHash, statusCode, JSON.stringify(responseBody)]
        );

        return { statusCode, responseBody };
      });
    } catch (err) {
      // Two identical requests raced past the initial SELECT; read the winning ledger row instead
      if (err?.code === '23505') {
        const retryRes = await pool.query(
          `SELECT request_hash, status_code, response_body
           FROM order_transactions
           WHERE customer_id = $1 AND idempotency_key = $2`,
          [customerId, idempotencyKey]
        );
        if (retryRes.rowCount > 0) {
          const existing = retryRes.rows[0];
          if (existing.request_hash !== requestHash) {
            throw new AppError(
              422,
              'IDEMPOTENCY_KEY_REUSED',
              'Idempotency-Key was already used with a different request payload'
            );
          }
          return res.status(existing.status_code).json(existing.response_body);
        }
      }
      throw err;
    }

    return res.status(outcome.statusCode).json(outcome.responseBody);
  })
);

// GET /api/orders/:id
router.get(
  '/:id',
  authenticate(),
  asyncHandler(async (req, res) => {
    const { rows } = await pool.query(`SELECT * FROM orders WHERE id = $1`, [req.params.id]);
    if (rows.length === 0) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }

    const order = rows[0];
    if (!canViewOrder(req.user, order)) {
      throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
    }

    return res.json(formatOrder(order));
  })
);

// POST /api/orders/:id/status
router.post(
  '/:id/status',
  authenticate(),
  validate(statusUpdateSchema),
  asyncHandler(async (req, res) => {
    const orderId = req.params.id;
    const nextStatus = req.body.status;

    const updatedOrder = await withTransaction(async (client) => {
      // Peek rider/offer IDs so we lock in the same order as accept (offer -> rider -> order)
      const peekRes = await client.query(`SELECT id, rider_id FROM orders WHERE id = $1`, [orderId]);
      if (peekRes.rowCount === 0) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
      }
      const peekRiderId = peekRes.rows[0].rider_id;

      let pendingOfferId = null;
      if (nextStatus === 'CANCELLED') {
        const offerRes = await client.query(
          `SELECT id FROM offers
           WHERE order_id = $1 AND status = 'PENDING'
           FOR UPDATE`,
          [orderId]
        );
        pendingOfferId = offerRes.rows[0]?.id || null;
      }

      if (isTerminalStatus(nextStatus) && peekRiderId) {
        await client.query(`SELECT id FROM riders WHERE id = $1 FOR UPDATE`, [peekRiderId]);
      }

      const orderRes = await client.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
      if (orderRes.rowCount === 0) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
      }
      const order = orderRes.rows[0];

      assertRoleCanChangeStatus(req.user, order, nextStatus);
      assertValidTransition(order, nextStatus);

      const tsColumn = getStatusTimestampColumn(nextStatus);
      const setClause = tsColumn ? `status = $2, ${tsColumn} = NOW()` : `status = $2`;
      const updateRes = await client.query(
        `UPDATE orders SET ${setClause} WHERE id = $1 RETURNING *`,
        [orderId, nextStatus]
      );
      const nextOrder = updateRes.rows[0];

      await client.query(
        `INSERT INTO order_statuses (order_id, status, changed_by_role)
         VALUES ($1, $2, $3)`,
        [orderId, nextStatus, req.user.role]
      );

      if (pendingOfferId) {
        await client.query(
          `UPDATE offers SET status = 'EXPIRED', responded_at = NOW() WHERE id = $1`,
          [pendingOfferId]
        );
      }

      if (isTerminalStatus(nextStatus) && nextOrder.rider_id) {
        await client.query(
          `UPDATE riders
           SET active_orders_count = GREATEST(active_orders_count - 1, 0)
           WHERE id = $1`,
          [nextOrder.rider_id]
        );
      }

      return nextOrder;
    });

    // Side effects only run after Postgres commits
    if (nextStatus === 'READY') {
      await setOrderMeta(updatedOrder.id, {
        status: updatedOrder.status,
        pickup_lat: Number(updatedOrder.pickup_lat),
        pickup_lng: Number(updatedOrder.pickup_lng),
        drop_lat: Number(updatedOrder.drop_lat),
        drop_lng: Number(updatedOrder.drop_lng),
      });
      await enqueueDispatch(updatedOrder.id);
    } else if (isTerminalStatus(nextStatus)) {
      if (updatedOrder.rider_id) {
        await clearRiderActiveOrderIfMatches(updatedOrder.rider_id, updatedOrder.id);
      }
      await clearOrderMeta(updatedOrder.id);
    } else {
      await setOrderMeta(updatedOrder.id, {
        status: updatedOrder.status,
        pickup_lat: Number(updatedOrder.pickup_lat),
        pickup_lng: Number(updatedOrder.pickup_lng),
        drop_lat: Number(updatedOrder.drop_lat),
        drop_lng: Number(updatedOrder.drop_lng),
      });
    }

    const riderPos = updatedOrder.rider_id ? await getRiderPosition(updatedOrder.rider_id) : null;
    await publishOrderTrack(updatedOrder.id, {
      type: 'status',
      order_id: updatedOrder.id,
      rider_id: updatedOrder.rider_id,
      status: updatedOrder.status,
      lat: riderPos?.lat ?? null,
      lng: riderPos?.lng ?? null,
      eta_seconds: computeOrderEtaSeconds(updatedOrder, riderPos),
      ts: new Date().toISOString(),
    });

    return res.json(formatOrder(updatedOrder));
  })
);

// GET /api/orders/:id/track (SSE live tracking stream)
router.get(
  '/:id/track',
  authenticate({ allowQueryToken: true }),
  asyncHandler(async (req, res) => {
    const orderId = req.params.id;
    const { rows } = await pool.query(`SELECT * FROM orders WHERE id = $1`, [orderId]);
    if (rows.length === 0) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }

    const order = rows[0];
    if (!canViewOrder(req.user, order)) {
      throw new AppError(403, 'FORBIDDEN', 'You do not have access to track this order');
    }

    const riderPos = order.rider_id ? await getRiderPosition(order.rider_id) : null;
    const snapshot = {
      order_id: order.id,
      status: order.status,
      rider_id: order.rider_id,
      lat: riderPos?.lat ?? null,
      lng: riderPos?.lng ?? null,
      eta_seconds: computeOrderEtaSeconds(order, riderPos),
      ts: new Date().toISOString(),
    };

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);

    const channel = orderTrackChannel(orderId);
    const subscriber = createSubscriber(`track-${orderId.slice(0, 8)}`);
    let closed = false;

    const onMessage = (incomingChannel, message) => {
      if (incomingChannel !== channel || res.writableEnded || closed) return;
      try {
        const parsed = JSON.parse(message);
        const eventType = parsed.type === 'status' ? 'status' : 'location';
        res.write(`event: ${eventType}\ndata: ${JSON.stringify(parsed)}\n\n`);
      } catch {
        res.write(`event: location\ndata: ${message}\n\n`);
      }
    };

    // Keep-alive comment prevents idle proxies from closing the SSE connection
    const keepAlive = setInterval(() => {
      if (!res.writableEnded && !closed) {
        res.write(': keepalive\n\n');
      }
    }, 20000);

    const cleanup = async () => {
      if (closed) return;
      closed = true;
      clearInterval(keepAlive);
      subscriber.off('message', onMessage);
      try {
        await subscriber.unsubscribe(channel);
      } catch {
        // ignore if already disconnected
      }
      subscriber.disconnect();
    };

    // Register close listener before subscribing so early disconnects never leak a Redis client
    req.on('close', () => {
      cleanup();
    });

    subscriber.on('message', onMessage);
    await subscriber.subscribe(channel);
    if (closed) {
      await cleanup();
    }
  })
);

export default router;
