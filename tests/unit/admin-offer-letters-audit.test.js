'use strict';

jest.mock('../../src/database', () => ({
  prisma: {
    offerLetter: {
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    auditLog: {
      create: jest.fn(),
    },
  },
}));

jest.mock('../../src/libs/email', () => ({
  sendOfferLetterEmail: jest.fn(),
}));

jest.mock('../../src/libs/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const { prisma } = require('../../src/database');
const { sendOfferLetterEmail } = require('../../src/libs/email');
const { sendOfferLetter } = require('../../src/modules/admin/admin-offer-letters.controller');

function makeRes() {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
}

describe('Admin Offer Letter Audit Logging (Bug 3)', () => {
  const existingOfferLetter = {
    id: 'ol-1',
    enrollmentId: 'enr-1',
    userId: 'stu-1',
    status: 'PENDING',
    notes: null,
    user: { id: 'stu-1', name: 'Aarav', email: 'aarav@example.com' },
    enrollment: {
      id: 'enr-1',
      status: 'ACTIVE',
      paymentStatus: 'SUCCESS',
      priceSnapshot: { companyName: 'Zoho', designationName: 'SDE' },
      plan: { durationMonths: 3, domain: { name: 'Engineering' }, designation: { name: 'SDE' } },
      project: { title: 'Billing Engine' },
    },
  };

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.offerLetter.findUnique.mockResolvedValue(existingOfferLetter);
    prisma.offerLetter.update.mockResolvedValue({
      id: 'ol-1',
      enrollmentId: 'enr-1',
      status: 'PENDING',
      emailStatus: 'FAILED',
      sentAt: null,
    });
    prisma.auditLog.create.mockResolvedValue({ id: 'aud-1' });
  });

  it('records OFFER_LETTER_SEND_FAILED (not OFFER_LETTER_SENT) when email delivery fails', async () => {
    sendOfferLetterEmail.mockResolvedValue({ status: 'FAILED' });
    const req = {
      params: { enrollmentId: 'enr-1' },
      body: { notes: 'Retry' },
      user: { id: 'admin-1' },
    };
    const res = makeRes();
    const next = jest.fn();

    await sendOfferLetter(req, res, next);

    expect(prisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'OFFER_LETTER_SEND_FAILED',
          entityType: 'OfferLetter',
          entityId: 'ol-1',
          after: expect.objectContaining({ emailStatus: 'FAILED' }),
        }),
      }),
    );
    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 500 }),
    );
  });

  it('records OFFER_LETTER_SENT when email delivery succeeds', async () => {
    sendOfferLetterEmail.mockResolvedValue({ status: 'SENT' });
    prisma.offerLetter.update.mockResolvedValue({
      id: 'ol-1',
      enrollmentId: 'enr-1',
      status: 'SENT',
      emailStatus: 'SENT',
      sentAt: new Date(),
    });
    const req = {
      params: { enrollmentId: 'enr-1' },
      body: {},
      user: { id: 'admin-1' },
    };
    const res = makeRes();
    const next = jest.fn();

    await sendOfferLetter(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(sendOfferLetterEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'aarav@example.com',
        studentName: 'Aarav',
        duration: '3 Months',
        companyName: 'Zoho',
      }),
    );
    expect(prisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'OFFER_LETTER_SENT',
          entityType: 'OfferLetter',
          entityId: 'ol-1',
          after: expect.objectContaining({ emailStatus: 'SENT' }),
        }),
      }),
    );
    expect(res.status).toHaveBeenCalledWith(200);
  });
});
