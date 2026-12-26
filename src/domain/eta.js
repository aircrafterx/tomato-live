import { env } from '../config/env.js';

const EARTH_RADIUS_KM = 6371;

function toRadians(deg) {
  return (deg * Math.PI) / 180;
}

export function haversineDistanceKm(lat1, lng1, lat2, lng2) {
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

export function estimateEtaSeconds(fromLat, fromLng, toLat, toLng, speedKmph = env.defaultAvgSpeedKmph) {
  if (
    !Number.isFinite(fromLat) ||
    !Number.isFinite(fromLng) ||
    !Number.isFinite(toLat) ||
    !Number.isFinite(toLng)
  ) {
    return null;
  }
  const distanceKm = haversineDistanceKm(fromLat, fromLng, toLat, toLng);
  const hours = distanceKm / Math.max(speedKmph, 1);
  return Math.max(0, Math.round(hours * 3600));
}

// Before pickup, rider heads to the restaurant; after pickup, rider heads to the customer
export function computeOrderEtaSeconds(order, riderPos) {
  if (!riderPos) return null;
  if (order.status === 'DELIVERED' || order.status === 'CANCELLED') return 0;

  const targetLat = order.status === 'PICKED_UP' ? Number(order.drop_lat) : Number(order.pickup_lat);
  const targetLng = order.status === 'PICKED_UP' ? Number(order.drop_lng) : Number(order.pickup_lng);
  return estimateEtaSeconds(riderPos.lat, riderPos.lng, targetLat, targetLng);
}
