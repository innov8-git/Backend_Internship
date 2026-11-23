'use strict';

const { asyncHandler, created, ok, ApiError } = require('../../utils');
const { paymentService } = require('./services/payment.service');

/**
 * Payments Controller
 * Thin HTTP layer delegating domain logic to PaymentService and PaymentStateService.
 */

/**
 * POST /api/v1/payments/orders
 * Creates or reuses a payment order for the specified enrollment.
 */
const createPaymentOrder = asyncHandler(async (req, res) => {
  const { enrollmentId, provider } = req.body;

  const result = await paymentService.createOrder({
    enrollmentId,
    user: req.user,
    preferredProvider: provider,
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

module.exports = {
  createPaymentOrder,
  handleReturn,
};
