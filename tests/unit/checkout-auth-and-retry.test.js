'use strict';

jest.mock('../../src/database', () => ({
  prisma: {
    tpo: { findUnique: jest.fn() },
    user: { findUnique: jest.fn(), update: jest.fn(), create: jest.fn() },
    domain: { findFirst: jest.fn() },
    internshipPlan: { findFirst: jest.fn() },
    project: { findFirst: jest.fn() },
    termsVersion: { findFirst: jest.fn() },
    termsAcceptance: { findFirst: jest.fn(), create: jest.fn() },
    enrollment: { findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
    payment: { create: jest.fn() },
    offerLetter: { create: jest.fn() },
    tpoEarning: { findFirst: jest.fn().mockResolvedValue(null) },
    $transaction: jest.fn(),
  },
}));

jest.mock('../../src/modules/notifications/services/notifications.service', () => ({
  notifyAdmins: jest.fn().mockResolvedValue([]),
}));

jest.mock('../../src/modules/admin/services/project-task-sync.service', () => ({
  syncProjectTasksToEnrollment: jest.fn().mockResolvedValue(null),
}));

jest.mock('../../src/modules/payments/services/payment.service', () => {
  const actual = jest.requireActual('../../src/modules/payments/services/payment.service');
  return {
    ...actual,
    paymentService: {
      createOrder: jest.fn(),
    },
  };
});

jest.mock('../../src/libs/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const express = require('express');
const request = require('supertest');
const { prisma } = require('../../src/database');
const { paymentService } = require('../../src/modules/payments/services/payment.service');
const enrollmentRoutes = require('../../src/modules/enrollment/enrollment.routes');
const enrollmentController = require('../../src/modules/enrollment/enrollment.controller');
const { PaymentService } = require('../../src/modules/payments/services/payment.service');

function makeRes() {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
}

describe('Checkout Auth, Terms & Referral Retry (Bugs 4 & 7)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    prisma.$transaction.mockImplementation(async (fn) => fn(prisma));
  });

  describe('Route Authentication Guard (Bug 7)', () => {
    const app = express();
    app.use(express.json());
    app.use('/api/v1', enrollmentRoutes);
    app.use((err, _req, res, _next) => {
      res.status(err.statusCode || 500).json({ error: { message: err.message } });
    });

    it('rejects unauthenticated POST /api/v1/payments/hdfc-checkout with 401', async () => {
      const res = await request(app)
        .post('/api/v1/payments/hdfc-checkout')
        .send({ email: 'victim@example.com' });

      expect(res.status).toBe(401);
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
      expect(prisma.user.create).not.toHaveBeenCalled();
    });

    it('rejects unauthenticated POST /api/v1/payments/demo-checkout with 401', async () => {
      const res = await request(app)
        .post('/api/v1/payments/demo-checkout')
        .send({ email: 'victim@example.com' });

      expect(res.status).toBe(401);
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
      expect(prisma.enrollment.create).not.toHaveBeenCalled();
    });
  });

  describe('Controller Auth & Terms Acceptance in Demo Checkout (Bug 7)', () => {
    it('rejects demo checkout when req.user is missing and does not look up by email', async () => {
      const req = { user: null, body: { email: 'victim@example.com' } };
      const res = makeRes();
      const next = jest.fn();

      await enrollmentController.completeDemoCheckout(req, res, next);

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 401 }));
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
      expect(prisma.user.create).not.toHaveBeenCalled();
    });

    it('rejects demo checkout with 422 if termsAccepted is explicitly false', async () => {
      const req = {
        user: { id: 'stu-1' },
        body: { email: 'stu@example.com', termsAccepted: false },
      };
      const res = makeRes();
      const next = jest.fn();

      await enrollmentController.completeDemoCheckout(req, res, next);

      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 422,
          details: expect.arrayContaining([
            expect.objectContaining({ field: 'termsAccepted' }),
          ]),
        }),
      );
      expect(prisma.enrollment.create).not.toHaveBeenCalled();
    });

    it('records termsAcceptedVersion and TermsAcceptance during demo checkout', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'stu-1',
        name: 'Asha Rao',
        email: 'asha@example.com',
        emailVerified: true,
      });
      prisma.domain.findFirst.mockResolvedValue({ id: 'dom-1', name: 'Engineering' });
      prisma.internshipPlan.findFirst.mockResolvedValue({ id: 'plan-1', durationMonths: 3 });
      prisma.project.findFirst.mockResolvedValue({ id: 'proj-1', title: 'Core API' });
      prisma.termsVersion.findFirst.mockResolvedValue({ version: 3 });
      prisma.termsAcceptance.findFirst.mockResolvedValue(null);
      prisma.termsAcceptance.create.mockResolvedValue({ id: 'ta-3', termsVersion: 3 });
      prisma.enrollment.create.mockResolvedValue({ id: 'enr-demo-1', track: 'web' });
      prisma.payment.create.mockResolvedValue({
        id: 'pay-demo-1',
        orderId: 'DEMO-TXN-99999999',
        amount: 169900,
        currency: 'INR',
        status: 'SUCCESS',
      });

      const req = {
        user: { id: 'stu-1' },
        body: {
          email: 'spoofed-other@example.com',
          domainName: 'Engineering',
          durationMonths: 3,
          amount: 169900,
        },
      };
      const res = makeRes();
      const next = jest.fn();

      await enrollmentController.completeDemoCheckout(req, res, next);

      expect(next).not.toHaveBeenCalled();
      expect(prisma.user.findUnique).toHaveBeenCalledWith({ where: { id: 'stu-1' } });
      expect(prisma.enrollment.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            userId: 'stu-1',
            termsAcceptedVersion: 3,
          }),
        }),
      );
      expect(prisma.termsAcceptance.create).toHaveBeenCalledWith({
        data: {
          userId: 'stu-1',
          enrollmentId: 'enr-demo-1',
          termsVersion: 3,
        },
      });
      expect(res.status).toHaveBeenCalledWith(201);
    });
  });

  describe('Checkout Retry TPO Referral Tracking (Bug 4)', () => {
    it('applies newly entered referralCode when retrying an existing PENDING_PAYMENT enrollment', async () => {
      prisma.termsVersion.findFirst.mockResolvedValue({ version: 2 });
      prisma.termsAcceptance.findFirst.mockResolvedValue({ id: 'ta-2', termsVersion: 2 });
      prisma.enrollment.findFirst.mockResolvedValue({
        id: 'enr-pending-1',
        userId: 'stu-1',
        status: 'PENDING_PAYMENT',
        termsAcceptedVersion: 2,
        priceSnapshot: {
          amount: 169900,
          payableAmount: 169900,
          currency: 'INR',
        },
      });
      prisma.tpo.findUnique.mockResolvedValue({
        id: 'tpo-99',
        name: 'Prof. Mehta',
        college: 'COEP',
        referralCode: 'TPO-PM-12345',
        isActive: true,
      });
      prisma.enrollment.update.mockResolvedValue({ id: 'enr-pending-1' });
      prisma.user.update.mockResolvedValue({ id: 'stu-1' });
      paymentService.createOrder.mockResolvedValue({
        orderId: 'ORD_ENR_RETRY',
        paymentUrl: 'https://hdfc.example/pay',
      });

      const req = {
        user: { id: 'stu-1', email: 'asha@example.com', emailVerified: true },
        body: {
          enrollmentId: 'enr-pending-1',
          referralCode: '  tpo-pm-12345 ',
        },
      };
      const res = makeRes();
      const next = jest.fn();

      await enrollmentController.initiateHdfcCheckout(req, res, next);

      expect(next).not.toHaveBeenCalled();
      expect(prisma.enrollment.update).toHaveBeenCalledWith({
        where: { id: 'enr-pending-1' },
        data: {
          priceSnapshot: expect.objectContaining({
            payableAmount: 169900,
            referralCode: 'TPO-PM-12345',
            tpoId: 'tpo-99',
          }),
        },
      });
      expect(paymentService.createOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          enrollmentId: 'enr-pending-1',
          referralCode: 'TPO-PM-12345',
        }),
      );
      expect(res.status).toHaveBeenCalledWith(201);
    });

    it('PaymentService.createOrder queries isActive on Tpo when referralCode is supplied on retry', async () => {
      const mockPrisma = {
        enrollment: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'enr-1',
            userId: 'stu-1',
            status: 'PENDING_PAYMENT',
            priceSnapshot: { payableAmount: 169900, currency: 'INR' },
            plan: { designation: { name: 'SDE' }, domain: { name: 'Engineering' } },
            user: { id: 'stu-1', referredByTpoId: null },
          }),
          update: jest.fn().mockResolvedValue({ id: 'enr-1' }),
        },
        termsVersion: { findFirst: jest.fn().mockResolvedValue(null) },
        termsAcceptance: { findFirst: jest.fn() },
        tpo: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'tpo-99',
            isActive: true,
            referralCode: 'TPO-PM-12345',
            name: 'Prof. Mehta',
            college: 'COEP',
          }),
        },
        user: { update: jest.fn().mockResolvedValue({ id: 'stu-1' }) },
        payment: {
          findFirst: jest.fn()
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce({
              id: 'pay-existing',
              orderId: 'ORD_REUSED',
              paymentUrl: 'https://hdfc.example/reused',
              provider: 'hdfc',
              amount: 169900,
              currency: 'INR',
              status: 'CREATED',
            }),
        },
      };

      const svc = new PaymentService({
        prismaClient: mockPrisma,
        hdfcClient: { isConfigured: true },
        appConfig: { server: { apiPrefix: '/api/v1' } },
      });

      const result = await svc.createOrder({
        enrollmentId: 'enr-1',
        user: { id: 'stu-1', email: 'asha@example.com', emailVerified: true },
        referralCode: 'tpo-pm-12345',
      });

      expect(mockPrisma.tpo.findUnique).toHaveBeenCalledWith({
        where: { referralCode: 'TPO-PM-12345' },
        select: { id: true, isActive: true, referralCode: true, name: true, college: true },
      });
      expect(mockPrisma.enrollment.update).toHaveBeenCalledWith({
        where: { id: 'enr-1' },
        data: {
          priceSnapshot: expect.objectContaining({
            referralCode: 'TPO-PM-12345',
            tpoId: 'tpo-99',
          }),
        },
      });
      expect(result.orderId).toBe('ORD_REUSED');
    });
  });
});
