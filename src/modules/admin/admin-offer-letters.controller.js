'use strict';

const { prisma } = require('../../database');
const { sendOfferLetterEmail } = require('../../libs/email');
const logger = require('../../libs/logger');
const { ok } = require('../../common/responses');
const { asyncHandler } = require('../../common/middleware');
const ApiError = require('../../common/errors/api-error');

/**
 * GET /admin/offer-letters
 * List offer letters with pagination, search, and status filter.
 */
const listOfferLetters = asyncHandler(async (req, res) => {
  const {
    page = 1,
    limit = 20,
    search = '',
    status,
    sort = 'createdAt',
    order = 'desc',
  } = req.query;

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const take = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
  const skip = (pageNum - 1) * take;

  const where = {};

  if (status) {
    where.status = status;
  }

  if (search) {
    where.OR = [
      { user: { name: { contains: search, mode: 'insensitive' } } },
      { user: { email: { contains: search, mode: 'insensitive' } } },
    ];
  }

  const orderBy = {};
  const validSortKeys = ['createdAt', 'sentAt', 'status'];
  orderBy[validSortKeys.includes(sort) ? sort : 'createdAt'] = order === 'asc' ? 'asc' : 'desc';

  const [items, total] = await Promise.all([
    prisma.offerLetter.findMany({
      where,
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            college: true,
            department: true,
            avatarUrl: true,
          },
        },
        enrollment: {
          select: {
            id: true,
            activatedAt: true,
            track: true,
            priceSnapshot: true,
            plan: {
              select: {
                id: true,
                durationMonths: true,
                designation: { select: { id: true, name: true } },
                domain: { select: { id: true, name: true } },
              },
            },
            project: {
              select: { id: true, title: true },
            },
          },
        },
        sentBy: {
          select: { id: true, name: true },
        },
      },
      orderBy,
      skip,
      take,
    }),
    prisma.offerLetter.count({ where }),
  ]);

  // Flatten for the frontend table
  const mapped = items.map((ol) => {
    const snap = ol.enrollment?.priceSnapshot || {};
    const plan = ol.enrollment?.plan;
    return {
      id: ol.id,
      enrollmentId: ol.enrollmentId,
      status: ol.status,
      emailStatus: ol.emailStatus,
      sentAt: ol.sentAt,
      createdAt: ol.createdAt,
      notes: ol.notes,
      student: ol.user,
      designation: plan?.designation || { name: snap.designationName || 'Unknown' },
      domain: plan?.domain || null,
      durationMonths: plan?.durationMonths || null,
      companyName: snap.companyName || 'Alfre',
      projectTitle: ol.enrollment?.project?.title || null,
      enrolledDate: ol.enrollment?.activatedAt || ol.createdAt,
      sentBy: ol.sentBy,
    };
  });

  ok(res, {
    items: mapped,
    total,
    page: pageNum,
    limit: take,
    totalPages: Math.ceil(total / take),
  });
});

/**
 * POST /admin/offer-letters/:enrollmentId/send
 * Send the offer letter email to the student and update status.
 */
const sendOfferLetter = asyncHandler(async (req, res) => {
  const { enrollmentId } = req.params;
  const { notes } = req.body || {};

  const offerLetter = await prisma.offerLetter.findUnique({
    where: { enrollmentId },
    include: {
      user: true,
      enrollment: {
        include: {
          plan: {
            include: {
              designation: true,
              domain: true,
            },
          },
          project: true,
        },
      },
    },
  });

  if (!offerLetter) {
    throw ApiError.notFound('Offer letter record not found for this enrollment.');
  }

  if (offerLetter.status === 'SENT') {
    throw ApiError.badRequest('ALREADY_SENT', 'This offer letter has already been sent.');
  }

  const { user, enrollment } = offerLetter;
  const plan = enrollment?.plan;
  const snap = enrollment?.priceSnapshot || {};

  // Build template data
  const designationName = plan?.designation?.name || snap.designationName || 'Software Intern';
  const domainName = plan?.domain?.name || 'Development';
  const durationMonths = plan?.durationMonths;
  const duration = durationMonths ? `${durationMonths} Month${durationMonths > 1 ? 's' : ''}` : '3 Months';
  const companyName = snap.companyName || 'Alfre';
  const projectTitle = enrollment?.project?.title || null;

  // Joining date = activatedAt or now
  const joiningRaw = enrollment?.activatedAt || new Date();
  const joiningDate = new Date(joiningRaw).toLocaleDateString('en-IN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });

  // Send the email
  const emailResult = await sendOfferLetterEmail({
    to: user.email,
    studentName: user.name,
    designationName,
    department: domainName,
    joiningDate,
    duration,
    companyName,
    projectTitle,
  });

  const emailStatus = emailResult?.status === 'SENT' ? 'SENT' : 'FAILED';

  // Update offer letter record
  const updated = await prisma.offerLetter.update({
    where: { enrollmentId },
    data: {
      status: emailStatus === 'SENT' ? 'SENT' : 'PENDING',
      emailStatus,
      sentAt: emailStatus === 'SENT' ? new Date() : null,
      sentById: req.user.id,
      notes: notes || offerLetter.notes,
    },
  });

  // Audit log
  try {
    await prisma.auditLog.create({
      data: {
        actorId: req.user.id,
        action: 'OFFER_LETTER_SENT',
        entityType: 'OfferLetter',
        entityId: updated.id,
        after: {
          enrollmentId,
          studentEmail: user.email,
          studentName: user.name,
          emailStatus,
        },
      },
    });
  } catch (err) {
    logger.warn(`[OfferLetter] Audit log error: ${err.message}`);
  }

  if (emailStatus === 'FAILED') {
    throw ApiError.internal('The offer letter email failed to send. Please try again.');
  }

  ok(res, {
    message: `Offer letter sent successfully to ${user.email}`,
    offerLetter: {
      id: updated.id,
      status: updated.status,
      emailStatus: updated.emailStatus,
      sentAt: updated.sentAt,
    },
  });
});

module.exports = {
  listOfferLetters,
  sendOfferLetter,
};
