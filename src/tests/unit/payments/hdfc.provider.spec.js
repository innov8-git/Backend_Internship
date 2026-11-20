'use strict';

const defaultProvider = require('../../../modules/payments/providers/hdfc.provider');
const { HdfcProvider } = defaultProvider;

describe('Unit: HdfcProvider REST Client (PAY-04)', () => {
  describe('Initialization and Configuration', () => {
    it('should initialize default provider using central config', () => {
      expect(defaultProvider).toBeInstanceOf(HdfcProvider);
      expect(defaultProvider.isConfigured).toBe(true);
      expect(defaultProvider.clientId).toBe('SG4725');
      expect(defaultProvider.baseUrl).toBe('https://smartgateway.hdfcuat.bank.in');
    });

    it('should detect missing credentials and disable integration gracefully', () => {
      const unconfiguredProvider = new HdfcProvider({
        clientId: '',
        apiKey: '',
        responseKey: '',
      });

      expect(unconfiguredProvider.isConfigured).toBe(false);
      expect(unconfiguredProvider.missingKeys).toContain('HDFC_API_KEY');
      expect(unconfiguredProvider.missingKeys).toContain('HDFC_CLIENT_ID');
      expect(unconfiguredProvider.missingKeys).toContain('HDFC_RESPONSE_KEY');

      expect(() => {
        unconfiguredProvider.ensureConfigured();
      }).toThrow(/HDFC Payment Gateway is not configured/);
    });
  });

  describe('Payload Validation (_validateSessionPayload)', () => {
    it('should reject non-object payload', () => {
      expect(() => defaultProvider._validateSessionPayload(null)).toThrow('Session creation payload must be an object');
      expect(() => defaultProvider._validateSessionPayload('invalid')).toThrow('Session creation payload must be an object');
    });

    it('should reject missing or non-string order_id', () => {
      expect(() =>
        defaultProvider._validateSessionPayload({
          amount: 500,
          customer_id: 'user_1',
          return_url: 'http://test.com',
        }),
      ).toThrow('order_id is required');
    });

    it('should reject order_id longer than 40 characters (HDFC constraint)', () => {
      const longOrderId = 'ORD_1234567890_1234567890_1234567890_1234567890_TOO_LONG';
      expect(() =>
        defaultProvider._validateSessionPayload({
          order_id: longOrderId,
          amount: 500,
          customer_id: 'user_1',
          return_url: 'http://test.com',
        }),
      ).toThrow(/exceeds HDFC 40-character maximum/);
    });

    it('should reject non-positive amount', () => {
      expect(() =>
        defaultProvider._validateSessionPayload({
          order_id: 'ORD_123',
          amount: 0,
          customer_id: 'user_1',
          return_url: 'http://test.com',
        }),
      ).toThrow(/amount must be a positive number/);

      expect(() =>
        defaultProvider._validateSessionPayload({
          order_id: 'ORD_123',
          amount: -100,
          customer_id: 'user_1',
          return_url: 'http://test.com',
        }),
      ).toThrow(/amount must be a positive number/);
    });

    it('should reject missing customer_id or return_url', () => {
      expect(() =>
        defaultProvider._validateSessionPayload({
          order_id: 'ORD_123',
          amount: 500,
          return_url: 'http://test.com',
        }),
      ).toThrow('customer_id is required');

      expect(() =>
        defaultProvider._validateSessionPayload({
          order_id: 'ORD_123',
          amount: 500,
          customer_id: 'user_1',
        }),
      ).toThrow('return_url is required');
    });
  });

  describe('Session Creation (createSession)', () => {
    it('should post to /session and return normalized response', async () => {
      const mockPost = jest.fn().mockResolvedValue({
        data: {
          id: 'sess_abc123',
          order_id: 'ORD_ENR_12345678_0001',
          status: 'NEW',
          payment_links: {
            web: 'https://smartgateway.hdfcuat.bank.in/web/checkout?id=sess_abc123',
            iframe: 'https://smartgateway.hdfcuat.bank.in/iframe?id=sess_abc123',
            mobile: 'https://smartgateway.hdfcuat.bank.in/mobile?id=sess_abc123',
          },
        },
      });

      const provider = new HdfcProvider({
        clientId: 'SG4725',
        apiKey: 'TEST_API_KEY',
        responseKey: 'TEST_RESP_KEY',
        httpClient: { post: mockPost },
      });

      const result = await provider.createSession({
        order_id: 'ORD_ENR_12345678_0001',
        amount: 499.5,
        customer_id: 'usr_abc',
        customer_email: 'student@example.com',
        customer_phone: '9876543210',
        return_url: 'http://localhost:5000/api/v1/payments/handle-return',
        description: 'Internship Plan Payment',
        metadata: { enrollmentId: 'enr_123' },
      });

      expect(mockPost).toHaveBeenCalledTimes(1);
      const [endpoint, payload] = mockPost.mock.calls[0];

      expect(endpoint).toBe('/session');
      expect(payload.order_id).toBe('ORD_ENR_12345678_0001');
      expect(payload.amount).toBe(499.5);
      expect(payload.currency).toBe('INR');
      expect(payload.customer_id).toBe('usr_abc');
      expect(payload.payment_page_client_id).toBe('SG4725');
      expect(payload.action).toBe('paymentPage');
      expect(payload.return_url).toBe('http://localhost:5000/api/v1/payments/handle-return');
      expect(payload.metadata).toEqual({ enrollmentId: 'enr_123' });

      expect(result.id).toBe('sess_abc123');
      expect(result.order_id).toBe('ORD_ENR_12345678_0001');
      expect(result.status).toBe('NEW');
      expect(result.payment_url).toBe('https://smartgateway.hdfcuat.bank.in/web/checkout?id=sess_abc123');
    });

    it('should normalize and rethrow HDFC error response with statusCode and details', async () => {
      const mockPost = jest.fn().mockRejectedValue({
        response: {
          status: 400,
          data: {
            error_code: 'INVALID_ORDER',
            error_message: 'Duplicate order_id detected',
          },
        },
      });

      const provider = new HdfcProvider({
        clientId: 'SG4725',
        apiKey: 'TEST_API_KEY',
        responseKey: 'TEST_RESP_KEY',
        httpClient: { post: mockPost },
      });

      await expect(
        provider.createSession({
          order_id: 'ORD_DUP',
          amount: 500,
          customer_id: 'usr_1',
          return_url: 'http://test.com',
        }),
      ).rejects.toThrow('HDFC Session Error: Duplicate order_id detected');
    });

    it('should normalize network or timeout errors cleanly', async () => {
      const mockPost = jest.fn().mockRejectedValue(new Error('connect ETIMEDOUT 10.0.0.1:443'));

      const provider = new HdfcProvider({
        clientId: 'SG4725',
        apiKey: 'TEST_API_KEY',
        responseKey: 'TEST_RESP_KEY',
        httpClient: { post: mockPost },
      });

      await expect(
        provider.createSession({
          order_id: 'ORD_TIMEOUT',
          amount: 500,
          customer_id: 'usr_1',
          return_url: 'http://test.com',
        }),
      ).rejects.toThrow('HDFC Session Error: connect ETIMEDOUT 10.0.0.1:443');
    });
  });

  describe('Signature Verification (verifySignature) (PAY-05)', () => {
    const crypto = require('crypto');
    const testSecret = 'TEST_RESPONSE_KEY_123456';
    const provider = new HdfcProvider({
      clientId: 'SG4725',
      apiKey: 'TEST_API_KEY',
      responseKey: testSecret,
    });

    const sampleParams = {
      order_id: 'ORD_12345',
      status: 'CHARGED',
      amount: '500.00',
      currency: 'INR',
    };

    it('should verify signature generated using Algorithm A (Double URL-Encoding) in Hex', () => {
      // Calculate Algorithm A expected Hex
      const sortedKeys = ['amount', 'currency', 'order_id', 'status'];
      const baseStringA = sortedKeys
        .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(sampleParams[k])}`)
        .join('&');
      const finalA = encodeURIComponent(baseStringA);
      const signatureAHex = crypto.createHmac('sha256', testSecret).update(finalA).digest('hex');

      const isValid = provider.verifySignature(sampleParams, signatureAHex);
      expect(isValid).toBe(true);
    });

    it('should verify signature generated using Algorithm A in Base64', () => {
      const sortedKeys = ['amount', 'currency', 'order_id', 'status'];
      const baseStringA = sortedKeys
        .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(sampleParams[k])}`)
        .join('&');
      const finalA = encodeURIComponent(baseStringA);
      const signatureAB64 = crypto.createHmac('sha256', testSecret).update(finalA).digest('base64');

      const isValid = provider.verifySignature(sampleParams, signatureAB64);
      expect(isValid).toBe(true);
    });

    it('should verify signature generated using Algorithm B (Simple Encoding) fallback', () => {
      const sortedKeys = ['amount', 'currency', 'order_id', 'status'];
      const baseStringB = sortedKeys.map((k) => `${k}=${sampleParams[k]}`).join('&');
      const signatureBHex = crypto.createHmac('sha256', testSecret).update(baseStringB).digest('hex');

      const isValid = provider.verifySignature(sampleParams, signatureBHex);
      expect(isValid).toBe(true);
    });

    it('should ignore system fields (__v, signature, enrollmentId, requestId, message)', () => {
      const sortedKeys = ['amount', 'currency', 'order_id', 'status'];
      const baseStringB = sortedKeys.map((k) => `${k}=${sampleParams[k]}`).join('&');
      const signatureBHex = crypto.createHmac('sha256', testSecret).update(baseStringB).digest('hex');

      const paramsWithSystemFields = {
        ...sampleParams,
        signature: signatureBHex,
        signature_algorithm: 'HMAC-SHA256',
        enrollmentId: 'enr_xyz',
        requestId: 'req_abc',
        message: 'Transaction completed',
        __v: 0,
      };

      const isValid = provider.verifySignature(paramsWithSystemFields, signatureBHex);
      expect(isValid).toBe(true);
    });

    it('should reject tampered parameters', () => {
      const sortedKeys = ['amount', 'currency', 'order_id', 'status'];
      const baseStringB = sortedKeys.map((k) => `${k}=${sampleParams[k]}`).join('&');
      const validSignature = crypto.createHmac('sha256', testSecret).update(baseStringB).digest('hex');

      const tamperedParams = {
        ...sampleParams,
        amount: '10.00', // Attacker altered amount
      };

      const isValid = provider.verifySignature(tamperedParams, validSignature);
      expect(isValid).toBe(false);
    });

    it('should reject invalid or forged signatures', () => {
      const isForgedValid = provider.verifySignature(sampleParams, 'forged_fake_signature_abc123');
      expect(isForgedValid).toBe(false);
    });

    it('should safely return false when signature or params are missing or invalid', () => {
      expect(provider.verifySignature(sampleParams, '')).toBe(false);
      expect(provider.verifySignature(sampleParams, null)).toBe(false);
      expect(provider.verifySignature(sampleParams, undefined)).toBe(false);
      expect(provider.verifySignature(null, 'valid_looking_sig')).toBe(false);
    });

    it('should return false when provider is unconfigured', () => {
      const unconfigured = new HdfcProvider({ clientId: '', apiKey: '', responseKey: '' });
      expect(unconfigured.verifySignature(sampleParams, 'any_signature')).toBe(false);
    });
  });

  describe('Order Query (getOrder) (PAY-06)', () => {
    it('should validate orderId requirement', async () => {
      await expect(defaultProvider.getOrder(null)).rejects.toThrow('orderId is required');
      await expect(defaultProvider.getOrder('')).rejects.toThrow('orderId cannot be empty');
      await expect(defaultProvider.getOrder(12345)).rejects.toThrow('orderId is required');
    });

    it('should query /orders/:orderId and return normalized order state', async () => {
      const mockGet = jest.fn().mockResolvedValue({
        data: {
          id: 'ord_hdfc_999',
          order_id: 'ORD_ENR_TEST_01',
          amount: 500,
          currency: 'INR',
          status: 'CHARGED',
          payment_method: 'UPI',
          payment_method_type: 'UPI_COLLECT',
        },
      });

      const provider = new HdfcProvider({
        clientId: 'SG4725',
        apiKey: 'TEST_API_KEY',
        responseKey: 'TEST_RESP_KEY',
        httpClient: { get: mockGet },
      });

      const order = await provider.getOrder('ORD_ENR_TEST_01');

      expect(mockGet).toHaveBeenCalledWith('/orders/ORD_ENR_TEST_01');
      expect(order.id).toBe('ord_hdfc_999');
      expect(order.order_id).toBe('ORD_ENR_TEST_01');
      expect(order.status).toBe('CHARGED');
      expect(order.amount).toBe(500);
      expect(order.payment_method).toBe('UPI');
    });

    it('should normalize 404 order not found error from gateway', async () => {
      const mockGet = jest.fn().mockRejectedValue({
        response: {
          status: 404,
          data: {
            error_code: 'ORDER_NOT_FOUND',
            message: 'Order does not exist',
          },
        },
      });

      const provider = new HdfcProvider({
        clientId: 'SG4725',
        apiKey: 'TEST_API_KEY',
        responseKey: 'TEST_RESP_KEY',
        httpClient: { get: mockGet },
      });

      await expect(provider.getOrder('NON_EXISTENT_ORDER')).rejects.toThrow('HDFC Get Order Error: Order does not exist');
    });
  });

  describe('Refund Management (refund) (PAY-06)', () => {
    it('should validate refund parameters', async () => {
      await expect(defaultProvider.refund('', 100)).rejects.toThrow('orderId cannot be empty');
      await expect(defaultProvider.refund('ORD_1', 0)).rejects.toThrow('amount must be a positive number');
      await expect(defaultProvider.refund('ORD_1', -50)).rejects.toThrow('amount must be a positive number');
      await expect(defaultProvider.refund('ORD_1', 'not-a-number')).rejects.toThrow('amount must be a positive number');
    });

    it('should post to /refunds with formatted major amount and return normalized result', async () => {
      const mockPost = jest.fn().mockResolvedValue({
        data: {
          id: 'ref_hdfc_001',
          status: 'SUCCESS',
          amount: 250.5,
          order_id: 'ORD_ENR_TEST_01',
          ref_id: 'ref_req_123',
        },
      });

      const provider = new HdfcProvider({
        clientId: 'SG4725',
        apiKey: 'TEST_API_KEY',
        responseKey: 'TEST_RESP_KEY',
        httpClient: { post: mockPost },
      });

      const result = await provider.refund('ORD_ENR_TEST_01', 250.5, 'Student cancellation');

      expect(mockPost).toHaveBeenCalledTimes(1);
      const [endpoint, payload] = mockPost.mock.calls[0];

      expect(endpoint).toBe('/refunds');
      expect(payload.order_id).toBe('ORD_ENR_TEST_01');
      expect(payload.amount).toBe(250.5);
      expect(payload.reason).toBe('Student cancellation');
      expect(payload.unique_request_id).toMatch(/^ref_\d+_/);

      expect(result.id).toBe('ref_hdfc_001');
      expect(result.status).toBe('SUCCESS');
      expect(result.amount).toBe(250.5);
      expect(result.order_id).toBe('ORD_ENR_TEST_01');
    });

    it('should normalize refund gateway decline error', async () => {
      const mockPost = jest.fn().mockRejectedValue({
        response: {
          status: 400,
          data: {
            error_code: 'REFUND_NOT_ALLOWED',
            error_message: 'Refund amount exceeds captured amount',
          },
        },
      });

      const provider = new HdfcProvider({
        clientId: 'SG4725',
        apiKey: 'TEST_API_KEY',
        responseKey: 'TEST_RESP_KEY',
        httpClient: { post: mockPost },
      });

      await expect(provider.refund('ORD_EXCEEDED', 99999)).rejects.toThrow(
        'HDFC Refund Error: Refund amount exceeds captured amount',
      );
    });
  });
});
