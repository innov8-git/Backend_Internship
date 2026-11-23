'use strict';

const mockSendMail = jest.fn();

jest.mock('nodemailer', () => ({
  createTransport: jest.fn(() => ({
    sendMail: mockSendMail,
  })),
}));

jest.mock('../../../database', () => ({
  prisma: {
    emailJob: {
      create: jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 'job_test_001', ...data })),
      update: jest.fn().mockImplementation(({ where, data }) => Promise.resolve({ id: where.id, ...data })),
    },
    user: {
      findUnique: jest.fn(),
    },
  },
}));

const {
  getPaymentSuccessEmailTemplate,
} = require('../../../libs/email/templates/payment-success.template');
const {
  getPaymentFailedEmailTemplate,
} = require('../../../libs/email/templates/payment-failed.template');
const emailModule = require('../../../libs/email');
const { prisma } = require('../../../database');

describe('Unit: Payment Email Notifications (PAY-14)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSendMail.mockResolvedValue({ messageId: 'msg_test_123' });
    prisma.emailJob.create.mockImplementation(({ data }) =>
      Promise.resolve({ id: 'job_test_001', ...data })
    );
    prisma.emailJob.update.mockImplementation(({ where, data }) =>
      Promise.resolve({ id: where.id, ...data })
    );
  });

  describe('HTML Template Generators', () => {
    it('getPaymentSuccessEmailTemplate should render formatted subject and responsive HTML', () => {
      const template = getPaymentSuccessEmailTemplate({
        name: 'Rahul Sharma',
        orderId: 'ORD_ENR_12345678_0001',
        amount: 4999,
        planName: 'Full Stack Web Development',
        durationMonths: 6,
        dashboardUrl: 'https://alfre.in/dashboard',
      });

      expect(template.subject).toContain('₹4999.00');
      expect(template.subject).toContain('Full Stack Web Development');
      expect(template.html).toContain('Rahul Sharma');
      expect(template.html).toContain('ORD_ENR_12345678_0001');
      expect(template.html).toContain('₹4999.00');
      expect(template.html).toContain('6 Months');
      expect(template.html).toContain('https://alfre.in/dashboard');
      expect(template.html).toContain('Tax Invoice Note');
      expect(template.html).toContain('HDFC SmartGateway');
    });

    it('getPaymentSuccessEmailTemplate should handle string amounts and missing duration gracefully', () => {
      const template = getPaymentSuccessEmailTemplate({
        name: 'Priya Patel',
        orderId: 'ORD_ENR_9999',
        amount: '299.50',
      });

      expect(template.subject).toContain('₹299.50');
      expect(template.html).toContain('Priya Patel');
      expect(template.html).toContain('Full Program');
      expect(template.html).toContain('₹299.50');
    });

    it('getPaymentFailedEmailTemplate should render decline reason, advice, and retry link', () => {
      const template = getPaymentFailedEmailTemplate({
        name: 'Amit Kumar',
        orderId: 'ORD_FAILED_777',
        amount: 1499,
        reason: 'Card expired or insufficient funds',
        retryUrl: 'https://alfre.in/payment?enrollmentId=enr_123',
      });

      expect(template.subject).toContain('ORD_FAILED_777');
      expect(template.html).toContain('Amit Kumar');
      expect(template.html).toContain('ORD_FAILED_777');
      expect(template.html).toContain('₹1499.00');
      expect(template.html).toContain('Card expired or insufficient funds');
      expect(template.html).toContain('https://alfre.in/payment?enrollmentId=enr_123');
      expect(template.html).toContain('Common reasons for payment issues');
      expect(template.html).toContain('Retry Payment Securely');
    });
  });

  describe('sendPaymentSuccessEmail Function', () => {
    it('should create email job and dispatch via Nodemailer using object params', async () => {
      const result = await emailModule.sendPaymentSuccessEmail({
        to: 'student@example.com',
        name: 'Aarav Gupta',
        orderId: 'ORD_ENR_AA_11',
        amount: 999,
        planName: 'Cloud DevOps',
        durationMonths: 3,
        dashboardUrl: 'https://alfre.in/dashboard',
      });

      expect(prisma.emailJob.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          to: 'student@example.com',
          template: 'payment-success',
          status: 'PENDING',
          payload: { orderId: 'ORD_ENR_AA_11', amount: 999, planName: 'Cloud DevOps' },
        }),
      });

      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'student@example.com',
          subject: expect.stringContaining('Payment Confirmed'),
          html: expect.stringContaining('ORD_ENR_AA_11'),
        })
      );

      expect(prisma.emailJob.update).toHaveBeenCalledWith({
        where: { id: 'job_test_001' },
        data: expect.objectContaining({ status: 'SENT' }),
      });

      expect(result.status).toBe('SENT');
    });

    it('should support legacy positional arguments seamlessly', async () => {
      await emailModule.sendPaymentSuccessEmail(
        'legacy@example.com',
        'Legacy User',
        'ORD_LEGACY_01',
        '750.00',
        'Data Science',
        4
      );

      expect(prisma.emailJob.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          to: 'legacy@example.com',
          template: 'payment-success',
        }),
      });

      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'legacy@example.com',
          subject: expect.stringContaining('Data Science'),
        })
      );
    });
  });

  describe('sendPaymentFailedEmail Function', () => {
    it('should create email job and dispatch failure notice using object params', async () => {
      const result = await emailModule.sendPaymentFailedEmail({
        to: 'failed_student@example.com',
        name: 'Neha Roy',
        orderId: 'ORD_FAIL_55',
        amount: 1999,
        reason: 'Bank 3DS Authentication Failed',
        retryUrl: 'https://alfre.in/payment/retry',
      });

      expect(prisma.emailJob.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          to: 'failed_student@example.com',
          template: 'payment-failed',
          status: 'PENDING',
        }),
      });

      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'failed_student@example.com',
          subject: expect.stringContaining('ORD_FAIL_55'),
          html: expect.stringContaining('Bank 3DS Authentication Failed'),
        })
      );

      expect(result.status).toBe('SENT');
    });

    it('should support positional arguments for failure emails', async () => {
      await emailModule.sendPaymentFailedEmail(
        'fail_pos@example.com',
        'User Pos',
        'ORD_POS_99',
        500,
        'Insufficient Balance',
        'https://alfre.in/retry'
      );

      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'fail_pos@example.com',
          html: expect.stringContaining('Insufficient Balance'),
        })
      );
    });

    it('should update emailJob status to FAILED when transport fails', async () => {
      mockSendMail.mockRejectedValue(new Error('SMTP connection refused'));

      const result = await emailModule.sendPaymentFailedEmail({
        to: 'err@example.com',
        orderId: 'ORD_ERR_1',
        amount: 500,
      });

      expect(prisma.emailJob.update).toHaveBeenCalledWith({
        where: { id: 'job_test_001' },
        data: { status: 'FAILED' },
      });
      expect(result.status).toBe('FAILED');
    });
  });
});
