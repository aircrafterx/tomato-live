import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { AppError } from './errorHandler.js';

export const ALLOWED_ROLES = ['customer', 'restaurant', 'rider', 'admin'];

export function signActorToken(id, role) {
  if (!ALLOWED_ROLES.includes(role)) {
    throw new Error(`Invalid role: ${role}`);
  }
  return jwt.sign({ sub: id, role }, env.jwtSecret, { expiresIn: env.jwtExpiresIn });
}

function extractToken(req, { allowQueryToken = false } = {}) {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }

  // Browser EventSource cannot set custom Authorization headers, so SSE allows ?token=
  if (allowQueryToken && typeof req.query.token === 'string' && req.query.token.trim()) {
    return req.query.token.trim();
  }

  return null;
}

export function authenticate({ allowQueryToken = false } = {}) {
  return (req, _res, next) => {
    const token = extractToken(req, { allowQueryToken });
    if (!token) {
      return next(new AppError(401, 'UNAUTHORIZED', 'Missing authentication token'));
    }

    try {
      const payload = jwt.verify(token, env.jwtSecret);
      const id = payload.sub || payload.id;
      const role = payload.role;

      if (!id || !ALLOWED_ROLES.includes(role)) {
        return next(new AppError(401, 'INVALID_TOKEN', 'Token payload is missing valid id or role'));
      }

      req.user = { id, role };
      return next();
    } catch (err) {
      const message =
        err.name === 'TokenExpiredError'
          ? 'Authentication token has expired'
          : 'Invalid authentication token';
      return next(new AppError(401, 'INVALID_TOKEN', message));
    }
  };
}

export function requireRole(...roles) {
  return (req, _res, next) => {
    if (!req.user) {
      return next(new AppError(401, 'UNAUTHORIZED', 'Authentication required'));
    }
    if (!roles.includes(req.user.role)) {
      return next(new AppError(403, 'FORBIDDEN', 'You do not have permission for this action'));
    }
    return next();
  };
}
