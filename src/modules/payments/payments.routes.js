'use strict';

const { Router } = require('express');
const paymentsController = require('./payments.controller');
const { hdfcWebhookGuard } = require('./guards/hdfc-webhook.guard');
const { authenticate, authorize } = require('../../common/guards');
const { ROLES } = require('../../common/constants');

const router = Router();

// Session / Order Creation (PAY-08, PAY-09)
router.post(
  '/orders',
  authenticate,
  authorize(ROLES.STUDENT),
  paymentsController.createPaymentOrder
);

// Bank Redirection Handlers (PAY-10)
// Public callback landing endpoints from HDFC SmartGateway
router.get('/handle-return', paymentsController.handleReturn);
router.post('/handle-return', paymentsController.handleReturn);

// Server-to-Server Webhook Ingestion (PAY-11)
// Protected by Basic Authentication guard
router.post('/webhook', hdfcWebhookGuard, paymentsController.handleWebhook);
router.post('/webhook/hdfc', hdfcWebhookGuard, paymentsController.handleWebhook);

// Payment Receipt Download (PAY-15)
// Protected endpoint: student owner or ADMIN
router.get('/:id/receipt', authenticate, paymentsController.downloadReceipt);

module.exports = router;
