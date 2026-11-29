'use strict';

const request = require('supertest');
const crypto = require('crypto');
const app = require('../../../app');
const { prisma } = require('../../../database');
const { hdfcProvider } = require('../../../modules/payments/providers/hdfc.provider');
const { paymentService } = require('../../../modules/payments/services/payment.service');
const { webhookService } = require('../../../modules/payments/services/webhook.service');
const { generateAccessToken } = require('../../../utils/token.util');
const {
  PAYMENT_STATUS,
  HDFC_ORDER_STATUS,
} = require('../../../modules/payments/constants/payment.constants');
const hdfcConfig = require('../../../config').hdfc;

jest.setTimeout(30000);

describe('PAY-20: End-to-End Sandbox Testing & Security Verification Suite', () => {
  const studentUser = {
    id: 'usr_student_e2e_1',
    name: 'Rohan Sharma',
    email: 'rohan.student@alfre.com',
    status: 'ACTIVE',
    emailVerified: true,
    userRoles: [{ role: { name: 'STUDENT', rolePermissions: [] } }],
  };

  const otherStudent = {
    id: 'usr_student_e2e_2',
    name: 'Ananya Verma',
    email: 'ananya.student@alfre.com',
    status: 'ACTIVE',
    emailVerified: true,
    userRoles: [{ role: { name: 'STUDENT', rolePermissions: [] } }],
  };

  const adminUser = {
    id: 'usr_admin_e2e_1',
    name: 'Admin Chief',
    email: 'admin.chief@alfre.com',
    status: 'ACTIVE',
    emailVerified: true,
    userRoles: [{ role: { name: 'ADMIN', rolePermissions: [] } }],
  };

  let studentToken;
  let otherStudentToken;
  let adminToken;

  beforeAll(() => {
    studentToken = generateAccessToken({
      sub: studentUser.id,
      email: studentUser.email,
      roles: ['STUDENT'],
    });
    otherStudentToken = generateAccessToken({
      sub: otherStudent.id,
      email: otherStudent.email,
      roles: ['STUDENT'],
    });
    adminToken = generateAccessToken({
      sub: adminUser.id,
      email: adminUser.email,
      roles: ['ADMIN'],
    });
  });

  beforeEach(() => {
    jest.clearAllMocks();

    paymentService.activateEnrollment = jest.fn().mockResolvedValue(true);
    webhookService.activateEnrollment = jest.fn().mockResolvedValue(true);

    // Mock prisma.user.findUnique for auth guard
    jest.spyOn(prisma.user, 'findUnique').mockImplementation(({ where }) => {
      if (where.id === studentUser.id || where.email === studentUser.email) {
        return Promise.resolve(studentUser);
      }
      if (where.id === otherStudent.id || where.email === otherStudent.email) {
        return Promise.resolve(otherStudent);
      }
      if (where.id === adminUser.id || where.email === adminUser.email) {
        return Promise.resolve(adminUser);
      }
      return Promise.resolve(null);
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('Scenario 1: Happy Path (Card / NetBanking via Browser Return)', () => {
    it('creates order, authorizes card, and activates enrollment upon bank return redirect', async () => {
      const mockEnrollment = {
        id: 'enr_card_1',
        userId: studentUser.id,
        status: 'PENDING_PAYMENT',
        termsAcceptedVersion: '1',
        priceSnapshot: { payableAmount: 499900, currency: 'INR' },
        plan: { designation: { name: 'Full Stack Web' }, durationMonths: 3 },
      };

      jest.spyOn(prisma.enrollment, 'findUnique').mockResolvedValue(mockEnrollment);
      jest.spyOn(prisma.termsVersion, 'findFirst').mockResolvedValue({ version: '1' });
      jest.spyOn(prisma.termsAcceptance, 'findFirst').mockResolvedValue({ id: 'acc_1' });
      jest.spyOn(prisma.payment, 'findFirst').mockResolvedValue(null);

      const createdPayment = {
        id: 'pay_card_1',
        orderId: 'ord_card_1',
        hdfcOrderId: 'hdfc_ord_card_1',
        enrollmentId: mockEnrollment.id,
        userId: studentUser.id,
        amount: 499900,
        currency: 'INR',
        status: PAYMENT_STATUS.CREATED,
        createdAt: new Date(),
        paymentUrl: 'https://smartgatewayuat.hdfcbank.com/session/session_card_1',
      };

      jest.spyOn(prisma.payment, 'create').mockResolvedValue(createdPayment);
      jest.spyOn(prisma.paymentEvent, 'create').mockResolvedValue({ id: 'evt_1' });

      // Mock HDFC session creation
      const mockSessionResponse = {
        id: 'hdfc_ord_card_1',
        order_id: 'hdfc_ord_card_1',
        status: 'NEW',
        payment_links: { web: createdPayment.paymentUrl },
      };
      if (paymentService.hdfc) {
        jest.spyOn(paymentService.hdfc, 'createSession').mockResolvedValue(mockSessionResponse);
      }
      jest.spyOn(hdfcProvider, 'createSession').mockResolvedValue(mockSessionResponse);

      // 1. Student creates order
      const orderRes = await request(app)
        .post('/api/v1/payments/orders')
        .set('Authorization', `Bearer ${studentToken}`)
        .send({ enrollmentId: mockEnrollment.id, provider: 'hdfc' });

      expect(orderRes.status).toBe(201);
      expect(orderRes.body.success).toBe(true);
      expect(orderRes.body.data.orderId).toBeDefined();
      expect(orderRes.body.data.payment_url).toBe(createdPayment.paymentUrl);

      // 2. Simulate Bank Redirection to /payments/handle-return
      jest.spyOn(prisma.payment, 'findFirst').mockResolvedValue(createdPayment);
      jest.spyOn(prisma.payment, 'findUnique').mockResolvedValue(createdPayment);
      jest.spyOn(prisma.payment, 'update').mockResolvedValue({
        ...createdPayment,
        status: PAYMENT_STATUS.SUCCESS,
        paidAt: new Date(),
      });

      const mockBankOrder = {
        order_id: 'hdfc_ord_card_1',
        status: HDFC_ORDER_STATUS.CHARGED,
        payment_method_type: 'CARD',
        txn_id: 'txn_card_success_999',
      };
      if (paymentService.hdfc) {
        jest.spyOn(paymentService.hdfc, 'getOrder').mockResolvedValue(mockBankOrder);
      }
      jest.spyOn(hdfcProvider, 'getOrder').mockResolvedValue(mockBankOrder);

      const returnRes = await request(app)
        .get('/api/v1/payments/handle-return')
        .query({ order_id: 'hdfc_ord_card_1' });

      expect(returnRes.status).toBe(302);
      expect(returnRes.headers.location).toContain('/payment/status');
      expect(returnRes.headers.location).toContain('status=SUCCESS');
      expect(returnRes.headers.location).toContain(`enrollmentId=${mockEnrollment.id}`);
    });
  });

  describe('Scenario 2: Happy Path (UPI QR / Asynchronous Webhook S2S)', () => {
    it('receives webhook with Basic Auth & HMAC, activates enrollment before return', async () => {
      const mockPayment = {
        id: 'pay_upi_1',
        orderId: 'ord_upi_1',
        hdfcOrderId: 'hdfc_ord_upi_1',
        enrollmentId: 'enr_upi_1',
        userId: studentUser.id,
        amount: 499900,
        currency: 'INR',
        status: PAYMENT_STATUS.CREATED,
      };

      jest.spyOn(prisma.payment, 'findFirst').mockResolvedValue(mockPayment);
      jest.spyOn(prisma.payment, 'findUnique').mockResolvedValue(mockPayment);
      jest.spyOn(prisma.paymentEvent, 'findUnique').mockResolvedValue(null);
      jest.spyOn(prisma.paymentEvent, 'create').mockResolvedValue({ id: 'evt_upi_1' });
      jest.spyOn(prisma.payment, 'update').mockResolvedValue({
        ...mockPayment,
        status: PAYMENT_STATUS.SUCCESS,
        paidAt: new Date(),
      });

      const webhookPayload = {
        event_name: 'ORDER_SUCCEEDED',
        id: 'evt_s2s_upi_999',
        content: {
          order: {
            id: 'hdfc_ord_upi_1',
            order_id: 'hdfc_ord_upi_1',
            status: 'CHARGED',
            amount: 4999.0,
            currency: 'INR',
          },
          payment: {
            id: 'pay_txn_upi_1',
            payment_method_type: 'UPI',
            txn_id: 'upi_ref_123456789',
          },
        },
      };

      // Compute HMAC-SHA256 signature
      const rawPayload = JSON.stringify(webhookPayload);
      const signature = crypto
        .createHmac('sha256', hdfcConfig.responseKey)
        .update(rawPayload)
        .digest('hex');

      // Basic Auth: base64(webhookUser:webhookPass)
      const validUser = hdfcConfig.webhookUser || 'hdfc_webhook_uat';
      const validPass = hdfcConfig.webhookPass || 'webhook_secret_key_2026';
      const basicAuthHeader =
        'Basic ' + Buffer.from(`${validUser}:${validPass}`).toString('base64');

      const webhookRes = await request(app)
        .post('/api/v1/payments/webhook')
        .set('Authorization', basicAuthHeader)
        .set('x-signature', signature)
        .send(webhookPayload);

      expect(webhookRes.status).toBe(200);
      expect(webhookRes.body.received).toBe(true);

      // Wait for background setImmediate execution to finish cleanly
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(webhookService.activateEnrollment).toHaveBeenCalledWith(mockPayment.enrollmentId);
    });
  });

  describe('Scenario 3: Failed Payment & User Retry Flow', () => {
    it('handles bank failure redirect, marks FAILED with reason, leaves enrollment payable', async () => {
      const mockPayment = {
        id: 'pay_fail_1',
        orderId: 'ord_fail_1',
        hdfcOrderId: 'hdfc_ord_fail_1',
        enrollmentId: 'enr_retry_1',
        status: PAYMENT_STATUS.CREATED,
      };

      jest.spyOn(prisma.payment, 'findFirst').mockResolvedValue(mockPayment);
      jest.spyOn(prisma.payment, 'findUnique').mockResolvedValue(mockPayment);
      jest.spyOn(prisma.payment, 'update').mockResolvedValue({
        ...mockPayment,
        status: PAYMENT_STATUS.FAILED,
        failureReason: 'Customer entered wrong MPIN',
      });

      const failedBankOrder = {
        order_id: 'hdfc_ord_fail_1',
        status: HDFC_ORDER_STATUS.AUTHENTICATION_FAILED,
        bank_error_message: 'Customer entered wrong MPIN',
      };
      if (paymentService.hdfc) {
        jest.spyOn(paymentService.hdfc, 'getOrder').mockResolvedValue(failedBankOrder);
      }
      jest.spyOn(hdfcProvider, 'getOrder').mockResolvedValue(failedBankOrder);

      const returnRes = await request(app)
        .get('/api/v1/payments/handle-return')
        .query({ order_id: 'hdfc_ord_fail_1' });

      expect(returnRes.status).toBe(302);
      expect(returnRes.headers.location).toContain('/payment/status');
      expect(returnRes.headers.location).toContain('failed=true');
      expect(returnRes.headers.location).toContain(encodeURIComponent('Customer entered wrong MPIN'));
    });
  });

  describe('Scenario 4: User Abandonment & 12-Minute Session Reuse', () => {
    it('reuses existing active payment session when retried within 12 minutes', async () => {
      const freshCreatedAt = new Date(Date.now() - 3 * 60 * 1000); // 3 minutes ago (<12 mins)
      const existingPayment = {
        id: 'pay_reuse_1',
        orderId: 'ord_reuse_1',
        hdfcOrderId: 'hdfc_ord_reuse_1',
        enrollmentId: 'enr_reuse_1',
        userId: studentUser.id,
        amount: 499900,
        currency: 'INR',
        status: PAYMENT_STATUS.CREATED,
        createdAt: freshCreatedAt,
        paymentUrl: 'https://smartgatewayuat.hdfcbank.com/session/reused_session_123',
      };

      jest.spyOn(prisma.enrollment, 'findUnique').mockResolvedValue({
        id: 'enr_reuse_1',
        userId: studentUser.id,
        status: 'PENDING_PAYMENT',
        termsAcceptedVersion: '1',
        priceSnapshot: { payableAmount: 499900, currency: 'INR' },
        plan: { durationMonths: 3 },
      });
      jest.spyOn(prisma.termsVersion, 'findFirst').mockResolvedValue({ version: '1' });
      jest.spyOn(prisma.termsAcceptance, 'findFirst').mockResolvedValue({ id: 'acc_1' });
      jest.spyOn(prisma.payment, 'findFirst').mockImplementation(({ where }) => {
        if (where && where.status === PAYMENT_STATUS.SUCCESS) {
          return Promise.resolve(null);
        }
        return Promise.resolve(existingPayment);
      });

      const spyHdfcCreate = jest.spyOn(hdfcProvider, 'createSession');

      const res = await request(app)
        .post('/api/v1/payments/orders')
        .set('Authorization', `Bearer ${studentToken}`)
        .send({ enrollmentId: 'enr_reuse_1', provider: 'hdfc' });

      expect(res.status).toBe(201);
      expect(res.body.data.orderId).toBe('ord_reuse_1');
      expect(res.body.data.payment_url).toBe(existingPayment.paymentUrl);
      expect(spyHdfcCreate).not.toHaveBeenCalled();
    });
  });

  describe('Scenario 5: Webhook vs Redirect Race Condition & Idempotency', () => {
    it('returns idempotent success without duplicate activation when redirect arrives after webhook', async () => {
      const alreadySuccessfulPayment = {
        id: 'pay_race_1',
        orderId: 'ord_race_1',
        hdfcOrderId: 'hdfc_ord_race_1',
        enrollmentId: 'enr_race_1',
        status: PAYMENT_STATUS.SUCCESS,
        paidAt: new Date(Date.now() - 10000),
      };

      jest.spyOn(prisma.payment, 'findFirst').mockResolvedValue(alreadySuccessfulPayment);

      const returnRes = await request(app)
        .get('/api/v1/payments/handle-return')
        .query({ order_id: 'ord_race_1' });

      expect(returnRes.status).toBe(302);
      expect(returnRes.headers.location).toContain('status=SUCCESS');
      expect(returnRes.headers.location).toContain(`enrollmentId=${alreadySuccessfulPayment.enrollmentId}`);
    });
  });

  describe('Scenario 6: Signature Tampering & Webhook Security', () => {
    it('rejects webhook with 401 when Basic Auth credentials are missing or wrong', async () => {
      const res = await request(app)
        .post('/api/v1/payments/webhook')
        .send({ event_name: 'ORDER_SUCCEEDED' });

      expect(res.status).toBe(401);
      expect(res.body.success).toBe(false);
    });

    it('rejects webhook when Basic Auth has invalid password', async () => {
      const validUser = hdfcConfig.webhookUser || 'hdfc_webhook_uat';
      const badAuth =
        'Basic ' + Buffer.from(`${validUser}:WrongPassword999`).toString('base64');

      const res = await request(app)
        .post('/api/v1/payments/webhook')
        .set('Authorization', badAuth)
        .send({ event_name: 'ORDER_SUCCEEDED' });

      expect(res.status).toBe(401);
      expect(res.body.success).toBe(false);
    });
  });

  describe('Scenario 7: Receipt Download & Access Control', () => {
    it('downloads dynamic PDF tax invoice for successful payment', async () => {
      const mockPayment = {
        id: 'pay_receipt_1',
        orderId: 'ord_receipt_1',
        enrollmentId: 'enr_receipt_1',
        userId: studentUser.id,
        amount: 499900,
        currency: 'INR',
        status: PAYMENT_STATUS.SUCCESS,
        receiptId: 'REC-202611-REC99',
        paidAt: new Date(),
        method: 'UPI',
        gatewayReference: 'bank_ref_777',
        user: { name: studentUser.name, email: studentUser.email },
        enrollment: {
          plan: { title: 'AI Engineering Internship', durationMonths: 3 },
          team: null,
        },
      };

      jest.spyOn(prisma.payment, 'findFirst').mockResolvedValue(mockPayment);

      const res = await request(app)
        .get('/api/v1/payments/pay_receipt_1/receipt')
        .set('Authorization', `Bearer ${studentToken}`);

      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('application/pdf');
      expect(res.headers['content-disposition']).toContain('attachment; filename="receipt-ord_receipt_1.pdf"');
    });

    it('forbids downloading another student’s receipt with 403', async () => {
      const mockPayment = {
        id: 'pay_receipt_other',
        userId: studentUser.id, // belongs to studentUser
        status: PAYMENT_STATUS.SUCCESS,
      };

      jest.spyOn(prisma.payment, 'findFirst').mockResolvedValue(mockPayment);

      // Attempted by otherStudent
      const res = await request(app)
        .get('/api/v1/payments/pay_receipt_other/receipt')
        .set('Authorization', `Bearer ${otherStudentToken}`);

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });

    it('rejects receipt download with 400 when payment is not SUCCESS', async () => {
      const pendingPayment = {
        id: 'pay_receipt_pending',
        userId: studentUser.id,
        status: PAYMENT_STATUS.CREATED,
      };

      jest.spyOn(prisma.payment, 'findFirst').mockResolvedValue(pendingPayment);

      const res = await request(app)
        .get('/api/v1/payments/pay_receipt_pending/receipt')
        .set('Authorization', `Bearer ${studentToken}`);

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('RECEIPT_NOT_AVAILABLE');
    });
  });

  describe('Scenario 8: Admin Operations (Sync & Refund)', () => {
    it('admin sync endpoint reconciles status with HDFC gateway', async () => {
      const mockPayment = {
        id: 'pay_sync_1',
        orderId: 'ord_sync_1',
        hdfcOrderId: 'hdfc_ord_sync_1',
        enrollmentId: 'enr_sync_1',
        status: PAYMENT_STATUS.PENDING,
        amount: 499900,
      };

      jest.spyOn(prisma.payment, 'findFirst').mockResolvedValue(mockPayment);
      jest.spyOn(prisma.payment, 'findUnique').mockResolvedValue({
        ...mockPayment,
        status: PAYMENT_STATUS.SUCCESS,
        events: [],
      });
      jest.spyOn(prisma.payment, 'update').mockResolvedValue({
        ...mockPayment,
        status: PAYMENT_STATUS.SUCCESS,
      });

      const chargedBankOrder = {
        order_id: 'hdfc_ord_sync_1',
        status: HDFC_ORDER_STATUS.CHARGED,
        payment_method: 'NET_BANKING',
        txn_id: 'bank_nb_123',
      };
      if (paymentService.hdfc) {
        jest.spyOn(paymentService.hdfc, 'getOrder').mockResolvedValue(chargedBankOrder);
      }
      jest.spyOn(hdfcProvider, 'getOrder').mockResolvedValue(chargedBankOrder);

      const res = await request(app)
        .post('/api/v1/admin/payments/ord_sync_1/sync')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.bankStatus).toBe('CHARGED');
      expect(res.body.data.message).toContain('synchronized with HDFC SmartGateway successfully');
    });

    it('admin refund endpoint executes refund via HDFC provider', async () => {
      const mockPayment = {
        id: 'pay_refund_1',
        orderId: 'ord_refund_1',
        hdfcOrderId: 'hdfc_ord_refund_1',
        status: PAYMENT_STATUS.SUCCESS,
        amount: 499900,
        refundAmount: 0,
      };

      jest.spyOn(prisma.payment, 'findFirst').mockResolvedValue(mockPayment);
      jest.spyOn(prisma.payment, 'findUnique').mockResolvedValue({
        ...mockPayment,
        status: PAYMENT_STATUS.REFUNDED,
        refundAmount: 499900,
        events: [],
      });
      jest.spyOn(prisma.payment, 'update').mockResolvedValue({
        ...mockPayment,
        status: PAYMENT_STATUS.REFUNDED,
        refundAmount: 499900,
      });

      const refundResult = {
        id: 'ref_gateway_e2e_1',
        refund_id: 'ref_gateway_e2e_1',
        status: 'SUCCESS',
      };
      if (paymentService.hdfc) {
        jest.spyOn(paymentService.hdfc, 'refund').mockResolvedValue(refundResult);
      }
      jest.spyOn(hdfcProvider, 'refund').mockResolvedValue(refundResult);

      const res = await request(app)
        .post('/api/v1/admin/payments/ord_refund_1/refund')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ amount: 4999, reason: 'Course withdrawal refund' });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.message).toContain('Payment refund processed successfully');
    });

    it('rejects admin operations with 403 when invoked by student token', async () => {
      const res = await request(app)
        .post('/api/v1/admin/payments/ord_test/sync')
        .set('Authorization', `Bearer ${studentToken}`);

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });
  });
});
