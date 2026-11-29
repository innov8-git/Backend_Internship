'use strict';

const config = require('../../../config');
const {
  PAYMENT_STATUS,
  PAYMENT_PROVIDERS,
  SESSION_EXPIRY_MS,
  HDFC_ORDER_STATUS,
  TERMINAL_FAILURES,
  HDFC_WEBHOOK_EVENTS,
  DEFAULT_CURRENCY,
  VALID_TRANSITIONS,
} = require('../../../modules/payments/constants/payment.constants');

describe('Unit: Central Config & Payment Constants (PAY-03)', () => {
  describe('Central Config (src/config/index.js)', () => {
    it('should expose frozen config.hdfc and apiBaseUrl', () => {
      expect(config.hdfc).toBeDefined();
      expect(config.apiBaseUrl).toBeDefined();

      expect(config.hdfc.baseUrl).toBe('https://smartgateway.hdfcuat.bank.in');
      expect(config.hdfc.clientId).toBe('SG4725');
      expect(config.hdfc.apiKey).toBe('A9FCA7FC8EE4D67BDBAA2EE3FD11B5');
      expect(config.hdfc.responseKey).toBe('6F96283631A4A69BD017C0EA35DE53');
      expect(config.hdfc.webhookUser).toBe('rentyantra');
      expect(config.hdfc.webhookPass).toBe('Rentyantra@#2026');
      expect(config.hdfc.expiryHours).toBe(24);

      expect(Object.isFrozen(config)).toBe(true);
      expect(Object.isFrozen(config.hdfc)).toBe(true);
    });

    it('should prevent mutation on config.hdfc', () => {
      expect(() => {
        config.hdfc.clientId = 'MODIFIED_ID';
      }).toThrow();
    });
  });

  describe('Payment Constants (payment.constants.js)', () => {
    it('should export all required PAYMENT_STATUS enum values', () => {
      expect(PAYMENT_STATUS.CREATED).toBe('CREATED');
      expect(PAYMENT_STATUS.PENDING).toBe('PENDING');
      expect(PAYMENT_STATUS.SUCCESS).toBe('SUCCESS');
      expect(PAYMENT_STATUS.FAILED).toBe('FAILED');
      expect(PAYMENT_STATUS.REFUND_PENDING).toBe('REFUND_PENDING');
      expect(PAYMENT_STATUS.REFUNDED).toBe('REFUNDED');
      expect(Object.isFrozen(PAYMENT_STATUS)).toBe(true);
    });

    it('should export PAYMENT_PROVIDERS with hdfc, mock, and razorpay', () => {
      expect(PAYMENT_PROVIDERS.HDFC).toBe('hdfc');
      expect(PAYMENT_PROVIDERS.MOCK).toBe('mock');
      expect(PAYMENT_PROVIDERS.RAZORPAY).toBe('razorpay');
      expect(Object.isFrozen(PAYMENT_PROVIDERS)).toBe(true);
    });

    it('should define SESSION_EXPIRY_MS as exactly 12 minutes', () => {
      expect(SESSION_EXPIRY_MS).toBe(12 * 60 * 1000);
    });

    it('should export HDFC_ORDER_STATUS and TERMINAL_FAILURES correctly', () => {
      expect(HDFC_ORDER_STATUS.CHARGED).toBe('CHARGED');
      expect(HDFC_ORDER_STATUS.FAILED).toBe('FAILED');
      expect(HDFC_ORDER_STATUS.AUTHENTICATION_FAILED).toBe('AUTHENTICATION_FAILED');

      expect(TERMINAL_FAILURES).toContain(HDFC_ORDER_STATUS.FAILED);
      expect(TERMINAL_FAILURES).toContain(HDFC_ORDER_STATUS.AUTHENTICATION_FAILED);
      expect(TERMINAL_FAILURES).toContain(HDFC_ORDER_STATUS.AUTHORIZATION_FAILED);
      expect(TERMINAL_FAILURES).toContain(HDFC_ORDER_STATUS.JUSPAY_DECLINED);
      expect(TERMINAL_FAILURES).toContain(HDFC_ORDER_STATUS.TIMED_OUT);

      expect(Object.isFrozen(TERMINAL_FAILURES)).toBe(true);
    });

    it('should export HDFC_WEBHOOK_EVENTS and DEFAULT_CURRENCY', () => {
      expect(HDFC_WEBHOOK_EVENTS.ORDER_SUCCEEDED).toBe('ORDER_SUCCEEDED');
      expect(HDFC_WEBHOOK_EVENTS.ORDER_FAILED).toBe('ORDER_FAILED');
      expect(HDFC_WEBHOOK_EVENTS.REFUND_SUCCEEDED).toBe('REFUND_SUCCEEDED');
      expect(HDFC_WEBHOOK_EVENTS.REFUND_FAILED).toBe('REFUND_FAILED');
      expect(DEFAULT_CURRENCY).toBe('INR');
      expect(Object.isFrozen(HDFC_WEBHOOK_EVENTS)).toBe(true);
    });

    it('should export frozen VALID_TRANSITIONS mapping legal payment state transitions', () => {
      expect(VALID_TRANSITIONS).toBeDefined();
      expect(Object.isFrozen(VALID_TRANSITIONS)).toBe(true);

      expect(VALID_TRANSITIONS[PAYMENT_STATUS.CREATED]).toEqual(['PENDING', 'SUCCESS', 'FAILED']);
      expect(VALID_TRANSITIONS[PAYMENT_STATUS.PENDING]).toEqual(['SUCCESS', 'FAILED']);
      expect(VALID_TRANSITIONS[PAYMENT_STATUS.SUCCESS]).toEqual(['REFUND_PENDING', 'REFUNDED']);
      expect(VALID_TRANSITIONS[PAYMENT_STATUS.FAILED]).toEqual([]);
      expect(VALID_TRANSITIONS[PAYMENT_STATUS.REFUND_PENDING]).toEqual(['REFUNDED', 'SUCCESS']);
      expect(VALID_TRANSITIONS[PAYMENT_STATUS.REFUNDED]).toEqual([]);
    });
  });
});
