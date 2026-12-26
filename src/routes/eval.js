import { Router } from 'express';
import { z } from 'zod';
import { env } from '../config/env.js';
import { withTransaction } from '../db/pool.js';
import { signActorToken } from '../middleware/auth.js';
import { AppError, asyncHandler } from '../middleware/errorHandler.js';
import { validate } from '../middleware/validate.js';
import { updateRiderLocation } from '../redis/geo.js';

const router = Router();

const seedActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(20).default(2),
});

// Tiny coordinate jitter (~0 to 300m) so seeded actors are spread around the target point
function jitterCoord(base, maxDegrees = 0.003) {
  return Number((base + (Math.random() - 0.5) * 2 * maxDegrees).toFixed(6));
}

router.post(
  '/actors',
  validate(seedActorsSchema),
  asyncHandler(async (req, res) => {
    if (!env.enableEvalHooks) {
      throw new AppError(404, 'EVAL_HOOKS_DISABLED', 'Eval hooks are disabled in this environment');
    }

    const { riders: riderCount, restaurants: restCount, customers: custCount, near, rider_capacity: capacity } =
      req.body;

    const seeded = await withTransaction(async (client) => {
      const riders = [];
      for (let i = 0; i < riderCount; i += 1) {
        const name = `Eval Rider ${i + 1}`;
        const { rows } = await client.query(
          `INSERT INTO riders (name, capacity, active_orders_count)
           VALUES ($1, $2, 0)
           RETURNING id, capacity`,
          [name, capacity]
        );
        riders.push({
          id: rows[0].id,
          capacity: rows[0].capacity,
          lat: jitterCoord(near.lat),
          lng: jitterCoord(near.lng),
        });
      }

      const restaurants = [];
      for (let i = 0; i < restCount; i += 1) {
        const name = `Eval Restaurant ${i + 1}`;
        const lat = jitterCoord(near.lat, 0.002);
        const lng = jitterCoord(near.lng, 0.002);
        const { rows } = await client.query(
          `INSERT INTO restaurants (name, lat, lng)
           VALUES ($1, $2, $3)
           RETURNING id`,
          [name, lat, lng]
        );
        restaurants.push({ id: rows[0].id });
      }

      const customers = [];
      for (let i = 0; i < custCount; i += 1) {
        const name = `Eval Customer ${i + 1}`;
        const { rows } = await client.query(
          `INSERT INTO customers (name)
           VALUES ($1)
           RETURNING id`,
          [name]
        );
        customers.push({ id: rows[0].id });
      }

      return { riders, restaurants, customers };
    });

    // Put seeded riders straight into Redis GEO + alive heartbeat so dispatch sees them immediately
    await Promise.all(
      seeded.riders.map((rider) => updateRiderLocation(rider.id, rider.lat, rider.lng))
    );

    res.status(201).json({
      riders: seeded.riders.map((r) => ({
        id: r.id,
        token: signActorToken(r.id, 'rider'),
        capacity: r.capacity,
      })),
      restaurants: seeded.restaurants.map((r) => ({
        id: r.id,
        token: signActorToken(r.id, 'restaurant'),
      })),
      customers: seeded.customers.map((c) => ({
        id: c.id,
        token: signActorToken(c.id, 'customer'),
      })),
    });
  })
);

export default router;
