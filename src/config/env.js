import dotenv from 'dotenv';

dotenv.config();

function toInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function toFloat(value, fallback) {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export const env = {
  port: toInt(process.env.PORT, 3000),
  nodeEnv: process.env.NODE_ENV || 'development',

  jwtSecret: process.env.JWT_SECRET || 'dev_jwt_secret_change_me_in_prod',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '24h',

  enableEvalHooks: process.env.ENABLE_EVAL_HOOKS === 'true',

  databaseUrl:
    process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/tomato_live',
  redisUrl: process.env.REDIS_URL || 'redis://127.0.0.1:6379',

  webhookSecret: process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test',

  openAiApiKey: process.env.OPENAI_API_KEY || '',
  openAiModel: process.env.OPENAI_MODEL || 'gpt-4o-mini',
  geminiApiKey: process.env.GEMINI_API_KEY || '',
  geminiModel: process.env.GEMINI_MODEL || 'gemini-2.0-flash',

  offerTtlSeconds: toInt(process.env.OFFER_TTL_SECONDS, 30),
  riderAliveTtlSeconds: toInt(process.env.RIDER_ALIVE_TTL_SECONDS, 60),
  dispatchSearchRadiusKm: toFloat(process.env.DISPATCH_SEARCH_RADIUS_KM, 5),
  dispatchExpandedRadiusKm: toFloat(process.env.DISPATCH_EXPANDED_RADIUS_KM, 15),
  defaultAvgSpeedKmph: toFloat(process.env.DEFAULT_AVG_SPEED_KMPH, 25),
};
