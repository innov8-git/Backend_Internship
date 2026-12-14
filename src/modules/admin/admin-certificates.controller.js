'use strict';

const { prisma } = require('../../database');
const {
  ApiError,
  asyncHandler,
  ok,
  parsePagination,
  parseSort,
  paginatedResponse,
} = require('../../utils');
const { CERTIFICATE_STATUS, EMAIL_STATUS } = require('../../common/constants');
const { addAudit } = require('../audit-log/audit-log.service');
const { sendCertificateIssuedEmail } = require('../../libs/email');
const { createNotificationsForUsers } = require('../notifications/services/notifications.service');
const logger = require('../../libs/logger');
const {
  SIGNATORY,
  resolveDetails,
  validateDetailsUpdate,
  validateDetailsComplete,
} = require('../certificates/certificate-details');
const { generateCertificatePdf } = require('../certificates/certificate-pdf.service');
const { buildAbsoluteVerifyUrl } = require('../certificates/certificates.controller');

const MAX_CERT_NO_RETRIES = 5;
const MIN_REASON_LENGTH = 5;

const SORT_FIELD_MAP = {
  createdAt: (order) => ({ createdAt: order }),
  issuedAt: (order) => [{ issuedAt: order }, { createdAt: order }],
  certificateNo: (order) => ({ certificateNo: order }),
  status: (order) => ({ status: order }),
};

const CERT_INCLUDE = {
  user: { select: { id: true, name: true, email: true, avatarUrl: true } },
  approvedBy: { select: { id: true, name: true } },
  enrollment: {
    include: {
      plan: { include: { designation: true, domain: true } },
      project: { select: { id: true, title: true } },
    },
  },
};

function adminCertificateDto(c) {
  if (!c) return null;
  const plan = c.enrollment?.plan;
  const details = resolveDetails(c);
  return {
    _id: c.id,
    certificateNo: c.certificateNo || null,
    enrollmentId: c.enrollmentId,
    status: c.status,
    emailStatus: c.emailStatus || null,
    createdAt: c.createdAt,
    issuedAt: c.issuedAt || null,
    approvedAt: c.approvedAt || null,
    approvedBy: c.approvedBy ? { _id: c.approvedBy.id, name: c.approvedBy.name } : null,
    rejectedAt: c.rejectedAt || null,
    rejectReason: c.rejectReason || null,
    revokedAt: c.revokedAt || null,
    revokeReason: c.revokeReason || null,
    details,
    signatory: SIGNATORY,
    student: c.user
      ? { _id: c.user.id, name: c.user.name, email: c.user.email, avatarUrl: c.user.avatarUrl || null }
      : null,
    designation: plan?.designation ? { _id: plan.designation.id, name: plan.designation.name } : null,
    domain: plan?.domain ? { _id: plan.domain.id, name: plan.domain.name } : null,
    durationMonths: plan?.durationMonths || null,
    projectTitle: c.enrollment?.project?.title || null,
    verifyUrl: c.certificateNo ? `/certificates/${c.certificateNo}/verify` : null,
  };
}

async function nextCertificateNo(offset = 0) {
  const year = new Date().getFullYear();
  const prefix = `IP-${year}-`;

  const certs = await prisma.certificate.findMany({
    where: { certificateNo: { startsWith: prefix } },
    select: { certificateNo: true },
  });

  let highest = 0;
  certs.forEach((c) => {
    if (!c.certificateNo) return;
    const num = parseInt(c.certificateNo.slice(prefix.length), 10);
    if (!Number.isNaN(num) && num > highest) highest = num;
  });

  return `${prefix}${String(highest + 1 + offset).padStart(6, '0')}`;
}

function isUniqueCertificateNoError(err) {
  if (!err || err.code !== 'P2002') return false;
  const target = err.meta?.target;
  if (Array.isArray(target)) return target.includes('certificateNo');
  return String(target || '').includes('certificateNo');
}

// ─── Handlers ────────────────────────────────────────────────────────────────

const listAdminCertificates = asyncHandler(async (req, res) => {
  const { page, limit, skip } = parsePagination(req.query, 10);
  const { search, emailStatus, status, sort, order: rawOrder } = req.query;

  const where = {
    ...(status && Object.values(CERTIFICATE_STATUS).includes(String(status).toUpperCase())
      ? { status: String(status).toUpperCase() }
      : {}),
    ...(emailStatus && Object.values(EMAIL_STATUS).includes(String(emailStatus).toUpperCase())
      ? { emailStatus: String(emailStatus).toUpperCase() }
      : {}),
    ...(search && {
      OR: [
        { certificateNo: { contains: String(search).trim(), mode: 'insensitive' } },
        { user: { name: { contains: String(search).trim(), mode: 'insensitive' } } },
        { user: { email: { contains: String(search).trim(), mode: 'insensitive' } } },
      ],
    }),
  };

  let orderBy;
  if (sort && String(sort).includes(':')) {
    const parsed = parseSort(sort, 'createdAt:desc', Object.keys(SORT_FIELD_MAP));
    orderBy = SORT_FIELD_MAP[parsed.field](parsed.order);
  } else {
    const sortKey = Object.keys(SORT_FIELD_MAP).includes(sort) ? sort : 'createdAt';
    const order = rawOrder === 'asc' ? 'asc' : 'desc';
    orderBy = SORT_FIELD_MAP[sortKey](order);
  }

  const [total, certs] = await Promise.all([
    prisma.certificate.count({ where }),
    prisma.certificate.findMany({
      where,
      include: CERT_INCLUDE,
      orderBy,
      skip,
      take: limit,
    }),
  ]);

  ok(res, paginatedResponse(certs.map(adminCertificateDto), total, page, limit));
});

const getAdminCertificate = asyncHandler(async (req, res) => {
  const certificate = await prisma.certificate.findUnique({
    where: { id: req.params.id },
    include: CERT_INCLUDE,
  });
  if (!certificate) throw ApiError.notFound('Certificate not found.');
  ok(res, adminCertificateDto(certificate));
});

const updateAdminCertificate = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const certificate = await prisma.certificate.findUnique({
    where: { id },
    include: CERT_INCLUDE,
  });
  if (!certificate) throw ApiError.notFound('Certificate not found.');

  if (certificate.status !== CERTIFICATE_STATUS.PENDING_APPROVAL) {
    throw ApiError.conflict(
      'CERTIFICATE_NOT_EDITABLE',
      'Only certificates awaiting approval can be edited.',
    );
  }

  const current = resolveDetails(certificate);
  const { value: nextDetails, errors } = validateDetailsUpdate(current, req.body);
  if (errors.length > 0) {
    throw ApiError.validationError(errors);
  }

  const updated = await prisma.certificate.update({
    where: { id },
    data: { details: nextDetails },
    include: CERT_INCLUDE,
  });

  await addAudit({
    actorId: req.user.id,
    action: 'CERTIFICATE_DETAILS_UPDATED',
    entityType: 'Certificate',
    entityId: id,
    before: { details: current },
    after: { details: nextDetails },
    ip: req.ip,
  });

  ok(res, adminCertificateDto(updated));
});

const previewAdminCertificate = asyncHandler(async (req, res) => {
  const certificate = await prisma.certificate.findUnique({
    where: { id: req.params.id },
    include: CERT_INCLUDE,
  });
  if (!certificate) throw ApiError.notFound('Certificate not found.');

  const details = resolveDetails(certificate);
  const isIssued = certificate.status === CERTIFICATE_STATUS.ISSUED;
  const pdfBuffer = await generateCertificatePdf({
    details,
    certificateNo: certificate.certificateNo,
    verifyUrl: buildAbsoluteVerifyUrl(certificate.certificateNo),
    preview: !isIssued,
  });

  if (req.query.format === 'pdf') {
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="certificate-preview.pdf"');
    return res.send(pdfBuffer);
  }

  const url = `data:application/pdf;base64,${pdfBuffer.toString('base64')}`;
  ok(res, { url });
});

const approveAdminCertificate = asyncHandler(async (req, res) => {
  const { id } = req.params;

  const certificate = await prisma.certificate.findUnique({
    where: { id },
    include: CERT_INCLUDE,
  });
  if (!certificate) throw ApiError.notFound('Certificate not found.');

  if (certificate.status !== CERTIFICATE_STATUS.PENDING_APPROVAL) {
    throw ApiError.conflict(
      'CERTIFICATE_NOT_PENDING',
      'This certificate has already been processed and cannot be approved again.',
    );
  }

  // Merge any last-minute edits sent alongside Approve & Send
  const current = resolveDetails(certificate);
  const patch = req.body && typeof req.body === 'object' ? req.body.details || req.body : {};
  const { value: finalDetails, errors: updateErrors } = validateDetailsUpdate(current, patch);
  if (updateErrors.length > 0) {
    throw ApiError.validationError(updateErrors);
  }
  const completeErrors = validateDetailsComplete(finalDetails);
  if (completeErrors.length > 0) {
    throw ApiError.validationError(completeErrors);
  }

  const now = new Date();
  let assignedNo = null;

  for (let attempt = 0; attempt < MAX_CERT_NO_RETRIES; attempt += 1) {
    const candidateNo = await nextCertificateNo(attempt);
    try {
      const result = await prisma.certificate.updateMany({
        where: { id, status: CERTIFICATE_STATUS.PENDING_APPROVAL },
        data: {
          certificateNo: candidateNo,
          status: CERTIFICATE_STATUS.ISSUED,
          issuedAt: now,
          approvedAt: now,
          approvedById: req.user.id,
          details: finalDetails,
          emailStatus: EMAIL_STATUS.PENDING,
        },
      });
      if (result.count === 0) {
        throw ApiError.conflict(
          'CERTIFICATE_NOT_PENDING',
          'This certificate was already approved or updated by another admin.',
        );
      }
      assignedNo = candidateNo;
      break;
    } catch (err) {
      if (isUniqueCertificateNoError(err) && attempt < MAX_CERT_NO_RETRIES - 1) {
        continue;
      }
      throw err;
    }
  }

  const verifyUrl = buildAbsoluteVerifyUrl(assignedNo);
  const pdfBuffer = await generateCertificatePdf({
    details: finalDetails,
    certificateNo: assignedNo,
    verifyUrl,
    preview: false,
  });

  let emailStatus = EMAIL_STATUS.FAILED;
  if (certificate.user?.email) {
    try {
      const emailResult = await sendCertificateIssuedEmail({
        to: certificate.user.email,
        name: finalDetails.studentName || certificate.user.name,
        certificateNo: assignedNo,
        details: finalDetails,
        pdfBuffer,
      });
      emailStatus = emailResult?.status === 'SENT' ? EMAIL_STATUS.SENT : EMAIL_STATUS.FAILED;
    } catch (err) {
      logger.warn('Failed to send approved certificate email:', err.message);
      emailStatus = EMAIL_STATUS.FAILED;
    }
  }

  const updated = await prisma.certificate.update({
    where: { id },
    data: { emailStatus },
    include: CERT_INCLUDE,
  });

  if (certificate.user) {
    await createNotificationsForUsers([certificate.user.id], {
      type: 'CERTIFICATE_ISSUED',
      title: `Certificate issued (${assignedNo})`,
      message: `Your ${finalDetails.designation || 'internship'} certificate has been approved and is ready to download.`,
      link: '/certificate',
      metadata: { certificateId: updated.id, certificateNo: assignedNo },
    });
  }

  await addAudit({
    actorId: req.user.id,
    action: 'CERTIFICATE_APPROVED',
    entityType: 'Certificate',
    entityId: updated.id,
    before: { status: CERTIFICATE_STATUS.PENDING_APPROVAL },
    after: {
      status: CERTIFICATE_STATUS.ISSUED,
      certificateNo: assignedNo,
      emailStatus,
      details: finalDetails,
    },
    ip: req.ip,
  });

  ok(res, {
    message:
      emailStatus === EMAIL_STATUS.SENT
        ? `Certificate ${assignedNo} approved and emailed to ${certificate.user?.email}.`
        : `Certificate ${assignedNo} approved, but the email failed to send. You can resend it from the table.`,
    certificate: adminCertificateDto(updated),
  });
});

const rejectAdminCertificate = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const reason = String(req.body?.reason || '').trim();

  if (reason.length < MIN_REASON_LENGTH) {
    throw ApiError.validationError([
      {
        field: 'reason',
        message: `Please provide a reason (at least ${MIN_REASON_LENGTH} characters).`,
      },
    ]);
  }

  const existing = await prisma.certificate.findUnique({ where: { id } });
  if (!existing) throw ApiError.notFound('Certificate not found.');

  const result = await prisma.certificate.updateMany({
    where: { id, status: CERTIFICATE_STATUS.PENDING_APPROVAL },
    data: {
      status: CERTIFICATE_STATUS.REJECTED,
      rejectedAt: new Date(),
      rejectReason: reason,
    },
  });

  if (result.count === 0) {
    throw ApiError.conflict(
      'CERTIFICATE_NOT_PENDING',
      'Only certificates awaiting approval can be rejected.',
    );
  }

  const updated = await prisma.certificate.findUnique({
    where: { id },
    include: CERT_INCLUDE,
  });

  await addAudit({
    actorId: req.user.id,
    action: 'CERTIFICATE_REJECTED',
    entityType: 'Certificate',
    entityId: id,
    before: { status: CERTIFICATE_STATUS.PENDING_APPROVAL },
    after: { status: CERTIFICATE_STATUS.REJECTED, reason },
    ip: req.ip,
  });

  ok(res, {
    message: 'Certificate moved to rejected.',
    certificate: adminCertificateDto(updated),
  });
});

const reopenAdminCertificate = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const existing = await prisma.certificate.findUnique({ where: { id } });
  if (!existing) throw ApiError.notFound('Certificate not found.');

  const result = await prisma.certificate.updateMany({
    where: { id, status: CERTIFICATE_STATUS.REJECTED },
    data: {
      status: CERTIFICATE_STATUS.PENDING_APPROVAL,
      rejectedAt: null,
      rejectReason: null,
    },
  });

  if (result.count === 0) {
    throw ApiError.conflict(
      'CERTIFICATE_NOT_REJECTED',
      'Only rejected certificates can be reopened for approval.',
    );
  }

  const updated = await prisma.certificate.findUnique({
    where: { id },
    include: CERT_INCLUDE,
  });

  await addAudit({
    actorId: req.user.id,
    action: 'CERTIFICATE_REOPENED',
    entityType: 'Certificate',
    entityId: id,
    before: { status: CERTIFICATE_STATUS.REJECTED },
    after: { status: CERTIFICATE_STATUS.PENDING_APPROVAL },
    ip: req.ip,
  });

  ok(res, {
    message: 'Certificate reopened for approval.',
    certificate: adminCertificateDto(updated),
  });
});

const revokeAdminCertificate = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const reason = String(req.body?.reason || '').trim();

  if (reason.length < MIN_REASON_LENGTH) {
    throw ApiError.validationError([
      {
        field: 'reason',
        message: `Please provide a revocation reason (at least ${MIN_REASON_LENGTH} characters).`,
      },
    ]);
  }

  const existing = await prisma.certificate.findUnique({ where: { id } });
  if (!existing) throw ApiError.notFound('Certificate not found.');

  const result = await prisma.certificate.updateMany({
    where: { id, status: CERTIFICATE_STATUS.ISSUED },
    data: {
      status: CERTIFICATE_STATUS.REVOKED,
      revokedAt: new Date(),
      revokeReason: reason,
    },
  });

  if (result.count === 0) {
    throw ApiError.conflict(
      'CERTIFICATE_NOT_ISSUED',
      'Only issued certificates can be revoked.',
    );
  }

  const updated = await prisma.certificate.findUnique({
    where: { id },
    include: CERT_INCLUDE,
  });

  if (updated.user) {
    await createNotificationsForUsers([updated.user.id], {
      type: 'CERTIFICATE_REVOKED',
      title: `Certificate revoked (${updated.certificateNo})`,
      message: `Your certificate ${updated.certificateNo} has been revoked. Reason: ${reason}`,
      link: '/certificate',
      metadata: { certificateId: updated.id, certificateNo: updated.certificateNo, reason },
    });
  }

  await addAudit({
    actorId: req.user.id,
    action: 'CERTIFICATE_REVOKED',
    entityType: 'Certificate',
    entityId: id,
    before: { status: CERTIFICATE_STATUS.ISSUED },
    after: { status: CERTIFICATE_STATUS.REVOKED, reason },
    ip: req.ip,
  });

  ok(res, {
    message: `Certificate ${updated.certificateNo} has been revoked.`,
    certificate: adminCertificateDto(updated),
  });
});

const resendCertificateEmail = asyncHandler(async (req, res) => {
  const { id } = req.params;

  const certificate = await prisma.certificate.findUnique({
    where: { id },
    include: CERT_INCLUDE,
  });

  if (!certificate) throw ApiError.notFound('Certificate not found.');

  if (certificate.status === CERTIFICATE_STATUS.REVOKED) {
    throw ApiError.conflict('CERTIFICATE_REVOKED', 'Cannot resend email for a revoked certificate.');
  }

  if (certificate.status !== CERTIFICATE_STATUS.ISSUED) {
    throw ApiError.conflict(
      'CERTIFICATE_NOT_APPROVED',
      'Approve the certificate first before emailing it to the student.',
    );
  }

  const details = resolveDetails(certificate);
  const verifyUrl = buildAbsoluteVerifyUrl(certificate.certificateNo);
  const pdfBuffer = await generateCertificatePdf({
    details,
    certificateNo: certificate.certificateNo,
    verifyUrl,
    preview: false,
  });

  let emailStatus = EMAIL_STATUS.FAILED;
  try {
    const emailResult = await sendCertificateIssuedEmail({
      to: certificate.user.email,
      name: details.studentName || certificate.user.name,
      certificateNo: certificate.certificateNo,
      details,
      pdfBuffer,
    });
    emailStatus = emailResult?.status === 'SENT' ? EMAIL_STATUS.SENT : EMAIL_STATUS.FAILED;
  } catch (err) {
    logger.warn('Failed to resend certificate email:', err.message);
    emailStatus = EMAIL_STATUS.FAILED;
  }

  await prisma.certificate.update({
    where: { id: certificate.id },
    data: { emailStatus },
  });

  await addAudit({
    actorId: req.user.id,
    action: 'CERTIFICATE_EMAIL_RESENT',
    entityType: 'Certificate',
    entityId: certificate.id,
    after: { emailStatus },
    ip: req.ip,
  });

  if (emailStatus === EMAIL_STATUS.FAILED) {
    throw ApiError.internal('The certificate email failed to send. Please try again.');
  }

  ok(res, { message: 'Certificate email sent.', emailStatus });
});

module.exports = {
  listAdminCertificates,
  getAdminCertificate,
  updateAdminCertificate,
  previewAdminCertificate,
  approveAdminCertificate,
  rejectAdminCertificate,
  reopenAdminCertificate,
  revokeAdminCertificate,
  resendCertificateEmail,
  nextCertificateNo,
};
