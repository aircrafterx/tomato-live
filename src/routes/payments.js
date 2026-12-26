import crypto from 'node:crypto';
import { env } from '../config/env.js';
import { withTransaction } from '../db/pool.js';
import { AppError, asyncHandler } from '../middleware/errorHandler.js';
import { publishOrderTrack } from '../redis/geo.js';

const MAX_TIMESTAMP_DRIFT_SECONDS = 300;

function parseSignatureHeader(header) {
  if (!header || typeof header !== 'string') return null;

  const parts = header.split(',').map((s) => s.trim());
  let timestamp = null;
  let signature = null;

  for (const part of parts) {
    const eqIndex = part.indexOf('=');
    if (eqIndex === -1) continue;
    const key = part.slice(0, eqIndex).trim();
    const val = part.slice(eqIndex + 1).trim();
    if (key === 't') timestamp = val;
    if (key === 'v1') signature = val;
  }

  if (!timestamp || !signature || !/^\d+$/.test(timestamp)) return null;
  return { timestamp, signature };
}

function verifyWebhookSignature(rawBody, signatureHeader) {
  const parsed = parseSignatureHeader(signatureHeader);
  if (!parsed) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Missing or malformed X-Signature header');
  }

  const tsNum = Number.parseInt(parsed.timestamp, 10);
  const nowSec = Math.floor(Date.now() / 1000);
  // Reject stale or far-future timestamps to shrink the replay window
  if (Math.abs(nowSec - tsNum) > MAX_TIMESTAMP_DRIFT_SECONDS) {
    throw new AppError(401, 'SIGNATURE_EXPIRED', 'Webhook timestamp is outside the 300s tolerance window');
  }

  const signedPayload = `${parsed.timestamp}.${rawBody.toString('utf8')}`;
  const expectedHex = crypto
    .createHmac('sha256', env.webhookSecret)
    .update(signedPayload)
    .digest('hex');

  const expectedBuf = Buffer.from(expectedHex, 'utf8');
  const receivedBuf = Buffer.from(parsed.signature, 'utf8');

  // timingSafeEqual throws on length mismatch, so check byte lengths first
  if (expectedBuf.length !== receivedBuf.length || !crypto.timingSafeEqual(expectedBuf, receivedBuf)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook HMAC signature verification failed');
  }
}

// Mounted with express.raw({ type: 'application/json' }) BEFORE global express.json()
export const paymentWebhookHandler = asyncHandler(async (req, res) => {
  const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(String(req.body || ''), 'utf8');
  const signatureHeader = req.headers['x-signature'];

  verifyWebhookSignature(rawBody, signatureHeader);

  let event;
  try {
    event = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new AppError(400, 'INVALID_JSON', 'Webhook body is not valid JSON');
  }

  const eventId = event?.id;
  const eventType = event?.type;
  const orderId = event?.data?.order_id || event?.order_id;
  const rawAmount = event?.data?.amount ?? event?.amount ?? 0;
  const amount = Number(rawAmount);

  if (!eventId || !eventType || !orderId || !Number.isFinite(amount) || amount < 0) {
    throw new AppError(
      400,
      'INVALID_WEBHOOK_PAYLOAD',
      'Webhook payload must include id, type, order_id, and non-negative amount'
    );
  }

  const outcome = await withTransaction(async (client) => {
    const orderCheck = await client.query(`SELECT id, status, payment_status FROM orders WHERE id = $1 FOR UPDATE`, [
      orderId,
    ]);
    if (orderCheck.rowCount === 0) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order referenced by payment webhook does not exist');
    }
    const order = orderCheck.rows[0];

    // Unique event_id insert makes replayed webhook deliveries a safe no-op
    const paymentRes = await client.query(
      `INSERT INTO payments (event_id, order_id, type, amount)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING id`,
      [eventId, orderId, eventType, amount]
    );

    if (paymentRes.rowCount === 0) {
      return { duplicate: true, order };
    }

    let updatedOrder = order;
    if (eventType === 'payment.succeeded') {
      if (order.status === 'PLACED') {
        const resUpdate = await client.query(
          `UPDATE orders
           SET payment_status = 'PAID', status = 'ACCEPTED', accepted_at = NOW()
           WHERE id = $1
           RETURNING id, status, payment_status, rider_id`,
          [orderId]
        );
        updatedOrder = resUpdate.rows[0];

        await client.query(
          `INSERT INTO order_statuses (order_id, status, changed_by_role)
           VALUES ($1, 'ACCEPTED', 'system')`,
          [orderId]
        );
      } else {
        const resUpdate = await client.query(
          `UPDATE orders
           SET payment_status = 'PAID'
           WHERE id = $1
           RETURNING id, status, payment_status, rider_id`,
          [orderId]
        );
        updatedOrder = resUpdate.rows[0];
      }
    } else if (eventType === 'payment.failed') {
      const resUpdate = await client.query(
        `UPDATE orders
         SET payment_status = 'FAILED'
         WHERE id = $1
         RETURNING id, status, payment_status, rider_id`,
        [orderId]
      );
      updatedOrder = resUpdate.rows[0];
    }

    return { duplicate: false, order: updatedOrder };
  });

  if (!outcome.duplicate && eventType === 'payment.succeeded') {
    await publishOrderTrack(orderId, {
      type: 'status',
      order_id: orderId,
      rider_id: outcome.order.rider_id || null,
      status: outcome.order.status,
      lat: null,
      lng: null,
      eta_seconds: null,
      ts: new Date().toISOString(),
    });
  }

  return res.status(200).json({
    received: true,
    duplicate: outcome.duplicate,
    event_id: eventId,
    order_id: orderId,
    order_status: outcome.order.status,
    payment_status: outcome.order.payment_status,
  });
});
