'use strict';

const { asyncHandler, created, ok, ApiError } = require('../../utils');
const logger = require('../../libs/logger');
const { paymentService } = require('./services/payment.service');
const { webhookService } = require('./services/webhook.service');
const { receiptService } = require('./services/receipt.service');

/**
 * Payments Controller
 * Thin HTTP layer delegating domain logic to PaymentService and PaymentStateService.
 */

/**
 * POST /api/v1/payments/orders
 * Creates or reuses a payment order for the specified enrollment.
 */
const createPaymentOrder = asyncHandler(async (req, res) => {
  const { enrollmentId, provider, referralCode } = req.body;

  const result = await paymentService.createOrder({
    enrollmentId,
    user: req.user,
    preferredProvider: provider,
    referralCode,
  });

  created(res, result);
});

/**
 * GET & POST /api/v1/payments/handle-return
 * Handles the browser redirection from HDFC SmartGateway after user payment attempt.
 * Verifies transaction state with bank server-to-server and redirects student to status page.
 */
const handleReturn = asyncHandler(async (req, res) => {
  const data = req.method === 'POST' ? { ...req.query, ...req.body } : req.query;

  const result = await paymentService.handleReturn(data);

  return res.redirect(result.redirectUrl);
});

/**
 * POST /api/v1/payments/webhook
 * POST /api/v1/payments/webhook/hdfc
 * Ingestion endpoint for HDFC SmartGateway server-to-server webhooks.
 * Guarded by hdfcWebhookGuard (Basic Auth).
 * Responds immediately with HTTP 200 { received: true } to meet gateway webhook SLA (< 5s).
 */
const handleWebhook = asyncHandler(async (req, res) => {
  const eventName = req.body?.event_name || req.body?.event;
  const orderId =
    req.body?.content?.order?.order_id ||
    req.body?.data?.order?.order_id ||
    req.body?.order_id;

  logger.info('[PaymentsController] Received HDFC webhook event:', {
    event: eventName,
    orderId,
  });

  // Asynchronous queueing via setImmediate ensures immediate HTTP 200 response
  setImmediate(() => {
    const processPromise =
      typeof paymentService.processWebhookAsync === 'function'
        ? paymentService.processWebhookAsync(req.body)
        : webhookService.processWebhook(req.body);

    processPromise.catch((err) => {
      logger.error('[PaymentsController] Asynchronous webhook processing error:', err.message);
    });
  });

  return res.status(200).json({ received: true });
});

/**
 * GET /api/v1/payments/:id/receipt
 * Downloads the PDF tax receipt for a successful payment.
 * Access restricted to payment owner or ADMIN.
 */
const downloadReceipt = asyncHandler(async (req, res) => {
  const { id } = req.params;

  const result = await receiptService.generateReceipt(id, req.user);

  res.setHeader('Content-Type', result.contentType || 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
  res.setHeader('Content-Length', result.buffer.length);

  return res.end(result.buffer);
});

module.exports = {
  createPaymentOrder,
  handleReturn,
  handleWebhook,
  downloadReceipt,
};
