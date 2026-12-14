'use strict';

const { prisma } = require('../../database');
const { sendOfferLetterEmail } = require('../../libs/email');
const { formatOfferLetterDate } = require('../../libs/email/templates/offer-letter.template');
const logger = require('../../libs/logger');
const {
  ApiError,
  asyncHandler,
  ok,
  parsePagination,
  parseSort,
  paginatedResponse,
} = require('../../utils');

const VALID_STATUSES = ['PENDING', 'SENT'];
const SORT_FIELD_MAP = {
  createdAt: (order) => ({ createdAt: order }),
  sentAt: (order) => ({ sentAt: order }),
  status: (order) => ({ status: order }),
  enrolledDate: (order) => ({ createdAt: order }),
};

/**
 * GET /admin/offer-letters
 * List offer letters with pagination, search, and status filter.
 */
const listOfferLetters = asyncHandler(async (req, res) => {
  const { page, limit, skip } = parsePagination(req.query, 20);
  const { search = '', status, sort, order: rawOrder } = req.query;

  const where = {};
  const normalizedStatus = status ? String(status).toUpperCase() : '';
  if (normalizedStatus && VALID_STATUSES.includes(normalizedStatus)) {
    where.status = normalizedStatus;
  }

  const trimmedSearch = String(search || '').trim();
  if (trimmedSearch) {
    where.OR = [
      { user: { name: { contains: trimmedSearch, mode: 'insensitive' } } },
      { user: { email: { contains: trimmedSearch, mode: 'insensitive' } } },
    ];
  }

  let orderBy;
  if (sort && String(sort).includes(':')) {
    const parsed = parseSort(sort, 'createdAt:desc', Object.keys(SORT_FIELD_MAP));
    orderBy = SORT_FIELD_MAP[parsed.field](parsed.order);
  } else {
    const sortKey = Object.keys(SORT_FIELD_MAP).includes(sort) ? sort : 'createdAt';
    const order = rawOrder === 'asc' ? 'asc' : 'desc';
    orderBy = SORT_FIELD_MAP[sortKey](order);
  }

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
      take: limit,
    }),
    prisma.offerLetter.count({ where }),
  ]);

  // Flatten for the frontend table
  const mapped = items.map((ol) => {
    const snap = ol.enrollment?.priceSnapshot || {};
    const plan = ol.enrollment?.plan;
    const rawDesignation = plan?.designation;
    const designationName = snap.designationName || rawDesignation?.name || 'Unknown';
    return {
      _id: ol.id,
      id: ol.id,
      enrollmentId: ol.enrollmentId,
      status: ol.status,
      emailStatus: ol.emailStatus,
      sentAt: ol.sentAt,
      createdAt: ol.createdAt,
      notes: ol.notes,
      student: ol.user ? { _id: ol.user.id, ...ol.user } : null,
      designation: rawDesignation ? { _id: rawDesignation.id, name: designationName } : { name: designationName },
      domain: plan?.domain ? { _id: plan.domain.id, ...plan.domain } : null,
      durationMonths: plan?.durationMonths || null,
      companyName: snap.companyName || 'Alfre',
      projectTitle: ol.enrollment?.project?.title || null,
      enrolledDate: ol.enrollment?.activatedAt || ol.createdAt,
      sentBy: ol.sentBy,
    };
  });

  ok(res, paginatedResponse(mapped, total, page, limit));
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
  const designationName = snap.designationName || plan?.designation?.name || 'Software Intern';
  const domainName = plan?.domain?.name || 'Development';
  const durationMonths = plan?.durationMonths;
  const duration = durationMonths ? `${durationMonths} Month${durationMonths > 1 ? 's' : ''}` : '3 Months';
  const companyName = snap.companyName || 'Alfre';
  const projectTitle = enrollment?.project?.title || null;

  // Joining date = activatedAt or now (formatted e.g. "12th December 2026")
  const joiningRaw = enrollment?.activatedAt || new Date();
  const joiningDate = formatOfferLetterDate(joiningRaw);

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
        action: emailStatus === 'SENT' ? 'OFFER_LETTER_SENT' : 'OFFER_LETTER_SEND_FAILED',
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
