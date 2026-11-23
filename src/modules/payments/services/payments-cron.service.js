'use strict';

const { prisma: defaultPrisma } = require('../../../database');
const { paymentStateService: defaultPaymentState } = require('./payment-state.service');
const { PAYMENT_STATUS } = require('../constants/payment.constants');
const logger = require('../../../libs/logger');

const DEFAULT_ABANDONED_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const DEFAULT_CRON_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes

/**
 * PaymentsCronService (PAY-19)
 * Handles automatic background expiration of abandoned payment sessions.
 * Queries CREATED payments older than 24 hours and transitions them to FAILED / EXPIRED.
 */
class PaymentsCronService {
  /**
   * @param {Object} [deps]
   * @param {Object} [deps.prismaClient]
   * @param {Object} [deps.paymentStateService]
   */
  constructor({ prismaClient = defaultPrisma, paymentStateService = defaultPaymentState } = {}) {
    this.prisma = prismaClient;
    this.paymentState = paymentStateService;
    this.timerId = null;
    this.isRunning = false;
  }

  /**
   * Identifies and marks abandoned payment sessions as expired.
   *
   * @param {Object} [options]
   * @param {number} [options.ttlMs=86400000] - Session validity duration in milliseconds (default 24h)
   * @param {Date} [options.now=new Date()] - Reference point for time calculations
   * @returns {Promise<{ expiredCount: number, expiredPaymentIds: string[] }>}
   */
  async expireAbandonedPayments({ ttlMs = DEFAULT_ABANDONED_TTL_MS, now = new Date() } = {}) {
    const cutoff = new Date(now.getTime() - ttlMs);

    logger.info(`[PaymentsCron] Scanning for abandoned payment sessions created before ${cutoff.toISOString()}`);

    const abandonedPayments = await this.prisma.payment.findMany({
      where: {
        status: PAYMENT_STATUS.CREATED,
        createdAt: { lt: cutoff },
      },
      select: {
        id: true,
        orderId: true,
        createdAt: true,
      },
    });

    if (abandonedPayments.length === 0) {
      logger.info('[PaymentsCron] No abandoned payment sessions found.');
      return { expiredCount: 0, expiredPaymentIds: [] };
    }

    logger.info(`[PaymentsCron] Found ${abandonedPayments.length} abandoned sessions to expire.`);

    const expiredPaymentIds = [];

    for (const payment of abandonedPayments) {
      try {
        await this.paymentState.transition(payment.id, PAYMENT_STATUS.FAILED, {
          reason: 'SESSION_EXPIRED',
          failureReason: 'Abandoned order session expired after 24 hours',
          expiresAt: now,
        });

        expiredPaymentIds.push(payment.id);
        logger.info(`[PaymentsCron] Successfully expired abandoned payment ${payment.orderId} (${payment.id})`);
      } catch (err) {
        logger.error(`[PaymentsCron] Failed to expire payment ${payment.orderId} (${payment.id}): ${err.message}`, {
          error: err,
        });
      }
    }

    return {
      expiredCount: expiredPaymentIds.length,
      expiredPaymentIds,
    };
  }

  /**
   * Starts the cron interval timer.
   *
   * @param {Object} [options]
   * @param {number} [options.intervalMs=900000] - Interval between runs (default 15 mins)
   * @param {number} [options.ttlMs=86400000] - Session validity duration in milliseconds (default 24h)
   */
  start({ intervalMs = DEFAULT_CRON_INTERVAL_MS, ttlMs = DEFAULT_ABANDONED_TTL_MS } = {}) {
    if (this.isRunning) {
      logger.warn('[PaymentsCron] Payments cron service is already running.');
      return;
    }

    this.timerId = setInterval(async () => {
      try {
        await this.expireAbandonedPayments({ ttlMs });
      } catch (err) {
        logger.error(`[PaymentsCron] Error during scheduled abandoned payments expiration: ${err.message}`, {
          error: err,
        });
      }
    }, intervalMs);

    if (this.timerId.unref) {
      this.timerId.unref();
    }

    this.isRunning = true;
    logger.info(`[PaymentsCron] Payments cron service started with ${intervalMs / 60000}m interval.`);
  }

  /**
   * Stops the cron timer.
   */
  stop() {
    if (this.timerId) {
      clearInterval(this.timerId);
      this.timerId = null;
    }
    this.isRunning = false;
    logger.info('[PaymentsCron] Payments cron service stopped.');
  }
}

const paymentsCronService = new PaymentsCronService();

module.exports = {
  PaymentsCronService,
  paymentsCronService,
  DEFAULT_ABANDONED_TTL_MS,
  DEFAULT_CRON_INTERVAL_MS,
};
