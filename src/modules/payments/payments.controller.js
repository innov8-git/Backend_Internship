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

module.exports = {
  createPaymentOrder,
};
