import { redis } from './client.js';
import { env } from '../config/env.js';

export const RIDERS_GEO_KEY = 'riders:geo';
export const riderAliveKey = (riderId) => `rider:alive:${riderId}`;
export const riderActiveOrderKey = (riderId) => `rider:active_order:${riderId}`;
export const orderTrackChannel = (orderId) => `order:track:${orderId}`;
export const orderMetaKey = (orderId) => `order:meta:${orderId}`;

// Update rider GPS + refresh 60s heartbeat in one round trip
export async function updateRiderLocation(riderId, lat, lng, ttlSeconds = env.riderAliveTtlSeconds) {
  const pipeline = redis.pipeline();
  // Note: Redis GEOADD always expects longitude first, then latitude
  pipeline.geoadd(RIDERS_GEO_KEY, lng, lat, riderId);
  pipeline.set(riderAliveKey(riderId), '1', 'EX', ttlSeconds);
  await pipeline.exec();
}

export async function getRiderPosition(riderId) {
  const [pos] = await redis.geopos(RIDERS_GEO_KEY, riderId);
  if (!pos) return null;
  const lng = Number(pos[0]);
  const lat = Number(pos[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return { lat, lng };
}

export async function isRiderAlive(riderId) {
  const val = await redis.get(riderAliveKey(riderId));
  return val === '1';
}

// Uses GEORADIUS (NOT GEOSEARCH) for compatibility with Redis 5.0.14.1 on Windows
export async function findNearbyAliveRiders(lat, lng, radiusKm, count = 25) {
  const raw = await redis.georadius(
    RIDERS_GEO_KEY,
    lng,
    lat,
    radiusKm,
    'km',
    'WITHDIST',
    'ASC',
    'COUNT',
    count
  );

  if (!raw || raw.length === 0) return [];

  const candidates = raw.map(([riderId, distStr]) => ({
    riderId,
    distanceKm: Number.parseFloat(distStr),
  }));

  const aliveValues = await redis.mget(candidates.map((c) => riderAliveKey(c.riderId)));
  return candidates.filter((_, idx) => aliveValues[idx] === '1');
}

export async function setRiderActiveOrder(riderId, orderId) {
  await redis.set(riderActiveOrderKey(riderId), orderId);
}

export async function getRiderActiveOrder(riderId) {
  return redis.get(riderActiveOrderKey(riderId));
}

// Only clear active_order if it still points to this order so multi-order riders don't lose tracking
export async function clearRiderActiveOrderIfMatches(riderId, orderId) {
  const lua = `
    if redis.call("GET", KEYS[1]) == ARGV[1] then
      return redis.call("DEL", KEYS[1])
    end
    return 0
  `;
  await redis.eval(lua, 1, riderActiveOrderKey(riderId), orderId);
}

// Lightweight Redis copy of destination coords so 5s rider GPS pings don't have to hit Postgres
export async function setOrderMeta(orderId, meta) {
  await redis.set(orderMetaKey(orderId), JSON.stringify(meta), 'EX', 6 * 60 * 60);
}

export async function getOrderMeta(orderId) {
  const raw = await redis.get(orderMetaKey(orderId));
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function clearOrderMeta(orderId) {
  await redis.del(orderMetaKey(orderId));
}

export async function publishOrderTrack(orderId, payload) {
  await redis.publish(orderTrackChannel(orderId), JSON.stringify(payload));
}
