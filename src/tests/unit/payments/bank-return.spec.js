'use strict';

const {
  PaymentService,
} = require('../../../modules/payments/services/payment.service');
const {
  PAYMENT_STATUS,
  HDFC_ORDER_STATUS,
} = require('../../../modules/payments/constants/payment.constants');
const paymentsController = require('../../../modules/payments/payments.controller');

describe('Unit: Bank Redirection Handler (PAY-10)', () => {
  let mockPrisma;
  let mockHdfc;
  let mockStateService;
  let mockConfig;
  let mockActivateEnrollment;
  let service;

  const sampleEnrollmentId = 'enr-ret-001';
  const sampleOrderId = 'ORD_ENR_ret001_123456_abc';
  const samplePaymentId = 'pay-ret-uuid-001';

  beforeEach(() => {
    mockPrisma = {
      payment: {
        findFirst: jest.fn(),
      },
    };

    mockHdfc = {
      isConfigured: true,
      getOrder: jest.fn(),
    };

    mockStateService = {
      transition: jest.fn().mockResolvedValue({ id: samplePaymentId }),
      canTransition: jest.fn().mockReturnValue(true),
    };

    mockActivateEnrollment = jest.fn().mockResolvedValue({ status: 'ACTIVE' });

    mockConfig = {
      clientUrl: 'https://internship.innov8.com',
    };

    service = new PaymentService({
      prismaClient: mockPrisma,
      hdfcClient: mockHdfc,
      stateService: mockStateService,
      appConfig: mockConfig,
      activateEnrollmentFn: mockActivateEnrollment,
    });
  });

  describe('handleReturn: Parameter Extraction & Missing Order Checks', () => {
    it('should safely handle missing order identifier and redirect with error', async () => {
      const result = await service.handleReturn({});

      expect(result.success).toBe(false);
      expect(result.status).toBe(PAYMENT_STATUS.FAILED);
      expect(result.redirectUrl).toContain('/payment/status?failed=true');
      expect(result.redirectUrl).toContain('Missing%20order%20identifier');

      expect(mockPrisma.payment.findFirst).not.toHaveBeenCalled();
      expect(mockHdfc.getOrder).not.toHaveBeenCalled();
    });

    it('should extract orderId from various possible gateway parameter names', async () => {
      mockPrisma.payment.findFirst.mockResolvedValue({
        id: samplePaymentId,
        orderId: sampleOrderId,
        hdfcOrderId: sampleOrderId,
        enrollmentId: sampleEnrollmentId,
        status: PAYMENT_STATUS.SUCCESS,
      });

      // Test order_id
      const res1 = await service.handleReturn({ order_id: sampleOrderId });
      expect(res1.orderId).toBe(sampleOrderId);

      // Test orderId
      const res2 = await service.handleReturn({ orderId: sampleOrderId });
      expect(res2.orderId).toBe(sampleOrderId);

      // Test orderid
      const res3 = await service.handleReturn({ orderid: sampleOrderId });
      expect(res3.orderId).toBe(sampleOrderId);
    });

    it('should redirect with Order not found when payment does not exist in DB', async () => {
      mockPrisma.payment.findFirst.mockResolvedValue(null);

      const result = await service.handleReturn({ order_id: 'ORD_UNKNOWN' });

      expect(result.success).toBe(false);
      expect(result.status).toBe(PAYMENT_STATUS.FAILED);
      expect(result.redirectUrl).toContain('/payment/status?failed=true');
      expect(result.redirectUrl).toContain('Order%20not%20found');
      expect(mockHdfc.getOrder).not.toHaveBeenCalled();
    });
  });

  describe('handleReturn: Idempotent Early Exits', () => {
    it('should return idempotent success redirect when payment is already in SUCCESS state', async () => {
      const existingSuccess = {
        id: samplePaymentId,
        orderId: sampleOrderId,
        hdfcOrderId: sampleOrderId,
        enrollmentId: sampleEnrollmentId,
        status: PAYMENT_STATUS.SUCCESS,
      };
      mockPrisma.payment.findFirst.mockResolvedValue(existingSuccess);

      const result = await service.handleReturn({ order_id: sampleOrderId });

      expect(result.success).toBe(true);
      expect(result.status).toBe(PAYMENT_STATUS.SUCCESS);
      expect(result.redirectUrl).toBe(
        `https://internship.innov8.com/payment/status?enrollmentId=${sampleEnrollmentId}&orderId=${sampleOrderId}&status=SUCCESS`
      );

      // Verify no secondary bank call or state transition was performed
      expect(mockHdfc.getOrder).not.toHaveBeenCalled();
      expect(mockStateService.transition).not.toHaveBeenCalled();
      expect(mockActivateEnrollment).not.toHaveBeenCalled();
    });

    it('should return idempotent failure redirect when payment is already in terminal FAILED state', async () => {
      const existingFailed = {
        id: samplePaymentId,
        orderId: sampleOrderId,
        hdfcOrderId: sampleOrderId,
        enrollmentId: sampleEnrollmentId,
        status: PAYMENT_STATUS.FAILED,
        failureReason: 'User cancelled OTP transaction',
      };
      mockPrisma.payment.findFirst.mockResolvedValue(existingFailed);

      const result = await service.handleReturn({ order_id: sampleOrderId });

      expect(result.success).toBe(false);
      expect(result.status).toBe(PAYMENT_STATUS.FAILED);
      expect(result.redirectUrl).toContain('/payment/status?');
      expect(result.redirectUrl).toContain('failed=true');
      expect(result.redirectUrl).toContain(encodeURIComponent('User cancelled OTP transaction'));

      expect(mockHdfc.getOrder).not.toHaveBeenCalled();
      expect(mockStateService.transition).not.toHaveBeenCalled();
    });
  });

  describe('handleReturn: Gateway Verification & Outcome Transitions', () => {
    it('should successfully capture payment, activate enrollment, and redirect to status page on CHARGED', async () => {
      const existingCreated = {
        id: samplePaymentId,
        orderId: sampleOrderId,
        hdfcOrderId: sampleOrderId,
        enrollmentId: sampleEnrollmentId,
        status: PAYMENT_STATUS.CREATED,
      };
      mockPrisma.payment.findFirst.mockResolvedValue(existingCreated);

      mockHdfc.getOrder.mockResolvedValue({
        status: HDFC_ORDER_STATUS.CHARGED,
        payment_method_type: 'UPI',
        txn_id: 'HDFC_TXN_998877',
      });

      const result = await service.handleReturn({ order_id: sampleOrderId });

      expect(mockHdfc.getOrder).toHaveBeenCalledWith(sampleOrderId);
      expect(mockStateService.transition).toHaveBeenCalledWith(
        samplePaymentId,
        PAYMENT_STATUS.SUCCESS,
        {
          method: 'UPI',
          gatewayReference: 'HDFC_TXN_998877',
        }
      );
      expect(mockActivateEnrollment).toHaveBeenCalledWith(sampleEnrollmentId);

      expect(result.success).toBe(true);
      expect(result.status).toBe(PAYMENT_STATUS.SUCCESS);
      expect(result.redirectUrl).toBe(
        `https://internship.innov8.com/payment/status?enrollmentId=${sampleEnrollmentId}&orderId=${sampleOrderId}&status=SUCCESS`
      );
    });

    it('should invoke fallback activateEnrollmentEngine when activateEnrollmentFn is not provided', async () => {
      const serviceWithoutFn = new PaymentService({
        prismaClient: mockPrisma,
        hdfcClient: mockHdfc,
        stateService: mockStateService,
        appConfig: mockConfig,
      });

      const existingCreated = {
        id: samplePaymentId,
        orderId: sampleOrderId,
        hdfcOrderId: sampleOrderId,
        enrollmentId: sampleEnrollmentId,
        status: PAYMENT_STATUS.CREATED,
      };
      mockPrisma.payment.findFirst.mockResolvedValue(existingCreated);

      mockHdfc.getOrder.mockResolvedValue({
        status: HDFC_ORDER_STATUS.CHARGED,
        payment_method_type: 'CARD',
      });

      const enrollmentController = require('../../../modules/enrollment/enrollment.controller');
      const spyActivate = jest
        .spyOn(enrollmentController, 'activateEnrollmentEngine')
        .mockResolvedValue({ status: 'ACTIVE' });

      const result = await serviceWithoutFn.handleReturn({ order_id: sampleOrderId });

      expect(spyActivate).toHaveBeenCalledWith(sampleEnrollmentId);
      expect(result.success).toBe(true);
      expect(result.status).toBe(PAYMENT_STATUS.SUCCESS);

      spyActivate.mockRestore();
    });

    it('should handle terminal bank failure and transition payment to FAILED', async () => {
      const existingCreated = {
        id: samplePaymentId,
        orderId: sampleOrderId,
        hdfcOrderId: sampleOrderId,
        enrollmentId: sampleEnrollmentId,
        status: PAYMENT_STATUS.CREATED,
      };
      mockPrisma.payment.findFirst.mockResolvedValue(existingCreated);

      mockHdfc.getOrder.mockResolvedValue({
        status: HDFC_ORDER_STATUS.AUTHENTICATION_FAILED,
        bank_error_message: 'Card authentication failed with 3D Secure issuer',
      });

      const result = await service.handleReturn({ order_id: sampleOrderId });

      expect(mockHdfc.getOrder).toHaveBeenCalledWith(sampleOrderId);
      expect(mockStateService.transition).toHaveBeenCalledWith(
        samplePaymentId,
        PAYMENT_STATUS.FAILED,
        {
          failureReason: 'Card authentication failed with 3D Secure issuer',
        }
      );
      expect(mockActivateEnrollment).not.toHaveBeenCalled();

      expect(result.success).toBe(false);
      expect(result.status).toBe(PAYMENT_STATUS.FAILED);
      expect(result.redirectUrl).toContain('failed=true');
      expect(result.redirectUrl).toContain(
        encodeURIComponent('Card authentication failed with 3D Secure issuer')
      );
    });

    it('should safely redirect to pending status if HDFC getOrder query throws a network timeout', async () => {
      const existingCreated = {
        id: samplePaymentId,
        orderId: sampleOrderId,
        hdfcOrderId: sampleOrderId,
        enrollmentId: sampleEnrollmentId,
        status: PAYMENT_STATUS.CREATED,
      };
      mockPrisma.payment.findFirst.mockResolvedValue(existingCreated);

      mockHdfc.getOrder.mockRejectedValue(new Error('Gateway timeout ETIMEDOUT'));

      const result = await service.handleReturn({ order_id: sampleOrderId });

      expect(result.success).toBe(false);
      expect(result.status).toBe(PAYMENT_STATUS.PENDING);
      expect(result.redirectUrl).toBe(
        `https://internship.innov8.com/payment/status?enrollmentId=${sampleEnrollmentId}&orderId=${sampleOrderId}&pending=true`
      );
      // Ensure payment was NOT mistakenly marked failed
      expect(mockStateService.transition).not.toHaveBeenCalledWith(
        samplePaymentId,
        PAYMENT_STATUS.FAILED,
        expect.anything()
      );
    });

    it('should redirect with pending status when bank reports an intermediate non-terminal state', async () => {
      const existingCreated = {
        id: samplePaymentId,
        orderId: sampleOrderId,
        hdfcOrderId: sampleOrderId,
        enrollmentId: sampleEnrollmentId,
        status: PAYMENT_STATUS.CREATED,
      };
      mockPrisma.payment.findFirst.mockResolvedValue(existingCreated);

      mockHdfc.getOrder.mockResolvedValue({
        status: HDFC_ORDER_STATUS.PENDING_VBV,
      });

      const result = await service.handleReturn({ order_id: sampleOrderId });

      expect(result.status).toBe(PAYMENT_STATUS.PENDING);
      expect(result.redirectUrl).toContain('pending=true');
      expect(mockActivateEnrollment).not.toHaveBeenCalled();
    });
  });

  describe('PaymentsController: handleReturn & createPaymentOrder HTTP Wrappers', () => {
    it('should invoke createPaymentOrder and return HTTP 201 created envelope', async () => {
      const req = {
        body: { enrollmentId: sampleEnrollmentId, provider: 'hdfc' },
        user: { id: 'usr-123' },
      };
      const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      };

      const { paymentService } = require('../../../modules/payments/services/payment.service');
      const spyCreate = jest.spyOn(paymentService, 'createOrder').mockResolvedValue({
        paymentId: samplePaymentId,
        orderId: sampleOrderId,
        status: 'CREATED',
      });

      await paymentsController.createPaymentOrder(req, res);

      expect(spyCreate).toHaveBeenCalledWith({
        enrollmentId: sampleEnrollmentId,
        user: { id: 'usr-123' },
        preferredProvider: 'hdfc',
      });
      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          data: expect.objectContaining({ orderId: sampleOrderId }),
        })
      );

      spyCreate.mockRestore();
    });

    it('should redirect GET return requests to computed redirectUrl', async () => {
      const req = {
        method: 'GET',
        query: { order_id: sampleOrderId },
      };
      const res = {
        redirect: jest.fn(),
      };

      // Mock service method on singleton used by controller
      const { paymentService } = require('../../../modules/payments/services/payment.service');
      const spyHandleReturn = jest.spyOn(paymentService, 'handleReturn').mockResolvedValue({
        success: true,
        redirectUrl: 'https://frontend.com/payment/status?status=SUCCESS',
      });

      await paymentsController.handleReturn(req, res);

      expect(spyHandleReturn).toHaveBeenCalledWith({ order_id: sampleOrderId });
      expect(res.redirect).toHaveBeenCalledWith(
        'https://frontend.com/payment/status?status=SUCCESS'
      );

      spyHandleReturn.mockRestore();
    });

    it('should merge body and query on POST return requests and redirect cleanly', async () => {
      const req = {
        method: 'POST',
        query: { source: 'bank' },
        body: { order_id: sampleOrderId, status: 'CHARGED' },
      };
      const res = {
        redirect: jest.fn(),
      };

      const { paymentService } = require('../../../modules/payments/services/payment.service');
      const spyHandleReturn = jest.spyOn(paymentService, 'handleReturn').mockResolvedValue({
        success: true,
        redirectUrl: 'https://frontend.com/payment/status?status=SUCCESS',
      });

      await paymentsController.handleReturn(req, res);

      expect(spyHandleReturn).toHaveBeenCalledWith({
        source: 'bank',
        order_id: sampleOrderId,
        status: 'CHARGED',
      });
      expect(res.redirect).toHaveBeenCalledWith(
        'https://frontend.com/payment/status?status=SUCCESS'
      );

      spyHandleReturn.mockRestore();
    });
  });
});
