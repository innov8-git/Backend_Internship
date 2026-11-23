'use strict';

const {
  PaymentsCronService,
  DEFAULT_ABANDONED_TTL_MS,
  DEFAULT_CRON_INTERVAL_MS,
} = require('../../../modules/payments/services/payments-cron.service');
const { PAYMENT_STATUS } = require('../../../modules/payments/constants/payment.constants');

describe('PAY-19: PaymentsCronService - Abandoned Payment Session Expiry', () => {
  let mockPrisma;
  let mockPaymentState;
  let cronService;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();

    mockPrisma = {
      payment: {
        findMany: jest.fn(),
      },
    };

    mockPaymentState = {
      transition: jest.fn().mockResolvedValue({ id: 'pay_1', status: PAYMENT_STATUS.FAILED }),
    };

    cronService = new PaymentsCronService({
      prismaClient: mockPrisma,
      paymentStateService: mockPaymentState,
    });
  });

  afterEach(() => {
    cronService.stop();
    jest.useRealTimers();
  });

  describe('Configuration Defaults', () => {
    it('should have 24 hours default abandoned TTL', () => {
      expect(DEFAULT_ABANDONED_TTL_MS).toBe(24 * 60 * 60 * 1000);
    });

    it('should have 15 minutes default cron interval', () => {
      expect(DEFAULT_CRON_INTERVAL_MS).toBe(15 * 60 * 1000);
    });
  });

  describe('expireAbandonedPayments', () => {
    it('returns expiredCount 0 when no abandoned payments exist', async () => {
      mockPrisma.payment.findMany.mockResolvedValue([]);

      const result = await cronService.expireAbandonedPayments();

      expect(mockPrisma.payment.findMany).toHaveBeenCalledTimes(1);
      const findArgs = mockPrisma.payment.findMany.mock.calls[0][0];
      expect(findArgs.where.status).toBe(PAYMENT_STATUS.CREATED);
      expect(findArgs.where.createdAt.lt).toBeInstanceOf(Date);
      expect(result).toEqual({ expiredCount: 0, expiredPaymentIds: [] });
      expect(mockPaymentState.transition).not.toHaveBeenCalled();
    });

    it('identifies and expires CREATED payments older than 24h cutoff', async () => {
      const now = new Date('2026-11-23T12:00:00Z');
      const oldDate = new Date('2026-11-22T10:00:00Z'); // 26h ago

      mockPrisma.payment.findMany.mockResolvedValue([
        { id: 'pay_old_1', orderId: 'ord_1', createdAt: oldDate },
        { id: 'pay_old_2', orderId: 'ord_2', createdAt: oldDate },
      ]);

      const result = await cronService.expireAbandonedPayments({ now });

      expect(result.expiredCount).toBe(2);
      expect(result.expiredPaymentIds).toEqual(['pay_old_1', 'pay_old_2']);

      expect(mockPaymentState.transition).toHaveBeenCalledTimes(2);
      expect(mockPaymentState.transition).toHaveBeenCalledWith('pay_old_1', PAYMENT_STATUS.FAILED, {
        reason: 'SESSION_EXPIRED',
        failureReason: 'Abandoned order session expired after 24 hours',
        expiresAt: now,
      });
      expect(mockPaymentState.transition).toHaveBeenCalledWith('pay_old_2', PAYMENT_STATUS.FAILED, {
        reason: 'SESSION_EXPIRED',
        failureReason: 'Abandoned order session expired after 24 hours',
        expiresAt: now,
      });
    });

    it('continues processing remaining payments if one transition throws an error', async () => {
      const now = new Date('2026-11-23T12:00:00Z');
      mockPrisma.payment.findMany.mockResolvedValue([
        { id: 'pay_fail', orderId: 'ord_fail', createdAt: new Date('2026-11-22T08:00:00Z') },
        { id: 'pay_ok', orderId: 'ord_ok', createdAt: new Date('2026-11-22T08:00:00Z') },
      ]);

      mockPaymentState.transition
        .mockRejectedValueOnce(new Error('DB connection lock'))
        .mockResolvedValueOnce({ id: 'pay_ok', status: PAYMENT_STATUS.FAILED });

      const result = await cronService.expireAbandonedPayments({ now });

      expect(result.expiredCount).toBe(1);
      expect(result.expiredPaymentIds).toEqual(['pay_ok']);
      expect(mockPaymentState.transition).toHaveBeenCalledTimes(2);
    });
  });

  describe('Cron Lifecycle Management (start / stop)', () => {
    it('schedules execution on interval and stops cleanly', async () => {
      mockPrisma.payment.findMany.mockResolvedValue([]);

      cronService.start({ intervalMs: 5000 });
      expect(cronService.isRunning).toBe(true);

      // Warning when start called again while already running
      cronService.start({ intervalMs: 5000 });

      // Fast-forward interval
      jest.advanceTimersByTime(5000);
      expect(mockPrisma.payment.findMany).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(5000);
      expect(mockPrisma.payment.findMany).toHaveBeenCalledTimes(2);

      cronService.stop();
      expect(cronService.isRunning).toBe(false);

      jest.advanceTimersByTime(10000);
      expect(mockPrisma.payment.findMany).toHaveBeenCalledTimes(2);
    });
  });
});
