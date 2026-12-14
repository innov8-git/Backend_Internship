'use strict';

jest.mock('../../src/database', () => ({
  prisma: {
    taskProgress: { findMany: jest.fn() },
    enrollment: { findMany: jest.fn(), update: jest.fn() },
    certificate: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    user: { findMany: jest.fn() },
    notification: { createMany: jest.fn() },
    auditLog: { create: jest.fn() },
  },
}));

jest.mock('../../src/libs/email', () => ({
  sendCertificateIssuedEmail: jest.fn(),
  sendTaskReviewedEmail: jest.fn(),
}));

jest.mock('../../src/modules/audit-log/audit-log.service', () => ({
  addAudit: jest.fn().mockResolvedValue({}),
}));

jest.mock('../../src/modules/notifications/services/notifications.service', () => ({
  createNotificationsForUsers: jest.fn().mockResolvedValue([]),
  notifyAdmins: jest.fn().mockResolvedValue([]),
}));

const { prisma } = require('../../src/database');
const emailLib = require('../../src/libs/email');
const {
  createNotificationsForUsers,
  notifyAdmins,
} = require('../../src/modules/notifications/services/notifications.service');
const { CERTIFICATE_STATUS, EMAIL_STATUS, ENROLLMENT_STATUS, ROLES, TASK_STATUS } = require('../../src/common/constants');
const { checkCertificateEligibility } = require('../../src/modules/trainer/trainer.controller');
const adminCerts = require('../../src/modules/admin/admin-certificates.controller');
const studentCerts = require('../../src/modules/certificates/certificates.controller');
const {
  formatOrdinalDate,
  validateDetailsUpdate,
  validateDetailsComplete,
} = require('../../src/modules/certificates/certificate-details');
const { generateCertificatePdf } = require('../../src/modules/certificates/certificate-pdf.service');

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    headers: {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    setHeader(k, v) {
      this.headers[k] = v;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

async function runHandler(handler, req) {
  const res = makeRes();
  let err = null;
  await new Promise((resolve) => {
    const next = (e) => {
      err = e || null;
      resolve();
    };
    const origJson = res.json.bind(res);
    res.json = (p) => {
      origJson(p);
      resolve();
      return res;
    };
    handler(req, res, next);
  });
  return { res, err };
}

const sampleCert = (overrides = {}) => ({
  id: 'cert-1',
  certificateNo: null,
  userId: 'student-1',
  enrollmentId: 'enr-1',
  status: CERTIFICATE_STATUS.PENDING_APPROVAL,
  issuedAt: null,
  emailStatus: null,
  createdAt: new Date('2026-12-10T10:00:00Z'),
  details: {
    salutation: 'Ms.',
    studentName: 'Namira A S',
    companyName: 'Inlarge Software',
    designation: 'Trainee Software Developer',
    department: 'Development',
    startDate: '2026-12-12',
    endDate: '2027-04-05',
  },
  user: { id: 'student-1', name: 'Namira A S', email: 'namira@example.com' },
  enrollment: {
    id: 'enr-1',
    activatedAt: new Date('2026-12-12T00:00:00Z'),
    completedAt: new Date('2027-04-05T00:00:00Z'),
    plan: {
      durationMonths: 4,
      designation: { id: 'des-1', name: 'Trainee Software Developer', slug: 'trainee-dev' },
      domain: { id: 'dom-1', name: 'Development', slug: 'development' },
    },
  },
  ...overrides,
});

describe('Certificate admin approval workflow', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('Details & PDF helpers', () => {
    test('formatOrdinalDate handles 1st, 2nd, 3rd, 11th, 12th, 13th, 21st correctly', () => {
      expect(formatOrdinalDate('2026-12-01')).toBe('1st December 2026');
      expect(formatOrdinalDate('2026-12-02')).toBe('2nd December 2026');
      expect(formatOrdinalDate('2026-12-03')).toBe('3rd December 2026');
      expect(formatOrdinalDate('2026-12-11')).toBe('11th December 2026');
      expect(formatOrdinalDate('2026-12-12')).toBe('12th December 2026');
      expect(formatOrdinalDate('2026-12-13')).toBe('13th December 2026');
      expect(formatOrdinalDate('2026-12-21')).toBe('21st December 2026');
    });

    test('validateDetailsUpdate rejects endDate before startDate', () => {
      const { errors } = validateDetailsUpdate(
        { startDate: '2026-12-12', endDate: '2027-04-05' },
        { endDate: '2026-11-01' },
      );
      expect(errors.some((e) => e.field === 'endDate')).toBe(true);
    });

    test('validateDetailsComplete checks required fields', () => {
      const errors = validateDetailsComplete({ studentName: '', companyName: 'Inlarge Software' });
      expect(errors.length).toBeGreaterThan(0);
    });

    test('generateCertificatePdf produces a valid PDF buffer', async () => {
      const buf = await generateCertificatePdf({
        details: sampleCert().details,
        certificateNo: 'IP-2026-000001',
        verifyUrl: 'http://localhost:5173/verify/IP-2026-000001',
      });
      expect(Buffer.isBuffer(buf)).toBe(true);
      expect(buf.slice(0, 4).toString()).toBe('%PDF');
      expect(buf.length).toBeGreaterThan(5000);
    });
  });

  describe('checkCertificateEligibility (auto-queue on last task approval)', () => {
    test('creates PENDING_APPROVAL certificate, marks enrollment COMPLETED, notifies student & admins, does NOT send email', async () => {
      prisma.taskProgress.findMany.mockResolvedValue([
        { status: TASK_STATUS.APPROVED },
        { status: TASK_STATUS.APPROVED },
      ]);
      prisma.enrollment.findMany.mockResolvedValue([
        {
          id: 'enr-1',
          userId: 'student-1',
          status: ENROLLMENT_STATUS.IN_PROGRESS,
          activatedAt: new Date('2026-12-12T00:00:00Z'),
          user: { id: 'student-1', name: 'Namira A S', email: 'namira@example.com' },
          plan: {
            durationMonths: 4,
            designation: { name: 'Trainee Software Developer' },
            domain: { name: 'Development' },
          },
        },
      ]);
      prisma.certificate.findUnique.mockResolvedValue(null);
      prisma.certificate.create.mockResolvedValue({ id: 'cert-new', status: CERTIFICATE_STATUS.PENDING_APPROVAL });
      prisma.enrollment.update.mockResolvedValue({});

      await checkCertificateEligibility('enr-1', null);

      expect(prisma.certificate.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            certificateNo: null,
            status: CERTIFICATE_STATUS.PENDING_APPROVAL,
            issuedAt: null,
            emailStatus: null,
            details: expect.objectContaining({
              studentName: 'Namira A S',
              designation: 'Trainee Software Developer',
              department: 'Development',
            }),
          }),
        }),
      );
      expect(emailLib.sendCertificateIssuedEmail).not.toHaveBeenCalled();
      expect(createNotificationsForUsers).toHaveBeenCalledWith(
        ['student-1'],
        expect.objectContaining({ type: 'CERTIFICATE_PENDING_APPROVAL' }),
      );
      expect(notifyAdmins).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'CERTIFICATE_PENDING_APPROVAL' }),
      );
    });
  });

  describe('Admin review, edit, approve & send', () => {
    test('approveAdminCertificate assigns number (with P2002 retry), freezes details, emails PDF, updates emailStatus', async () => {
      const pending = sampleCert();
      const issued = sampleCert({
        certificateNo: 'IP-2026-000002',
        status: CERTIFICATE_STATUS.ISSUED,
        issuedAt: new Date(),
        emailStatus: EMAIL_STATUS.SENT,
      });

      prisma.certificate.findUnique.mockResolvedValue(pending);
      prisma.certificate.findMany.mockResolvedValue([]);
      // Simulate P2002 collision on first attempt, success on second
      prisma.certificate.updateMany
        .mockRejectedValueOnce({ code: 'P2002', meta: { target: ['certificateNo'] } })
        .mockResolvedValueOnce({ count: 1 });
      emailLib.sendCertificateIssuedEmail.mockResolvedValue({ status: 'SENT' });
      prisma.certificate.update.mockResolvedValue(issued);

      const { res, err } = await runHandler(adminCerts.approveAdminCertificate, {
        params: { id: 'cert-1' },
        body: { details: { salutation: 'Ms.', companyName: 'Inlarge Software' } },
        user: { id: 'admin-1', roles: [ROLES.ADMIN] },
        ip: '127.0.0.1',
      });

      expect(err).toBeNull();
      expect(res.statusCode).toBe(200);
      expect(prisma.certificate.updateMany).toHaveBeenCalledTimes(2);
      expect(emailLib.sendCertificateIssuedEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'namira@example.com',
          pdfBuffer: expect.any(Buffer),
        }),
      );
      expect(prisma.certificate.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { emailStatus: EMAIL_STATUS.SENT } }),
      );
      expect(createNotificationsForUsers).toHaveBeenCalledWith(
        ['student-1'],
        expect.objectContaining({ type: 'CERTIFICATE_ISSUED' }),
      );
    });

    test('approveAdminCertificate returns 409 if already issued', async () => {
      prisma.certificate.findUnique.mockResolvedValue(
        sampleCert({ status: CERTIFICATE_STATUS.ISSUED, certificateNo: 'IP-2026-000001' }),
      );

      const { err } = await runHandler(adminCerts.approveAdminCertificate, {
        params: { id: 'cert-1' },
        body: {},
        user: { id: 'admin-1', roles: [ROLES.ADMIN] },
      });

      expect(err).toBeTruthy();
      expect(err.statusCode).toBe(409);
    });

    test('updateAdminCertificate blocks edits once certificate is ISSUED', async () => {
      prisma.certificate.findUnique.mockResolvedValue(
        sampleCert({ status: CERTIFICATE_STATUS.ISSUED, certificateNo: 'IP-2026-000001' }),
      );

      const { err } = await runHandler(adminCerts.updateAdminCertificate, {
        params: { id: 'cert-1' },
        body: { companyName: 'Other Corp' },
        user: { id: 'admin-1', roles: [ROLES.ADMIN] },
      });

      expect(err).toBeTruthy();
      expect(err.statusCode).toBe(409);
    });
  });

  describe('Student & public endpoint guards', () => {
    test('getMyCertificates hides details and certificateNo for PENDING_APPROVAL certificates', async () => {
      prisma.certificate.count.mockResolvedValue(1);
      prisma.certificate.findMany.mockResolvedValue([sampleCert()]);

      const { res, err } = await runHandler(studentCerts.getMyCertificates, {
        query: {},
        user: { id: 'student-1', roles: [ROLES.STUDENT] },
      });

      expect(err).toBeNull();
      const item = res.body.data.items[0];
      expect(item.status).toBe(CERTIFICATE_STATUS.PENDING_APPROVAL);
      expect(item.certificateNo).toBeUndefined();
      expect(item.details).toBeUndefined();
    });

    test('downloadCertificate blocks student download while PENDING_APPROVAL', async () => {
      prisma.certificate.findUnique.mockResolvedValue(sampleCert());

      const { err } = await runHandler(studentCerts.downloadCertificate, {
        params: { id: 'cert-1' },
        user: { id: 'student-1', roles: [ROLES.STUDENT] },
      });

      expect(err).toBeTruthy();
      expect(err.statusCode).toBe(403);
      expect(err.code).toBe('CERTIFICATE_NOT_APPROVED');
    });

    test('verifyCertificate only matches ISSUED or REVOKED certificates', async () => {
      prisma.certificate.findFirst.mockResolvedValue(null);

      const { err } = await runHandler(studentCerts.verifyCertificate, {
        params: { certificateNo: 'IP-2026-000001' },
      });

      expect(prisma.certificate.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            status: { in: [CERTIFICATE_STATUS.ISSUED, CERTIFICATE_STATUS.REVOKED] },
          }),
        }),
      );
      expect(err).toBeTruthy();
      expect(err.statusCode).toBe(404);
    });
  });
});
