'use strict';

const { Router } = require('express');
const paymentsController = require('./payments.controller');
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

module.exports = router;
