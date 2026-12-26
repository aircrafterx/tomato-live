import { Router } from 'express';
import { z } from 'zod';
import { env } from '../config/env.js';
import { pool } from '../db/pool.js';
import { computeOrderEtaSeconds } from '../domain/eta.js';
import { authenticate } from '../middleware/auth.js';
import { AppError, asyncHandler } from '../middleware/errorHandler.js';
import { validate } from '../middleware/validate.js';
import { getRiderPosition, isRiderAlive } from '../redis/geo.js';

const router = Router();

const askSchema = z.object({
  order_id: z.string().uuid(),
  question: z.string().min(1).max(1000),
});

async function getOrderStatus(orderId) {
  const { rows } = await pool.query(
    `SELECT id, customer_id, restaurant_id, rider_id, status, payment_status, total,
            pickup_lat, pickup_lng, drop_lat, drop_lng,
            created_at, accepted_at, ready_at, picked_up_at, delivered_at, cancelled_at
     FROM orders
     WHERE id = $1`,
    [orderId]
  );
  if (rows.length === 0) return null;

  const order = rows[0];
  const historyRes = await pool.query(
    `SELECT status, changed_by_role, created_at
     FROM order_statuses
     WHERE order_id = $1
     ORDER BY created_at ASC`,
    [orderId]
  );

  return {
    order_id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    rider_id: order.rider_id,
    total: Number(order.total),
    created_at: order.created_at,
    accepted_at: order.accepted_at,
    ready_at: order.ready_at,
    picked_up_at: order.picked_up_at,
    delivered_at: order.delivered_at,
    cancelled_at: order.cancelled_at,
    history: historyRes.rows,
  };
}

async function getRiderEta(orderId) {
  const { rows } = await pool.query(
    `SELECT id, status, rider_id, pickup_lat, pickup_lng, drop_lat, drop_lng
     FROM orders
     WHERE id = $1`,
    [orderId]
  );
  if (rows.length === 0) return null;
  const order = rows[0];

  if (!order.rider_id) {
    return {
      order_id: order.id,
      rider_assigned: false,
      rider_id: null,
      rider_online: false,
      lat: null,
      lng: null,
      eta_seconds: null,
    };
  }

  const [pos, alive] = await Promise.all([
    getRiderPosition(order.rider_id),
    isRiderAlive(order.rider_id),
  ]);

  return {
    order_id: order.id,
    rider_assigned: true,
    rider_id: order.rider_id,
    rider_online: alive,
    lat: pos?.lat ?? null,
    lng: pos?.lng ?? null,
    eta_seconds: computeOrderEtaSeconds(order, pos),
  };
}

function minutesSince(dateValue) {
  if (!dateValue) return 0;
  return (Date.now() - new Date(dateValue).getTime()) / 60000;
}

async function classifyDelayReason(orderId) {
  const statusData = await getOrderStatus(orderId);
  if (!statusData) return null;
  const etaData = await getRiderEta(orderId);

  let reason = 'ON_TIME';
  let explanation = `Order is currently ${statusData.status} and progressing normally.`;

  if (statusData.status === 'PLACED' && minutesSince(statusData.created_at) > 2) {
    reason = 'PAYMENT_PENDING';
    explanation = `Order has been in PLACED for ${minutesSince(statusData.created_at).toFixed(1)} minutes awaiting payment confirmation.`;
  } else if (statusData.status === 'ACCEPTED' && minutesSince(statusData.accepted_at || statusData.created_at) > 15) {
    reason = 'RESTAURANT_PREP_DELAY';
    explanation = `Order has been in ACCEPTED for ${minutesSince(statusData.accepted_at || statusData.created_at).toFixed(1)} minutes without moving to READY.`;
  } else if (
    statusData.status === 'READY' &&
    !statusData.rider_id &&
    minutesSince(statusData.ready_at || statusData.accepted_at || statusData.created_at) > 3
  ) {
    reason = 'NO_RIDER_AVAILABLE';
    explanation = `Order has been READY for ${minutesSince(statusData.ready_at || statusData.accepted_at || statusData.created_at).toFixed(1)} minutes with no rider assigned yet.`;
  } else if (statusData.status === 'PICKED_UP') {
    const elapsedSec = minutesSince(statusData.picked_up_at) * 60;
    const etaSec = etaData?.eta_seconds;
    if (Number.isFinite(etaSec) && elapsedSec > etaSec && etaSec > 0) {
      reason = 'TRAFFIC_OR_ROUTE_DELAY';
      explanation = `Rider picked up the order ${Math.round(elapsedSec / 60)}m ago and estimated remaining travel time is ${Math.ceil(etaSec / 60)}m.`;
    }
  }

  return {
    order_id: orderId,
    delay_reason: reason,
    explanation,
    status: statusData.status,
    payment_status: statusData.payment_status,
    rider_id: statusData.rider_id,
    eta_seconds: etaData?.eta_seconds ?? null,
  };
}

const TOOL_SPECS = [
  {
    name: 'getOrderStatus',
    description: 'Fetch the live order status, payment status, timestamps, and status audit history from PostgreSQL.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string' } },
      required: ['order_id'],
    },
  },
  {
    name: 'getRiderEta',
    description: 'Fetch the assigned rider location, online status, and Haversine ETA from Redis.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string' } },
      required: ['order_id'],
    },
  },
  {
    name: 'classifyDelayReason',
    description: 'Deterministically classify whether an order is ON_TIME, PAYMENT_PENDING, RESTAURANT_PREP_DELAY, NO_RIDER_AVAILABLE, or TRAFFIC_OR_ROUTE_DELAY.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string' } },
      required: ['order_id'],
    },
  },
];

async function runTool(name, orderId) {
  if (name === 'getOrderStatus') return getOrderStatus(orderId);
  if (name === 'getRiderEta') return getRiderEta(orderId);
  if (name === 'classifyDelayReason') return classifyDelayReason(orderId);
  return { error: `Unknown tool: ${name}` };
}

function buildDeterministicAnswer(statusData, etaData, delayData) {
  const parts = [
    `Order ${statusData.order_id} is currently ${statusData.status} (payment: ${statusData.payment_status}).`,
  ];

  if (etaData?.rider_assigned) {
    const onlineText = etaData.rider_online ? 'online' : 'offline';
    const etaText =
      etaData.eta_seconds !== null
        ? `Estimated ETA is ${Math.max(1, Math.ceil(etaData.eta_seconds / 60))} min (${etaData.eta_seconds}s).`
        : 'Live GPS coordinates are not available yet.';
    parts.push(`Assigned rider ${etaData.rider_id} is ${onlineText}. ${etaText}`);
  } else if (statusData.status !== 'DELIVERED' && statusData.status !== 'CANCELLED') {
    parts.push('No rider is assigned yet.');
  }

  parts.push(`Delay check: ${delayData.delay_reason} — ${delayData.explanation}`);
  return parts.join(' ');
}

async function askWithOpenAI(orderId, question) {
  const toolsUsed = [];
  const messages = [
    {
      role: 'system',
      content:
        'You are Tomato Live support. Answer strictly using tool results. Never invent an order status, ETA, or delay reason.',
    },
    {
      role: 'user',
      content: `Order ID: ${orderId}\nCustomer question: ${question}`,
    },
  ];

  const tools = TOOL_SPECS.map((t) => ({ type: 'function', function: t }));

  for (let round = 0; round < 3; round += 1) {
    const resp = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.openAiApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: env.openAiModel,
        messages,
        tools,
        tool_choice: round === 0 ? 'auto' : 'auto',
      }),
    });

    if (!resp.ok) {
      throw new Error(`OpenAI API returned HTTP ${resp.status}`);
    }

    const data = await resp.json();
    const message = data.choices?.[0]?.message;
    if (!message) throw new Error('OpenAI returned empty response');

    messages.push(message);

    if (!message.tool_calls || message.tool_calls.length === 0) {
      return { answer: message.content || '', toolsUsed };
    }

    for (const call of message.tool_calls) {
      const fnName = call.function?.name;
      // Always bind tool execution to the authorized orderId so prompts cannot probe other orders
      const toolResult = await runTool(fnName, orderId);
      toolsUsed.push(fnName);
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: JSON.stringify(toolResult),
      });
    }
  }

  return null;
}

async function askWithGemini(orderId, question) {
  const toolsUsed = [];
  const contents = [
    {
      role: 'user',
      parts: [
        {
          text: `You are Tomato Live support. Answer strictly using the provided tools and never invent a status or ETA.\nOrder ID: ${orderId}\nQuestion: ${question}`,
        },
      ],
    },
  ];

  const tools = [
    {
      functionDeclarations: TOOL_SPECS.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: {
          type: 'OBJECT',
          properties: { order_id: { type: 'STRING' } },
          required: ['order_id'],
        },
      })),
    },
  ];

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    env.geminiModel
  )}:generateContent?key=${encodeURIComponent(env.geminiApiKey)}`;

  for (let round = 0; round < 3; round += 1) {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents, tools }),
    });

    if (!resp.ok) {
      throw new Error(`Gemini API returned HTTP ${resp.status}`);
    }

    const data = await resp.json();
    const parts = data.candidates?.[0]?.content?.parts || [];
    const fnCalls = parts.filter((p) => p.functionCall);

    if (fnCalls.length === 0) {
      const text = parts.map((p) => p.text).filter(Boolean).join('\n').trim();
      return { answer: text, toolsUsed };
    }

    contents.push({ role: 'model', parts });

    const responseParts = [];
    for (const part of fnCalls) {
      const { name } = part.functionCall;
      const toolResult = await runTool(name, orderId);
      toolsUsed.push(name);
      responseParts.push({
        functionResponse: {
          name,
          response: { result: toolResult },
        },
      });
    }
    contents.push({ role: 'user', parts: responseParts });
  }

  return null;
}

// POST /api/support/ask
router.post(
  '/ask',
  authenticate(),
  validate(askSchema),
  asyncHandler(async (req, res) => {
    const { order_id: orderId, question } = req.body;

    const { rows } = await pool.query(
      `SELECT id, customer_id, restaurant_id FROM orders WHERE id = $1`,
      [orderId]
    );
    if (rows.length === 0) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }

    const order = rows[0];
    const isAllowed =
      req.user.role === 'admin' ||
      (req.user.role === 'customer' && order.customer_id === req.user.id) ||
      (req.user.role === 'restaurant' && order.restaurant_id === req.user.id);

    if (!isAllowed) {
      throw new AppError(403, 'FORBIDDEN', 'You do not have permission to ask about this order');
    }

    // Always gather real grounded state from Postgres + Redis
    const [statusData, etaData, delayData] = await Promise.all([
      getOrderStatus(orderId),
      getRiderEta(orderId),
      classifyDelayReason(orderId),
    ]);

    let answer = null;
    let provider = 'deterministic';
    let toolsUsed = ['getOrderStatus', 'getRiderEta', 'classifyDelayReason'];

    if (env.openAiApiKey) {
      try {
        const llm = await askWithOpenAI(orderId, question);
        if (llm?.answer) {
          answer = llm.answer;
          provider = 'openai';
          toolsUsed = llm.toolsUsed.length ? llm.toolsUsed : toolsUsed;
        }
      } catch (err) {
        console.warn('[support] OpenAI call failed, falling back to deterministic reply:', err.message);
      }
    } else if (env.geminiApiKey) {
      try {
        const llm = await askWithGemini(orderId, question);
        if (llm?.answer) {
          answer = llm.answer;
          provider = 'gemini';
          toolsUsed = llm.toolsUsed.length ? llm.toolsUsed : toolsUsed;
        }
      } catch (err) {
        console.warn('[support] Gemini call failed, falling back to deterministic reply:', err.message);
      }
    }

    if (!answer) {
      answer = buildDeterministicAnswer(statusData, etaData, delayData);
    }

    return res.json({
      order_id: orderId,
      answer,
      delay_reason: delayData.delay_reason,
      provider,
      tools_used: toolsUsed,
      data: {
        status: statusData,
        eta: etaData,
        delay: delayData,
      },
    });
  })
);

export default router;
