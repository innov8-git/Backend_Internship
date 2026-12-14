'use strict';

const config = require('../../config');
const { prisma } = require('../../database');
const {
  ApiError,
  asyncHandler,
  ok,
  parsePagination,
  paginatedResponse,
} = require('../../utils');
const { CERTIFICATE_STATUS, ROLES } = require('../../common/constants');
const { SIGNATORY, resolveDetails } = require('./certificate-details');
const { generateCertificatePdf } = require('./certificate-pdf.service');

const DOWNLOAD_TTL_MINUTES = 5;

function buildAbsoluteVerifyUrl(certificateNo) {
  if (!certificateNo) return null;
  const baseUrl = (config.clientUrl || 'http://localhost:5173').replace(/\/+$/, '');
  return `${baseUrl}/verify/${encodeURIComponent(certificateNo)}`;
}

function certificateDto(certificate) {
  if (!certificate) return null;
  const enrollment = certificate.enrollment;
  const plan = enrollment?.plan;
  const user = certificate.user;
  const details = resolveDetails(certificate);

  return {
    _id: certificate.id,
    certificateNo: certificate.certificateNo || null,
    userId: certificate.userId,
    enrollmentId: certificate.enrollmentId,
    status: certificate.status,
    issuedAt: certificate.issuedAt || null,
    emailStatus: certificate.emailStatus || null,
    revokedAt: certificate.revokedAt || null,
    revokeReason: certificate.revokeReason || null,
    createdAt: certificate.createdAt || null,
    studentName: details.studentName || user?.name || null,
    details,
    signatory: SIGNATORY,
    designation: plan?.designation
      ? { _id: plan.designation.id, name: plan.designation.name, slug: plan.designation.slug }
      : null,
    domain: plan?.domain
      ? { _id: plan.domain.id, name: plan.domain.name, slug: plan.domain.slug }
      : null,
    durationMonths: plan?.durationMonths || null,
    verifyUrl: certificate.certificateNo
      ? `/certificates/${certificate.certificateNo}/verify`
      : null,
  };
}

/**
 * Student-facing DTO for /certificates/mine:
 * - ISSUED / REVOKED return full details + certificateNo + verifyUrl.
 * - PENDING_APPROVAL / REJECTED return only status & enrollmentId so unapproved
 *   drafts never leak to the student before admin approval.
 */
function studentCertificateDto(certificate) {
  if (!certificate) return null;
  if (
    certificate.status === CERTIFICATE_STATUS.PENDING_APPROVAL ||
    certificate.status === CERTIFICATE_STATUS.REJECTED
  ) {
    return {
      _id: certificate.id,
      enrollmentId: certificate.enrollmentId,
      status: certificate.status,
      createdAt: certificate.createdAt || null,
    };
  }
  return certificateDto(certificate);
}

// ─── Handlers ────────────────────────────────────────────────────────────────

const getMyCertificates = asyncHandler(async (req, res) => {
  const { page, limit, skip } = parsePagination(req.query, 50);

  const [total, certs] = await Promise.all([
    prisma.certificate.count({ where: { userId: req.user.id } }),
    prisma.certificate.findMany({
      where: { userId: req.user.id },
      include: {
        user: true,
        enrollment: {
          include: {
            plan: { include: { designation: true, domain: true } },
          },
        },
      },
      orderBy: [{ issuedAt: 'desc' }, { createdAt: 'desc' }],
      skip,
      take: limit,
    }),
  ]);

  ok(res, paginatedResponse(certs.map(studentCertificateDto), total, page, limit));
});

const downloadCertificate = asyncHandler(async (req, res) => {
  const { id } = req.params;

  const certificate = await prisma.certificate.findUnique({
    where: { id },
    include: {
      user: true,
      enrollment: {
        include: {
          plan: { include: { designation: true, domain: true } },
        },
      },
    },
  });

  if (!certificate) throw ApiError.notFound('Certificate not found.');

  const isAdmin = req.user.roles.includes(ROLES.ADMIN);
  if (certificate.userId !== req.user.id && !isAdmin) {
    throw ApiError.forbidden('FORBIDDEN', 'Access denied.');
  }

  if (certificate.status === CERTIFICATE_STATUS.REVOKED) {
    throw ApiError.forbidden(
      'CERTIFICATE_REVOKED',
      'This certificate has been revoked and can no longer be downloaded.',
    );
  }

  if (certificate.status !== CERTIFICATE_STATUS.ISSUED && !isAdmin) {
    throw ApiError.forbidden(
      'CERTIFICATE_NOT_APPROVED',
      'This certificate is awaiting admin approval and cannot be downloaded yet.',
    );
  }

  const details = resolveDetails(certificate);
  const pdfBuffer = await generateCertificatePdf({
    details,
    certificateNo: certificate.certificateNo,
    verifyUrl: buildAbsoluteVerifyUrl(certificate.certificateNo),
    preview: certificate.status !== CERTIFICATE_STATUS.ISSUED,
  });

  const dataUrl = `data:application/pdf;base64,${pdfBuffer.toString('base64')}`;
  const expiresAt = new Date(Date.now() + DOWNLOAD_TTL_MINUTES * 60 * 1000).toISOString();

  ok(res, { url: dataUrl, expiresAt });
});

const verifyCertificate = asyncHandler(async (req, res) => {
  const certificateNo = decodeURIComponent(req.params.certificateNo).trim().toUpperCase();

  const certificate = await prisma.certificate.findFirst({
    where: {
      certificateNo: { equals: certificateNo, mode: 'insensitive' },
      status: { in: [CERTIFICATE_STATUS.ISSUED, CERTIFICATE_STATUS.REVOKED] },
    },
    include: {
      user: { select: { name: true } },
      enrollment: {
        include: {
          plan: { include: { designation: true, domain: true } },
        },
      },
    },
  });

  if (!certificate) throw ApiError.notFound('Certificate not found.');

  const plan = certificate.enrollment?.plan;
  const details = resolveDetails(certificate);

  // Public verification payload — includes holder name & approved details, never contact info.
  ok(res, {
    certificateNo: certificate.certificateNo,
    status: certificate.status,
    studentName: [details.salutation, details.studentName || certificate.user?.name]
      .filter(Boolean)
      .join(' ') || null,
    companyName: details.companyName || null,
    designation: details.designation || plan?.designation?.name || null,
    domain: details.department || plan?.domain?.name || null,
    startDate: details.startDate || null,
    endDate: details.endDate || null,
    durationMonths: plan?.durationMonths || null,
    issuedAt: certificate.issuedAt,
    revokedAt: certificate.revokedAt,
  });
});

module.exports = {
  getMyCertificates,
  downloadCertificate,
  verifyCertificate,
  certificateDto,
  studentCertificateDto,
  buildAbsoluteVerifyUrl,
};
