'use strict';

const { prisma: defaultPrisma } = require('../../../database');
const { paymentStateService: defaultPaymentStateService } = require('./payment-state.service');
const logger = require('../../../libs/logger');
const {
  PAYMENT_STATUS,
  HDFC_WEBHOOK_EVENTS,
} = require('../constants/payment.constants');

/**
 * WebhookService
 * Handles asynchronous ingestion, deduplication, and lifecycle transitions
 * for HDFC SmartGateway / Juspay server-to-server webhook events.
 */
class WebhookService {
  /**
   * @param {Object} [deps]
   * @param {Object} [deps.prismaClient] - Prisma client instance
   * @param {Object} [deps.stateService] - PaymentStateService instance
   * @param {Function} [deps.activateEnrollmentFn] - Optional post-payment activation function
   */
  constructor({
    prismaClient = defaultPrisma,
    stateService = defaultPaymentStateService,
    activateEnrollmentFn = null,
  } = {}) {
    this.prisma = prismaClient;
    this.paymentState = stateService;
    this.activateEnrollment = activateEnrollmentFn;
  }

  /**
   * Extracts event metadata and unique event identifier from incoming webhook payload.
   *
   * @param {Object} body - Webhook request body
   * @returns {{ eventType: string, orderId: string, refundId: string, uniqueEventId: string }}
   */
  extractEventDetails(body = {}) {
    const eventType = body?.event_name || body?.event || body?.type || '';
    const orderData = body?.content?.order || body?.data?.order || {};
    const refundData = body?.content?.refund || body?.data?.refund || {};

    const orderId =
      orderData.order_id ||
      refundData.order_id ||
      body?.order_id ||
      body?.orderId ||
      '';

    const refundId =
      refundData.refund_id ||
      refundData.id ||
      body?.refund_id ||
      '';

    let uniqueEventId = '';
    if (eventType) {
      if (refundId) {
        uniqueEventId = `${eventType}_${refundId}_${orderId}`.replace(/_+$/, '');
      } else if (orderId) {
        uniqueEventId = `${eventType}_${orderId}`;
      } else if (body?.id) {
        uniqueEventId = `${eventType}_${body.id}`;
      }
    }

    return {
      eventType,
      orderId: String(orderId).trim(),
      refundId: String(refundId).trim(),
      uniqueEventId,
    };
  }

  /**
   * Checks if an incoming webhook event has already been recorded in PaymentEvent.
   *
   * @param {string} uniqueEventId
   * @returns {Promise<boolean>}
   */
  async isDuplicateEvent(uniqueEventId) {
    if (!uniqueEventId) return false;

    const existing = await this.prisma.paymentEvent.findUnique({
      where: { eventId: uniqueEventId },
    });

    return !!existing;
  }

  /**
   * Records a webhook event permanently in the PaymentEvent audit log.
   *
   * @param {Object} params
   * @param {string} params.paymentId
   * @param {string} params.eventId
   * @param {string} params.type
   * @param {string} [params.note]
   * @param {Object} [params.payload]
   * @returns {Promise<Object|null>}
   */
  async recordPaymentEvent({ paymentId, eventId, type, note, payload }) {
    try {
      return await this.prisma.paymentEvent.create({
        data: {
          paymentId,
          eventId: eventId || null,
          type,
          note: note || null,
          payload: payload || null,
        },
      });
    } catch (err) {
      logger.warn(`[WebhookService] Could not record payment event "${eventId}": ${err.message}`);
      return null;
    }
  }

  /**
   * Ingests and processes a webhook payload asynchronously with deduplication.
   *
   * @param {Object} body - Incoming JSON body from HDFC webhook
   * @returns {Promise<{ status: string, eventId?: string, eventType?: string, reason?: string }>}
   */
  async processWebhook(body = {}) {
    const { eventType, orderId, uniqueEventId } = this.extractEventDetails(body);

    logger.info(
      `[WebhookService] Processing webhook event: type="${eventType}", entity="${orderId || uniqueEventId}"`
    );

    if (!eventType) {
      logger.warn('[WebhookService] Webhook payload missing event_name/type, skipping');
      return { status: 'ignored', reason: 'MISSING_EVENT_NAME' };
    }

    // Deduplication check: Prevent duplicate processing if eventId exists in DB
    if (uniqueEventId && (await this.isDuplicateEvent(uniqueEventId))) {
      logger.info(
        `[WebhookService] Duplicate webhook event detected: "${uniqueEventId}". Idempotently skipping.`
      );
      return { status: 'duplicate', eventId: uniqueEventId };
    }

    switch (eventType) {
      case HDFC_WEBHOOK_EVENTS.ORDER_SUCCEEDED:
      case 'ORDER_SUCCEEDED':
        await this.handleOrderSucceeded(body, uniqueEventId, orderId);
        break;

      case HDFC_WEBHOOK_EVENTS.ORDER_FAILED:
      case 'ORDER_FAILED':
        await this.handleOrderFailed(body, uniqueEventId, orderId);
        break;

      case HDFC_WEBHOOK_EVENTS.REFUND_SUCCEEDED:
      case 'REFUND_SUCCEEDED':
        await this.handleRefundSucceeded(body, uniqueEventId, orderId);
        break;

      case HDFC_WEBHOOK_EVENTS.REFUND_FAILED:
      case 'REFUND_FAILED':
        await this.handleRefundFailed(body, uniqueEventId, orderId);
        break;

      default:
        logger.info(`[WebhookService] Unhandled webhook event type: "${eventType}"`);
        return { status: 'unhandled', eventType };
    }

    return {
      status: 'processed',
      eventId: uniqueEventId,
      eventType,
    };
  }

  /**
   * Handles ORDER_SUCCEEDED webhook event.
   * Transitions payment to SUCCESS, fulfills enrollment, and logs audit event.
   */
  async handleOrderSucceeded(body, uniqueEventId, rawOrderId) {
    if (!rawOrderId) return;

    const payment = await this.prisma.payment.findFirst({
      where: {
        OR: [
          { hdfcOrderId: rawOrderId },
          { orderId: rawOrderId },
          { id: rawOrderId },
        ],
      },
    });

    if (!payment) {
      logger.warn(`[WebhookService] Payment not found for ORDER_SUCCEEDED: ${rawOrderId}`);
      return;
    }

    const orderData = body.content?.order || body.data?.order || {};
    const method =
      orderData.payment_method_type || orderData.payment_method || 'HDFC_WEBHOOK';
    const gatewayRef = orderData.txn_id || orderData.bank_reference || null;

    if (payment.status !== PAYMENT_STATUS.SUCCESS) {
      await this.paymentState.transition(payment.id, PAYMENT_STATUS.SUCCESS, {
        method,
        gatewayReference: gatewayRef,
      });

      // Post-payment enrollment fulfillment
      try {
        if (typeof this.activateEnrollment === 'function') {
          await this.activateEnrollment(payment.enrollmentId);
        } else {
          const { activateEnrollmentEngine } = require('../../enrollment/enrollment.controller');
          await activateEnrollmentEngine(payment.enrollmentId);
        }
      } catch (err) {
        logger.error(
          `[WebhookService] Fulfillment error for enrollment ${payment.enrollmentId}: ${err.message}`
        );
      }
    }

    await this.recordPaymentEvent({
      paymentId: payment.id,
      eventId: uniqueEventId,
      type: 'webhook.order_succeeded',
      note: 'HDFC webhook confirmed payment capture',
      payload: body,
    });

    logger.info(
      `[WebhookService] Successfully processed ORDER_SUCCEEDED for order: ${payment.orderId}`
    );
  }

  /**
   * Handles ORDER_FAILED webhook event.
   * Transitions payment to FAILED and records audit event.
   */
  async handleOrderFailed(body, uniqueEventId, rawOrderId) {
    if (!rawOrderId) return;

    const payment = await this.prisma.payment.findFirst({
      where: {
        OR: [
          { hdfcOrderId: rawOrderId },
          { orderId: rawOrderId },
          { id: rawOrderId },
        ],
      },
    });

    if (!payment) {
      logger.warn(`[WebhookService] Payment not found for ORDER_FAILED: ${rawOrderId}`);
      return;
    }

    const orderData = body.content?.order || body.data?.order || {};
    const failureReason =
      orderData.error_message ||
      orderData.bank_error_message ||
      orderData.status ||
      'Payment failed via gateway webhook';

    if (payment.status !== PAYMENT_STATUS.FAILED && payment.status !== PAYMENT_STATUS.SUCCESS) {
      await this.paymentState.transition(payment.id, PAYMENT_STATUS.FAILED, {
        failureReason,
      });
    }

    await this.recordPaymentEvent({
      paymentId: payment.id,
      eventId: uniqueEventId,
      type: 'webhook.order_failed',
      note: `HDFC webhook reported order failure: ${failureReason}`,
      payload: body,
    });

    logger.info(
      `[WebhookService] Successfully processed ORDER_FAILED for order: ${payment.orderId}`
    );
  }

  /**
   * Handles REFUND_SUCCEEDED webhook event.
   * Transitions payment to REFUNDED with refund metadata and records audit event.
   */
  async handleRefundSucceeded(body, uniqueEventId, rawOrderId) {
    const refundData = body.content?.refund || body.data?.refund || {};
    const targetOrderId = rawOrderId || refundData.order_id || '';

    if (!targetOrderId) return;

    const payment = await this.prisma.payment.findFirst({
      where: {
        OR: [
          { hdfcOrderId: targetOrderId },
          { orderId: targetOrderId },
          { id: targetOrderId },
        ],
      },
    });

    if (!payment) {
      logger.warn(`[WebhookService] Payment not found for REFUND_SUCCEEDED: ${targetOrderId}`);
      return;
    }

    const refundId = refundData.refund_id || refundData.id || `ref_${Date.now()}`;
    const refundAmountPaise = refundData.amount
      ? Math.round(Number(refundData.amount) * 100)
      : payment.amount;
    const refundStatus = refundData.status || 'SUCCESS';

    if (payment.status === PAYMENT_STATUS.SUCCESS) {
      await this.paymentState.transition(payment.id, PAYMENT_STATUS.REFUND_PENDING);
    }

    await this.paymentState.transition(payment.id, PAYMENT_STATUS.REFUNDED, {
      refundId,
      refundAmount: refundAmountPaise,
      refundStatus,
    });

    await this.recordPaymentEvent({
      paymentId: payment.id,
      eventId: uniqueEventId,
      type: 'webhook.refund_succeeded',
      note: `HDFC webhook confirmed refund: ${refundId}`,
      payload: body,
    });

    logger.info(
      `[WebhookService] Successfully processed REFUND_SUCCEEDED for order: ${payment.orderId}`
    );
  }

  /**
   * Handles REFUND_FAILED webhook event.
   * If in REFUND_PENDING, reverts payment status back to SUCCESS and records audit event.
   */
  async handleRefundFailed(body, uniqueEventId, rawOrderId) {
    const refundData = body.content?.refund || body.data?.refund || {};
    const targetOrderId = rawOrderId || refundData.order_id || '';

    if (!targetOrderId) return;

    const payment = await this.prisma.payment.findFirst({
      where: {
        OR: [
          { hdfcOrderId: targetOrderId },
          { orderId: targetOrderId },
          { id: targetOrderId },
        ],
      },
    });

    if (!payment) {
      logger.warn(`[WebhookService] Payment not found for REFUND_FAILED: ${targetOrderId}`);
      return;
    }

    if (payment.status === PAYMENT_STATUS.REFUND_PENDING) {
      await this.paymentState.transition(payment.id, PAYMENT_STATUS.SUCCESS);
    }

    await this.recordPaymentEvent({
      paymentId: payment.id,
      eventId: uniqueEventId,
      type: 'webhook.refund_failed',
      note: 'HDFC webhook reported refund failure',
      payload: body,
    });

    logger.info(
      `[WebhookService] Successfully processed REFUND_FAILED for order: ${payment.orderId}`
    );
  }
}

const webhookService = new WebhookService();

module.exports = {
  WebhookService,
  webhookService,
};
