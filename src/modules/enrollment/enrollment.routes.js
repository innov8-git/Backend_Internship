const { Router } = require('express');
const enrollmentController = require('./enrollment.controller');
const { authenticate, authorize } = require('../../common/guards');
const { ROLES } = require('../../common/constants');

const router = Router();

// Terms (public latest version, authenticated accept)
router.get('/terms/latest', enrollmentController.getLatestTerms);
router.post('/terms/accept', authenticate, authorize(ROLES.STUDENT), enrollmentController.acceptTerms);

// Quotes & Enrollments (STUDENT only)
router.post('/enrollments/quote', authenticate, authorize(ROLES.STUDENT), enrollmentController.createQuote);
router.get('/enrollments', authenticate, authorize(ROLES.STUDENT), enrollmentController.listMyEnrollments);
router.post('/enrollments', authenticate, authorize(ROLES.STUDENT), enrollmentController.createEnrollment);
router.get('/enrollments/:id', authenticate, enrollmentController.getEnrollmentById);
router.patch('/enrollments/:id/repositories', authenticate, authorize(ROLES.STUDENT), enrollmentController.updateEnrollmentRepositories);

// Payments (mock completion & legacy webhooks, orders are handled by paymentRoutes)
router.post('/payments/mock/complete', authenticate, enrollmentController.completeMockPayment);
router.post('/payments/hdfc-checkout', authenticate, authorize(ROLES.STUDENT), enrollmentController.initiateHdfcCheckout);
router.post('/payments/demo-checkout', authenticate, authorize(ROLES.STUDENT), enrollmentController.completeDemoCheckout);
router.post('/payments/webhooks/:provider', enrollmentController.handlePaymentWebhook);

// Student change-trainer request
router.post('/enrollments/change-trainer-request', authenticate, authorize(ROLES.STUDENT), enrollmentController.submitChangeTrainerRequest);

module.exports = router;
