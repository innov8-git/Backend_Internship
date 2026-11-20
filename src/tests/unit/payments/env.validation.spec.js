'use strict';

const { envSchema } = require('../../../config/env.validation');

describe('Unit: HDFC Environment Variables Validation (PAY-02)', () => {
  const baseValidEnv = {
    NODE_ENV: 'test',
    PORT: 5000,
    DATABASE_URL: 'postgresql://postgres:pass@localhost:5432/test',
    JWT_SECRET: 'super-secret-jwt-key-minimum-16-chars',
    JWT_REFRESH_SECRET: 'super-secret-refresh-key-minimum-16-chars',
  };

  it('should accept valid HDFC configuration and set expected defaults', () => {
    const { error, value } = envSchema.validate({
      ...baseValidEnv,
      HDFC_CLIENT_ID: 'SG4725',
      HDFC_API_KEY: 'A9FCA7FC8EE4D67BDBAA2EE3FD11B5',
      HDFC_RESPONSE_KEY: '6F96283631A4A69BD017C0EA35DE53',
    });

    expect(error).toBeUndefined();
    expect(value.HDFC_CLIENT_ID).toBe('SG4725');
    expect(value.HDFC_API_KEY).toBe('A9FCA7FC8EE4D67BDBAA2EE3FD11B5');
    expect(value.HDFC_RESPONSE_KEY).toBe('6F96283631A4A69BD017C0EA35DE53');
    expect(value.HDFC_BASE_URL).toBe('https://smartgateway.hdfcuat.bank.in');
    expect(value.PAYMENT_EXPIRY_HOURS).toBe(24);
    expect(value.API_BASE_URL).toBe('http://localhost:5000');
  });

  it('should allow custom HDFC_BASE_URL and PAYMENT_EXPIRY_HOURS', () => {
    const { error, value } = envSchema.validate({
      ...baseValidEnv,
      HDFC_BASE_URL: 'https://smartgateway.hdfcbank.com',
      PAYMENT_EXPIRY_HOURS: 48,
      API_BASE_URL: 'https://api.alfre.com',
    });

    expect(error).toBeUndefined();
    expect(value.HDFC_BASE_URL).toBe('https://smartgateway.hdfcbank.com');
    expect(value.PAYMENT_EXPIRY_HOURS).toBe(48);
    expect(value.API_BASE_URL).toBe('https://api.alfre.com');
  });

  it('should reject invalid URI for HDFC_BASE_URL', () => {
    const { error } = envSchema.validate({
      ...baseValidEnv,
      HDFC_BASE_URL: 'not-a-valid-uri',
    });

    expect(error).toBeDefined();
    const hdfcError = error.details.find((d) => d.path.includes('HDFC_BASE_URL'));
    expect(hdfcError).toBeDefined();
  });

  it('should reject non-positive PAYMENT_EXPIRY_HOURS', () => {
    const { error } = envSchema.validate({
      ...baseValidEnv,
      PAYMENT_EXPIRY_HOURS: 0,
    });

    expect(error).toBeDefined();
    const expiryError = error.details.find((d) => d.path.includes('PAYMENT_EXPIRY_HOURS'));
    expect(expiryError).toBeDefined();
  });
});
