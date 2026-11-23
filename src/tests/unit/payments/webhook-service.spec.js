'use strict';

const {
  WebhookService,
  webhookService,
} = require('../../../modules/payments/services/webhook.service');
const {
  PAYMENT_STATUS,
  HDFC_WEBHOOK_EVENTS,
} = require('../../../modules/payments/constants/payment.constants');

describe('Unit: WebhookService Deduplication & Queue Processing (PAY-12)', () => {
  let mockPrisma;
  let mockStateService;
  let mockActivateEnrollment;
  let service;

  const sampleOrderId = 'ORD_ENR_12345678_9999';
  const sampleEnrollmentId = 'enr-webhook-uuid-01';
  const samplePaymentId = 'pay-webhook-uuid-01';

  beforeEach(() => {
    mockPrisma = {
      payment: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      paymentEvent: {
        findUnique: jest.fn(),
        create: jest.fn().mockResolvedValue({ id: 'evt-created-01' }),
      },
    };

    mockStateService = {
      transition: jest.fn().mockResolvedValue({ id: samplePaymentId }),
      canTransition: jest.fn().mockReturnValue(true),
    };

    mockActivateEnrollment = jest.fn().mockResolvedValue({ status: 'ACTIVE' });

    service = new WebhookService({
      prismaClient: mockPrisma,
      stateService: mockStateService,
      activateEnrollmentFn: mockActivateEnrollment,
    });
  });

  describe('extractEventDetails & isDuplicateEvent', () => {
    it('should extract event details and generate standard unique event identifier', () => {
      const payload = {
        event_name: 'ORDER_SUCCEEDED',
        content: {
          order: {
            order_id: sampleOrderId,
          },
        },
      };

      const details = service.extractEventDetails(payload);

      expect(details.eventType).toBe('ORDER_SUCCEEDED');
      expect(details.orderId).toBe(sampleOrderId);
      expect(details.uniqueEventId).toBe(`ORDER_SUCCEEDED_${sampleOrderId}`);
    });

    it('should extract refund event details and include refund_id in uniqueEventId', () => {
      const payload = {
        event_name: 'REFUND_SUCCEEDED',
        content: {
          refund: {
            refund_id: 'ref_hdfc_555',
            order_id: sampleOrderId,
          },
        },
      };

      const details = service.extractEventDetails(payload);

      expect(details.eventType).toBe('REFUND_SUCCEEDED');
      expect(details.refundId).toBe('ref_hdfc_555');
      expect(details.uniqueEventId).toBe(`REFUND_SUCCEEDED_ref_hdfc_555_${sampleOrderId}`);
    });

    it('should identify duplicate events when eventId exists in PaymentEvent table', async () => {
      mockPrisma.paymentEvent.findUnique.mockResolvedValue({
        id: 'evt-existing-1',
        eventId: 'ORDER_SUCCEEDED_ORD_001',
      });

      const isDup = await service.isDuplicateEvent('ORDER_SUCCEEDED_ORD_001');
      expect(isDup).toBe(true);
      expect(mockPrisma.paymentEvent.findUnique).toHaveBeenCalledWith({
        where: { eventId: 'ORDER_SUCCEEDED_ORD_001' },
      });
    });

    it('should return false for new unique events not present in database', async () => {
      mockPrisma.paymentEvent.findUnique.mockResolvedValue(null);

      const isDup = await service.isDuplicateEvent('ORDER_SUCCEEDED_ORD_BRAND_NEW');
      expect(isDup).toBe(false);
    });
  });

  describe('processWebhook: Deduplication & Event Routing', () => {
    it('should ignore webhook payloads that do not have an event_name or type', async () => {
      const result = await service.processWebhook({});

      expect(result.status).toBe('ignored');
      expect(result.reason).toBe('MISSING_EVENT_NAME');
      expect(mockPrisma.payment.findFirst).not.toHaveBeenCalled();
    });

    it('should detect duplicate event and skip processing without updating payment', async () => {
      const payload = {
        event_name: 'ORDER_SUCCEEDED',
        content: { order: { order_id: sampleOrderId } },
      };

      mockPrisma.paymentEvent.findUnique.mockResolvedValue({
        id: 'existing-evt',
        eventId: `ORDER_SUCCEEDED_${sampleOrderId}`,
      });

      const result = await service.processWebhook(payload);

      expect(result.status).toBe('duplicate');
      expect(result.eventId).toBe(`ORDER_SUCCEEDED_${sampleOrderId}`);
      expect(mockStateService.transition).not.toHaveBeenCalled();
      expect(mockActivateEnrollment).not.toHaveBeenCalled();
    });

    it('should return unhandled for unknown event types', async () => {
      mockPrisma.paymentEvent.findUnique.mockResolvedValue(null);

      const result = await service.processWebhook({
        event_name: 'UNKNOWN_TEST_EVENT',
        order_id: sampleOrderId,
      });

      expect(result.status).toBe('unhandled');
      expect(result.eventType).toBe('UNKNOWN_TEST_EVENT');
    });
  });

  describe('handleOrderSucceeded', () => {
    it('should transition payment to SUCCESS, fulfill enrollment, and record PaymentEvent audit', async () => {
      mockPrisma.paymentEvent.findUnique.mockResolvedValue(null);

      const paymentRecord = {
        id: samplePaymentId,
        orderId: sampleOrderId,
        enrollmentId: sampleEnrollmentId,
        status: PAYMENT_STATUS.CREATED,
      };
      mockPrisma.payment.findFirst.mockResolvedValue(paymentRecord);

      const payload = {
        event_name: HDFC_WEBHOOK_EVENTS.ORDER_SUCCEEDED,
        content: {
          order: {
            order_id: sampleOrderId,
            payment_method_type: 'UPI',
            txn_id: 'TXN_UPI_999888',
          },
        },
      };

      const result = await service.processWebhook(payload);

      expect(result.status).toBe('processed');
      expect(mockStateService.transition).toHaveBeenCalledWith(
        samplePaymentId,
        PAYMENT_STATUS.SUCCESS,
        {
          method: 'UPI',
          gatewayReference: 'TXN_UPI_999888',
        }
      );
      expect(mockActivateEnrollment).toHaveBeenCalledWith(sampleEnrollmentId);

      expect(mockPrisma.paymentEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          paymentId: samplePaymentId,
          eventId: `ORDER_SUCCEEDED_${sampleOrderId}`,
          type: 'webhook.order_succeeded',
        }),
      });
    });

    it('should handle already captured payment idempotently without duplicate fulfillment', async () => {
      mockPrisma.paymentEvent.findUnique.mockResolvedValue(null);

      const alreadySuccessPayment = {
        id: samplePaymentId,
        orderId: sampleOrderId,
        enrollmentId: sampleEnrollmentId,
        status: PAYMENT_STATUS.SUCCESS, // Already success from browser redirect
      };
      mockPrisma.payment.findFirst.mockResolvedValue(alreadySuccessPayment);

      const payload = {
        event_name: HDFC_WEBHOOK_EVENTS.ORDER_SUCCEEDED,
        content: { order: { order_id: sampleOrderId } },
      };

      await service.processWebhook(payload);

      // Verify no duplicate transition or duplicate enrollment activation
      expect(mockStateService.transition).not.toHaveBeenCalled();
      expect(mockActivateEnrollment).not.toHaveBeenCalled();

      // But verify audit log is still permanently saved
      expect(mockPrisma.paymentEvent.create).toHaveBeenCalled();
    });

    it('should invoke fallback activateEnrollmentEngine when activateEnrollmentFn is not passed to constructor', async () => {
      mockPrisma.paymentEvent.findUnique.mockResolvedValue(null);

      const serviceNoFn = new WebhookService({
        prismaClient: mockPrisma,
        stateService: mockStateService,
      });

      const paymentRecord = {
        id: samplePaymentId,
        orderId: sampleOrderId,
        enrollmentId: sampleEnrollmentId,
        status: PAYMENT_STATUS.CREATED,
      };
      mockPrisma.payment.findFirst.mockResolvedValue(paymentRecord);

      const enrollmentController = require('../../../modules/enrollment/enrollment.controller');
      const spyActivate = jest
        .spyOn(enrollmentController, 'activateEnrollmentEngine')
        .mockResolvedValue({ status: 'ACTIVE' });

      await serviceNoFn.processWebhook({
        event_name: 'ORDER_SUCCEEDED',
        content: { order: { order_id: sampleOrderId } },
      });

      expect(spyActivate).toHaveBeenCalledWith(sampleEnrollmentId);
      spyActivate.mockRestore();
    });
  });

  describe('handleOrderFailed', () => {
    it('should transition payment to FAILED with failureReason and record PaymentEvent audit', async () => {
      mockPrisma.paymentEvent.findUnique.mockResolvedValue(null);

      const paymentRecord = {
        id: samplePaymentId,
        orderId: sampleOrderId,
        enrollmentId: sampleEnrollmentId,
        status: PAYMENT_STATUS.CREATED,
      };
      mockPrisma.payment.findFirst.mockResolvedValue(paymentRecord);

      const payload = {
        event_name: HDFC_WEBHOOK_EVENTS.ORDER_FAILED,
        content: {
          order: {
            order_id: sampleOrderId,
            error_message: 'Customer declined 3D Secure authentication',
          },
        },
      };

      const result = await service.processWebhook(payload);

      expect(result.status).toBe('processed');
      expect(mockStateService.transition).toHaveBeenCalledWith(
        samplePaymentId,
        PAYMENT_STATUS.FAILED,
        {
          failureReason: 'Customer declined 3D Secure authentication',
        }
      );
      expect(mockActivateEnrollment).not.toHaveBeenCalled();
      expect(mockPrisma.paymentEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          type: 'webhook.order_failed',
        }),
      });
    });

    it('should not transition to FAILED if payment is already in SUCCESS state', async () => {
      mockPrisma.paymentEvent.findUnique.mockResolvedValue(null);

      const successPayment = {
        id: samplePaymentId,
        orderId: sampleOrderId,
        status: PAYMENT_STATUS.SUCCESS,
      };
      mockPrisma.payment.findFirst.mockResolvedValue(successPayment);

      await service.processWebhook({
        event_name: 'ORDER_FAILED',
        content: { order: { order_id: sampleOrderId, error_message: 'Delayed error' } },
      });

      expect(mockStateService.transition).not.toHaveBeenCalled();
    });
  });

  describe('handleRefundSucceeded & handleRefundFailed', () => {
    it('should transition SUCCESS -> REFUND_PENDING -> REFUNDED on REFUND_SUCCEEDED event', async () => {
      mockPrisma.paymentEvent.findUnique.mockResolvedValue(null);

      const capturedPayment = {
        id: samplePaymentId,
        orderId: sampleOrderId,
        amount: 49900,
        status: PAYMENT_STATUS.SUCCESS,
      };
      mockPrisma.payment.findFirst.mockResolvedValue(capturedPayment);

      const payload = {
        event_name: HDFC_WEBHOOK_EVENTS.REFUND_SUCCEEDED,
        content: {
          refund: {
            refund_id: 'ref_987654',
            order_id: sampleOrderId,
            amount: 499.0, // Major units (Rupees)
            status: 'SUCCESS',
          },
        },
      };

      const result = await service.processWebhook(payload);

      expect(result.status).toBe('processed');
      expect(mockStateService.transition).toHaveBeenCalledWith(
        samplePaymentId,
        PAYMENT_STATUS.REFUND_PENDING
      );
      expect(mockStateService.transition).toHaveBeenCalledWith(
        samplePaymentId,
        PAYMENT_STATUS.REFUNDED,
        {
          refundId: 'ref_987654',
          refundAmount: 49900, // Converted to paise
          refundStatus: 'SUCCESS',
        }
      );
      expect(mockPrisma.paymentEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          type: 'webhook.refund_succeeded',
        }),
      });
    });

    it('should revert REFUND_PENDING to SUCCESS on REFUND_FAILED event', async () => {
      mockPrisma.paymentEvent.findUnique.mockResolvedValue(null);

      const pendingRefundPayment = {
        id: samplePaymentId,
        orderId: sampleOrderId,
        status: PAYMENT_STATUS.REFUND_PENDING,
      };
      mockPrisma.payment.findFirst.mockResolvedValue(pendingRefundPayment);

      const payload = {
        event_name: HDFC_WEBHOOK_EVENTS.REFUND_FAILED,
        content: {
          refund: {
            refund_id: 'ref_failed_111',
            order_id: sampleOrderId,
          },
        },
      };

      const result = await service.processWebhook(payload);

      expect(result.status).toBe('processed');
      expect(mockStateService.transition).toHaveBeenCalledWith(
        samplePaymentId,
        PAYMENT_STATUS.SUCCESS
      );
      expect(mockPrisma.paymentEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          type: 'webhook.refund_failed',
        }),
      });
    });
  });

  describe('Default Singleton Export', () => {
    it('should export functional webhookService singleton instance', () => {
      expect(webhookService).toBeInstanceOf(WebhookService);
      expect(typeof webhookService.processWebhook).toBe('function');
      expect(typeof webhookService.isDuplicateEvent).toBe('function');
    });
  });
});
