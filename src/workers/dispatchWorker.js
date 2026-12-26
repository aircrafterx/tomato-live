import { Queue, Worker } from 'bullmq';
import { env } from '../config/env.js';
import { pool, withTransaction } from '../db/pool.js';
import { createQueueConnection } from '../redis/client.js';
import { findNearbyAliveRiders } from '../redis/geo.js';

export const DISPATCH_QUEUE_NAME = 'dispatch';
export const OFFER_TIMEOUT_QUEUE_NAME = 'offer-timeout';

let dispatchQueue = null;
let offerTimeoutQueue = null;
let dispatchWorker = null;
let offerTimeoutWorker = null;

function ensureQueues() {
  if (!dispatchQueue) {
    dispatchQueue = new Queue(DISPATCH_QUEUE_NAME, {
      connection: createQueueConnection('dispatch-queue'),
      skipVersionCheck: true,
      defaultJobOptions: {
        removeOnComplete: 1000,
        removeOnFail: 1000,
      },
    });
  }
  if (!offerTimeoutQueue) {
    offerTimeoutQueue = new Queue(OFFER_TIMEOUT_QUEUE_NAME, {
      connection: createQueueConnection('offer-timeout-queue'),
      skipVersionCheck: true,
      defaultJobOptions: {
        removeOnComplete: 1000,
        removeOnFail: 1000,
      },
    });
  }
  return { dispatchQueue, offerTimeoutQueue };
}

export async function enqueueDispatch(orderId) {
  const { dispatchQueue: queue } = ensureQueues();
  await queue.add('dispatch-order', { order_id: orderId });
}

export async function enqueueOfferTimeout(offerId, orderId, delayMs = env.offerTtlSeconds * 1000) {
  const { offerTimeoutQueue: queue } = ensureQueues();
  await queue.add(
    'expire-offer',
    { offer_id: offerId, order_id: orderId },
    {
      delay: delayMs,
      jobId: `offer-timeout-${offerId}`,
    }
  );
}

// Keep nearby Redis distance ordering when filtering eligible riders in Postgres
async function findEligibleCandidateIds(orderId, nearbyRiders) {
  if (nearbyRiders.length === 0) return [];
  const candidateIds = nearbyRiders.map((r) => r.riderId);

  const { rows } = await pool.query(
    `SELECT r.id
     FROM riders r
     WHERE r.id = ANY($1::uuid[])
       AND r.active_orders_count < r.capacity
       AND NOT EXISTS (
         SELECT 1 FROM offers o
         WHERE o.order_id = $2
           AND o.rider_id = r.id
           AND o.status IN ('REJECTED', 'EXPIRED')
       )`,
    [candidateIds, orderId]
  );

  const eligibleSet = new Set(rows.map((r) => r.id));
  return candidateIds.filter((id) => eligibleSet.has(id));
}

async function processDispatchJob(job) {
  const { order_id: orderId } = job.data || {};
  if (!orderId) return { dispatched: false, reason: 'MISSING_ORDER_ID' };

  const orderRes = await pool.query(
    `SELECT id, status, rider_id, pickup_lat, pickup_lng
     FROM orders
     WHERE id = $1`,
    [orderId]
  );
  const order = orderRes.rows[0];
  if (!order || order.status !== 'READY' || order.rider_id !== null) {
    return { dispatched: false, reason: 'ORDER_NOT_DISPATCHABLE' };
  }

  // Search 5 km first; widen to 15 km if nobody nearby is alive and eligible
  let nearby = await findNearbyAliveRiders(
    Number(order.pickup_lat),
    Number(order.pickup_lng),
    env.dispatchSearchRadiusKm,
    25
  );
  let eligibleIds = await findEligibleCandidateIds(orderId, nearby);

  if (eligibleIds.length === 0) {
    nearby = await findNearbyAliveRiders(
      Number(order.pickup_lat),
      Number(order.pickup_lng),
      env.dispatchExpandedRadiusKm,
      25
    );
    eligibleIds = await findEligibleCandidateIds(orderId, nearby);
  }

  if (eligibleIds.length === 0) {
    return { dispatched: false, reason: 'NO_ELIGIBLE_RIDER' };
  }

  let createdOffer = null;

  try {
    createdOffer = await withTransaction(async (client) => {
      // Lock the order row so concurrent dispatch jobs cannot race on the same order
      const lockedOrderRes = await client.query(
        `SELECT id, status, rider_id
         FROM orders
         WHERE id = $1
         FOR UPDATE`,
        [orderId]
      );
      const lockedOrder = lockedOrderRes.rows[0];
      if (!lockedOrder || lockedOrder.status !== 'READY' || lockedOrder.rider_id !== null) {
        return null;
      }

      const activeOfferRes = await client.query(
        `SELECT id FROM offers
         WHERE order_id = $1 AND status IN ('PENDING', 'ACCEPTED')
         LIMIT 1`,
        [orderId]
      );
      if (activeOfferRes.rowCount > 0) {
        return null;
      }

      // Pick the closest candidate that still has spare capacity right now
      let chosenRiderId = null;
      for (const candidateId of eligibleIds) {
        const riderRes = await client.query(
          `SELECT id, active_orders_count, capacity
           FROM riders
           WHERE id = $1
           FOR UPDATE`,
          [candidateId]
        );
        const rider = riderRes.rows[0];
        if (rider && rider.active_orders_count < rider.capacity) {
          chosenRiderId = rider.id;
          break;
        }
      }

      if (!chosenRiderId) return null;

      const offerRes = await client.query(
        `INSERT INTO offers (order_id, rider_id, status, expires_at)
         VALUES ($1, $2, 'PENDING', NOW() + make_interval(secs => $3))
         RETURNING id, order_id, rider_id, status, expires_at`,
        [orderId, chosenRiderId, env.offerTtlSeconds]
      );
      return offerRes.rows[0];
    });
  } catch (err) {
    // Partial unique index caught a duplicate active offer; safe to treat as already dispatched
    if (err?.code === '23505') {
      return { dispatched: false, reason: 'ACTIVE_OFFER_EXISTS' };
    }
    throw err;
  }

  if (!createdOffer) {
    return { dispatched: false, reason: 'SKIPPED_AFTER_LOCK' };
  }

  // Only schedule the 30s expiry timer after the offer row is committed
  await enqueueOfferTimeout(createdOffer.id, createdOffer.order_id);
  return { dispatched: true, offer_id: createdOffer.id, rider_id: createdOffer.rider_id };
}

async function processOfferTimeoutJob(job) {
  const { offer_id: offerId, order_id: orderId } = job.data || {};
  if (!offerId) return { expired: false };

  const expiredOffer = await withTransaction(async (client) => {
    // Lock the offer row so timeout cannot overwrite a rider accept happening at the same instant
    const offerRes = await client.query(
      `SELECT id, order_id, status
       FROM offers
       WHERE id = $1
       FOR UPDATE`,
      [offerId]
    );
    const offer = offerRes.rows[0];
    if (!offer || offer.status !== 'PENDING') {
      return null;
    }

    const updated = await client.query(
      `UPDATE offers
       SET status = 'EXPIRED', responded_at = NOW()
       WHERE id = $1
       RETURNING id, order_id`,
      [offerId]
    );
    return updated.rows[0];
  });

  if (!expiredOffer) {
    return { expired: false };
  }

  // Move on to the next nearest eligible rider after the commit succeeds
  await enqueueDispatch(expiredOffer.order_id || orderId);
  return { expired: true, offer_id: expiredOffer.id, order_id: expiredOffer.order_id };
}

export function startWorkers() {
  ensureQueues();

  if (!dispatchWorker) {
    dispatchWorker = new Worker(DISPATCH_QUEUE_NAME, processDispatchJob, {
      connection: createQueueConnection('dispatch-worker'),
      concurrency: 10,
      skipVersionCheck: true,
    });
    dispatchWorker.on('failed', (job, err) => {
      console.error(`[worker:dispatch] Job ${job?.id} failed:`, err.message);
    });
  }

  if (!offerTimeoutWorker) {
    offerTimeoutWorker = new Worker(OFFER_TIMEOUT_QUEUE_NAME, processOfferTimeoutJob, {
      connection: createQueueConnection('offer-timeout-worker'),
      concurrency: 10,
      skipVersionCheck: true,
    });
    offerTimeoutWorker.on('failed', (job, err) => {
      console.error(`[worker:offer-timeout] Job ${job?.id} failed:`, err.message);
    });
  }

  console.log('[workers] Dispatch and offer-timeout workers started');
}

export async function closeWorkers() {
  const closers = [];
  if (dispatchWorker) {
    closers.push(dispatchWorker.close());
    dispatchWorker = null;
  }
  if (offerTimeoutWorker) {
    closers.push(offerTimeoutWorker.close());
    offerTimeoutWorker = null;
  }
  if (dispatchQueue) {
    closers.push(dispatchQueue.close());
    dispatchQueue = null;
  }
  if (offerTimeoutQueue) {
    closers.push(offerTimeoutQueue.close());
    offerTimeoutQueue = null;
  }
  await Promise.allSettled(closers);
}
