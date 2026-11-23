'use strict';

const { PaymentService } = require('../../../modules/payments/services/payment.service');
const {
  PAYMENT_STATUS,
  HDFC_ORDER_STATUS,
} = require('../../../modules/payments/constants/payment.constants');
const adminController = require('../../../modules/admin/admin.controller');

describe('PAY-19: Admin Payment Reconciliation (Sync) and Refunds API', () => {
  let mockPrisma;
  let mockHdfc;
  let mockPaymentState;
  let mockActivateEnrollment;
  let paymentService;
  const mockAdminUser = { id: 'admin_usr_1', role: 'ADMIN', name: 'Super Admin' };

  beforeEach(() => {
    jest.clearAllMocks();

    mockPrisma = {
      payment: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
      },
    };

    mockHdfc = {
      getOrder: jest.fn(),
      refund: jest.fn(),
    };

    mockPaymentState = {
      transition: jest.fn(),
    };

    mockActivateEnrollment = jest.fn().mockResolvedValue({ success: true });

    paymentService = new PaymentService({
      prismaClient: mockPrisma,
      hdfcClient: mockHdfc,
      stateService: mockPaymentState,
      appConfig: { clientUrl: 'http://localhost:5173' },
    });

    paymentService.activateEnrollment = mockActivateEnrollment;
  });

  describe('adminSyncPayment: Reconciliation with HDFC SmartGateway', () => {
    it('throws 400 if paymentId is invalid or empty', async () => {
      await expect(paymentService.adminSyncPayment('')).rejects.toThrow(
        'Payment identifier is required'
      );
      await expect(paymentService.adminSyncPayment(null)).rejects.toThrow(
        'Payment identifier is required'
      );
    });

    it('throws 404 if payment does not exist in database', async () => {
      mockPrisma.payment.findFirst.mockResolvedValue(null);

      await expect(paymentService.adminSyncPayment('pay_nonexistent', mockAdminUser)).rejects.toThrow(
        'Payment with ID "pay_nonexistent"'
      );
    });

    it('reconciles CHARGED bank order to SUCCESS and triggers fulfillment', async () => {
      const mockPayment = {
        id: 'pay_123',
        orderId: 'ord_123',
        hdfcOrderId: 'hdfc_ord_123',
        enrollmentId: 'enr_123',
        status: PAYMENT_STATUS.PENDING,
        amount: 499900,
      };

      mockPrisma.payment.findFirst.mockResolvedValue(mockPayment);
      mockHdfc.getOrder.mockResolvedValue({
        order_id: 'hdfc_ord_123',
        status: HDFC_ORDER_STATUS.CHARGED,
        payment_method_type: 'UPI',
        txn_id: 'txn_bank_999',
      });

      mockPaymentState.transition.mockResolvedValue({
        ...mockPayment,
        status: PAYMENT_STATUS.SUCCESS,
      });

      mockPrisma.payment.findUnique.mockResolvedValue({
        ...mockPayment,
        status: PAYMENT_STATUS.SUCCESS,
        events: [],
      });

      const result = await paymentService.adminSyncPayment('ord_123', mockAdminUser);

      expect(mockHdfc.getOrder).toHaveBeenCalledWith('hdfc_ord_123');
      expect(mockPaymentState.transition).toHaveBeenCalledWith(
        'pay_123',
        PAYMENT_STATUS.SUCCESS,
        expect.objectContaining({
          method: 'UPI',
          gatewayReference: 'txn_bank_999',
        })
      );
      expect(mockActivateEnrollment).toHaveBeenCalledWith('enr_123');
      expect(result.message).toContain('synchronized with HDFC SmartGateway successfully');
      expect(result.bankStatus).toBe('CHARGED');
    });

    it('reconciles TERMINAL_FAILURES bank order to FAILED', async () => {
      const mockPayment = {
        id: 'pay_123',
        orderId: 'ord_123',
        hdfcOrderId: 'hdfc_ord_123',
        enrollmentId: 'enr_123',
        status: PAYMENT_STATUS.CREATED,
        amount: 499900,
      };

      mockPrisma.payment.findFirst.mockResolvedValue(mockPayment);
      mockHdfc.getOrder.mockResolvedValue({
        order_id: 'hdfc_ord_123',
        status: HDFC_ORDER_STATUS.AUTHENTICATION_FAILED,
        bank_error_message: 'Customer cancelled OTP',
      });

      mockPaymentState.transition.mockResolvedValue({
        ...mockPayment,
        status: PAYMENT_STATUS.FAILED,
      });

      mockPrisma.payment.findUnique.mockResolvedValue({
        ...mockPayment,
        status: PAYMENT_STATUS.FAILED,
        events: [],
      });

      const result = await paymentService.adminSyncPayment('ord_123', mockAdminUser);

      expect(mockPaymentState.transition).toHaveBeenCalledWith(
        'pay_123',
        PAYMENT_STATUS.FAILED,
        expect.objectContaining({
          failureReason: 'Customer cancelled OTP',
        })
      );
      expect(mockActivateEnrollment).not.toHaveBeenCalled();
      expect(result.bankStatus).toBe(HDFC_ORDER_STATUS.AUTHENTICATION_FAILED);
    });
  });

  describe('adminRefundPayment: HDFC Gateway Refund API', () => {
    it('throws 400 if payment is not in SUCCESS status', async () => {
      const mockPayment = {
        id: 'pay_123',
        orderId: 'ord_123',
        status: PAYMENT_STATUS.CREATED,
        amount: 499900,
      };

      mockPrisma.payment.findFirst.mockResolvedValue(mockPayment);

      await expect(
        paymentService.adminRefundPayment('ord_123', { adminUser: mockAdminUser })
      ).rejects.toThrow('Only successful payments can be refunded');
    });

    it('throws 400 if payment has already been fully refunded', async () => {
      const mockPayment = {
        id: 'pay_123',
        orderId: 'ord_123',
        status: PAYMENT_STATUS.SUCCESS,
        amount: 499900,
        refundAmount: 499900,
      };

      mockPrisma.payment.findFirst.mockResolvedValue(mockPayment);

      await expect(
        paymentService.adminRefundPayment('ord_123', { adminUser: mockAdminUser })
      ).rejects.toThrow('This payment has already been fully refunded');
    });

    it('throws 400 if requested refund exceeds remaining captured amount', async () => {
      const mockPayment = {
        id: 'pay_123',
        orderId: 'ord_123',
        status: PAYMENT_STATUS.SUCCESS,
        amount: 499900, // ₹4999.00
        refundAmount: 200000, // ₹2000.00 refunded previously
      };

      mockPrisma.payment.findFirst.mockResolvedValue(mockPayment);

      // Attempting to refund ₹3500 when only ₹2999 is remaining
      await expect(
        paymentService.adminRefundPayment('ord_123', {
          amount: 3500,
          adminUser: mockAdminUser,
        })
      ).rejects.toThrow('exceeds remaining refundable balance');
    });

    it('successfully processes full refund when amount is omitted', async () => {
      const mockPayment = {
        id: 'pay_123',
        orderId: 'ord_123',
        hdfcOrderId: 'hdfc_ord_123',
        status: PAYMENT_STATUS.SUCCESS,
        amount: 499900,
        refundAmount: 0,
      };

      mockPrisma.payment.findFirst.mockResolvedValue(mockPayment);
      mockHdfc.refund.mockResolvedValue({
        id: 'ref_gateway_999',
        refund_id: 'ref_gateway_999',
        amount: 4999,
        status: 'SUCCESS',
      });

      mockPaymentState.transition.mockResolvedValue({
        ...mockPayment,
        status: PAYMENT_STATUS.REFUNDED,
        refundId: 'ref_gateway_999',
        refundAmount: 499900,
      });

      mockPrisma.payment.findUnique.mockResolvedValue({
        ...mockPayment,
        status: PAYMENT_STATUS.REFUNDED,
        refundId: 'ref_gateway_999',
        refundAmount: 499900,
        events: [],
      });

      const result = await paymentService.adminRefundPayment('ord_123', {
        reason: 'Student requested withdrawal within grace period',
        adminUser: mockAdminUser,
      });

      // HDFC refund method expects amount in rupees: 499900 paise = 4999 rupees
      expect(mockHdfc.refund).toHaveBeenCalledWith(
        'hdfc_ord_123',
        4999,
        'Student requested withdrawal within grace period'
      );

      expect(mockPaymentState.transition).toHaveBeenCalledWith(
        'pay_123',
        PAYMENT_STATUS.REFUNDED,
        expect.objectContaining({
          refundId: 'ref_gateway_999',
          refundAmount: 499900,
          reason: 'Student requested withdrawal within grace period',
        })
      );

      expect(result.message).toContain('Payment refund processed successfully');
    });

    it('successfully processes partial refund when valid partial amount is passed', async () => {
      const mockPayment = {
        id: 'pay_123',
        orderId: 'ord_123',
        hdfcOrderId: 'hdfc_ord_123',
        status: PAYMENT_STATUS.SUCCESS,
        amount: 499900, // ₹4999
        refundAmount: 0,
      };

      mockPrisma.payment.findFirst.mockResolvedValue(mockPayment);
      mockHdfc.refund.mockResolvedValue({
        id: 'ref_partial_123',
        amount: 1500,
        status: 'SUCCESS',
      });

      mockPaymentState.transition.mockResolvedValue({
        ...mockPayment,
        status: PAYMENT_STATUS.REFUNDED,
        refundId: 'ref_partial_123',
        refundAmount: 150000,
      });

      mockPrisma.payment.findUnique.mockResolvedValue({
        ...mockPayment,
        status: PAYMENT_STATUS.REFUNDED,
        refundId: 'ref_partial_123',
        refundAmount: 150000,
        events: [],
      });

      const result = await paymentService.adminRefundPayment('ord_123', {
        amount: 1500, // ₹1500 in rupees
        reason: 'Partial discount credit refund',
        adminUser: mockAdminUser,
      });

      expect(mockHdfc.refund).toHaveBeenCalledWith(
        'hdfc_ord_123',
        1500,
        'Partial discount credit refund'
      );

      expect(mockPaymentState.transition).toHaveBeenCalledWith(
        'pay_123',
        PAYMENT_STATUS.REFUNDED,
        expect.objectContaining({
          refundId: 'ref_partial_123',
          refundAmount: 150000,
        })
      );
    });
  });

  describe('Admin Controller Handlers Delegation', () => {
    it('syncAdminPayment controller delegates to paymentService', async () => {
      const req = { params: { id: 'ord_test' }, user: mockAdminUser };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      const { paymentService: globalPaymentService } = require('../../../modules/payments/services/payment.service');
      const spy = jest.spyOn(globalPaymentService, 'adminSyncPayment').mockResolvedValue({
        message: 'Payment synchronized',
      });

      await adminController.syncAdminPayment(req, res);

      expect(spy).toHaveBeenCalledWith('ord_test', mockAdminUser);
      expect(res.json).toHaveBeenCalled();
      spy.mockRestore();
    });

    it('refundAdminPayment controller delegates to paymentService', async () => {
      const req = {
        params: { id: 'ord_test' },
        body: { amount: 1000, reason: 'test refund' },
        user: mockAdminUser,
      };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      const { paymentService: globalPaymentService } = require('../../../modules/payments/services/payment.service');
      const spy = jest.spyOn(globalPaymentService, 'adminRefundPayment').mockResolvedValue({
        message: 'Refund completed',
      });

      await adminController.refundAdminPayment(req, res);

      expect(spy).toHaveBeenCalledWith('ord_test', {
        amount: 1000,
        reason: 'test refund',
        adminUser: mockAdminUser,
      });
      expect(res.json).toHaveBeenCalled();
      spy.mockRestore();
    });
  });
});
