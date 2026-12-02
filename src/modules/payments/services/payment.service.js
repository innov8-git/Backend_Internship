'use strict';

const { prisma: defaultPrisma } = require('../../../database');
const { hdfcProvider: defaultHdfcProvider } = require('../providers/hdfc.provider');
const { paymentStateService: defaultPaymentStateService } = require('./payment-state.service');
const defaultAppConfig = require('../../../config');
const logger = require('../../../libs/logger');
const ApiError = require('../../../utils/ApiError');
const {
  PAYMENT_STATUS,
  PAYMENT_PROVIDERS,
  SESSION_EXPIRY_MS,
  DEFAULT_CURRENCY,
  HDFC_ORDER_STATUS,
  TERMINAL_FAILURES,
} = require('../constants/payment.constants');
const { ENROLLMENT_STATUS } = require('../../../common/constants');
const { normalizeReferralCode } = require('../../admin/services/tpo-code.util');

/**
 * PaymentService
 * Manages order initiation, session lifecycle, idempotency checks, and checkout envelopes.
 * Adheres strictly to SOLID, DRY, and secure payment handling best practices.
 */
class PaymentService {
  /**
   * @param {Object} [deps] - Injected dependencies
   * @param {Object} [deps.prismaClient]
   * @param {Object} [deps.hdfcClient]
   * @param {Object} [deps.stateService]
   * @param {Object} [deps.appConfig]
   * @param {Function} [deps.activateEnrollmentFn]
   */
  constructor({
    prismaClient = defaultPrisma,
    hdfcClient = defaultHdfcProvider,
    stateService = defaultPaymentStateService,
    appConfig = defaultAppConfig,
    activateEnrollmentFn = null,
  } = {}) {
    this.prisma = prismaClient;
    this.hdfc = hdfcClient;
    this.paymentState = stateService;
    this.config = appConfig;
    this.activateEnrollment = activateEnrollmentFn;
  }

  /**
   * Generates a unique, concise order identifier strictly under 40 characters
   * as required by Juspay / HDFC SmartGateway specification.
   *
   * @param {string} enrollmentId
   * @returns {string} e.g. ORD_ENR_1a2b3c4d_172000_xy9z (approx 28 characters)
   */
  generateOrderId(enrollmentId) {
    const cleanId = String(enrollmentId || '').replace(/[^a-zA-Z0-9]/g, '').slice(-8);
    const ts = Date.now().toString().slice(-6);
    const rand = Math.random().toString(36).substring(2, 6);
    return `ORD_ENR_${cleanId}_${ts}_${rand}`;
  }

  /**
   * Builds the standard checkout envelope returned to the client.
   *
   * @param {Object} payment - Prisma payment record
   * @param {Object} enrollment - Enrollment record with plan details
   * @param {Object} user - User record initiating checkout
   * @returns {Object}
   */
  formatCheckoutResponse(payment, enrollment, user) {
    const desigName = enrollment.plan?.designation?.name || 'Internship';
    const duration = enrollment.plan?.durationMonths || 1;

    return {
      paymentId: payment.id,
      orderId: payment.orderId,
      provider: payment.provider,
      amount: payment.amount,
      currency: payment.currency,
      status: payment.status,
      payment_url: payment.paymentUrl || null,
      paymentUrl: payment.paymentUrl || null,
      checkoutData: {
        orderId: payment.orderId,
        amount: payment.amount,
        currency: payment.currency,
        merchantName: 'Innov8 Internship Portal',
        description: `${desigName} - ${duration} Month${duration > 1 ? 's' : ''}`,
        paymentUrl: payment.paymentUrl || null,
        prefill: {
          name: user.name || '',
          email: user.email || '',
          contact: user.phone || '',
        },
      },
    };
  }

  /**
   * Initiates a payment order with anti-tampering price calculation and 12-minute session reuse.
   *
   * @param {Object} params
   * @param {string} params.enrollmentId - UUID of the target enrollment
   * @param {Object} params.user - Authenticated user payload (req.user)
   * @param {string} [params.preferredProvider] - Optional gateway provider override
   * @returns {Promise<Object>} Formatted checkout response
   */
  async createOrder({ enrollmentId, user, preferredProvider = null, referralCode = null }) {
    if (!enrollmentId || typeof enrollmentId !== 'string' || !enrollmentId.trim()) {
      throw ApiError.validationError([
        { field: 'enrollmentId', message: 'Enrollment is required.' },
      ]);
    }

    if (!user || !user.id) {
      throw ApiError.unauthorized('UNAUTHENTICATED', 'Authentication required.');
    }

    // 1. Fetch enrollment with plan and user relations
    const enrollment = await this.prisma.enrollment.findUnique({
      where: { id: String(enrollmentId).trim() },
      include: {
        plan: {
          include: {
            designation: true,
            domain: true,
          },
        },
        user: true,
      },
    });

    if (!enrollment) {
      throw ApiError.notFound('Enrollment not found.');
    }

    // 2. Ownership check
    if (enrollment.userId !== user.id) {
      throw ApiError.forbidden('FORBIDDEN', 'You can only pay for your own enrollments.');
    }

    // 2b. Single-payer team guard: only the team leader can initiate payment for a team enrollment
    if (enrollment.teamId && typeof this.prisma.team?.findUnique === 'function') {
      const team = await this.prisma.team.findUnique({
        where: { id: enrollment.teamId },
        select: { id: true, leaderId: true, status: true, paidAt: true },
      });
      if (team) {
        if (team.leaderId !== user.id) {
          throw ApiError.forbidden(
            'LEADER_ONLY_PAYMENT',
            'Only the team leader can complete the consolidated team payment.',
          );
        }
        if (team.paidAt || team.status === 'ACTIVE') {
          throw ApiError.conflict('ALREADY_PAID', 'This team has already been paid for.');
        }
      }
    }

    // 3. SD3: Unverified users cannot pay
    if (!user.emailVerified) {
      throw ApiError.forbidden('EMAIL_NOT_VERIFIED', 'Verify your email address before paying.');
    }

    // 4. SD5: Must accept latest terms
    const latestTerms = await this.prisma.termsVersion.findFirst({
      orderBy: { version: 'desc' },
    });
    if (latestTerms) {
      const acceptance = await this.prisma.termsAcceptance.findFirst({
        where: {
          enrollmentId: enrollment.id,
          termsVersion: latestTerms.version,
        },
      });
      if (!acceptance) {
        throw ApiError.unprocessable(
          'TERMS_NOT_ACCEPTED',
          'Accept the latest terms and conditions before paying.'
        );
      }
    }

    // 5. Status check: Only PENDING_PAYMENT enrollments can be paid
    if (enrollment.status !== ENROLLMENT_STATUS.PENDING_PAYMENT) {
      throw ApiError.conflict('ALREADY_PAID', 'This enrollment has already been paid.');
    }

    // 6. Check if an already successful payment exists for this enrollment
    const existingSuccess = await this.prisma.payment.findFirst({
      where: {
        enrollmentId: enrollment.id,
        status: PAYMENT_STATUS.SUCCESS,
      },
    });
    if (existingSuccess) {
      throw ApiError.conflict('ALREADY_PAID', 'This enrollment has already been paid.');
    }

    // 7. Anti-tampering price calculation: Read directly from server snapshot in paise
    const snapshot = { ...(enrollment.priceSnapshot || {}) };

    // 7b. Optional TPO Reference Code validation & persistence on enrollment snapshot + user
    const normalizedRefCode = referralCode ? normalizeReferralCode(referralCode) : '';
    if (normalizedRefCode && typeof this.prisma.tpo?.findUnique === 'function') {
      const tpo = await this.prisma.tpo.findUnique({
        where: { referralCode: normalizedRefCode },
        select: { id: true, status: true, referralCode: true, name: true, college: true },
      });
      if (!tpo || tpo.status !== 'ACTIVE') {
        throw ApiError.validationError([
          {
            field: 'referralCode',
            message: 'Invalid or inactive TPO reference code. Please check with your college TPO.',
          },
        ]);
      }

      snapshot.referralCode = tpo.referralCode;
      snapshot.tpoId = tpo.id;

      if (typeof this.prisma.enrollment?.update === 'function') {
        await this.prisma.enrollment.update({
          where: { id: enrollment.id },
          data: { priceSnapshot: snapshot },
        });
      }
      if (!enrollment.user?.referredByTpoId && typeof this.prisma.user?.update === 'function') {
        await this.prisma.user.update({
          where: { id: enrollment.userId },
          data: {
            referredByTpoId: tpo.id,
            referralCodeUsed: tpo.referralCode,
          },
        });
      }
    }

    const amountInPaise = Number(snapshot.payableAmount);
    if (!amountInPaise || isNaN(amountInPaise) || amountInPaise <= 0) {
      throw ApiError.badRequest('INVALID_AMOUNT', 'Invalid enrollment payable amount.');
    }
    const currency = snapshot.currency || DEFAULT_CURRENCY;

    // 8. PAY-09 Idempotency: Reuse active fresh session if created within 12 minutes
    const sessionExpiryThreshold = new Date(Date.now() - SESSION_EXPIRY_MS);
    const activeFreshPayment = await this.prisma.payment.findFirst({
      where: {
        enrollmentId: enrollment.id,
        status: PAYMENT_STATUS.CREATED,
        createdAt: { gt: sessionExpiryThreshold },
        paymentUrl: { not: null },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (activeFreshPayment && activeFreshPayment.paymentUrl) {
      logger.info(
        `[PaymentService] Reusing active fresh payment session (${activeFreshPayment.orderId}) for enrollment ${enrollment.id}`
      );
      return this.formatCheckoutResponse(activeFreshPayment, enrollment, user);
    }

    // 9. Determine gateway provider
    let provider = preferredProvider;
    if (!provider) {
      provider = this.hdfc.isConfigured ? PAYMENT_PROVIDERS.HDFC : PAYMENT_PROVIDERS.MOCK;
    } else if (
      provider === PAYMENT_PROVIDERS.HDFC &&
      !this.hdfc.isConfigured &&
      process.env.NODE_ENV !== 'production'
    ) {
      logger.warn(
        '[PaymentService] HDFC provider requested but credentials are not configured; falling back to mock provider for local development.',
      );
      provider = PAYMENT_PROVIDERS.MOCK;
    }

    const orderId = this.generateOrderId(enrollment.id);

    // 10. Handle HDFC SmartGateway Provider
    if (provider === PAYMENT_PROVIDERS.HDFC) {
      const amountInRupees = Number((amountInPaise / 100).toFixed(2));
      const apiPrefix = this.config.server?.apiPrefix || '/api/v1';
      const baseUrl = this.config.apiBaseUrl || 'http://localhost:5000';
      const returnUrl = `${baseUrl}${apiPrefix}/payments/handle-return`;
      const desigName = enrollment.plan?.designation?.name || 'Internship';

      const sessionPayload = {
        order_id: orderId,
        amount: amountInRupees,
        currency,
        customer_id: String(user.id),
        customer_email: user.email,
        customer_phone: user.phone || '9999999999',
        action: 'paymentPage',
        return_url: returnUrl,
        description: `Internship Enrollment: ${desigName}`,
        metadata: {
          enrollmentId: enrollment.id,
          userId: user.id,
        },
      };

      const sessionResponse = await this.hdfc.createSession(sessionPayload);
      const paymentUrl = sessionResponse.payment_links?.web || sessionResponse.payment_url || null;
      const hdfcSessionId = sessionResponse.id || null;
      const expiresAt = new Date(Date.now() + SESSION_EXPIRY_MS);

      const payment = await this.prisma.payment.create({
        data: {
          enrollmentId: enrollment.id,
          userId: user.id,
          orderId,
          hdfcOrderId: orderId,
          hdfcSessionId,
          paymentUrl,
          provider: PAYMENT_PROVIDERS.HDFC,
          amount: amountInPaise,
          currency,
          status: PAYMENT_STATUS.CREATED,
          expiresAt,
        },
      });

      await this.prisma.paymentEvent.create({
        data: {
          paymentId: payment.id,
          eventId: `${orderId}_created`,
          type: 'payment.created',
          payload: {
            orderId,
            amount: amountInPaise,
            currency,
            sessionId: hdfcSessionId,
            provider: PAYMENT_PROVIDERS.HDFC,
          },
        },
      });

      logger.info(
        `[PaymentService] HDFC Payment order created: ${orderId} (Session: ${hdfcSessionId})`
      );

      return this.formatCheckoutResponse(payment, enrollment, user);
    }

    // 11. Handle Mock Provider (Local sandbox / tests fallback)
    const expiresAt = new Date(Date.now() + SESSION_EXPIRY_MS);
    const payment = await this.prisma.payment.create({
      data: {
        enrollmentId: enrollment.id,
        userId: user.id,
        orderId,
        provider: PAYMENT_PROVIDERS.MOCK,
        amount: amountInPaise,
        currency,
        status: PAYMENT_STATUS.CREATED,
        expiresAt,
      },
    });

    await this.prisma.paymentEvent.create({
      data: {
        paymentId: payment.id,
        eventId: `${orderId}_created`,
        type: 'payment.created',
        payload: {
          orderId,
          amount: amountInPaise,
          currency,
          provider: PAYMENT_PROVIDERS.MOCK,
        },
      },
    });

    logger.info(`[PaymentService] Mock Payment order created: ${orderId}`);

    return this.formatCheckoutResponse(payment, enrollment, user);
  }

  /**
   * Processes bank redirection from HDFC SmartGateway (GET or POST callback).
   * Performs immediate server-to-server verification directly with HDFC Bank,
   * transitions local payment state atomically via PaymentStateService,
   * executes post-payment fulfillment on success, and returns the target frontend redirect URL.
   *
   * @param {Object} data - Parameters received from bank redirect (req.query or req.body)
   * @returns {Promise<{ success: boolean, status: string, redirectUrl: string, orderId?: string, enrollmentId?: string }>}
   */
  async handleReturn(data = {}) {
    const rawOrderId = data.order_id || data.orderId || data.orderid || data.id;
    const clientUrl = this.config.clientUrl || 'http://localhost:5173';

    if (!rawOrderId || typeof rawOrderId !== 'string' || !rawOrderId.trim()) {
      logger.warn('[PaymentService] handleReturn invoked without valid order identifier', {
        receivedData: data,
      });
      return {
        success: false,
        status: PAYMENT_STATUS.FAILED,
        redirectUrl: `${clientUrl}/payment/status?failed=true&reason=${encodeURIComponent('Missing order identifier')}`,
      };
    }

    const cleanOrderId = String(rawOrderId).trim();

    // 1. Fetch payment record
    const payment = await this.prisma.payment.findFirst({
      where: {
        OR: [
          { hdfcOrderId: cleanOrderId },
          { orderId: cleanOrderId },
          { id: cleanOrderId },
        ],
      },
    });

    if (!payment) {
      logger.error(
        `[PaymentService] No payment found for bank return redirect with ID: ${cleanOrderId}`
      );
      return {
        success: false,
        status: PAYMENT_STATUS.FAILED,
        redirectUrl: `${clientUrl}/payment/status?failed=true&reason=${encodeURIComponent('Order not found')}`,
      };
    }

    // 2. Idempotency: If already SUCCESS (e.g. webhook processed earlier)
    if (payment.status === PAYMENT_STATUS.SUCCESS) {
      logger.info(
        `[PaymentService] Payment ${payment.orderId} is already SUCCESS. Returning idempotent redirect.`
      );
      return {
        success: true,
        status: PAYMENT_STATUS.SUCCESS,
        orderId: payment.orderId,
        enrollmentId: payment.enrollmentId,
        redirectUrl: `${clientUrl}/payment/status?enrollmentId=${payment.enrollmentId}&orderId=${payment.orderId}&status=SUCCESS`,
      };
    }

    // 3. Idempotency: If already in terminal FAILED status
    if (payment.status === PAYMENT_STATUS.FAILED) {
      logger.info(
        `[PaymentService] Payment ${payment.orderId} is already in terminal FAILED status. Returning idempotent redirect.`
      );
      const reason = payment.failureReason || 'Payment failed';
      return {
        success: false,
        status: PAYMENT_STATUS.FAILED,
        orderId: payment.orderId,
        enrollmentId: payment.enrollmentId,
        redirectUrl: `${clientUrl}/payment/status?enrollmentId=${payment.enrollmentId}&orderId=${payment.orderId}&failed=true&reason=${encodeURIComponent(reason)}`,
      };
    }

    // 4. Server-to-Server Direct Verification with HDFC SmartGateway
    const returnStatus = String(data.status || data.order_status || data.status_id || '').toUpperCase();
    const isExplicitUserExit =
      returnStatus === 'USER_DROPPED' ||
      returnStatus === 'CANCELLED' ||
      returnStatus === 'CANCEL' ||
      returnStatus === 'EXPIRED' ||
      returnStatus === 'FAILED' ||
      returnStatus === '21'; // Juspay status_id 21 is USER_DROPPED

    const sessionAgeMs = payment.createdAt ? Date.now() - new Date(payment.createdAt).getTime() : 0;
    const isSessionExpired = sessionAgeMs >= (15 * 60 * 1000); // 15 minutes HDFC bank session timeout

    let hdfcOrder;
    try {
      logger.info(
        `[PaymentService] Verifying status directly with HDFC gateway for order: ${payment.hdfcOrderId || payment.orderId}`
      );
      hdfcOrder = await this.hdfc.getOrder(payment.hdfcOrderId || payment.orderId);
    } catch (err) {
      logger.error(
        `[PaymentService] Bank order query failed for ${payment.orderId}: ${err.message}`
      );
      if (isSessionExpired || isExplicitUserExit) {
        const failureReason = isSessionExpired ? 'Payment session expired' : 'Payment cancelled by user';
        await this.paymentState.transition(payment.id, PAYMENT_STATUS.FAILED, {
          failureReason,
        }).catch(() => {});
        return {
          success: false,
          status: PAYMENT_STATUS.FAILED,
          orderId: payment.orderId,
          enrollmentId: payment.enrollmentId,
          redirectUrl: `${clientUrl}/payment/status?enrollmentId=${payment.enrollmentId}&orderId=${payment.orderId}&failed=true&reason=${encodeURIComponent(failureReason)}`,
        };
      }
      return {
        success: false,
        status: PAYMENT_STATUS.PENDING,
        orderId: payment.orderId,
        enrollmentId: payment.enrollmentId,
        redirectUrl: `${clientUrl}/payment/status?enrollmentId=${payment.enrollmentId}&orderId=${payment.orderId}&pending=true`,
      };
    }

    const bankStatus =
      hdfcOrder && hdfcOrder.status ? String(hdfcOrder.status).toUpperCase() : 'UNKNOWN';
    logger.info(`[PaymentService] HDFC API verified status for ${payment.orderId}: ${bankStatus}`);

    // 5. Success Path: Bank status is CHARGED
    if (bankStatus === HDFC_ORDER_STATUS.CHARGED) {
      const paymentMethod =
        hdfcOrder.payment_method_type ||
        hdfcOrder.payment_method ||
        data.payment_method_type ||
        data.payment_method ||
        null;
      const gatewayRef =
        hdfcOrder.txn_id ||
        hdfcOrder.bank_reference ||
        hdfcOrder.gateway_reference_id ||
        null;

      await this.paymentState.transition(payment.id, PAYMENT_STATUS.SUCCESS, {
        method: paymentMethod,
        gatewayReference: gatewayRef,
      });

      // Post-payment enrollment fulfillment
      try {
        if (typeof this.activateEnrollment === 'function') {
          await this.activateEnrollment(payment.enrollmentId);
        } else {
          const { activateEnrollmentEngine } = require('../../enrollment/enrollment.controller');
          await activateEnrollmentEngine(payment.enrollmentId);
        }
      } catch (fulfillmentErr) {
        logger.error(
          `[PaymentService] Post-payment activation failed for enrollment ${payment.enrollmentId}: ${fulfillmentErr.message}`
        );
      }

      return {
        success: true,
        status: PAYMENT_STATUS.SUCCESS,
        orderId: payment.orderId,
        enrollmentId: payment.enrollmentId,
        redirectUrl: `${clientUrl}/payment/status?enrollmentId=${payment.enrollmentId}&orderId=${payment.orderId}&status=SUCCESS`,
      };
    }

    // 6. Terminal Failure / Abandoned Path
    // If bank status is terminal failure, user closed/cancelled, session expired,
    // or user returned to the site while bank order is still NEW (abandoned before paying)
    const isAbandoned = bankStatus === HDFC_ORDER_STATUS.NEW;
    const isFailure =
      TERMINAL_FAILURES.includes(bankStatus) ||
      isExplicitUserExit ||
      isSessionExpired ||
      isAbandoned;

    if (isFailure) {
      let failureReason =
        hdfcOrder?.bank_error_message ||
        hdfcOrder?.error_message ||
        hdfcOrder?.message;

      if (!failureReason) {
        if (isSessionExpired) {
          failureReason = 'Payment session expired';
        } else if (isExplicitUserExit || bankStatus === 'USER_DROPPED' || bankStatus === 'CANCELLED' || isAbandoned) {
          failureReason = 'Payment cancelled by user';
        } else {
          failureReason = bankStatus;
        }
      }

      await this.paymentState.transition(payment.id, PAYMENT_STATUS.FAILED, {
        failureReason,
      });

      return {
        success: false,
        status: PAYMENT_STATUS.FAILED,
        orderId: payment.orderId,
        enrollmentId: payment.enrollmentId,
        redirectUrl: `${clientUrl}/payment/status?enrollmentId=${payment.enrollmentId}&orderId=${payment.orderId}&failed=true&reason=${encodeURIComponent(failureReason)}`,
      };
    }

    // 7. Non-terminal / Pending Path (e.g. PENDING_VBV, AUTHORIZING, NEW)
    await this.paymentState.transition(payment.id, PAYMENT_STATUS.PENDING).catch(() => {
      // Ignore if transition CREATED -> PENDING is already in progress
    });

    return {
      success: false,
      status: PAYMENT_STATUS.PENDING,
      orderId: payment.orderId,
      enrollmentId: payment.enrollmentId,
      redirectUrl: `${clientUrl}/payment/status?enrollmentId=${payment.enrollmentId}&orderId=${payment.orderId}&pending=true`,
    };
  }

  /**
   * Helper delegate to WebhookService for asynchronous event processing.
   *
   * @param {Object} body
   * @returns {Promise<Object>}
   */
  async processWebhookAsync(body) {
    const { webhookService } = require('./webhook.service');
    return webhookService.processWebhook(body);
  }

  /**
   * Admin Payment Sync (PAY-19)
   * Queries HDFC SmartGateway directly to reconcile a payment's status.
   *
   * @param {string} paymentIdOrOrderId - Payment UUID, orderId, or hdfcOrderId
   * @param {Object} [adminUser] - Requesting administrator
   * @returns {Promise<Object>}
   */
  async adminSyncPayment(paymentIdOrOrderId, adminUser = null) {
    if (!paymentIdOrOrderId || typeof paymentIdOrOrderId !== 'string' || !paymentIdOrOrderId.trim()) {
      throw ApiError.badRequest('INVALID_PAYMENT_ID', 'Payment identifier is required');
    }

    const cleanId = paymentIdOrOrderId.trim();

    const payment = await this.prisma.payment.findFirst({
      where: {
        OR: [
          { id: cleanId },
          { orderId: cleanId },
          { hdfcOrderId: cleanId },
        ],
      },
    });

    if (!payment) {
      throw ApiError.notFound(`Payment with ID "${cleanId}"`);
    }

    // Query HDFC SmartGateway directly
    const bankOrder = await this.hdfc.getOrder(payment.hdfcOrderId || payment.orderId);
    const bankStatus = bankOrder && bankOrder.status ? String(bankOrder.status).toUpperCase() : 'UNKNOWN';

    logger.info(`[PaymentService] Admin sync query returned status ${bankStatus} for payment ${payment.orderId}`);

    let updated = payment;

    if (bankStatus === HDFC_ORDER_STATUS.CHARGED) {
      if (payment.status !== PAYMENT_STATUS.SUCCESS) {
        updated = await this.paymentState.transition(payment.id, PAYMENT_STATUS.SUCCESS, {
          method: bankOrder.payment_method_type || bankOrder.payment_method || null,
          gatewayReference: bankOrder.txn_id || bankOrder.bank_reference || null,
        });

        // Trigger post-payment enrollment activation
        try {
          if (typeof this.activateEnrollment === 'function') {
            await this.activateEnrollment(payment.enrollmentId);
          } else {
            const { activateEnrollmentEngine } = require('../../enrollment/enrollment.controller');
            await activateEnrollmentEngine(payment.enrollmentId);
          }
        } catch (fulfillmentErr) {
          logger.error(`[PaymentService] Admin sync activation failed for ${payment.enrollmentId}: ${fulfillmentErr.message}`);
        }
      }
    } else if (TERMINAL_FAILURES.includes(bankStatus)) {
      if (payment.status !== PAYMENT_STATUS.FAILED) {
        const failureReason = bankOrder.bank_error_message || bankOrder.error_message || bankStatus;
        updated = await this.paymentState.transition(payment.id, PAYMENT_STATUS.FAILED, {
          failureReason,
        });
      }
    }

    if (adminUser && adminUser.id) {
      try {
        const { addAudit } = require('../../audit-log/audit-log.service');
        await addAudit({
          userId: adminUser.id,
          action: 'ADMIN_PAYMENT_SYNC',
          entity: 'Payment',
          entityId: payment.id,
          meta: { orderId: payment.orderId, bankStatus, previousStatus: payment.status, nextStatus: updated.status },
        });
      } catch (auditErr) {
        logger.warn(`[PaymentService] Could not write audit log for admin sync: ${auditErr.message}`);
      }
    }

    const finalPayment = await this.prisma.payment.findUnique({
      where: { id: payment.id },
      include: { events: { orderBy: { processedAt: 'desc' } } },
    });

    return {
      message: 'Payment synchronized with HDFC SmartGateway successfully',
      bankStatus,
      payment: finalPayment,
    };
  }

  /**
   * Admin Payment Refund (PAY-19)
   * Initiates full or partial refund via HdfcProvider and updates payment state.
   *
   * @param {string} paymentIdOrOrderId
   * @param {Object} [options]
   * @param {number} [options.amount] - Refund amount in rupees (optional; full remaining balance if omitted)
   * @param {string} [options.reason] - Explanation for refund
   * @param {Object} [options.adminUser] - Requesting administrator
   * @returns {Promise<Object>}
   */
  async adminRefundPayment(paymentIdOrOrderId, { amount = null, reason = 'Administrative refund', adminUser = null } = {}) {
    if (!paymentIdOrOrderId || typeof paymentIdOrOrderId !== 'string' || !paymentIdOrOrderId.trim()) {
      throw ApiError.badRequest('INVALID_PAYMENT_ID', 'Payment identifier is required');
    }

    const cleanId = paymentIdOrOrderId.trim();

    const payment = await this.prisma.payment.findFirst({
      where: {
        OR: [
          { id: cleanId },
          { orderId: cleanId },
          { hdfcOrderId: cleanId },
        ],
      },
    });

    if (!payment) {
      throw ApiError.notFound(`Payment with ID "${cleanId}"`);
    }

    if (payment.status !== PAYMENT_STATUS.SUCCESS && payment.status !== PAYMENT_STATUS.REFUND_PENDING) {
      throw ApiError.badRequest(
        'INVALID_PAYMENT_STATUS_FOR_REFUND',
        `Only successful payments can be refunded. Current status is ${payment.status}`
      );
    }

    const capturedPaise = payment.amount;
    const alreadyRefundedPaise = payment.refundAmount || 0;
    const remainingRefundablePaise = capturedPaise - alreadyRefundedPaise;

    if (remainingRefundablePaise <= 0) {
      throw ApiError.badRequest('ALREADY_FULLY_REFUNDED', 'This payment has already been fully refunded');
    }

    let targetRefundPaise = remainingRefundablePaise;
    if (amount !== null && amount !== undefined) {
      if (typeof amount !== 'number' || amount <= 0 || isNaN(amount)) {
        throw ApiError.badRequest('INVALID_REFUND_AMOUNT', 'Refund amount must be a positive number');
      }
      // amount is provided in major units (rupees)
      const requestedPaise = Math.round(amount * 100);
      if (requestedPaise > remainingRefundablePaise) {
        throw ApiError.badRequest(
          'REFUND_EXCEEDS_CAPTURED_AMOUNT',
          `Requested refund of ₹${amount.toFixed(2)} exceeds remaining refundable balance of ₹${(remainingRefundablePaise / 100).toFixed(2)}`
        );
      }
      targetRefundPaise = requestedPaise;
    }

    const targetRefundRupees = Number((targetRefundPaise / 100).toFixed(2));

    // Call HDFC SmartGateway refund API
    const refundResult = await this.hdfc.refund(
      payment.hdfcOrderId || payment.orderId,
      targetRefundRupees,
      reason
    );

    const refundId = refundResult.refund_id || refundResult.id || refundResult.unique_request_id || `ref_${Date.now()}`;
    const newRefundAmountPaise = alreadyRefundedPaise + targetRefundPaise;

    // Transition payment to REFUNDED
    await this.paymentState.transition(payment.id, PAYMENT_STATUS.REFUNDED, {
      refundId,
      refundAmount: newRefundAmountPaise,
      refundStatus: 'SUCCESS',
      reason,
    });

    if (adminUser && adminUser.id) {
      try {
        const { addAudit } = require('../../audit-log/audit-log.service');
        await addAudit({
          userId: adminUser.id,
          action: 'ADMIN_PAYMENT_REFUND',
          entity: 'Payment',
          entityId: payment.id,
          meta: {
            orderId: payment.orderId,
            refundId,
            refundRupees: targetRefundRupees,
            reason,
          },
        });
      } catch (auditErr) {
        logger.warn(`[PaymentService] Could not write audit log for admin refund: ${auditErr.message}`);
      }
    }

    const finalPayment = await this.prisma.payment.findUnique({
      where: { id: payment.id },
      include: { events: { orderBy: { processedAt: 'desc' } } },
    });

    return {
      message: 'Payment refund processed successfully',
      payment: finalPayment,
      refund: refundResult,
    };
  }
}

const paymentService = new PaymentService();

module.exports = {
  PaymentService,
  paymentService,
};
