import Redis from 'ioredis';
import { env } from '../config/env.js';

function createRedisConnection(label) {
  const client = new Redis(env.redisUrl, {
    // BullMQ requires maxRetriesPerRequest: null on blocking worker connections
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
  });

  client.on('error', (err) => {
    console.error(`[redis:${label}] Error:`, err.message);
  });

  return client;
}

export const redis = createRedisConnection('main');

// Separate connection used by BullMQ queues/workers so blocking commands never stall app queries
export function createQueueConnection(label = 'queue') {
  return createRedisConnection(label);
}

// Dedicated Pub/Sub subscriber client per SSE stream (a subscribed client cannot run normal commands)
export function createSubscriber(label = 'sub') {
  return createRedisConnection(label);
}
