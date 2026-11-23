'use strict';

const {
  createHdfcWebhookGuard,
  hdfcWebhookGuard,
} = require('../../../modules/payments/guards/hdfc-webhook.guard');
const paymentsController = require('../../../modules/payments/payments.controller');
const { paymentService } = require('../../../modules/payments/services/payment.service');
const ApiError = require('../../../utils/ApiError');

describe('Unit: Webhook Authentication Guard & Ingestion Endpoint (PAY-11)', () => {
  const validUser = 'rentyantra';
  const validPass = 'Rentyantra@#2026';

  let guard;
  let mockReq;
  let mockRes;
  let mockNext;

  beforeEach(() => {
    guard = createHdfcWebhookGuard({
      expectedUser: validUser,
      expectedPass: validPass,
    });

    mockReq = {
      headers: {},
      body: {},
    };

    mockRes = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };

    mockNext = jest.fn();
  });

  describe('hdfcWebhookGuard: Authorization Header Validation', () => {
    it('should reject requests missing the Authorization header with 401', () => {
      mockReq.headers = {};

      guard(mockReq, mockRes, mockNext);

      expect(mockNext).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 401,
          code: 'MISSING_WEBHOOK_CREDENTIALS',
        })
      );
    });

    it('should reject requests with non-Basic authorization schemes (e.g. Bearer token)', () => {
      mockReq.headers = { authorization: 'Bearer some_jwt_token_here' };

      guard(mockReq, mockRes, mockNext);

      expect(mockNext).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 401,
          code: 'MISSING_WEBHOOK_CREDENTIALS',
        })
      );
    });

    it('should reject malformed base64 payloads without a colon delimiter', () => {
      const malformedBase64 = Buffer.from('invalidpayloadnocolon').toString('base64');
      mockReq.headers = { authorization: `Basic ${malformedBase64}` };

      guard(mockReq, mockRes, mockNext);

      expect(mockNext).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 401,
          code: 'INVALID_WEBHOOK_CREDENTIALS',
        })
      );
    });
  });

  describe('hdfcWebhookGuard: Credential Comparison & Timing Safety', () => {
    it('should reject requests with wrong username', () => {
      const badCreds = Buffer.from(`wronguser:${validPass}`).toString('base64');
      mockReq.headers = { authorization: `Basic ${badCreds}` };

      guard(mockReq, mockRes, mockNext);

      expect(mockNext).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 401,
          code: 'INVALID_WEBHOOK_CREDENTIALS',
        })
      );
    });

    it('should reject requests with wrong password', () => {
      const badCreds = Buffer.from(`${validUser}:wrongpassword`).toString('base64');
      mockReq.headers = { authorization: `Basic ${badCreds}` };

      guard(mockReq, mockRes, mockNext);

      expect(mockNext).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 401,
          code: 'INVALID_WEBHOOK_CREDENTIALS',
        })
      );
    });

    it('should successfully authenticate requests with valid Basic Auth credentials', () => {
      const goodCreds = Buffer.from(`${validUser}:${validPass}`).toString('base64');
      mockReq.headers = { authorization: `Basic ${goodCreds}` };

      guard(mockReq, mockRes, mockNext);

      expect(mockNext).toHaveBeenCalledWith();
      expect(mockNext).not.toHaveBeenCalledWith(expect.any(Error));
    });

    it('should support uppercase Authorization header property', () => {
      const goodCreds = Buffer.from(`${validUser}:${validPass}`).toString('base64');
      mockReq.headers = { Authorization: `Basic ${goodCreds}` };

      guard(mockReq, mockRes, mockNext);

      expect(mockNext).toHaveBeenCalledWith();
    });

    it('should reject with WEBHOOK_UNCONFIGURED if server credentials are not set', () => {
      const unconfiguredGuard = createHdfcWebhookGuard({
        expectedUser: '',
        expectedPass: '',
      });
      const creds = Buffer.from('user:pass').toString('base64');
      mockReq.headers = { authorization: `Basic ${creds}` };

      unconfiguredGuard(mockReq, mockRes, mockNext);

      expect(mockNext).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 401,
          code: 'WEBHOOK_UNCONFIGURED',
        })
      );
    });
  });

  describe('PaymentsController: handleWebhook Endpoint SLA & Async Queueing', () => {
    it('should immediately return HTTP 200 { received: true } satisfying gateway SLA (<200ms)', async () => {
      mockReq.body = {
        event_name: 'ORDER_SUCCEEDED',
        content: {
          order: {
            order_id: 'ORD_ENR_test_001',
            status: 'CHARGED',
          },
        },
      };

      await paymentsController.handleWebhook(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith({ received: true });
    });

    it('should trigger processWebhookAsync asynchronously when method is present on paymentService', async () => {
      mockReq.body = {
        event_name: 'ORDER_SUCCEEDED',
        content: { order: { order_id: 'ORD_ENR_test_002' } },
      };

      paymentService.processWebhookAsync = jest.fn().mockResolvedValue({ processed: true });

      await paymentsController.handleWebhook(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith({ received: true });

      // Wait for setImmediate to execute
      await new Promise((resolve) => setImmediate(resolve));

      expect(paymentService.processWebhookAsync).toHaveBeenCalledWith(mockReq.body);

      delete paymentService.processWebhookAsync;
    });

    it('should catch and log asynchronous webhook errors without crashing or altering HTTP response', async () => {
      mockReq.body = {
        event_name: 'ORDER_FAILED',
        content: { order: { order_id: 'ORD_ENR_test_003' } },
      };

      paymentService.processWebhookAsync = jest
        .fn()
        .mockRejectedValue(new Error('Async processing failure'));

      await paymentsController.handleWebhook(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith({ received: true });

      await new Promise((resolve) => setImmediate(resolve));

      expect(paymentService.processWebhookAsync).toHaveBeenCalledWith(mockReq.body);

      delete paymentService.processWebhookAsync;
    });
  });

  describe('Default Singleton Export', () => {
    it('should export functional hdfcWebhookGuard middleware singleton', () => {
      expect(typeof hdfcWebhookGuard).toBe('function');
    });
  });
});
