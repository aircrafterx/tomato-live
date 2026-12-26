import { AppError } from '../middleware/errorHandler.js';

export const ORDER_STATUSES = [
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
];

const ALLOWED_TRANSITIONS = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

const STATUS_TIMESTAMP_COLUMN = {
  ACCEPTED: 'accepted_at',
  READY: 'ready_at',
  PICKED_UP: 'picked_up_at',
  DELIVERED: 'delivered_at',
  CANCELLED: 'cancelled_at',
};

export function canTransition(fromStatus, toStatus) {
  const allowed = ALLOWED_TRANSITIONS[fromStatus] || [];
  return allowed.includes(toStatus);
}

export function assertValidTransition(order, toStatus) {
  if (!ORDER_STATUSES.includes(toStatus)) {
    throw new AppError(400, 'INVALID_STATUS', `Unknown order status: ${toStatus}`);
  }

  if (!canTransition(order.status, toStatus)) {
    throw new AppError(
      409,
      'INVALID_STATE_TRANSITION',
      `Cannot transition order from ${order.status} to ${toStatus}`
    );
  }

  // Orders cannot be accepted until payment has settled
  if (order.status === 'PLACED' && toStatus === 'ACCEPTED' && order.payment_status !== 'PAID') {
    throw new AppError(
      409,
      'PAYMENT_REQUIRED',
      'Order cannot move to ACCEPTED until payment_status is PAID'
    );
  }
}

export function getStatusTimestampColumn(status) {
  return STATUS_TIMESTAMP_COLUMN[status] || null;
}

export function isTerminalStatus(status) {
  return status === 'DELIVERED' || status === 'CANCELLED';
}
