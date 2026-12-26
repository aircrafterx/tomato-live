import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../db/pool.js';
import { computeOrderEtaSeconds } from '../domain/eta.js';
import { authenticate } from '../middleware/auth.js';
import { AppError, asyncHandler } from '../middleware/errorHandler.js';
import { validate } from '../middleware/validate.js';
import {
  getOrderMeta,
  getRiderActiveOrder,
  getRiderPosition,
  publishOrderTrack,
  setOrderMeta,
  setRiderActiveOrder,
  updateRiderLocation,
} from '../redis/geo.js';

const router = Router();

const locationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

function assertRiderAccess(user, riderId) {
  if (user.role === 'admin') return;
  if (user.role === 'rider' && user.id === riderId) return;
  throw new AppError(403, 'FORBIDDEN', 'You can only act on your own rider account');
}

// POST /api/riders/:id/location (pure Redis write — never hits Postgres on normal pings)
router.post(
  '/:id/location',
  authenticate(),
  validate(locationSchema),
  asyncHandler(async (req, res) => {
    const riderId = req.params.id;
    assertRiderAccess(req.user, riderId);

    const { lat, lng } = req.body;
    await updateRiderLocation(riderId, lat, lng);

    const activeOrderId = await getRiderActiveOrder(riderId);
    let published = false;
    let etaSeconds = null;

    if (activeOrderId) {
      let meta = await getOrderMeta(activeOrderId);
      // Warm cache once only if Redis restarted or the key expired
      if (!meta) {
        const { rows } = await pool.query(
          `SELECT status, pickup_lat, pickup_lng, drop_lat, drop_lng
           FROM orders
           WHERE id = $1`,
          [activeOrderId]
        );
        if (rows.length > 0) {
          meta = {
            status: rows[0].status,
            pickup_lat: Number(rows[0].pickup_lat),
            pickup_lng: Number(rows[0].pickup_lng),
            drop_lat: Number(rows[0].drop_lat),
            drop_lng: Number(rows[0].drop_lng),
          };
          await setOrderMeta(activeOrderId, meta);
        }
      }

      etaSeconds = meta ? computeOrderEtaSeconds(meta, { lat, lng }) : null;
      await publishOrderTrack(activeOrderId, {
        type: 'location',
        order_id: activeOrderId,
        rider_id: riderId,
        lat,
        lng,
        status: meta?.status || null,
        eta_seconds: etaSeconds,
        ts: new Date().toISOString(),
      });
      published = true;
    }

    return res.json({
      ok: true,
      rider_id: riderId,
      lat,
      lng,
      active_order_id: activeOrderId || null,
      eta_seconds: etaSeconds,
      published,
    });
  })
);

// GET /api/riders/:id/offers
router.get(
  '/:id/offers',
  authenticate(),
  asyncHandler(async (req, res) => {
    const riderId = req.params.id;
    assertRiderAccess(req.user, riderId);

    const { rows } = await pool.query(
      `SELECT id AS offer_id, order_id, status, expires_at
       FROM offers
       WHERE rider_id = $1
         AND status = 'PENDING'
         AND expires_at > NOW()
       ORDER BY created_at ASC`,
      [riderId]
    );

    return res.json({ offers: rows });
  })
);

// POST /api/riders/:id/offers/:offerId/accept
router.post(
  '/:id/offers/:offerId/accept',
  authenticate(),
  asyncHandler(async (req, res) => {
    const riderId = req.params.id;
    const offerId = req.params.offerId;
    assertRiderAccess(req.user, riderId);

    let result;
    try {
      result = await withTransaction(async (client) => {
        // Strict lock order (offer -> rider -> order) avoids deadlocks under concurrent accepts
        const offerRes = await client.query(
          `SELECT id, order_id, rider_id, status, expires_at, (expires_at <= NOW()) AS is_expired
           FROM offers
           WHERE id = $1
           FOR UPDATE`,
          [offerId]
        );
        if (offerRes.rowCount === 0) {
          throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found');
        }
        const offer = offerRes.rows[0];
        if (offer.rider_id !== riderId) {
          throw new AppError(403, 'FORBIDDEN', 'This offer does not belong to you');
        }
        if (offer.status !== 'PENDING' || offer.is_expired) {
          throw new AppError(409, 'OFFER_EXPIRED', 'This offer is no longer available or has expired');
        }

        const riderRes = await client.query(
          `SELECT id, capacity, active_orders_count
           FROM riders
           WHERE id = $1
           FOR UPDATE`,
          [riderId]
        );
        if (riderRes.rowCount === 0) {
          throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider not found');
        }
        const rider = riderRes.rows[0];
        if (rider.active_orders_count >= rider.capacity) {
          throw new AppError(409, 'CAPACITY_FULL', 'Rider has reached maximum active order capacity');
        }

        const orderRes = await client.query(
          `SELECT id, status, rider_id, pickup_lat, pickup_lng, drop_lat, drop_lng
           FROM orders
           WHERE id = $1
           FOR UPDATE`,
          [offer.order_id]
        );
        if (orderRes.rowCount === 0) {
          throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
        }
        const order = orderRes.rows[0];
        if (order.rider_id !== null || order.status !== 'READY') {
          throw new AppError(
            409,
            'ORDER_ALREADY_ASSIGNED',
            'Order is already assigned or no longer ready for dispatch'
          );
        }

        await client.query(
          `UPDATE offers
           SET status = 'ACCEPTED', responded_at = NOW()
           WHERE id = $1`,
          [offerId]
        );

        const updatedRiderRes = await client.query(
          `UPDATE riders
           SET active_orders_count = active_orders_count + 1
           WHERE id = $1
           RETURNING active_orders_count, capacity`,
          [riderId]
        );

        const updatedOrderRes = await client.query(
          `UPDATE orders
           SET rider_id = $1
           WHERE id = $2
           RETURNING *`,
          [riderId, order.id]
        );

        return {
          offer_id: offerId,
          rider: updatedRiderRes.rows[0],
          order: updatedOrderRes.rows[0],
        };
      });
    } catch (err) {
      if (err?.code === '23505') {
        throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order was already assigned to another rider');
      }
      if (err?.code === '23514') {
        throw new AppError(409, 'CAPACITY_FULL', 'Rider capacity constraint exceeded');
      }
      throw err;
    }

    const { order } = result;

    // Update Redis only after Postgres commits so listeners never see phantom assignments
    await setRiderActiveOrder(riderId, order.id);
    await setOrderMeta(order.id, {
      status: order.status,
      pickup_lat: Number(order.pickup_lat),
      pickup_lng: Number(order.pickup_lng),
      drop_lat: Number(order.drop_lat),
      drop_lng: Number(order.drop_lng),
    });

    const riderPos = await getRiderPosition(riderId);
    await publishOrderTrack(order.id, {
      type: 'status',
      order_id: order.id,
      rider_id: riderId,
      status: order.status,
      lat: riderPos?.lat ?? null,
      lng: riderPos?.lng ?? null,
      eta_seconds: computeOrderEtaSeconds(order, riderPos),
      ts: new Date().toISOString(),
    });

    return res.json({
      offer_id: result.offer_id,
      order_id: order.id,
      rider_id: riderId,
      status: order.status,
      active_orders_count: result.rider.active_orders_count,
      capacity: result.rider.capacity,
    });
  })
);

export default router;
