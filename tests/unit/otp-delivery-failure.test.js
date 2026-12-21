'use strict';

jest.mock('../../src/database', () => ({
  prisma: {
    user: { findUnique: jest.fn(), create: jest.fn() },
    roleModel: { findUnique: jest.fn() },
    userRole: { create: jest.fn() },
    otpToken: {
      findFirst: jest.fn(),
      updateMany: jest.fn(),
      create: jest.fn(),
      delete: jest.fn(),
    },
    $transaction: jest.fn(),
  },
}));

jest.mock('../../src/libs/email', () => ({
  sendOtpEmail: jest.fn(),
  sendPasswordResetEmail: jest.fn(),
}));

jest.mock('../../src/modules/auth/services/token.service', () => ({
  createEmailVerificationToken: jest.fn().mockResolvedValue('verify-tok'),
}));

jest.mock('../../src/libs/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const { prisma } = require('../../src/database');
const { sendOtpEmail } = require('../../src/libs/email');
const otpService = require('../../src/modules/auth/services/otp.service');
const authService = require('../../src/modules/auth/services/auth.service');

describe('OTP Email Delivery Failure Handling', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    prisma.otpToken.findFirst.mockResolvedValue(null);
    prisma.otpToken.updateMany.mockResolvedValue({ count: 0 });
    prisma.otpToken.create.mockResolvedValue({ id: 'otp-1' });
    prisma.otpToken.delete.mockResolvedValue({ id: 'otp-1' });
  });

  it('throws 500 and deletes the unsent OTP token when sendOtpEmail returns status FAILED', async () => {
    prisma.user.findUnique.mockResolvedValue({ id: 'u1', name: 'Tanesh' });
    sendOtpEmail.mockResolvedValue({ id: 'job-1', status: 'FAILED', error: 'SMTP 550 limit reached' });

    await expect(
      otpService.generateAndSendOtp({ email: 'tanesh@example.com', purpose: 'REGISTRATION_VERIFY' }),
    ).rejects.toMatchObject({
      statusCode: 500,
      message: 'Failed to deliver OTP email. Please try again.',
    });

    expect(prisma.otpToken.delete).toHaveBeenCalledWith({ where: { id: 'otp-1' } });
  });

  it('returns otpSent: false during registration when OTP delivery fails without crashing account creation', async () => {
    prisma.user.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'u2', name: 'Tanesh' });
    prisma.roleModel.findUnique.mockResolvedValue({ id: 'role-student', name: 'STUDENT' });
    prisma.$transaction.mockImplementation(async (fn) =>
      fn({
        user: {
          create: jest.fn().mockResolvedValue({
            id: 'u2',
            name: 'Tanesh',
            email: 'tanesh@example.com',
            status: 'PENDING_VERIFICATION',
            emailVerified: false,
            referralCodeUsed: null,
          }),
        },
        userRole: { create: jest.fn().mockResolvedValue({ id: 'ur-1' }) },
      }),
    );
    sendOtpEmail.mockResolvedValue({ id: 'job-2', status: 'FAILED', error: 'SMTP blocked' });

    const registered = await authService.register({
      name: 'Tanesh',
      email: 'tanesh@example.com',
      password: 'Password@123',
    });

    expect(registered).toEqual(
      expect.objectContaining({
        id: 'u2',
        email: 'tanesh@example.com',
        otpSent: false,
      }),
    );
  });

  it('returns otpSent: true during registration when OTP email sends cleanly', async () => {
    prisma.user.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'u3', name: 'Asha' });
    prisma.roleModel.findUnique.mockResolvedValue({ id: 'role-student', name: 'STUDENT' });
    prisma.$transaction.mockImplementation(async (fn) =>
      fn({
        user: {
          create: jest.fn().mockResolvedValue({
            id: 'u3',
            name: 'Asha',
            email: 'asha@example.com',
            status: 'PENDING_VERIFICATION',
            emailVerified: false,
            referralCodeUsed: null,
          }),
        },
        userRole: { create: jest.fn().mockResolvedValue({ id: 'ur-2' }) },
      }),
    );
    sendOtpEmail.mockResolvedValue({ id: 'job-3', status: 'SENT' });

    const registered = await authService.register({
      name: 'Asha',
      email: 'asha@example.com',
      password: 'Password@123',
    });

    expect(registered).toEqual(
      expect.objectContaining({
        id: 'u3',
        email: 'asha@example.com',
        otpSent: true,
      }),
    );
  });
});
