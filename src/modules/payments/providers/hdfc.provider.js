'use strict';

const axios = require('axios');
const crypto = require('crypto');
const config = require('../../../config');
const logger = require('../../../libs/logger');

/**
 * HDFC SmartGateway (Juspay Enterprise) HTTP Provider.
 *
 * Implements low-level transport, Basic Auth handshake, payload normalization,
 * and error handling for HDFC SmartGateway REST endpoints.
 *
 * Adheres to SOLID:
 * - Single Responsibility: Handles external gateway communication and transport normalization.
 * - Dependency Inversion: Allows injecting custom HTTP clients and config for isolated unit testing.
 */
class HdfcProvider {
  /**
   * @param {Object} [options] - Configuration overrides (useful for testing)
   * @param {string} [options.baseUrl] - SmartGateway API endpoint
   * @param {string} [options.clientId] - Merchant ID (x-merchant-id)
   * @param {string} [options.apiKey] - Merchant API Key (Basic Auth username)
   * @param {string} [options.responseKey] - Secret key for response signature verification
   * @param {import('axios').AxiosInstance} [options.httpClient] - Custom Axios instance
   */
  constructor(options = {}) {
    const hdfcConfig = config.hdfc || {};
    const has = (key) => Object.prototype.hasOwnProperty.call(options, key);

    this.baseUrl = (has('baseUrl') ? options.baseUrl || '' : hdfcConfig.baseUrl || 'https://smartgateway.hdfcuat.bank.in').replace(/\/+$/, '');
    this.clientId = (has('clientId') ? options.clientId || '' : hdfcConfig.clientId || '').trim();
    this.apiKey = (has('apiKey') ? options.apiKey || '' : hdfcConfig.apiKey || '').trim();
    this.responseKey = (has('responseKey') ? options.responseKey || '' : hdfcConfig.responseKey || '').trim();

    this.missingKeys = [];
    if (!this.apiKey) this.missingKeys.push('HDFC_API_KEY');
    if (!this.clientId) this.missingKeys.push('HDFC_CLIENT_ID');
    if (!this.responseKey) this.missingKeys.push('HDFC_RESPONSE_KEY');

    this.isConfigured = this.missingKeys.length === 0;

    if (!this.isConfigured) {
      logger.warn(`[HDFC Provider] Gateway disabled. Missing environment keys: ${this.missingKeys.join(', ')}`);
    }

    // Initialize or adopt HTTP client
    this.client =
      options.httpClient ||
      axios.create({
        baseURL: this.baseUrl,
        auth: {
          username: this.apiKey,
          password: '', // Juspay / HDFC API uses API Key as username with blank password
        },
        headers: {
          'Content-Type': 'application/json',
          'x-merchant-id': this.clientId,
          version: '2023-01-01',
        },
        timeout: 15000,
      });
  }

  /**
   * Asserts that gateway credentials are fully configured.
   * @throws {Error} If required environment variables are absent.
   */
  ensureConfigured() {
    if (!this.isConfigured) {
      const msg = `HDFC Payment Gateway is not configured. Missing: ${this.missingKeys.join(', ')}`;
      logger.error(`[HDFC Provider] ${msg}`);
      throw new Error(msg);
    }
  }

  /**
   * Validates the session creation request payload before dispatching.
   * @param {Object} payload
   * @private
   */
  _validateSessionPayload(payload) {
    if (!payload || typeof payload !== 'object') {
      throw new Error('Session creation payload must be an object');
    }
    if (!payload.order_id || typeof payload.order_id !== 'string') {
      throw new Error('order_id is required and must be a string');
    }
    if (payload.order_id.length > 40) {
      throw new Error('order_id exceeds HDFC 40-character maximum limit');
    }
    if (typeof payload.amount !== 'number' || payload.amount <= 0 || isNaN(payload.amount)) {
      throw new Error('amount must be a positive number in major currency units');
    }
    if (!payload.customer_id || typeof payload.customer_id !== 'string') {
      throw new Error('customer_id is required');
    }
    if (!payload.return_url || typeof payload.return_url !== 'string') {
      throw new Error('return_url is required');
    }
  }

  /**
   * Creates an HDFC SmartGateway payment session.
   *
   * @param {Object} params
   * @param {string} params.order_id - Unique order ID (max 40 chars)
   * @param {number} params.amount - Order amount in rupees (e.g. 499.00)
   * @param {string} [params.currency='INR'] - 3-letter currency code
   * @param {string} params.customer_id - Student / User UUID
   * @param {string} [params.customer_email] - Student email
   * @param {string} [params.customer_phone] - Student phone number
   * @param {string} params.return_url - Backend browser redirect endpoint
   * @param {string} [params.description] - Order description
   * @param {Object} [params.metadata] - Application metadata (enrollmentId, userId, etc.)
   * @returns {Promise<{id: string, order_id: string, status: string, payment_url: string, payment_links: Object, raw: Object}>}
   */
  async createSession(params) {
    this.ensureConfigured();
    this._validateSessionPayload(params);

    const sessionPayload = {
      order_id: params.order_id,
      amount: Number(params.amount.toFixed(2)),
      currency: params.currency || 'INR',
      customer_id: params.customer_id,
      customer_email: params.customer_email || undefined,
      customer_phone: params.customer_phone || undefined,
      payment_page_client_id: this.clientId,
      action: 'paymentPage',
      return_url: params.return_url,
      description: params.description || `Order ${params.order_id}`,
      metadata: params.metadata || {},
    };

    try {
      logger.info(`[HDFC Provider] Creating payment session for order: ${sessionPayload.order_id}, amount: ₹${sessionPayload.amount}`);
      const response = await this.client.post('/session', sessionPayload);

      const data = response.data || {};
      const paymentUrl = data.payment_links?.web || data.payment_link || null;

      logger.info(`[HDFC Provider] Session created successfully for order: ${data.order_id}, session_id: ${data.id}`);

      return {
        id: data.id,
        order_id: data.order_id,
        status: data.status,
        payment_url: paymentUrl,
        payment_links: data.payment_links || {},
        raw: data,
      };
    } catch (error) {
      const errorResponse = error.response?.data;
      const status = error.response?.status;
      const detail =
        errorResponse?.error_message ||
        errorResponse?.message ||
        errorResponse?.error ||
        error.message ||
        'Failed to initialize HDFC payment session';

      logger.error(`[HDFC Provider] Session creation failed (HTTP ${status || 'Network'}): ${detail}`, {
        orderId: sessionPayload.order_id,
        errorResponse,
      });

      const normalizedError = new Error(`HDFC Session Error: ${detail}`);
      normalizedError.statusCode = status || 502;
      normalizedError.raw = errorResponse;
      throw normalizedError;
    }
  }

  /**
   * Verifies HMAC-SHA256 signature returned by HDFC SmartGateway / Juspay.
   *
   * Evaluates both Algorithm A (Standard Juspay Double-Encoding) and
   * Algorithm B (Simple-Encoding Fallback) across Hex and Base64 representations.
   *
   * @param {Object} params - Query parameters or Form POST body received from gateway
   * @param {string} signature - HMAC-SHA256 signature string to verify
   * @returns {boolean} True if signature matches, false otherwise
   */
  verifySignature(params, signature) {
    if (!this.isConfigured) {
      logger.warn('[HDFC Provider] Signature verification requested while payment integration is unconfigured');
      return false;
    }

    if (!signature || typeof signature !== 'string') {
      logger.warn('[HDFC Provider] No valid signature string provided for verification');
      return false;
    }

    if (!params || typeof params !== 'object') {
      logger.warn('[HDFC Provider] No parameters object provided for signature verification');
      return false;
    }

    const trimmedSignature = signature.trim();
    if (!trimmedSignature) return false;

    try {
      const ignoredKeys = new Set([
        'signature',
        'signature_algorithm',
        '__v',
        'id',
        '_id',
        'payment_status',
        'requestId',
        'enrollmentId',
        'message',
        'failed',
      ]);

      const sortedKeys = Object.keys(params)
        .filter(
          (key) =>
            !ignoredKeys.has(key) &&
            params[key] !== undefined &&
            params[key] !== null &&
            params[key] !== '',
        )
        .sort();

      // Algorithm A: Double URL-Encoding (Official Juspay Specification)
      const signedParamsA = sortedKeys.map((key) => ({
        key: encodeURIComponent(key),
        value: encodeURIComponent(String(params[key])),
      }));
      const baseStringA = signedParamsA.map((p) => `${p.key}=${p.value}`).join('&');
      const finalDataA = encodeURIComponent(baseStringA);

      const expectedAHex = crypto
        .createHmac('sha256', this.responseKey)
        .update(finalDataA)
        .digest('hex');
      const expectedAB64 = crypto
        .createHmac('sha256', this.responseKey)
        .update(finalDataA)
        .digest('base64');

      // Algorithm B: Simple Encoding (Common Sandbox / Gateway variant)
      const baseStringB = sortedKeys.map((key) => `${key}=${params[key]}`).join('&');

      const expectedBHex = crypto
        .createHmac('sha256', this.responseKey)
        .update(baseStringB)
        .digest('hex');
      const expectedBB64 = crypto
        .createHmac('sha256', this.responseKey)
        .update(baseStringB)
        .digest('base64');

      const candidates = [expectedAHex, expectedAB64, expectedBHex, expectedBB64];

      const match = candidates.some(
        (expected) =>
          expected.toLowerCase() === trimmedSignature.toLowerCase() ||
          expected === trimmedSignature,
      );

      if (match) {
        logger.info('[HDFC Provider] Signature verified successfully');
        return true;
      }

      logger.warn(`[HDFC Provider] Signature mismatch. Received: ${trimmedSignature}`);
      return false;
    } catch (err) {
      logger.error(`[HDFC Provider] Signature verification exception: ${err.message}`);
      return false;
    }
  }

  /**
   * Retrieves order status and transaction metadata directly from HDFC SmartGateway.
   *
   * @param {string} orderId - Merchant order ID
   * @returns {Promise<{id: string, order_id: string, amount: number, currency: string, status: string, payment_method: string|null, payment_method_type: string|null, bank_error_message: string|null, raw: Object}>}
   */
  async getOrder(orderId) {
    this.ensureConfigured();

    if (typeof orderId !== 'string') {
      throw new Error('orderId is required and must be a string');
    }

    const trimmedOrderId = orderId.trim();
    if (!trimmedOrderId) {
      throw new Error('orderId cannot be empty');
    }

    try {
      logger.info(`[HDFC Provider] Querying order status for order: ${trimmedOrderId}`);
      const response = await this.client.get(`/orders/${encodeURIComponent(trimmedOrderId)}`);
      const data = response.data || {};

      logger.info(`[HDFC Provider] Order status retrieved: ${trimmedOrderId} -> ${data.status}`);

      return {
        id: data.id,
        order_id: data.order_id,
        amount: data.amount,
        currency: data.currency || 'INR',
        status: data.status,
        payment_method: data.payment_method || data.payment_method_type || null,
        payment_method_type: data.payment_method_type || null,
        bank_error_message: data.bank_error_message || data.error_message || null,
        raw: data,
      };
    } catch (error) {
      const errorResponse = error.response?.data;
      const status = error.response?.status;
      const detail =
        errorResponse?.error_message ||
        errorResponse?.message ||
        errorResponse?.error ||
        error.message ||
        'Failed to retrieve HDFC order status';

      logger.error(`[HDFC Provider] Get order failed (HTTP ${status || 'Network'}): ${detail}`, {
        orderId: trimmedOrderId,
        errorResponse,
      });

      const normalizedError = new Error(`HDFC Get Order Error: ${detail}`);
      normalizedError.statusCode = status || 502;
      normalizedError.raw = errorResponse;
      throw normalizedError;
    }
  }

  /**
   * Initiates a refund for a charged order via HDFC SmartGateway.
   *
   * @param {string} orderId - Merchant order ID
   * @param {number} amount - Refund amount in major currency units (e.g. 500.00)
   * @param {string} [reason] - Reason for refund (e.g. 'Student requested refund')
   * @returns {Promise<{id: string, status: string, amount: number, order_id: string, ref_id: string, raw: Object}>}
   */
  async refund(orderId, amount, reason) {
    this.ensureConfigured();

    if (typeof orderId !== 'string') {
      throw new Error('orderId is required and must be a string');
    }

    const trimmedOrderId = orderId.trim();
    if (!trimmedOrderId) {
      throw new Error('orderId cannot be empty');
    }

    if (typeof amount !== 'number' || amount <= 0 || isNaN(amount)) {
      throw new Error('amount must be a positive number in major currency units');
    }

    const uniqueRequestId = `ref_${Date.now()}_${trimmedOrderId.slice(-8)}`;
    const refundPayload = {
      order_id: trimmedOrderId,
      amount: Number(amount.toFixed(2)),
      unique_request_id: uniqueRequestId,
      reason: reason || 'Internship enrollment refund',
    };

    try {
      logger.info(`[HDFC Provider] Initiating refund for order: ${trimmedOrderId}, amount: ₹${refundPayload.amount}`);
      const response = await this.client.post('/refunds', refundPayload);
      const data = response.data || {};

      logger.info(`[HDFC Provider] Refund response received for order: ${trimmedOrderId}, status: ${data.status}, refund_id: ${data.id}`);

      return {
        id: data.id,
        status: data.status,
        amount: data.amount,
        order_id: data.order_id,
        ref_id: data.ref_id || uniqueRequestId,
        raw: data,
      };
    } catch (error) {
      const errorResponse = error.response?.data;
      const status = error.response?.status;
      const detail =
        errorResponse?.error_message ||
        errorResponse?.message ||
        errorResponse?.error ||
        error.message ||
        'Failed to initiate HDFC refund';

      logger.error(`[HDFC Provider] Refund failed (HTTP ${status || 'Network'}): ${detail}`, {
        orderId: trimmedOrderId,
        refundPayload,
        errorResponse,
      });

      const normalizedError = new Error(`HDFC Refund Error: ${detail}`);
      normalizedError.statusCode = status || 502;
      normalizedError.raw = errorResponse;
      throw normalizedError;
    }
  }
}

// Export singleton configured from central config, as well as the class definition for DI/testing
const defaultProvider = new HdfcProvider();
defaultProvider.HdfcProvider = HdfcProvider;
defaultProvider.hdfcProvider = defaultProvider;

module.exports = defaultProvider;
