const { prisma } = require('../../database');
const {
  ApiError,
  asyncHandler,
  ok,
  created,
  parsePagination,
  paginatedResponse,
} = require('../../utils');
const {
  ROLES,
  PUBLISH_STATUS,
  SCHEDULE_STATUS,
  ENROLLMENT_STATUS,
  ENROLLMENT_TYPE,
  PAYMENT_STATUS,
  TASK_STATUS,
  TEAM_STATUS,
} = require('../../common/constants');
const { notifyAdmins } = require('../notifications/services/notifications.service');
const { syncProjectTasksToEnrollment } = require('../admin/services/project-task-sync.service');
const { normalizeReferralCode } = require('../admin/services/tpo-code.util');
const { recordTpoEarningForPayment } = require('../tpo/services/tpo-earnings.service');
const { InternshipsService } = require('../internships/services/internships.service');
const { InternshipsModel } = require('../internships/internships.model');
const {
  getGroupDiscountPercent,
  calculateGroupPricing,
  MIN_TEAM_SIZE,
} = require('../settings/platform-settings.service');
const logger = require('../../libs/logger');
const { paymentService } = require('../payments/services/payment.service');
const { activateEnrollmentEngine } = require('./services/enrollment.service');

const QUOTE_TTL_HOURS = 24;
const GITHUB_URL_PREFIX = 'https://github.com/';

function normalizeOptionalGithubUrl(raw) {
  const trimmed = String(raw || '').trim();
  return trimmed || null;
}

function extractGithubRepos(body = {}) {
  const frontendGithubUrl = normalizeOptionalGithubUrl(body.frontendGithubUrl);
  const backendGithubUrl = normalizeOptionalGithubUrl(body.backendGithubUrl);
  const legacyGithubUrl = normalizeOptionalGithubUrl(body.githubUrl);
  return {
    frontendGithubUrl: frontendGithubUrl || legacyGithubUrl || null,
    backendGithubUrl: backendGithubUrl || null,
  };
}

// ─── Student: Submit a Change Trainer Request ────────────────────────────────

const submitChangeTrainerRequest = asyncHandler(async (req, res) => {
  const studentId = req.user.id;
  const { enrollmentId, reason, mobile } = req.body;

  if (!enrollmentId) {
    throw ApiError.validationError([
      { field: 'enrollmentId', message: 'Enrollment ID is required.' },
    ]);
  }

  const trimmedReason = String(reason || '').trim();
  if (!trimmedReason || trimmedReason.length < 10) {
    throw ApiError.validationError([
      { field: 'reason', message: 'Please provide a reason (at least 10 characters).' },
    ]);
  }

  // Verify enrollment belongs to this student
  const enrollment = await prisma.enrollment.findFirst({
    where: { id: enrollmentId, userId: studentId },
    include: {
      trainerAssignments: {
        where: { active: true },
        orderBy: { assignedAt: 'desc' },
        take: 1,
      },
      team: {
        include: {
          trainerAssignments: {
            where: { active: true },
            orderBy: { assignedAt: 'desc' },
            take: 1,
          },
        },
      },
    },
  });

  if (!enrollment) {
    throw ApiError.notFound('Enrollment not found or does not belong to you.');
  }

  if (![ENROLLMENT_STATUS.ACTIVE, ENROLLMENT_STATUS.IN_PROGRESS].includes(enrollment.status)) {
    throw ApiError.unprocessable(
      'ENROLLMENT_NOT_ACTIVE',
      'Trainer change requests can only be submitted for active enrollments.',
    );
  }

  // Check for existing pending request
  const existing = await prisma.trainerChangeRequest.findFirst({
    where: { studentId, enrollmentId, status: 'PENDING' },
  });

  if (existing) {
    throw ApiError.conflict(
      'DUPLICATE_REQUEST',
      'You already have a pending trainer change request for this enrollment.',
    );
  }

  const currentTrainerId =
    enrollment.trainerAssignments?.[0]?.trainerId ||
    enrollment.team?.trainerAssignments?.[0]?.trainerId ||
    null;

  const changeRequest = await prisma.trainerChangeRequest.create({
    data: {
      studentId,
      enrollmentId,
      currentTrainerId,
      reason: trimmedReason,
      mobile: mobile ? String(mobile).trim() : null,
      status: 'PENDING',
    },
  });

  ok(res, {
    _id: changeRequest.id,
    status: changeRequest.status,
    message: 'Your request to change trainer has been submitted successfully.',
  });
});

function planRef(plan) {
  if (!plan) return null;
  return {
    _id: plan.id,
    durationMonths: plan.durationMonths,
    basePrice: plan.basePrice,
    discountPercent: Number(plan.discountPercent) || 0,
    currency: plan.currency || 'INR',
    designation: plan.designation
      ? { _id: plan.designation.id, name: plan.designation.name, slug: plan.designation.slug }
      : null,
    domain: plan.domain
      ? { _id: plan.domain.id, name: plan.domain.name, slug: plan.domain.slug }
      : null,
  };
}

function projectSummaryDto(project) {
  if (!project) return null;
  return {
    _id: project.id,
    title: project.title,
    slug: project.slug,
    description: project.description || '',
    starterRepoUrl: project.starterRepoUrl || '',
    appStarterRepoUrl: project.appStarterRepoUrl || '',
    technologies: Array.isArray(project.technologies) ? project.technologies : [],
    webTechStack: Array.isArray(project.webTechStack) ? project.webTechStack : [],
    webDeliverables: project.webDeliverables || '',
    appTechStack: Array.isArray(project.appTechStack) ? project.appTechStack : [],
    appDeliverables: project.appDeliverables || '',
    domain: project.domain
      ? { _id: project.domain.id, name: project.domain.name, slug: project.domain.slug }
      : null,
  };
}

function buildMentorDto(enrollment) {
  const activeAssignment =
    enrollment.trainerAssignments?.find((a) => a.active && a.trainer) ||
    enrollment.team?.trainerAssignments?.find((a) => a.active && a.trainer) ||
    null;

  const trainer = activeAssignment?.trainer;
  if (!trainer) return null;

  const tp = trainer.trainerProfile;
  return {
    _id: trainer.id,
    name: trainer.name,
    email: trainer.email,
    avatarUrl: trainer.avatarUrl || null,
    designation: trainer.headline || (tp?.domain ? `${tp.domain} Mentor` : 'Engineering Mentor'),
    organization: tp?.organization || trainer.organization || 'ALFRE Engineering Network',
    bio: tp?.bio || trainer.bio || 'Assigned internship mentor responsible for reviewing your GitHub submissions and guiding milestone sign-off.',
    domain: tp?.domain || null,
    experience: tp?.experience || null,
    linkedinUrl: tp?.linkedinUrl || trainer.linkedinUrl || null,
    specialties: [tp?.domain, 'Code Review', 'GitHub Workflows'].filter(Boolean),
    availability: 'Assigned Reviewer',
  };
}

function quoteDto(quote, extraPricing = null) {
  if (!quote) return null;
  const seatCount = Number(quote.seatCount) || 1;
  const unitBasePrice = quote.unitBasePrice ?? Math.round(quote.basePrice / Math.max(1, seatCount));
  return {
    _id: quote.id,
    quoteId: quote.id,
    userId: quote.userId,
    planId: quote.planId,
    enrollmentType: quote.enrollmentType,
    teamId: quote.teamId || null,
    attemptId: quote.attemptId || null,
    seatCount,
    unitBasePrice,
    basePrice: quote.basePrice,
    discountPercent: quote.discountPercent,
    groupDiscountPercent: Number(quote.groupDiscountPercent) || 0,
    payableAmount: quote.payableAmount,
    currency: quote.currency || 'INR',
    ...(extraPricing && {
      planDiscountPercent: extraPricing.planDiscountPercent,
      unitIndividualPrice: extraPricing.unitIndividualPrice,
      groupSubtotal: extraPricing.groupSubtotal,
      groupSavings: extraPricing.groupSavings,
      totalSavings: extraPricing.totalSavings,
      effectivePerMember: extraPricing.effectivePerMember,
    }),
    expiresAt: quote.expiresAt,
    createdAt: quote.createdAt,
  };
}

function termsDto(terms) {
  if (!terms) return null;
  return {
    version: terms.version,
    content: terms.content || '',
    publishedAt: terms.publishedAt,
  };
}

function termsAcceptanceDto(acceptance) {
  if (!acceptance) return null;
  return {
    _id: acceptance.id,
    enrollmentId: acceptance.enrollmentId,
    termsVersion: acceptance.termsVersion,
    acceptedAt: acceptance.acceptedAt,
  };
}

function enrollmentDto(enrollment, latestPayment, team, plan, progressCount, certificate, offerLetter) {
  if (!enrollment) return null;

  const mentor = buildMentorDto(enrollment);
  const formattedPlan = planRef(plan);
  const snapshotDesignation =
    enrollment.priceSnapshot?.designationName || enrollment.priceSnapshot?.roleName;
  if (snapshotDesignation && formattedPlan) {
    if (!formattedPlan.designation) {
      formattedPlan.designation = { _id: null, name: snapshotDesignation, slug: '' };
    } else if (
      formattedPlan.designation.name &&
      formattedPlan.designation.name.toLowerCase() !== snapshotDesignation.toLowerCase()
    ) {
      formattedPlan.designation = {
        ...formattedPlan.designation,
        name: snapshotDesignation,
      };
    }
  }

  return {
    _id: enrollment.id,
    userId: enrollment.userId,
    teamId: enrollment.teamId || null,
    team: team
      ? {
          _id: team.id,
          name: team.name,
          leaderId: team.leaderId || null,
          targetSize: team.targetSize || null,
          college: team.college || null,
          status: team.status || null,
          paidAt: team.paidAt || null,
        }
      : null,
    planId: enrollment.planId,
    plan: formattedPlan,
    quoteId: enrollment.quoteId || null,
    mentor,
    assignedTrainer: mentor,
    enrollmentType:
      enrollment.enrollmentType ||
      (enrollment.teamId ? ENROLLMENT_TYPE.TEAM : ENROLLMENT_TYPE.INDIVIDUAL),
    scheduleTemplateId: enrollment.scheduleTemplateId || null,
    scheduleVersion: enrollment.scheduleVersion || null,
    priceSnapshot: enrollment.priceSnapshot,
    status: enrollment.status,
    paymentId: latestPayment?.id || null,
    paymentStatus: latestPayment?.status || null,
    payment: latestPayment
      ? {
          id: latestPayment.id,
          orderId: latestPayment.orderId,
          amount: latestPayment.amount,
          currency: latestPayment.currency,
          status: latestPayment.status,
          receiptId: latestPayment.receiptId,
        }
      : null,
    termsAcceptedVersion: enrollment.termsAcceptedVersion || null,
    progress: progressCount || { approved: 0, total: 0 },
    certificateId: certificate?.id || null,
    track: enrollment.track || 'web',
    frontendGithubUrl: enrollment.priceSnapshot?.frontendGithubUrl || null,
    backendGithubUrl: enrollment.priceSnapshot?.backendGithubUrl || null,
    projectId: enrollment.projectId || null,
    project: enrollment.project ? projectSummaryDto(enrollment.project) : null,
    projectAssignedAt: enrollment.projectAssignedAt || null,
    offerLetter: offerLetter
      ? {
          id: offerLetter.id,
          status: offerLetter.status,
          emailStatus: offerLetter.emailStatus,
          sentAt: offerLetter.sentAt,
        }
      : null,
    createdAt: enrollment.createdAt,
    activatedAt: enrollment.activatedAt || null,
    completedAt: enrollment.completedAt || null,
  };
}

// ─── Terms Handlers ──────────────────────────────────────────────────────────

const DEFAULT_TERMS_CONTENT = `# Terms and Conditions (v1)

Welcome to the ALFRE Internship Portal. By enrolling in an individual or group internship program, you agree to the following terms:

1. **Enrollment & Payment**: All fees are shown in INR and locked when you proceed to payment. For group enrollments, the Team Leader completes a single consolidated upfront payment covering all team seats with the applicable group discount; teammates join at ₹0.
2. **Same-College Eligibility (Group Projects)**: All members of a group project must belong to the same college or university.
3. **Academic Integrity & Submissions**: All task submissions, GitHub repositories, and deliverables must be your own (or your team's) authentic work.
4. **Parallel Tasks & Reviews**: Group projects unlock tasks in parallel based on joined team members. Each member works on one active task at a time and submits work for trainer review.
5. **Certificates**: Verified completion certificates are issued once all required milestones are approved by your assigned trainer.`;

async function ensureLatestTerms() {
  const existing = await prisma.termsVersion.findFirst({
    orderBy: { version: 'desc' },
  });
  if (existing) return existing;

  return prisma.termsVersion.upsert({
    where: { version: 1 },
    update: {},
    create: {
      version: 1,
      content: DEFAULT_TERMS_CONTENT,
      publishedAt: new Date(),
    },
  });
}

const getLatestTerms = asyncHandler(async (_req, res) => {
  const terms = await ensureLatestTerms();

  if (!terms) {
    throw ApiError.notFound('Terms and conditions not found.');
  }

  ok(res, termsDto(terms));
});

const acceptTerms = asyncHandler(async (req, res) => {
  const { enrollmentId, termsVersion } = req.body;
  const versionNum = Number(termsVersion);

  const details = [];
  if (!enrollmentId) details.push({ field: 'enrollmentId', message: 'Enrollment is required.' });
  if (!Number.isInteger(versionNum) || versionNum < 1) {
    details.push({ field: 'termsVersion', message: 'Accept the terms to continue.' });
  }
  if (details.length > 0) throw ApiError.validationError(details);

  const enrollment = await prisma.enrollment.findUnique({
    where: { id: String(enrollmentId).trim() },
  });
  if (!enrollment) throw ApiError.notFound('Enrollment not found.');
  if (enrollment.userId !== req.user.id) {
    throw ApiError.forbidden('FORBIDDEN', 'You can only accept terms for your own enrollments.');
  }

  const latest = await ensureLatestTerms();
  if (!latest) throw ApiError.notFound('Terms not found.');

  if (versionNum !== latest.version) {
    const msg = `The terms were updated to version ${latest.version}. Please read them and accept again.`;
    throw ApiError.conflict('TERMS_OUTDATED', msg, [{ field: 'termsVersion', message: msg }]);
  }

  // Idempotent
  let acceptance = await prisma.termsAcceptance.findFirst({
    where: {
      enrollmentId: enrollment.id,
      termsVersion: latest.version,
    },
  });

  if (!acceptance) {
    acceptance = await prisma.termsAcceptance.create({
      data: {
        userId: req.user.id,
        enrollmentId: enrollment.id,
        termsVersion: latest.version,
      },
    });

    await prisma.enrollment.update({
      where: { id: enrollment.id },
      data: { termsAcceptedVersion: latest.version },
    });
  }

  created(res, termsAcceptanceDto(acceptance));
});

// ─── Quote Handlers ──────────────────────────────────────────────────────────

const createQuote = asyncHandler(async (req, res) => {
  const { planId, teamId } = req.body;
  const details = [];
  if (!planId) details.push({ field: 'planId', message: 'Choose a plan.' });
  if (details.length > 0) throw ApiError.validationError(details);

  const normalizedPlanId = String(planId).trim();
  const normalizedTeamId = teamId ? String(teamId).trim() : null;

  const [plan, team, groupDiscountPercent] = await Promise.all([
    prisma.internshipPlan.findUnique({
      where: { id: normalizedPlanId },
      include: { designation: true },
    }),
    normalizedTeamId
      ? prisma.team.findUnique({
          where: { id: normalizedTeamId },
          include: { members: true },
        })
      : Promise.resolve(null),
    normalizedTeamId ? getGroupDiscountPercent(prisma) : Promise.resolve(0),
  ]);

  if (!plan || plan.status !== PUBLISH_STATUS.PUBLISHED) {
    throw ApiError.notFound('Plan not found.');
  }

  if (normalizedTeamId) {
    if (!team) throw ApiError.notFound('Team not found.');
    if (team.status === TEAM_STATUS.DISBANDED) {
      throw ApiError.badRequest('INVALID_TRANSITION', 'This team has been disbanded.');
    }
    if (team.paidAt || team.status === TEAM_STATUS.ACTIVE) {
      throw ApiError.conflict('ALREADY_PAID', 'This team has already been paid for.');
    }
    if (team.leaderId !== req.user.id) {
      throw ApiError.forbidden(
        'LEADER_ONLY_PAYMENT',
        'Only the team leader can request a consolidated team quote and complete payment.',
      );
    }
    if (team.planId !== plan.id) {
      throw ApiError.validationError([
        { field: 'planId', message: "This plan doesn't match your team's plan." },
      ]);
    }
  }

  const planDiscount = Number(plan.discountPercent) || 0;
  const expiresAt = new Date(Date.now() + QUOTE_TTL_HOURS * 60 * 60 * 1000);

  if (team) {
    // Option A consolidated group pricing: extra groupDiscountPercent ON TOP of plan's individual price
    const seatCount = Math.max(MIN_TEAM_SIZE, Number(team.targetSize) || MIN_TEAM_SIZE);
    const pricing = calculateGroupPricing({
      unitBasePrice: plan.basePrice,
      planDiscountPercent: planDiscount,
      groupDiscountPercent,
      seatCount,
    });

    const quote = await prisma.quote.create({
      data: {
        userId: req.user.id,
        planId: plan.id,
        enrollmentType: ENROLLMENT_TYPE.TEAM,
        teamId: team.id,
        attemptId: null,
        seatCount: pricing.seatCount,
        unitBasePrice: pricing.unitBasePrice,
        basePrice: pricing.totalBasePrice,
        discountPercent: pricing.effectiveDiscountPercent,
        groupDiscountPercent: pricing.groupDiscountPercent,
        payableAmount: pricing.payableAmount,
        currency: plan.currency || 'INR',
        expiresAt,
      },
    });

    return created(res, quoteDto(quote, pricing));
  }

  // Individual: assessment is optional; honor the better discount between plan & attempt.
  const attempt = await prisma.assessmentAttempt.findUnique({
    where: {
      userId_designationId: {
        userId: req.user.id,
        designationId: plan.designationId,
      },
    },
  });
  const attemptDiscount = Number(attempt?.discountPercent) || 0;

  // Individual uses direct plan discount (or assessment discount if higher)
  const discountPercent = Math.max(planDiscount, attemptDiscount);
  const payableAmount = Math.round(plan.basePrice * (1 - discountPercent / 100));

  const quote = await prisma.quote.create({
    data: {
      userId: req.user.id,
      planId: plan.id,
      enrollmentType: ENROLLMENT_TYPE.INDIVIDUAL,
      teamId: null,
      attemptId: attempt ? attempt.id : null,
      seatCount: 1,
      unitBasePrice: plan.basePrice,
      basePrice: plan.basePrice,
      discountPercent,
      groupDiscountPercent: 0,
      payableAmount,
      currency: plan.currency || 'INR',
      expiresAt,
    },
  });

  created(res, quoteDto(quote));
});

// ─── Enrollment Handlers ─────────────────────────────────────────────────────

const createEnrollment = asyncHandler(async (req, res) => {
  const { quoteId, track } = req.body;
  const normalizedTrack = String(track || 'web').toLowerCase() === 'app' ? 'app' : 'web';
  if (!quoteId) {
    throw ApiError.validationError([{ field: 'quoteId', message: 'Get a price quote first.' }]);
  }

  const quote = await prisma.quote.findUnique({
    where: { id: String(quoteId).trim() },
    include: { plan: { include: { designation: true, domain: true } } },
  });

  if (!quote) throw ApiError.notFound('Quote not found.');
  if (quote.userId !== req.user.id) {
    throw ApiError.forbidden('FORBIDDEN', 'This quote belongs to another account.');
  }

  // Check if quote was already converted
  const existingEnrollment = await prisma.enrollment.findFirst({
    where: { quoteId: quote.id },
  });
  if (existingEnrollment) {
    if (
      existingEnrollment.userId === req.user.id &&
      existingEnrollment.status === ENROLLMENT_STATUS.PENDING_PAYMENT
    ) {
      return created(res, enrollmentDto(existingEnrollment, null, null, quote.plan, null, null));
    }
    throw ApiError.conflict(
      'QUOTE_ALREADY_USED',
      'This quote has already been used. Get a new quote to continue.',
    );
  }

  if (new Date() > quote.expiresAt) {
    throw ApiError.gone(
      'QUOTE_EXPIRED',
      'This quote has expired. Refresh it to see the current price.',
    );
  }

  // Check team if applicable (Single Payer: Team Leader only)
  let quoteTeam = null;
  if (quote.teamId) {
    quoteTeam = await prisma.team.findUnique({
      where: { id: quote.teamId },
      include: { members: true },
    });
    if (!quoteTeam || quoteTeam.status === TEAM_STATUS.DISBANDED) {
      throw ApiError.badRequest('INVALID_TRANSITION', 'This team is no longer available.');
    }
    if (quoteTeam.leaderId !== req.user.id) {
      throw ApiError.forbidden(
        'LEADER_ONLY_PAYMENT',
        'Only the team leader can enroll and pay for the team.',
      );
    }
    if (quoteTeam.paidAt || quoteTeam.status === TEAM_STATUS.ACTIVE) {
      throw ApiError.conflict('ALREADY_ENROLLED', 'This team has already been paid for.');
    }
  }

  // Check if user already has an active enrollment for this plan & team
  const activeExisting = await prisma.enrollment.findFirst({
    where: {
      userId: req.user.id,
      planId: quote.planId,
      teamId: quote.teamId || null,
      status: { in: [ENROLLMENT_STATUS.ACTIVE, ENROLLMENT_STATUS.IN_PROGRESS, ENROLLMENT_STATUS.COMPLETED] },
    },
  });
  if (activeExisting) {
    throw ApiError.conflict(
      'ALREADY_ENROLLED',
      quote.teamId
        ? 'You are already enrolled with this team.'
        : 'You already have an active enrollment for this plan.',
    );
  }

  // Reuse existing unpaid enrollment if one exists
  const unpaid = await prisma.enrollment.findFirst({
    where: {
      userId: req.user.id,
      planId: quote.planId,
      teamId: quote.teamId || null,
      status: ENROLLMENT_STATUS.PENDING_PAYMENT,
    },
    orderBy: { createdAt: 'desc' },
  });

  const seatCount = quote.teamId ? Math.max(MIN_TEAM_SIZE, Number(quote.seatCount) || quoteTeam?.targetSize || MIN_TEAM_SIZE) : 1;
  const unitBasePrice = quote.unitBasePrice ?? Math.round(quote.basePrice / Math.max(1, seatCount));
  const planDiscount = Number(quote.plan?.discountPercent) || 0;
  const groupPricing = quote.teamId
    ? calculateGroupPricing({
        unitBasePrice,
        planDiscountPercent: planDiscount,
        groupDiscountPercent: Number(quote.groupDiscountPercent) || 0,
        seatCount,
      })
    : null;

  const priceSnapshot = {
    basePrice: quote.basePrice,
    unitBasePrice,
    seatCount,
    discountPercent: quote.discountPercent,
    groupDiscountPercent: Number(quote.groupDiscountPercent) || 0,
    ...(groupPricing && {
      planDiscountPercent: groupPricing.planDiscountPercent,
      unitIndividualPrice: groupPricing.unitIndividualPrice,
      groupSubtotal: groupPricing.groupSubtotal,
      groupSavings: groupPricing.groupSavings,
      totalSavings: groupPricing.totalSavings,
      effectivePerMember: groupPricing.effectivePerMember,
      isTeamPayer: true,
      paidByLeaderId: req.user.id,
    }),
    payableAmount: quote.payableAmount,
    currency: quote.currency || 'INR',
  };

  if (unpaid) {
    const updated = await prisma.enrollment.update({
      where: { id: unpaid.id },
      data: { quoteId: quote.id, priceSnapshot },
    });
    return created(res, enrollmentDto(updated, null, null, quote.plan, null, null));
  }

  // Find latest published generic schedule template (exclude project-specific templates)
  const template = await prisma.scheduleTemplate.findFirst({
    where: {
      designationId: quote.plan.designationId,
      domainId: quote.plan.domainId,
      durationMonths: quote.plan.durationMonths,
      projectId: null,
      status: SCHEDULE_STATUS.PUBLISHED,
    },
    orderBy: { version: 'desc' },
  });

  const enrollment = await prisma.enrollment.create({
    data: {
      userId: req.user.id,
      teamId: quote.teamId || null,
      planId: quote.planId,
      quoteId: quote.id,
      enrollmentType: quote.enrollmentType,
      scheduleTemplateId: template ? template.id : null,
      scheduleVersion: template ? template.version : null,
      priceSnapshot,
      track: normalizedTrack,
      status: ENROLLMENT_STATUS.PENDING_PAYMENT,
    },
  });

  created(res, enrollmentDto(enrollment, null, null, quote.plan, null, null));
});

const listMyEnrollments = asyncHandler(async (req, res) => {
  const { page, limit, skip } = parsePagination(req.query, 50);
  const status = req.query.status;

  const where = {
    userId: req.user.id,
    ...(status && { status }),
  };

  const total = await prisma.enrollment.count({ where });
  const enrollments = await prisma.enrollment.findMany({
    where,
    include: {
      plan: { include: { designation: true, domain: true } },
      project: { include: { domain: true } },
      team: {
        include: {
          trainerAssignments: {
            where: { active: true },
            include: {
              trainer: {
                include: { trainerProfile: true },
              },
            },
          },
        },
      },
      payments: { orderBy: { createdAt: 'desc' }, take: 1 },
      certificate: true,
      offerLetter: true,
      taskProgress: true,
      trainerAssignments: {
        where: { active: true },
        include: {
          trainer: {
            include: { trainerProfile: true },
          },
        },
      },
    },
    orderBy: { createdAt: 'desc' },
    skip,
    take: limit,
  });

  // Load shared team TaskProgress for any team enrollments
  const teamIds = [...new Set(enrollments.map((e) => e.teamId).filter(Boolean))];
  const teamProgressMap = new Map();
  if (teamIds.length > 0) {
    const teamProgress = await prisma.taskProgress.findMany({
      where: { teamId: { in: teamIds } },
    });
    teamProgress.forEach((p) => {
      const list = teamProgressMap.get(p.teamId) || [];
      list.push(p);
      teamProgressMap.set(p.teamId, list);
    });
  }

  const items = enrollments.map((e) => {
    const latestPayment = e.payments[0] || null;
    const scopeProgress = e.teamId ? (teamProgressMap.get(e.teamId) || []) : e.taskProgress;
    const progressCount = {
      approved: scopeProgress.filter((p) => p.status === TASK_STATUS.APPROVED).length,
      total: scopeProgress.length,
    };
    return enrollmentDto(e, latestPayment, e.team, e.plan, progressCount, e.certificate, e.offerLetter);
  });

  ok(res, paginatedResponse(items, total, page, limit));
});

const getEnrollmentById = asyncHandler(async (req, res) => {
  const { id } = req.params;

  const enrollment = await prisma.enrollment.findUnique({
    where: { id },
    include: {
      plan: { include: { designation: true, domain: true } },
      project: { include: { domain: true } },
      team: {
        include: {
          members: true,
          trainerAssignments: {
            where: { active: true },
            include: {
              trainer: {
                include: { trainerProfile: true },
              },
            },
          },
        },
      },
      payments: { orderBy: { createdAt: 'desc' }, take: 1 },
      certificate: true,
      offerLetter: true,
      taskProgress: true,
      trainerAssignments: {
        where: { active: true },
        include: {
          trainer: {
            include: { trainerProfile: true },
          },
        },
      },
    },
  });

  if (!enrollment) throw ApiError.notFound('Enrollment not found.');

  const isOwner = enrollment.userId === req.user.id;
  const isTeamMember = enrollment.team?.members.some((m) => m.userId === req.user.id);
  if (!isOwner && !isTeamMember && !req.user.roles.includes(ROLES.ADMIN)) {
    throw ApiError.forbidden('FORBIDDEN', 'You can only view your own enrollments.');
  }

  const latestPayment = enrollment.payments[0] || null;
  const scopeProgress = enrollment.teamId
    ? await prisma.taskProgress.findMany({ where: { teamId: enrollment.teamId } })
    : enrollment.taskProgress;
  const progressCount = {
    approved: scopeProgress.filter((p) => p.status === TASK_STATUS.APPROVED).length,
    total: scopeProgress.length,
  };

  ok(res, enrollmentDto(enrollment, latestPayment, enrollment.team, enrollment.plan, progressCount, enrollment.certificate, enrollment.offerLetter));
});

// ─── Payment Handlers ────────────────────────────────────────────────────────

const createPaymentOrder = asyncHandler(async (req, res) => {
  const result = await paymentService.createOrder({
    enrollmentId: req.body.enrollmentId,
    user: req.user,
    preferredProvider: req.body.provider,
  });

  created(res, result);
});

/**
 * Safe, non-blocking notification to all active admins when a student enrollment becomes active.
 */
async function notifyAdminsNewEnrollment({
  enrollmentId,
  studentId,
  studentName,
  studentEmail,
  domainName,
  projectTitle,
}) {
  try {
    const label = studentName || studentEmail || 'A new student';
    const scope = [domainName, projectTitle].filter(Boolean).join(' — ');
    await notifyAdmins({
      type: 'NEW_STUDENT_ENROLLED',
      title: 'New Student Enrolled — Assign Trainer',
      message: scope
        ? `${label} enrolled in ${scope}. Please assign a trainer.`
        : `${label} enrolled in an internship. Please assign a trainer.`,
      link: '/admin/users',
      metadata: {
        enrollmentId,
        studentId,
        domainName: domainName || null,
        projectTitle: projectTitle || null,
      },
    });
  } catch (err) {
    logger.warn(`[Enrollment] Admin notification failed for enrollment ${enrollmentId}: ${err.message}`);
  }
}

const completeMockPayment = asyncHandler(async (req, res) => {
  const { orderId, outcome } = req.body;
  const normalizedOutcome = String(outcome || '').trim().toLowerCase();

  const details = [];
  if (!orderId) details.push({ field: 'orderId', message: 'Order id is required.' });
  if (!['success', 'failure', 'pending'].includes(normalizedOutcome)) {
    details.push({ field: 'outcome', message: 'Outcome must be success, failure or pending.' });
  }
  if (details.length > 0) throw ApiError.validationError(details);

  const payment = await prisma.payment.findUnique({
    where: { orderId: String(orderId).trim() },
    include: { enrollment: true },
  });

  if (!payment) throw ApiError.notFound('Payment order not found.');
  if (payment.userId !== req.user.id) {
    throw ApiError.forbidden('FORBIDDEN', 'You can only complete your own payments.');
  }

  // Idempotency: if already SUCCESS, return status
  if (payment.status === PAYMENT_STATUS.SUCCESS) {
    return ok(res, { status: payment.status });
  }

  const eventId = `evt_${Date.now()}`;

  if (normalizedOutcome === 'failure') {
    await prisma.payment.update({
      where: { id: payment.id },
      data: { status: PAYMENT_STATUS.FAILED },
    });
    await prisma.paymentEvent.create({
      data: {
        paymentId: payment.id,
        eventId,
        type: 'payment.failed',
        note: 'Payment declined by mock gateway.',
      },
    });
    return ok(res, { status: PAYMENT_STATUS.FAILED });
  }

  if (normalizedOutcome === 'pending') {
    await prisma.payment.update({
      where: { id: payment.id },
      data: { status: PAYMENT_STATUS.PENDING },
    });
    await prisma.paymentEvent.create({
      data: {
        paymentId: payment.id,
        eventId,
        type: 'payment.pending',
        note: 'Payment pending mock settlement.',
      },
    });
    return ok(res, { status: PAYMENT_STATUS.PENDING });
  }

  // Outcome === 'success'
  const gatewayRef = `pay_mock_${Math.random().toString(36).substring(2, 10)}`;
  await prisma.payment.update({
    where: { id: payment.id },
    data: {
      status: PAYMENT_STATUS.SUCCESS,
      gatewayReference: gatewayRef,
    },
  });

  await prisma.paymentEvent.create({
    data: {
      paymentId: payment.id,
      eventId: `${eventId}_captured`,
      type: 'payment.captured',
      payload: { gatewayReference: gatewayRef },
    },
  });

  await activateEnrollmentEngine(payment.enrollmentId);

  try {
    await recordTpoEarningForPayment(prisma, {
      enrollmentId: payment.enrollmentId,
      paymentId: payment.id,
      studentId: payment.userId,
      paymentAmountPaise: payment.amount,
      currency: payment.currency || 'INR',
    });
  } catch (err) {
    logger.warn(`[TPO] Failed to record earning for payment ${payment.id}: ${err.message}`);
  }

  ok(res, { status: PAYMENT_STATUS.SUCCESS });
});

async function resolveTpoReferralCode(referralCode) {
  const normalizedCode = normalizeReferralCode(referralCode);
  if (!normalizedCode) return null;

  const referredTpo = await prisma.tpo.findUnique({
    where: { referralCode: normalizedCode },
    select: {
      id: true,
      name: true,
      college: true,
      referralCode: true,
      isActive: true,
    },
  });
  if (!referredTpo || !referredTpo.isActive) {
    throw ApiError.validationError([
      {
        field: 'referralCode',
        message: 'Invalid or inactive TPO reference code. Please double-check with your TPO.',
      },
    ]);
  }
  return referredTpo;
}

const prepareModalCheckoutData = async (body, authUser) => {
  const {
    fullName,
    email,
    phone,
    college,
    domainName,
    duration,
    durationMonths: rawDurationMonths,
    projectId,
    projectTitle,
    amount: rawAmount,
    track,
    referralCode,
    internshipId,
    companyName,
    designationName,
  } = body;

  if (!authUser?.id) {
    throw ApiError.unauthorized('UNAUTHENTICATED', 'Authentication is required for checkout.');
  }

  // Validate optional TPO referral code before creating enrollment or payment
  const referredTpo = await resolveTpoReferralCode(referralCode);

  // 1. Resolve strictly the authenticated user (never match or create accounts by arbitrary email)
  let user = await prisma.user.findUnique({ where: { id: authUser.id } });
  if (!user) {
    throw ApiError.unauthorized('UNAUTHENTICATED', 'Authenticated user account not found.');
  }
  if (user.emailVerified === false) {
    throw ApiError.forbidden('EMAIL_NOT_VERIFIED', 'Verify your email address before checkout.');
  }

  const cleanEmail = String(email || user.email || '').trim().toLowerCase();
  const cleanName = String(fullName || cleanEmail.split('@')[0] || 'Student').trim();

  const updateData = {};
  if (cleanName && (!user.name || user.name === user.email)) updateData.name = cleanName;
  if (phone && !user.phone) updateData.phone = String(phone).trim();
  if (college && !user.college) updateData.college = String(college).trim();
  if (referredTpo && !user.referredByTpoId) {
    updateData.referredByTpoId = referredTpo.id;
    updateData.referralCodeUsed = referredTpo.referralCode;
  }
  if (Object.keys(updateData).length > 0) {
    user = await prisma.user.update({
      where: { id: user.id },
      data: updateData,
    });
  }

  // 2. Resolve Domain
  let domain = null;
  if (domainName) {
    domain = await prisma.domain.findFirst({
      where: {
        OR: [
          { name: { equals: String(domainName).trim(), mode: 'insensitive' } },
          { slug: { equals: String(domainName).trim().toLowerCase(), mode: 'insensitive' } },
        ],
      },
    });
  }
  if (!domain) {
    domain = await prisma.domain.findFirst();
  }

  // 3. Resolve Duration Months
  let durMonths = Number(rawDurationMonths);
  if (!durMonths || Number.isNaN(durMonths)) {
    const matched = String(duration || '').match(/\d+/);
    durMonths = matched ? parseInt(matched[0], 10) : 3;
  }

  // 4. Resolve Designation name from partner position or request body
  let resolvedDesignationName = designationName || null;
  if (!resolvedDesignationName && internshipId) {
    const pos = InternshipsModel.findPositionById(internshipId);
    if (pos?.role?.designation) {
      resolvedDesignationName = pos.role.designation;
    }
  }

  // 5. Resolve Plan — filter by designation + domain + duration
  let plan = null;
  let designation = null;
  let cleanDesigName = null;

  if (resolvedDesignationName) {
    // Strip track suffix like " – Web Development" to match DB designation name
    cleanDesigName = String(resolvedDesignationName)
      .replace(/\s*[–-]\s*(Web|App)\s*Development\s*$/i, '')
      .trim();

    designation = await prisma.designation.findFirst({
      where: {
        OR: [
          { name: { equals: cleanDesigName, mode: 'insensitive' } },
          { name: { equals: String(resolvedDesignationName).trim(), mode: 'insensitive' } },
          { slug: { equals: cleanDesigName.toLowerCase().replace(/\s+/g, '-'), mode: 'insensitive' } },
        ],
      },
    });

    if (!designation && cleanDesigName) {
      const desigSlug = cleanDesigName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');
      designation = await prisma.designation.create({
        data: {
          name: cleanDesigName,
          slug: desigSlug || `role-${Date.now()}`,
          description: `${cleanDesigName} Role`,
          status: 'PUBLISHED',
        },
      });
    }
  }

  if (designation && domain) {
    plan = await prisma.internshipPlan.findFirst({
      where: {
        designationId: designation.id,
        domainId: domain.id,
        durationMonths: durMonths,
      },
    });
    if (!plan) {
      // No plan exists for this designation + domain + duration — create one
      // so the student gets the correct designation on their dashboard
      const refPlan = await prisma.internshipPlan.findFirst({
        where: { domainId: domain.id, durationMonths: durMonths },
      });
      plan = await prisma.internshipPlan.create({
        data: {
          designationId: designation.id,
          domainId: domain.id,
          durationMonths: durMonths,
          basePrice: refPlan?.basePrice ?? (rawAmount ? Number(rawAmount) : 169900),
          currency: refPlan?.currency ?? 'INR',
          status: 'PUBLISHED',
        },
      });
    }
  }

  // Fallback: no designation was resolved — pick any plan matching domain + duration (legacy behavior)
  if (!plan && !designation && domain) {
    plan = await prisma.internshipPlan.findFirst({
      where: { domainId: domain.id, durationMonths: durMonths },
    });
    if (!plan) {
      plan = await prisma.internshipPlan.findFirst({
        where: { domainId: domain.id },
      });
    }
  }
  if (!plan && !designation) {
    plan = await prisma.internshipPlan.findFirst();
  }

  if (!plan && domain) {
    if (!designation) {
      designation = await prisma.designation.findFirst();
    }
    if (!designation) {
      designation = await prisma.designation.create({
        data: {
          name: 'Software Engineer',
          slug: 'software-engineer',
          description: 'Software Engineer Role',
          status: 'PUBLISHED',
        },
      });
    }
    plan = await prisma.internshipPlan.create({
      data: {
        designationId: designation.id,
        domainId: domain.id,
        durationMonths: durMonths,
        basePrice: 169900,
        currency: 'INR',
        status: 'PUBLISHED',
      },
    });
  }

  // 6. Resolve Project
  let project = null;
  if (projectId) {
    project = await prisma.project.findFirst({
      where: {
        OR: [
          { id: String(projectId).trim() },
          { slug: String(projectId).trim().toLowerCase() },
        ],
      },
    });
  }
  if (!project && projectTitle) {
    project = await prisma.project.findFirst({
      where: {
        title: { equals: String(projectTitle).trim(), mode: 'insensitive' },
      },
    });
  }
  if (!project && domain) {
    project = await prisma.project.findFirst({
      where: { domainId: domain.id },
      orderBy: { isDefault: 'desc' },
    });
  }

  // 7. Resolve Amount (paise) from partner internship pricing if available, fallback to rawAmount / default
  const resolvedQuote =
    internshipId || companyName
      ? InternshipsService.getQuote({
        internshipId,
        companyName,
        domainName: domain?.name || domainName,
        projectId: project?.id || projectId,
        projectTitle: project?.title || projectTitle,
        projectSlug: project?.slug,
        durationMonths: durMonths,
      })
      : null;
  const amount =
    resolvedQuote && Number.isFinite(resolvedQuote.payablePaise)
      ? resolvedQuote.payablePaise
      : rawAmount
        ? Number(rawAmount)
        : 169900;

  const normalizedTrack = String(track || 'web').toLowerCase() === 'app' ? 'app' : 'web';

  return {
    user,
    domain,
    durMonths,
    plan,
    project,
    resolvedQuote,
    amount,
    normalizedTrack,
    referredTpo,
    designationName: cleanDesigName || resolvedDesignationName || designation?.name || null,
    companyName: companyName || null,
    internshipId: internshipId || null,
  };
};

async function ensureTermsAcceptedForEnrollment(db, userId, enrollmentId, latestTerms) {
  if (!latestTerms) return;
  const existing = await db.termsAcceptance.findFirst({
    where: {
      enrollmentId,
      termsVersion: latestTerms.version,
    },
  });
  if (!existing) {
    await db.termsAcceptance.create({
      data: {
        userId,
        enrollmentId,
        termsVersion: latestTerms.version,
      },
    });
  }
}

const initiateHdfcCheckout = asyncHandler(async (req, res) => {
  if (!req.user?.id) {
    throw ApiError.unauthorized('UNAUTHENTICATED', 'Authentication is required for checkout.');
  }

  const { enrollmentId, referralCode } = req.body;
  const latestTerms = await prisma.termsVersion.findFirst({
    orderBy: { version: 'desc' },
  });

  if (enrollmentId) {
    const existingEnrollment = await prisma.enrollment.findFirst({
      where: {
        id: enrollmentId,
        userId: req.user.id,
      },
      include: {
        plan: { include: { designation: true, domain: true } },
        project: true,
      },
    });

    if (existingEnrollment) {
      await ensureTermsAcceptedForEnrollment(prisma, req.user.id, existingEnrollment.id, latestTerms);

      let referredTpo = null;
      if (referralCode && existingEnrollment.status === ENROLLMENT_STATUS.PENDING_PAYMENT) {
        referredTpo = await resolveTpoReferralCode(referralCode);
      }

      const enrollmentUpdates = {};
      if (latestTerms && !existingEnrollment.termsAcceptedVersion) {
        enrollmentUpdates.termsAcceptedVersion = latestTerms.version;
      }
      if (referredTpo) {
        const prevSnapshot =
          existingEnrollment.priceSnapshot && typeof existingEnrollment.priceSnapshot === 'object'
            ? existingEnrollment.priceSnapshot
            : {};
        enrollmentUpdates.priceSnapshot = {
          ...prevSnapshot,
          referralCode: referredTpo.referralCode,
          tpoId: referredTpo.id,
        };
      }
      if (Object.keys(enrollmentUpdates).length > 0) {
        await prisma.enrollment.update({
          where: { id: existingEnrollment.id },
          data: enrollmentUpdates,
        });
      }

      if (referredTpo && !req.user.referredByTpoId && typeof prisma.user?.update === 'function') {
        await prisma.user.update({
          where: { id: req.user.id },
          data: {
            referredByTpoId: referredTpo.id,
            referralCodeUsed: referredTpo.referralCode,
          },
        });
      }

      const orderResult = await paymentService.createOrder({
        enrollmentId: existingEnrollment.id,
        user: req.user,
        preferredProvider: 'hdfc',
        ...(referredTpo ? { referralCode: referredTpo.referralCode } : {}),
      });

      return created(res, {
        ...orderResult,
        enrollmentId: existingEnrollment.id,
      });
    }
  }

  const {
    user,
    plan,
    project,
    resolvedQuote,
    amount,
    normalizedTrack,
    referredTpo,
    designationName: resolvedDesignation,
    companyName: resolvedCompanyName,
    internshipId: resolvedInternshipId,
  } = await prepareModalCheckoutData(req.body, req.user);

  const { frontendGithubUrl, backendGithubUrl } = extractGithubRepos(req.body);

  const enrollment = await prisma.$transaction(async (tx) => {
    const createdEnrollment = await tx.enrollment.create({
      data: {
        userId: user.id,
        planId: plan.id,
        projectId: project ? project.id : null,
        track: normalizedTrack,
        status: ENROLLMENT_STATUS.PENDING_PAYMENT,
        paymentStatus: PAYMENT_STATUS.CREATED,
        termsAcceptedVersion: latestTerms ? latestTerms.version : null,
        projectAssignedAt: project ? new Date() : null,
        priceSnapshot: {
          amount,
          basePrice: resolvedQuote?.basePrice ? resolvedQuote.basePrice * 100 : amount,
          discountPercent: resolvedQuote?.concessionPercent || 0,
          currency: 'INR',
          discount: resolvedQuote?.discountAmount ? resolvedQuote.discountAmount * 100 : 0,
          payableAmount: amount,
          designationName: resolvedDesignation || null,
          companyName: resolvedCompanyName || null,
          internshipId: resolvedInternshipId || null,
          ...(frontendGithubUrl ? { frontendGithubUrl } : {}),
          ...(backendGithubUrl ? { backendGithubUrl } : {}),
          ...(referredTpo ? { referralCode: referredTpo.referralCode, tpoId: referredTpo.id } : {}),
        },
      },
    });

    await ensureTermsAcceptedForEnrollment(tx, user.id, createdEnrollment.id, latestTerms);
    return createdEnrollment;
  });

  const orderResult = await paymentService.createOrder({
    enrollmentId: enrollment.id,
    user,
    preferredProvider: 'hdfc',
  });

  created(res, {
    ...orderResult,
    enrollmentId: enrollment.id,
  });
});

const completeDemoCheckout = asyncHandler(async (req, res) => {
  if (req.body?.termsAccepted === false) {
    throw ApiError.validationError([
      {
        field: 'termsAccepted',
        message: 'You must accept the terms and conditions before completing checkout.',
      },
    ]);
  }

  const {
    user,
    domain,
    durMonths,
    plan,
    project,
    amount,
    normalizedTrack,
    referredTpo,
    designationName: resolvedDesignation,
    companyName: resolvedCompanyName,
    internshipId: resolvedInternshipId,
  } = await prepareModalCheckoutData(req.body, req.user);

  const { frontendGithubUrl, backendGithubUrl } = extractGithubRepos(req.body);
  const latestTerms =
    typeof prisma.termsVersion?.findFirst === 'function'
      ? await prisma.termsVersion.findFirst({ orderBy: { version: 'desc' } })
      : null;

  // 7 & 8. Create Enrollment, TermsAcceptance, and Payment atomically
  const orderId = `DEMO-TXN-${Math.floor(10000000 + Math.random() * 90000000)}`;
  const { enrollment, payment } = await prisma.$transaction(async (tx) => {
    const createdEnrollment = await tx.enrollment.create({
      data: {
        userId: user.id,
        planId: plan.id,
        projectId: project ? project.id : null,
        track: normalizedTrack,
        status: ENROLLMENT_STATUS.ACTIVE,
        paymentStatus: PAYMENT_STATUS.SUCCESS,
        termsAcceptedVersion: latestTerms ? latestTerms.version : null,
        activatedAt: new Date(),
        projectAssignedAt: project ? new Date() : null,
        priceSnapshot: {
          amount,
          currency: 'INR',
          discount: 0,
          payableAmount: amount,
          designationName: resolvedDesignation || null,
          companyName: resolvedCompanyName || null,
          internshipId: resolvedInternshipId || null,
          ...(frontendGithubUrl ? { frontendGithubUrl } : {}),
          ...(backendGithubUrl ? { backendGithubUrl } : {}),
          ...(referredTpo ? { referralCode: referredTpo.referralCode, tpoId: referredTpo.id } : {}),
        },
      },
    });

    await ensureTermsAcceptedForEnrollment(tx, user.id, createdEnrollment.id, latestTerms);

    const createdPayment = await tx.payment.create({
      data: {
        enrollmentId: createdEnrollment.id,
        userId: user.id,
        orderId,
        provider: 'demo',
        amount,
        currency: 'INR',
        status: PAYMENT_STATUS.SUCCESS,
        gatewayReference: `pay_demo_${Math.random().toString(36).substring(2, 10)}`,
        events: {
          create: {
            eventId: `evt_demo_${Date.now()}`,
            type: 'payment.captured',
            note: 'Demo payment completed directly in student modal.',
          },
        },
      },
    });

    return { enrollment: createdEnrollment, payment: createdPayment };
  });

  // 9. Idempotently credit TPO earning ledger if referred (never exposed to student response)
  try {
    await recordTpoEarningForPayment(prisma, {
      enrollmentId: enrollment.id,
      paymentId: payment.id,
      studentId: user.id,
      paymentAmountPaise: payment.amount,
      currency: payment.currency || 'INR',
      explicitTpoId: referredTpo?.id || user.referredByTpoId || null,
      explicitReferralCode: referredTpo?.referralCode || user.referralCodeUsed || null,
    });
  } catch (err) {
    logger.warn(`[TPO] Failed to record earning for demo payment ${payment.id}: ${err.message}`);
  }

  // 10. Sync assigned project tasks & notify admins
  if (project) {
    try {
      await syncProjectTasksToEnrollment(enrollment.id, project, {
        actorId: user.id,
        track: enrollment.track,
      });
    } catch (err) {
      logger.warn(`[DemoCheckout] Failed to sync tasks for enrollment ${enrollment.id}: ${err.message}`);
    }
  }

  await notifyAdminsNewEnrollment({
    enrollmentId: enrollment.id,
    studentId: user.id,
    studentName: user.name,
    studentEmail: user.email,
    domainName: domain?.name,
    projectTitle: project?.title,
  });

  // Auto-create offer letter record with PENDING status
  try {
    await prisma.offerLetter.create({
      data: {
        enrollmentId: enrollment.id,
        userId: user.id,
        status: 'PENDING',
      },
    });
  } catch (offerErr) {
    logger.warn(`[DemoCheckout] Failed to create offer letter for enrollment ${enrollment.id}: ${offerErr.message}`);
  }

  created(res, {
    success: true,
    enrollmentId: enrollment.id,
    orderId: payment.orderId,
    amount: payment.amount,
    currency: payment.currency,
    status: payment.status,
    studentName: user.name,
    studentEmail: user.email,
    domainName: domain?.name,
    projectTitle: project?.title,
    durationMonths: durMonths,
    referralCodeUsed: referredTpo?.referralCode || user.referralCodeUsed || null,
    tpoName: referredTpo?.name || null,
  });
});

const handlePaymentWebhook = asyncHandler(async (_req, res) => {
  ok(res, { received: true });
});

const updateEnrollmentRepositories = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const enrollment = await prisma.enrollment.findUnique({ where: { id } });
  if (!enrollment) throw ApiError.notFound('Enrollment not found.');
  if (enrollment.userId !== req.user.id) {
    throw ApiError.forbidden('FORBIDDEN', 'You can only update repositories on your own enrollment.');
  }

  const { frontendGithubUrl, backendGithubUrl } = extractGithubRepos(req.body);
  const errors = [];
  if (frontendGithubUrl && !frontendGithubUrl.startsWith(GITHUB_URL_PREFIX)) {
    errors.push({
      field: 'frontendGithubUrl',
      message: `Frontend repository URL must start with ${GITHUB_URL_PREFIX}`,
    });
  }
  if (backendGithubUrl && !backendGithubUrl.startsWith(GITHUB_URL_PREFIX)) {
    errors.push({
      field: 'backendGithubUrl',
      message: `Backend repository URL must start with ${GITHUB_URL_PREFIX}`,
    });
  }
  if (errors.length > 0) throw ApiError.validationError(errors);

  const prevSnapshot =
    enrollment.priceSnapshot && typeof enrollment.priceSnapshot === 'object'
      ? enrollment.priceSnapshot
      : {};

  const updated = await prisma.enrollment.update({
    where: { id },
    data: {
      priceSnapshot: {
        ...prevSnapshot,
        frontendGithubUrl,
        backendGithubUrl,
      },
    },
  });

  ok(res, {
    enrollmentId: updated.id,
    frontendGithubUrl,
    backendGithubUrl,
  });
});

module.exports = {
  getLatestTerms,
  acceptTerms,
  createQuote,
  createEnrollment,
  listMyEnrollments,
  getEnrollmentById,
  createPaymentOrder,
  completeMockPayment,
  initiateHdfcCheckout,
  completeDemoCheckout,
  handlePaymentWebhook,
  activateEnrollmentEngine,
  submitChangeTrainerRequest,
  updateEnrollmentRepositories,
};
