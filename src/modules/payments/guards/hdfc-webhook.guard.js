'use strict';

const crypto = require('crypto');
const config = require('../../../config');
const logger = require('../../../libs/logger');
const ApiError = require('../../../utils/ApiError');

/**
 * Creates an HDFC Webhook Authentication Guard middleware.
 * Verifies HTTP Basic Authentication headers against configured credentials
 * using constant-time comparison to prevent timing attacks.
 *
 * @param {Object} [options]
 * @param {string} [options.expectedUser] - Override expected webhook username (useful for testing)
 * @param {string} [options.expectedPass] - Override expected webhook password (useful for testing)
 * @returns {Function} Express middleware (req, res, next)
 */
function createHdfcWebhookGuard({ expectedUser, expectedPass } = {}) {
  return function hdfcWebhookGuard(req, _res, next) {
    const authHeader = req.headers.authorization || req.headers.Authorization;

    if (!authHeader || typeof authHeader !== 'string' || !authHeader.startsWith('Basic ')) {
      logger.warn('[HdfcWebhookGuard] Missing or malformed Authorization header on webhook request');
      return next(
        ApiError.unauthorized(
          'MISSING_WEBHOOK_CREDENTIALS',
          'Missing or invalid Basic Authorization header'
        )
      );
    }

    const targetUser = expectedUser !== undefined ? expectedUser : config.hdfc?.webhookUser;
    const targetPass = expectedPass !== undefined ? expectedPass : config.hdfc?.webhookPass;

    if (!targetUser || !targetPass) {
      logger.error('[HdfcWebhookGuard] HDFC webhook credentials not configured in environment');
      return next(
        ApiError.unauthorized(
          'WEBHOOK_UNCONFIGURED',
          'HDFC Webhook credentials are not configured on this server'
        )
      );
    }

    const base64Payload = authHeader.slice(6).trim();
    const credentials = Buffer.from(base64Payload, 'base64').toString('utf8');
    const colonIndex = credentials.indexOf(':');

    if (colonIndex === -1) {
      logger.warn('[HdfcWebhookGuard] Malformed Basic Auth payload (missing colon delimiter)');
      return next(
        ApiError.unauthorized('INVALID_WEBHOOK_CREDENTIALS', 'Invalid webhook credentials format')
      );
    }

    const user = credentials.substring(0, colonIndex);
    const pass = credentials.substring(colonIndex + 1);

    const userBuf = Buffer.from(user);
    const targetUserBuf = Buffer.from(targetUser);
    const passBuf = Buffer.from(pass);
    const targetPassBuf = Buffer.from(targetPass);

    const userMatches =
      userBuf.length === targetUserBuf.length && crypto.timingSafeEqual(userBuf, targetUserBuf);
    const passMatches =
      passBuf.length === targetPassBuf.length && crypto.timingSafeEqual(passBuf, targetPassBuf);

    if (!userMatches || !passMatches) {
      logger.warn(`[HdfcWebhookGuard] Webhook credentials mismatch for username: "${user}"`);
      return next(
        ApiError.unauthorized('INVALID_WEBHOOK_CREDENTIALS', 'Invalid webhook credentials')
      );
    }

    logger.info('[HdfcWebhookGuard] HDFC Webhook authenticated successfully');
    return next();
  };
}

const hdfcWebhookGuard = createHdfcWebhookGuard();

module.exports = {
  createHdfcWebhookGuard,
  hdfcWebhookGuard,
};
