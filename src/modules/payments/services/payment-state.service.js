'use strict';

const { prisma: defaultPrisma } = require('../../../database');
const logger = require('../../../libs/logger');
const ApiError = require('../../../utils/ApiError');
const {
  PAYMENT_STATUS,
  VALID_TRANSITIONS,
} = require('../constants/payment.constants');

/**
 * PaymentStateService
 * Single source of truth for payment status lifecycle transitions in ALFRE.
 * Enforces the VALID_TRANSITIONS state machine, preventing illegal status
 * progressions, race conditions between browser callbacks and webhooks,
 * and double-captures.
 */
class PaymentStateService {
  /**
   * @param {Object} [prismaClient] - Optional Prisma client (supports dependency injection & mock testing)
   */
  constructor(prismaClient = defaultPrisma) {
    this.prisma = prismaClient;
  }

  /**
   * Evaluates if transitioning from currentStatus to nextStatus is permitted.
   * Note: Transitioning to the exact same status is treated as an allowed idempotent no-op.
   *
   * @param {string} currentStatus
   * @param {string} nextStatus
   * @returns {boolean}
   */
  canTransition(currentStatus, nextStatus) {
    if (!currentStatus || !nextStatus) {
      return false;
    }

    if (currentStatus === nextStatus) {
      return true;
    }

    const allowed = VALID_TRANSITIONS[currentStatus];
    if (!allowed || !Array.isArray(allowed)) {
      return false;
    }

    return allowed.includes(nextStatus);
  }

  /**
   * Returns all legally permissible next statuses from the given currentStatus.
   *
   * @param {string} currentStatus
   * @returns {string[]}
   */
  getAllowedTransitions(currentStatus) {
    return VALID_TRANSITIONS[currentStatus] || [];
  }

  /**
   * Determines if a payment status represents a terminal state with no outbound transitions.
   *
   * @param {string} status
   * @returns {boolean}
   */
  isTerminalStatus(status) {
    const transitions = VALID_TRANSITIONS[status];
    return Array.isArray(transitions) && transitions.length === 0;
  }

  /**
   * Validates and applies a payment status transition atomically.
   * If the payment is already in nextStatus, performs an idempotent return without error.
   *
   * @param {string} paymentId - UUID of the payment record
   * @param {string} nextStatus - Target status from PAYMENT_STATUS enum
   * @param {Object} [options={}] - Transition metadata and execution context
   * @param {Object} [options.tx] - Optional Prisma transaction client
   * @param {string} [options.reason] - Failure or transition reason
   * @param {string} [options.failureReason] - Specific failure description
   * @param {Date|string} [options.paidAt] - Specific timestamp of successful capture
   * @param {string} [options.method] - Payment method (e.g. 'UPI', 'NB', 'CARD')
   * @param {string} [options.receiptId] - Unique PDF receipt tracking ID
   * @param {string} [options.gatewayReference] - Bank reference / transaction ID
   * @param {string} [options.hdfcOrderId] - HDFC order ID
   * @param {string} [options.hdfcSessionId] - HDFC session ID
   * @param {string} [options.paymentUrl] - Hosted payment page URL
   * @param {string} [options.refundId] - Gateway refund reference
   * @param {number} [options.refundAmount] - Refund amount in paise
   * @param {string} [options.refundStatus] - Refund status string
   * @returns {Promise<Object>} The updated payment record
   */
  async transition(paymentId, nextStatus, options = {}) {
    if (!paymentId || typeof paymentId !== 'string' || !paymentId.trim()) {
      throw ApiError.badRequest('INVALID_PAYMENT_ID', 'Payment ID is required and must be a non-empty string');
    }

    if (!nextStatus || !Object.values(PAYMENT_STATUS).includes(nextStatus)) {
      throw ApiError.badRequest(
        'INVALID_STATUS',
        `Target status "${nextStatus}" is not a recognized payment status`
      );
    }

    const client = options.tx || options.prismaClient || this.prisma;

    const payment = await client.payment.findUnique({
      where: { id: paymentId },
    });

    if (!payment) {
      throw ApiError.notFound(`Payment with ID "${paymentId}"`);
    }

    const currentStatus = payment.status;

    // Idempotency: If payment is already in the target status, return existing record safely
    if (currentStatus === nextStatus) {
      logger.info(
        `[PaymentState] Payment ${paymentId} is already in status ${nextStatus}. Idempotent return.`
      );
      return payment;
    }

    // State machine check
    if (!this.canTransition(currentStatus, nextStatus)) {
      logger.warn(
        `[PaymentState] Invalid status transition rejected: ${currentStatus} -> ${nextStatus} for payment ${paymentId}`
      );
      throw ApiError.badRequest(
        'INVALID_STATUS_TRANSITION',
        `Invalid status transition: cannot transition payment from ${currentStatus} to ${nextStatus}`
      );
    }

    // Prepare atomic update payload
    const updateData = {
      status: nextStatus,
    };

    if (nextStatus === PAYMENT_STATUS.SUCCESS) {
      updateData.paidAt = options.paidAt || payment.paidAt || new Date();
    }

    if (nextStatus === PAYMENT_STATUS.FAILED) {
      const reason = options.failureReason || options.reason || payment.failureReason;
      if (reason) {
        updateData.failureReason = reason;
      }
      if (options.expiresAt) {
        updateData.expiresAt = options.expiresAt;
      }
    }

    if (options.method) {
      updateData.method = options.method;
    }

    if (options.receiptId) {
      updateData.receiptId = options.receiptId;
    }

    if (options.gatewayReference) {
      updateData.gatewayReference = options.gatewayReference;
    }

    if (options.hdfcOrderId) {
      updateData.hdfcOrderId = options.hdfcOrderId;
    }

    if (options.hdfcSessionId) {
      updateData.hdfcSessionId = options.hdfcSessionId;
    }

    if (options.paymentUrl) {
      updateData.paymentUrl = options.paymentUrl;
    }

    if (options.refundId) {
      updateData.refundId = options.refundId;
    }

    if (options.refundAmount !== undefined && options.refundAmount !== null) {
      updateData.refundAmount = options.refundAmount;
    }

    if (options.refundStatus) {
      updateData.refundStatus = options.refundStatus;
    }

    const updated = await client.payment.update({
      where: { id: paymentId },
      data: updateData,
    });

    logger.info(
      `[PaymentState] Payment ${paymentId} status transitioned: ${currentStatus} -> ${nextStatus}`
    );

    return updated;
  }
}

const paymentStateService = new PaymentStateService();

module.exports = {
  PaymentStateService,
  paymentStateService,
};
