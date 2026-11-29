'use strict';

/**
 * Payment Status enum values aligned with Prisma schema enum `PaymentStatus`.
 */
const PAYMENT_STATUS = Object.freeze({
  CREATED: 'CREATED',
  PENDING: 'PENDING',
  SUCCESS: 'SUCCESS',
  FAILED: 'FAILED',
  REFUND_PENDING: 'REFUND_PENDING',
  REFUNDED: 'REFUNDED',
});

/**
 * Supported payment providers across ALFRE.
 */
const PAYMENT_PROVIDERS = Object.freeze({
  HDFC: 'hdfc',
  MOCK: 'mock',
  RAZORPAY: 'razorpay',
});

/**
 * Session validity window (12 minutes).
 * HDFC bank sessions naturally expire in 15 minutes; we reuse sessions only within 12 minutes
 * to guarantee students have sufficient buffer time to complete OTP / 3DS authentication.
 */
const SESSION_EXPIRY_MS = 12 * 60 * 1000;

/**
 * HDFC SmartGateway / Juspay order status codes.
 */
const HDFC_ORDER_STATUS = Object.freeze({
  NEW: 'NEW',
  PENDING_VBV: 'PENDING_VBV',
  AUTHORIZING: 'AUTHORIZING',
  AUTHORIZED: 'AUTHORIZED',
  CAPTURING: 'CAPTURING',
  CHARGED: 'CHARGED',
  FAILED: 'FAILED',
  AUTHORIZATION_FAILED: 'AUTHORIZATION_FAILED',
  AUTHENTICATION_FAILED: 'AUTHENTICATION_FAILED',
  JUSPAY_DECLINED: 'JUSPAY_DECLINED',
  TIMED_OUT: 'TIMED_OUT',
  PARTIAL_REFUNDED: 'PARTIAL_REFUNDED',
  REFUNDED: 'REFUNDED',
  VOIDED: 'VOIDED',
  USER_DROPPED: 'USER_DROPPED',
  CANCELLED: 'CANCELLED',
  EXPIRED: 'EXPIRED',
});

/**
 * Terminal failure statuses from HDFC SmartGateway API.
 * Any of these statuses indicates the transaction cannot be recovered and must be marked FAILED.
 */
const TERMINAL_FAILURES = Object.freeze([
  HDFC_ORDER_STATUS.FAILED,
  HDFC_ORDER_STATUS.AUTHORIZATION_FAILED,
  HDFC_ORDER_STATUS.AUTHENTICATION_FAILED,
  HDFC_ORDER_STATUS.JUSPAY_DECLINED,
  HDFC_ORDER_STATUS.TIMED_OUT,
  HDFC_ORDER_STATUS.USER_DROPPED,
  HDFC_ORDER_STATUS.CANCELLED,
  HDFC_ORDER_STATUS.EXPIRED,
  HDFC_ORDER_STATUS.VOIDED,
]);

/**
 * HDFC / Juspay Server-to-Server Webhook event types.
 */
const HDFC_WEBHOOK_EVENTS = Object.freeze({
  ORDER_SUCCEEDED: 'ORDER_SUCCEEDED',
  ORDER_FAILED: 'ORDER_FAILED',
  REFUND_SUCCEEDED: 'REFUND_SUCCEEDED',
  REFUND_FAILED: 'REFUND_FAILED',
});

const DEFAULT_CURRENCY = 'INR';

/**
 * State machine for payment status transitions.
 * Maps each status to the set of statuses it can legally transition to.
 * Enforces the Single Source of Truth for lifecycle transitions across:
 * - Payment order initiation
 * - Bank callback redirect
 * - S2S Webhook processing
 * - Admin manual sync and refunds
 */
const VALID_TRANSITIONS = Object.freeze({
  [PAYMENT_STATUS.CREATED]: Object.freeze([
    PAYMENT_STATUS.PENDING,
    PAYMENT_STATUS.SUCCESS,
    PAYMENT_STATUS.FAILED,
  ]),
  [PAYMENT_STATUS.PENDING]: Object.freeze([
    PAYMENT_STATUS.SUCCESS,
    PAYMENT_STATUS.FAILED,
  ]),
  [PAYMENT_STATUS.SUCCESS]: Object.freeze([
    PAYMENT_STATUS.REFUND_PENDING,
    PAYMENT_STATUS.REFUNDED,
  ]),
  [PAYMENT_STATUS.FAILED]: Object.freeze([]),
  [PAYMENT_STATUS.REFUND_PENDING]: Object.freeze([
    PAYMENT_STATUS.REFUNDED,
    PAYMENT_STATUS.SUCCESS,
  ]),
  [PAYMENT_STATUS.REFUNDED]: Object.freeze([]),
});

module.exports = {
  PAYMENT_STATUS,
  PAYMENT_PROVIDERS,
  SESSION_EXPIRY_MS,
  HDFC_ORDER_STATUS,
  TERMINAL_FAILURES,
  HDFC_WEBHOOK_EVENTS,
  DEFAULT_CURRENCY,
  VALID_TRANSITIONS,
};
