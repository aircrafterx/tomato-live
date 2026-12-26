export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '1.0.0',
    description:
      'Order dispatch and live rider tracking backend built with Node.js, Express, PostgreSQL, Redis 5 (GEORADIUS), and BullMQ.',
  },
  servers: [{ url: 'http://localhost:3000', description: 'Local server' }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    schemas: {
      ErrorResponse: {
        type: 'object',
        properties: {
          error: {
            type: 'object',
            properties: {
              code: { type: 'string', example: 'VALIDATION_ERROR' },
              message: { type: 'string', example: 'Clear human-readable message' },
            },
            required: ['code', 'message'],
          },
        },
      },
    },
  },
  paths: {
    '/health': {
      get: {
        summary: 'Check API, Postgres, and Redis health',
        responses: {
          200: { description: 'Service is healthy' },
          503: { description: 'Dependency unavailable' },
        },
      },
    },
    '/api/eval/actors': {
      post: {
        summary: 'Seed test riders, restaurants, and customers (requires ENABLE_EVAL_HOOKS=true)',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['near'],
                properties: {
                  riders: { type: 'integer', default: 5 },
                  restaurants: { type: 'integer', default: 2 },
                  customers: { type: 'integer', default: 2 },
                  rider_capacity: { type: 'integer', default: 2 },
                  near: {
                    type: 'object',
                    required: ['lat', 'lng'],
                    properties: {
                      lat: { type: 'number', example: 12.9716 },
                      lng: { type: 'number', example: 77.5946 },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          201: { description: 'Actors seeded with JWT tokens' },
          404: { description: 'Eval hooks disabled' },
        },
      },
    },
    '/api/orders': {
      post: {
        summary: 'Create an idempotent order',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: true,
            schema: { type: 'string' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['restaurant_id', 'drop_lat', 'drop_lng'],
                properties: {
                  restaurant_id: { type: 'string', format: 'uuid' },
                  total: { type: 'number', example: 320.5 },
                  pickup_lat: { type: 'number' },
                  pickup_lng: { type: 'number' },
                  drop_lat: { type: 'number', example: 12.978 },
                  drop_lng: { type: 'number', example: 77.601 },
                },
              },
            },
          },
        },
        responses: {
          201: { description: 'Order created (or replayed idempotently)' },
          400: { description: 'Missing Idempotency-Key or invalid payload' },
          422: { description: 'Idempotency-Key reused with different request body' },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        summary: 'Get order details',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          200: { description: 'Order details' },
          403: { description: 'Forbidden' },
          404: { description: 'Order not found' },
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        summary: 'Transition order state (triggers async dispatch on READY)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: {
                    type: 'string',
                    enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
                  },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Order updated' },
          409: { description: 'Illegal transition or payment required' },
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        summary: 'Subscribe to live order tracking via Server-Sent Events (SSE)',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          {
            name: 'token',
            in: 'query',
            required: false,
            description: 'JWT fallback for browser EventSource',
            schema: { type: 'string' },
          },
        ],
        responses: {
          200: { description: 'SSE event stream (snapshot, location, status)' },
          401: { description: 'Unauthorized' },
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        summary: 'Update rider live GPS coordinates in Redis and broadcast ETA if assigned',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['lat', 'lng'],
                properties: {
                  lat: { type: 'number', example: 12.9718 },
                  lng: { type: 'number', example: 77.5948 },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Location updated in Redis' },
        },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        summary: 'List active non-expired PENDING offers for a rider',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          200: { description: 'List of active offers' },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        summary: 'Atomically accept a dispatch offer (locks offer -> rider -> order)',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        responses: {
          200: { description: 'Offer accepted and order assigned' },
          409: { description: 'OFFER_EXPIRED, CAPACITY_FULL, or ORDER_ALREADY_ASSIGNED' },
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        summary: 'HMAC-verified idempotent payment webhook',
        parameters: [
          {
            name: 'X-Signature',
            in: 'header',
            required: true,
            description: 't=<unix_seconds>,v1=<hex hmac-sha256(secret, "<t>.<raw_body>")>',
            schema: { type: 'string' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['id', 'type', 'data'],
                properties: {
                  id: { type: 'string', example: 'evt_123' },
                  type: { type: 'string', example: 'payment.succeeded' },
                  data: {
                    type: 'object',
                    properties: {
                      order_id: { type: 'string', format: 'uuid' },
                      amount: { type: 'number', example: 320.5 },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Webhook processed (or deduplicated)' },
          401: { description: 'Invalid or expired signature' },
        },
      },
    },
    '/api/support/ask': {
      post: {
        summary: 'Grounded AI support assistant backed by live Postgres and Redis reads',
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['order_id', 'question'],
                properties: {
                  order_id: { type: 'string', format: 'uuid' },
                  question: { type: 'string', example: 'Where is my order?' },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Grounded support reply with delay classification' },
          403: { description: 'Forbidden' },
          404: { description: 'Order not found' },
        },
      },
    },
  },
};
