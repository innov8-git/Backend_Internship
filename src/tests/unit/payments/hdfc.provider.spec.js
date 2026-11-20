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
});
