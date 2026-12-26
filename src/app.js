import express from 'express';
import swaggerUi from 'swagger-ui-express';
import { pool } from './db/pool.js';
import { openApiSpec } from './docs/openapi.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { redis } from './redis/client.js';
import evalRouter from './routes/eval.js';
import ordersRouter from './routes/orders.js';
import { paymentWebhookHandler } from './routes/payments.js';
import ridersRouter from './routes/riders.js';
import supportRouter from './routes/support.js';

export function createApp() {
  const app = express();

  app.disable('x-powered-by');

  // Webhook MUST receive raw bytes BEFORE express.json() parses the body, or HMAC verification breaks
  app.post(
    '/api/payments/webhook',
    express.raw({ type: 'application/json', limit: '1mb' }),
    paymentWebhookHandler
  );

  app.use(express.json({ limit: '1mb' }));

  app.get('/health', async (_req, res) => {
    try {
      await Promise.all([pool.query('SELECT 1'), redis.ping()]);
      return res.json({ ok: true, postgres: 'up', redis: 'up' });
    } catch (err) {
      return res.status(503).json({
        ok: false,
        error: {
          code: 'DEPENDENCY_UNAVAILABLE',
          message: err.message,
        },
      });
    }
  });

  app.get('/docs.json', (_req, res) => res.json(openApiSpec));
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  app.use('/api/eval', evalRouter);
  app.use('/api/orders', ordersRouter);
  app.use('/api/riders', ridersRouter);
  app.use('/api/support', supportRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
