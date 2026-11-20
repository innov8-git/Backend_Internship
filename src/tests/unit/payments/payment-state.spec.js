'use strict';

const {
  PaymentStateService,
  paymentStateService,
} = require('../../../modules/payments/services/payment-state.service');
const {
  PAYMENT_STATUS,
  VALID_TRANSITIONS,
} = require('../../../modules/payments/constants/payment.constants');
const ApiError = require('../../../utils/ApiError');

describe('Unit: PaymentStateService (PAY-07)', () => {
  let mockPrisma;
  let service;

  beforeEach(() => {
    mockPrisma = {
      payment: {
        findUnique: jest.fn(),
        update: jest.fn(),
      },
    };
    service = new PaymentStateService(mockPrisma);
  });

  describe('Pure Helpers: canTransition, getAllowedTransitions, isTerminalStatus', () => {
    it('should correctly determine valid transitions according to VALID_TRANSITIONS', () => {
      // CREATED transitions
      expect(service.canTransition(PAYMENT_STATUS.CREATED, PAYMENT_STATUS.PENDING)).toBe(true);
      expect(service.canTransition(PAYMENT_STATUS.CREATED, PAYMENT_STATUS.SUCCESS)).toBe(true);
      expect(service.canTransition(PAYMENT_STATUS.CREATED, PAYMENT_STATUS.FAILED)).toBe(true);
      expect(service.canTransition(PAYMENT_STATUS.CREATED, PAYMENT_STATUS.REFUNDED)).toBe(false);

      // PENDING transitions
      expect(service.canTransition(PAYMENT_STATUS.PENDING, PAYMENT_STATUS.SUCCESS)).toBe(true);
      expect(service.canTransition(PAYMENT_STATUS.PENDING, PAYMENT_STATUS.FAILED)).toBe(true);
      expect(service.canTransition(PAYMENT_STATUS.PENDING, PAYMENT_STATUS.CREATED)).toBe(false);

      // SUCCESS transitions
      expect(service.canTransition(PAYMENT_STATUS.SUCCESS, PAYMENT_STATUS.REFUND_PENDING)).toBe(true);
      expect(service.canTransition(PAYMENT_STATUS.SUCCESS, PAYMENT_STATUS.REFUNDED)).toBe(true);
      expect(service.canTransition(PAYMENT_STATUS.SUCCESS, PAYMENT_STATUS.FAILED)).toBe(false);
      expect(service.canTransition(PAYMENT_STATUS.SUCCESS, PAYMENT_STATUS.CREATED)).toBe(false);

      // Terminal FAILED transitions (cannot be revived)
      expect(service.canTransition(PAYMENT_STATUS.FAILED, PAYMENT_STATUS.SUCCESS)).toBe(false);
      expect(service.canTransition(PAYMENT_STATUS.FAILED, PAYMENT_STATUS.CREATED)).toBe(false);

      // REFUND_PENDING transitions
      expect(service.canTransition(PAYMENT_STATUS.REFUND_PENDING, PAYMENT_STATUS.REFUNDED)).toBe(true);
      expect(service.canTransition(PAYMENT_STATUS.REFUND_PENDING, PAYMENT_STATUS.SUCCESS)).toBe(true);
      expect(service.canTransition(PAYMENT_STATUS.REFUND_PENDING, PAYMENT_STATUS.FAILED)).toBe(false);

      // REFUNDED terminal transitions
      expect(service.canTransition(PAYMENT_STATUS.REFUNDED, PAYMENT_STATUS.SUCCESS)).toBe(false);
    });

    it('should treat identical status as an allowed idempotent transition', () => {
      expect(service.canTransition(PAYMENT_STATUS.SUCCESS, PAYMENT_STATUS.SUCCESS)).toBe(true);
      expect(service.canTransition(PAYMENT_STATUS.FAILED, PAYMENT_STATUS.FAILED)).toBe(true);
      expect(service.canTransition(PAYMENT_STATUS.CREATED, PAYMENT_STATUS.CREATED)).toBe(true);
    });

    it('should return false for missing or null arguments in canTransition', () => {
      expect(service.canTransition(null, PAYMENT_STATUS.SUCCESS)).toBe(false);
      expect(service.canTransition(PAYMENT_STATUS.CREATED, null)).toBe(false);
      expect(service.canTransition('UNKNOWN_STATUS', PAYMENT_STATUS.SUCCESS)).toBe(false);
    });

    it('should return allowed outbound transitions via getAllowedTransitions', () => {
      expect(service.getAllowedTransitions(PAYMENT_STATUS.CREATED)).toEqual([
        'PENDING',
        'SUCCESS',
        'FAILED',
      ]);
      expect(service.getAllowedTransitions(PAYMENT_STATUS.FAILED)).toEqual([]);
      expect(service.getAllowedTransitions('INVALID_STATUS')).toEqual([]);
    });

    it('should correctly identify terminal statuses', () => {
      expect(service.isTerminalStatus(PAYMENT_STATUS.FAILED)).toBe(true);
      expect(service.isTerminalStatus(PAYMENT_STATUS.REFUNDED)).toBe(true);
      expect(service.isTerminalStatus(PAYMENT_STATUS.CREATED)).toBe(false);
      expect(service.isTerminalStatus(PAYMENT_STATUS.PENDING)).toBe(false);
      expect(service.isTerminalStatus(PAYMENT_STATUS.SUCCESS)).toBe(false);
      expect(service.isTerminalStatus(PAYMENT_STATUS.REFUND_PENDING)).toBe(false);
    });
  });

  describe('transition: Validation & Edge Cases', () => {
    it('should throw badRequest if paymentId is missing or empty', async () => {
      await expect(service.transition('', PAYMENT_STATUS.SUCCESS)).rejects.toThrow(
        /Payment ID is required/
      );
      await expect(service.transition(null, PAYMENT_STATUS.SUCCESS)).rejects.toThrow(
        /Payment ID is required/
      );
      await expect(service.transition(12345, PAYMENT_STATUS.SUCCESS)).rejects.toThrow(
        /Payment ID is required/
      );
    });

    it('should throw badRequest if target status is invalid or unrecognized', async () => {
      await expect(service.transition('pay_001', 'BOGUS_STATUS')).rejects.toThrow(
        /is not a recognized payment status/
      );
      await expect(service.transition('pay_001', '')).rejects.toThrow(
        /is not a recognized payment status/
      );
    });

    it('should throw notFound if payment record does not exist in the database', async () => {
      mockPrisma.payment.findUnique.mockResolvedValue(null);

      await expect(service.transition('pay_missing', PAYMENT_STATUS.SUCCESS)).rejects.toThrow(
        /Payment with ID "pay_missing"/
      );
      expect(mockPrisma.payment.findUnique).toHaveBeenCalledWith({
        where: { id: 'pay_missing' },
      });
      expect(mockPrisma.payment.update).not.toHaveBeenCalled();
    });
  });

  describe('transition: Idempotency & Concurrency Protection', () => {
    it('should return existing payment idempotently without updating DB when already in target status', async () => {
      const existingSuccess = {
        id: 'pay_100',
        orderId: 'ORD_100',
        status: PAYMENT_STATUS.SUCCESS,
        paidAt: new Date('2026-11-20T10:00:00Z'),
        amount: 50000,
      };
      mockPrisma.payment.findUnique.mockResolvedValue(existingSuccess);

      const result = await service.transition('pay_100', PAYMENT_STATUS.SUCCESS);

      expect(result).toBe(existingSuccess);
      expect(mockPrisma.payment.findUnique).toHaveBeenCalledWith({ where: { id: 'pay_100' } });
      expect(mockPrisma.payment.update).not.toHaveBeenCalled();
    });

    it('should return existing failed payment idempotently when transitioning FAILED -> FAILED', async () => {
      const existingFailed = {
        id: 'pay_failed_101',
        orderId: 'ORD_101',
        status: PAYMENT_STATUS.FAILED,
        failureReason: 'User cancelled OTP',
      };
      mockPrisma.payment.findUnique.mockResolvedValue(existingFailed);

      const result = await service.transition('pay_failed_101', PAYMENT_STATUS.FAILED);

      expect(result).toBe(existingFailed);
      expect(mockPrisma.payment.update).not.toHaveBeenCalled();
    });
  });

  describe('transition: State Machine Enforcement', () => {
    it('should strictly reject illegal transition from FAILED to SUCCESS', async () => {
      const existingFailed = {
        id: 'pay_tamper_01',
        status: PAYMENT_STATUS.FAILED,
        failureReason: 'Payment declined by issuer',
      };
      mockPrisma.payment.findUnique.mockResolvedValue(existingFailed);

      await expect(service.transition('pay_tamper_01', PAYMENT_STATUS.SUCCESS)).rejects.toThrow(
        /cannot transition payment from FAILED to SUCCESS/
      );
      expect(mockPrisma.payment.update).not.toHaveBeenCalled();
    });

    it('should strictly reject illegal transition from SUCCESS to FAILED', async () => {
      const existingSuccess = {
        id: 'pay_captured_02',
        status: PAYMENT_STATUS.SUCCESS,
        paidAt: new Date(),
      };
      mockPrisma.payment.findUnique.mockResolvedValue(existingSuccess);

      await expect(service.transition('pay_captured_02', PAYMENT_STATUS.FAILED)).rejects.toThrow(
        /cannot transition payment from SUCCESS to FAILED/
      );
      expect(mockPrisma.payment.update).not.toHaveBeenCalled();
    });

    it('should strictly reject illegal transition from REFUNDED to SUCCESS', async () => {
      const existingRefunded = {
        id: 'pay_ref_03',
        status: PAYMENT_STATUS.REFUNDED,
      };
      mockPrisma.payment.findUnique.mockResolvedValue(existingRefunded);

      await expect(service.transition('pay_ref_03', PAYMENT_STATUS.SUCCESS)).rejects.toThrow(
        /cannot transition payment from REFUNDED to SUCCESS/
      );
      expect(mockPrisma.payment.update).not.toHaveBeenCalled();
    });
  });

  describe('transition: Successful State Transitions & Field Hydration', () => {
    it('should transition CREATED -> PENDING successfully and hydrate gateway session fields', async () => {
      const initial = { id: 'pay_p1', status: PAYMENT_STATUS.CREATED };
      const updatedExpected = {
        ...initial,
        status: PAYMENT_STATUS.PENDING,
        hdfcOrderId: 'ORD_HDFC_001',
        hdfcSessionId: 'sess_001',
        paymentUrl: 'https://smartgateway.hdfcuat.bank.in/web/v2/pay/sess_001',
      };

      mockPrisma.payment.findUnique.mockResolvedValue(initial);
      mockPrisma.payment.update.mockResolvedValue(updatedExpected);

      const result = await service.transition('pay_p1', PAYMENT_STATUS.PENDING, {
        hdfcOrderId: 'ORD_HDFC_001',
        hdfcSessionId: 'sess_001',
        paymentUrl: 'https://smartgateway.hdfcuat.bank.in/web/v2/pay/sess_001',
      });

      expect(mockPrisma.payment.update).toHaveBeenCalledWith({
        where: { id: 'pay_p1' },
        data: {
          status: PAYMENT_STATUS.PENDING,
          hdfcOrderId: 'ORD_HDFC_001',
          hdfcSessionId: 'sess_001',
          paymentUrl: 'https://smartgateway.hdfcuat.bank.in/web/v2/pay/sess_001',
        },
      });
      expect(result.status).toBe(PAYMENT_STATUS.PENDING);
      expect(result.hdfcOrderId).toBe('ORD_HDFC_001');
    });

    it('should transition PENDING -> SUCCESS, populating paidAt, method, and gatewayReference', async () => {
      const initial = { id: 'pay_succ_1', status: PAYMENT_STATUS.PENDING, paidAt: null };
      const fixedPaidAt = new Date('2026-11-20T12:00:00Z');
      const updatedExpected = {
        ...initial,
        status: PAYMENT_STATUS.SUCCESS,
        paidAt: fixedPaidAt,
        method: 'UPI',
        gatewayReference: 'HDFC_TXN_9988',
        receiptId: 'REC-2026-001',
      };

      mockPrisma.payment.findUnique.mockResolvedValue(initial);
      mockPrisma.payment.update.mockResolvedValue(updatedExpected);

      const result = await service.transition('pay_succ_1', PAYMENT_STATUS.SUCCESS, {
        paidAt: fixedPaidAt,
        method: 'UPI',
        gatewayReference: 'HDFC_TXN_9988',
        receiptId: 'REC-2026-001',
      });

      expect(mockPrisma.payment.update).toHaveBeenCalledWith({
        where: { id: 'pay_succ_1' },
        data: {
          status: PAYMENT_STATUS.SUCCESS,
          paidAt: fixedPaidAt,
          method: 'UPI',
          gatewayReference: 'HDFC_TXN_9988',
          receiptId: 'REC-2026-001',
        },
      });
      expect(result.status).toBe(PAYMENT_STATUS.SUCCESS);
    });

    it('should automatically set paidAt to current date if not provided on SUCCESS transition', async () => {
      const initial = { id: 'pay_succ_auto', status: PAYMENT_STATUS.CREATED, paidAt: null };
      mockPrisma.payment.findUnique.mockResolvedValue(initial);
      mockPrisma.payment.update.mockImplementation(async ({ data }) => ({
        ...initial,
        ...data,
      }));

      const result = await service.transition('pay_succ_auto', PAYMENT_STATUS.SUCCESS);

      expect(mockPrisma.payment.update).toHaveBeenCalled();
      const updateCallData = mockPrisma.payment.update.mock.calls[0][0].data;
      expect(updateCallData.status).toBe(PAYMENT_STATUS.SUCCESS);
      expect(updateCallData.paidAt).toBeInstanceOf(Date);
      expect(result.status).toBe(PAYMENT_STATUS.SUCCESS);
    });

    it('should transition CREATED -> FAILED and capture failureReason / reason', async () => {
      const initial = { id: 'pay_fail_1', status: PAYMENT_STATUS.CREATED };
      mockPrisma.payment.findUnique.mockResolvedValue(initial);
      mockPrisma.payment.update.mockImplementation(async ({ data }) => ({ ...initial, ...data }));

      const result = await service.transition('pay_fail_1', PAYMENT_STATUS.FAILED, {
        reason: 'Bank 3D-Secure timeout',
      });

      expect(mockPrisma.payment.update).toHaveBeenCalledWith({
        where: { id: 'pay_fail_1' },
        data: {
          status: PAYMENT_STATUS.FAILED,
          failureReason: 'Bank 3D-Secure timeout',
        },
      });
      expect(result.status).toBe(PAYMENT_STATUS.FAILED);
      expect(result.failureReason).toBe('Bank 3D-Secure timeout');
    });

    it('should transition SUCCESS -> REFUND_PENDING -> REFUNDED with refund metadata', async () => {
      // Step 1: SUCCESS -> REFUND_PENDING
      const paidPayment = {
        id: 'pay_ref_flow',
        status: PAYMENT_STATUS.SUCCESS,
        amount: 25000,
      };
      mockPrisma.payment.findUnique.mockResolvedValue(paidPayment);
      mockPrisma.payment.update.mockImplementation(async ({ data }) => ({ ...paidPayment, ...data }));

      const step1 = await service.transition('pay_ref_flow', PAYMENT_STATUS.REFUND_PENDING);
      expect(step1.status).toBe(PAYMENT_STATUS.REFUND_PENDING);

      // Step 2: REFUND_PENDING -> REFUNDED
      mockPrisma.payment.findUnique.mockResolvedValue(step1);
      const step2 = await service.transition('pay_ref_flow', PAYMENT_STATUS.REFUNDED, {
        refundId: 'ref_gateway_999',
        refundAmount: 25000,
        refundStatus: 'SUCCESS',
      });

      expect(step2.status).toBe(PAYMENT_STATUS.REFUNDED);
      expect(step2.refundId).toBe('ref_gateway_999');
      expect(step2.refundAmount).toBe(25000);
      expect(step2.refundStatus).toBe('SUCCESS');
    });

    it('should support passing a transaction client (options.tx) for atomic operations', async () => {
      const mockTx = {
        payment: {
          findUnique: jest.fn().mockResolvedValue({ id: 'pay_tx_1', status: PAYMENT_STATUS.CREATED }),
          update: jest.fn().mockResolvedValue({ id: 'pay_tx_1', status: PAYMENT_STATUS.SUCCESS }),
        },
      };

      const result = await service.transition('pay_tx_1', PAYMENT_STATUS.SUCCESS, { tx: mockTx });

      expect(mockTx.payment.findUnique).toHaveBeenCalledWith({ where: { id: 'pay_tx_1' } });
      expect(mockTx.payment.update).toHaveBeenCalled();
      expect(mockPrisma.payment.findUnique).not.toHaveBeenCalled();
      expect(mockPrisma.payment.update).not.toHaveBeenCalled();
      expect(result.status).toBe(PAYMENT_STATUS.SUCCESS);
    });

    it('should provide default singleton paymentStateService instance', () => {
      expect(paymentStateService).toBeInstanceOf(PaymentStateService);
      expect(typeof paymentStateService.transition).toBe('function');
      expect(typeof paymentStateService.canTransition).toBe('function');
    });
  });
});
