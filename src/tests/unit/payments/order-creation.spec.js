'use strict';

const {
  PaymentService,
  paymentService,
} = require('../../../modules/payments/services/payment.service');
const {
  PAYMENT_STATUS,
  PAYMENT_PROVIDERS,
  SESSION_EXPIRY_MS,
} = require('../../../modules/payments/constants/payment.constants');
const { ENROLLMENT_STATUS } = require('../../../common/constants');

describe('Unit: PaymentService Order Creation & Idempotency (PAY-08 & PAY-09)', () => {
  let mockPrisma;
  let mockHdfc;
  let mockStateService;
  let mockConfig;
  let service;

  const mockUser = {
    id: 'usr_student_01',
    name: 'Aarav Sharma',
    email: 'aarav@example.com',
    phone: '9876543210',
    emailVerified: true,
  };

  const mockPlan = {
    id: 'plan_01',
    durationMonths: 3,
    designation: { name: 'Full Stack Web Developer' },
    domain: { name: 'Engineering' },
  };

  const mockEnrollment = {
    id: 'enr-abcd-1234-efgh',
    userId: 'usr_student_01',
    status: ENROLLMENT_STATUS.PENDING_PAYMENT,
    plan: mockPlan,
    priceSnapshot: {
      payableAmount: 49900, // ₹499.00 in paise
      currency: 'INR',
    },
  };

  beforeEach(() => {
    mockPrisma = {
      enrollment: {
        findUnique: jest.fn(),
      },
      termsVersion: {
        findFirst: jest.fn(),
      },
      termsAcceptance: {
        findFirst: jest.fn(),
      },
      payment: {
        findFirst: jest.fn(),
        create: jest.fn(),
      },
      paymentEvent: {
        create: jest.fn(),
      },
    };

    mockHdfc = {
      isConfigured: true,
      createSession: jest.fn(),
    };

    mockStateService = {
      transition: jest.fn(),
      canTransition: jest.fn(),
    };

    mockConfig = {
      server: { apiPrefix: '/api/v1' },
      apiBaseUrl: 'https://api.internship.example.com',
    };

    service = new PaymentService({
      prismaClient: mockPrisma,
      hdfcClient: mockHdfc,
      stateService: mockStateService,
      appConfig: mockConfig,
    });
  });

  describe('generateOrderId', () => {
    it('should generate order ID strictly under 40 characters complying with HDFC Juspay limits', () => {
      const orderId = service.generateOrderId('enr-1234-5678-90ab');
      expect(typeof orderId).toBe('string');
      expect(orderId.startsWith('ORD_ENR_')).toBe(true);
      expect(orderId.length).toBeLessThanOrEqual(40);
      expect(orderId.length).toBeGreaterThan(15);
    });
  });

  describe('createOrder: Validation and Authorization Guards (PAY-08)', () => {
    it('should throw validation error when enrollmentId is missing or empty', async () => {
      await expect(
        service.createOrder({ enrollmentId: '', user: mockUser })
      ).rejects.toMatchObject({
        statusCode: 422,
        code: 'VALIDATION_ERROR',
        details: expect.arrayContaining([
          expect.objectContaining({ field: 'enrollmentId', message: 'Enrollment is required.' }),
        ]),
      });

      await expect(
        service.createOrder({ enrollmentId: null, user: mockUser })
      ).rejects.toMatchObject({
        statusCode: 422,
        code: 'VALIDATION_ERROR',
      });
    });

    it('should throw unauthenticated error when user is missing or has no ID', async () => {
      await expect(
        service.createOrder({ enrollmentId: 'enr-1', user: null })
      ).rejects.toThrow(/Authentication required/);
      await expect(
        service.createOrder({ enrollmentId: 'enr-1', user: {} })
      ).rejects.toThrow(/Authentication required/);
    });

    it('should throw notFound when enrollment is not in database', async () => {
      mockPrisma.enrollment.findUnique.mockResolvedValue(null);

      await expect(
        service.createOrder({ enrollmentId: 'enr-nonexistent', user: mockUser })
      ).rejects.toThrow(/Enrollment not found/);
    });

    it('should throw forbidden when enrollment belongs to another student', async () => {
      mockPrisma.enrollment.findUnique.mockResolvedValue({
        ...mockEnrollment,
        userId: 'usr_other_student',
      });

      await expect(
        service.createOrder({ enrollmentId: mockEnrollment.id, user: mockUser })
      ).rejects.toThrow(/You can only pay for your own enrollments/);
    });

    it('should throw forbidden (SD3) when student email is not verified', async () => {
      mockPrisma.enrollment.findUnique.mockResolvedValue(mockEnrollment);

      await expect(
        service.createOrder({
          enrollmentId: mockEnrollment.id,
          user: { ...mockUser, emailVerified: false },
        })
      ).rejects.toThrow(/Verify your email address before paying/);
    });

    it('should throw unprocessable (SD5) when latest terms are not accepted by student', async () => {
      mockPrisma.enrollment.findUnique.mockResolvedValue(mockEnrollment);
      mockPrisma.termsVersion.findFirst.mockResolvedValue({ version: 'v2.1' });
      mockPrisma.termsAcceptance.findFirst.mockResolvedValue(null); // Not accepted

      await expect(
        service.createOrder({ enrollmentId: mockEnrollment.id, user: mockUser })
      ).rejects.toThrow(/Accept the latest terms and conditions before paying/);

      expect(mockPrisma.termsAcceptance.findFirst).toHaveBeenCalledWith({
        where: {
          enrollmentId: mockEnrollment.id,
          termsVersion: 'v2.1',
        },
      });
    });

    it('should throw conflict when enrollment status is already ACTIVE or not PENDING_PAYMENT', async () => {
      mockPrisma.enrollment.findUnique.mockResolvedValue({
        ...mockEnrollment,
        status: ENROLLMENT_STATUS.ACTIVE,
      });

      await expect(
        service.createOrder({ enrollmentId: mockEnrollment.id, user: mockUser })
      ).rejects.toThrow(/This enrollment has already been paid/);
    });

    it('should throw conflict when a SUCCESS payment record already exists', async () => {
      mockPrisma.enrollment.findUnique.mockResolvedValue(mockEnrollment);
      mockPrisma.termsVersion.findFirst.mockResolvedValue(null);
      mockPrisma.payment.findFirst.mockResolvedValueOnce({
        id: 'pay_existing_success',
        status: PAYMENT_STATUS.SUCCESS,
      });

      await expect(
        service.createOrder({ enrollmentId: mockEnrollment.id, user: mockUser })
      ).rejects.toThrow(/This enrollment has already been paid/);
    });

    it('should throw badRequest when enrollment priceSnapshot amount is invalid or zero', async () => {
      mockPrisma.enrollment.findUnique.mockResolvedValue({
        ...mockEnrollment,
        priceSnapshot: { payableAmount: 0 },
      });
      mockPrisma.termsVersion.findFirst.mockResolvedValue(null);
      mockPrisma.payment.findFirst.mockResolvedValue(null);

      await expect(
        service.createOrder({ enrollmentId: mockEnrollment.id, user: mockUser })
      ).rejects.toThrow(/Invalid enrollment payable amount/);
    });
  });

  describe('createOrder: 12-Minute Session Reuse & Idempotency (PAY-09)', () => {
    it('should reuse an existing fresh HDFC session if created <12 minutes ago', async () => {
      mockPrisma.enrollment.findUnique.mockResolvedValue(mockEnrollment);
      mockPrisma.termsVersion.findFirst.mockResolvedValue(null);

      const existingFreshPayment = {
        id: 'pay_fresh_123',
        orderId: 'ORD_ENR_efgh_123456_abc1',
        provider: PAYMENT_PROVIDERS.HDFC,
        amount: 49900,
        currency: 'INR',
        status: PAYMENT_STATUS.CREATED,
        paymentUrl: 'https://smartgateway.hdfcuat.bank.in/web/v2/pay/sess_fresh_abc',
        createdAt: new Date(Date.now() - 5 * 60 * 1000), // 5 minutes old
      };

      // 1st call for existing SUCCESS -> null
      // 2nd call for active CREATED -> returns existingFreshPayment
      mockPrisma.payment.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(existingFreshPayment);

      const result = await service.createOrder({
        enrollmentId: mockEnrollment.id,
        user: mockUser,
      });

      expect(result.orderId).toBe(existingFreshPayment.orderId);
      expect(result.payment_url).toBe(existingFreshPayment.paymentUrl);
      expect(result.amount).toBe(49900);
      expect(result.checkoutData.paymentUrl).toBe(existingFreshPayment.paymentUrl);

      // Verify HDFC API was NOT called again (idempotent session reuse)
      expect(mockHdfc.createSession).not.toHaveBeenCalled();
      expect(mockPrisma.payment.create).not.toHaveBeenCalled();
    });

    it('should create a fresh session when previous session is older than 12 minutes', async () => {
      mockPrisma.enrollment.findUnique.mockResolvedValue(mockEnrollment);
      mockPrisma.termsVersion.findFirst.mockResolvedValue(null);

      // Both payment.findFirst return null (no success, no fresh session < 12m)
      mockPrisma.payment.findFirst.mockResolvedValue(null);

      mockHdfc.createSession.mockResolvedValue({
        id: 'sess_new_789',
        order_id: 'ORD_ENR_efgh_999999_xyz1',
        payment_links: {
          web: 'https://smartgateway.hdfcuat.bank.in/web/v2/pay/sess_new_789',
        },
      });

      const createdPayment = {
        id: 'pay_brand_new_01',
        orderId: 'ORD_ENR_efgh_999999_xyz1',
        provider: PAYMENT_PROVIDERS.HDFC,
        amount: 49900,
        currency: 'INR',
        status: PAYMENT_STATUS.CREATED,
        paymentUrl: 'https://smartgateway.hdfcuat.bank.in/web/v2/pay/sess_new_789',
      };
      mockPrisma.payment.create.mockResolvedValue(createdPayment);
      mockPrisma.paymentEvent.create.mockResolvedValue({ id: 'evt_01' });

      const result = await service.createOrder({
        enrollmentId: mockEnrollment.id,
        user: mockUser,
      });

      expect(mockHdfc.createSession).toHaveBeenCalled();
      expect(mockPrisma.payment.create).toHaveBeenCalled();
      expect(result.payment_url).toBe(
        'https://smartgateway.hdfcuat.bank.in/web/v2/pay/sess_new_789'
      );
    });
  });

  describe('createOrder: HDFC Gateway Session Creation & Envelopes (PAY-08)', () => {
    it('should correctly format HDFC session payload with major units (Rupees) and return_url', async () => {
      mockPrisma.enrollment.findUnique.mockResolvedValue(mockEnrollment);
      mockPrisma.termsVersion.findFirst.mockResolvedValue(null);
      mockPrisma.payment.findFirst.mockResolvedValue(null);

      mockHdfc.createSession.mockResolvedValue({
        id: 'sess_hdfc_ok',
        payment_links: {
          web: 'https://smartgateway.hdfcuat.bank.in/web/v2/pay/sess_hdfc_ok',
        },
      });

      mockPrisma.payment.create.mockImplementation(async ({ data }) => ({
        id: 'pay_hdfc_saved',
        ...data,
      }));
      mockPrisma.paymentEvent.create.mockResolvedValue({ id: 'evt_02' });

      const result = await service.createOrder({
        enrollmentId: mockEnrollment.id,
        user: mockUser,
      });

      expect(mockHdfc.createSession).toHaveBeenCalledWith(
        expect.objectContaining({
          amount: 499.0, // 49900 paise converted to ₹499.00
          currency: 'INR',
          customer_id: 'usr_student_01',
          customer_email: 'aarav@example.com',
          action: 'paymentPage',
          return_url: 'https://api.internship.example.com/api/v1/payments/handle-return',
        })
      );

      expect(mockPrisma.payment.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            enrollmentId: mockEnrollment.id,
            userId: mockUser.id,
            provider: PAYMENT_PROVIDERS.HDFC,
            amount: 49900,
            status: PAYMENT_STATUS.CREATED,
            paymentUrl: 'https://smartgateway.hdfcuat.bank.in/web/v2/pay/sess_hdfc_ok',
          }),
        })
      );

      expect(mockPrisma.paymentEvent.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            type: 'payment.created',
          }),
        })
      );

      expect(result.provider).toBe(PAYMENT_PROVIDERS.HDFC);
      expect(result.payment_url).toBe(
        'https://smartgateway.hdfcuat.bank.in/web/v2/pay/sess_hdfc_ok'
      );
      expect(result.checkoutData.description).toBe('Full Stack Web Developer - 3 Months');
      expect(result.checkoutData.prefill.name).toBe('Aarav Sharma');
      expect(result.checkoutData.prefill.email).toBe('aarav@example.com');
    });

    it('should fallback to mock provider when HDFC is not configured', async () => {
      mockHdfc.isConfigured = false;
      mockPrisma.enrollment.findUnique.mockResolvedValue(mockEnrollment);
      mockPrisma.termsVersion.findFirst.mockResolvedValue(null);
      mockPrisma.payment.findFirst.mockResolvedValue(null);

      mockPrisma.payment.create.mockImplementation(async ({ data }) => ({
        id: 'pay_mock_saved',
        ...data,
      }));
      mockPrisma.paymentEvent.create.mockResolvedValue({ id: 'evt_03' });

      const result = await service.createOrder({
        enrollmentId: mockEnrollment.id,
        user: mockUser,
      });

      expect(mockHdfc.createSession).not.toHaveBeenCalled();
      expect(result.provider).toBe(PAYMENT_PROVIDERS.MOCK);
      expect(result.amount).toBe(49900);
      expect(result.status).toBe(PAYMENT_STATUS.CREATED);
    });

    it('should provide default singleton paymentService instance', () => {
      expect(paymentService).toBeInstanceOf(PaymentService);
      expect(typeof paymentService.createOrder).toBe('function');
      expect(typeof paymentService.generateOrderId).toBe('function');
    });
  });
});
