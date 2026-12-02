'use strict';

const { prisma } = require('../../database');
const {
  ApiError,
  asyncHandler,
  ok,
  created,
  noContent,
  generateRandomToken,
} = require('../../utils');
const {
  ROLES,
  TEAM_STATUS,
  MEMBER_STATUS,
  PUBLISH_STATUS,
  PAYMENT_STATUS,
  ENROLLMENT_STATUS,
  TASK_STATUS,
} = require('../../common/constants');
const { sendTeamInviteEmail } = require('../../libs/email');
const { addAudit } = require('../audit-log/audit-log.service');
const { createNotification } = require('../notifications/services/notifications.service');
const {
  MIN_TEAM_SIZE,
  MAX_TEAM_SIZE,
  MAX_INVITES_PER_REQUEST,
  normalizeCollegeName,
  getGroupDiscountPercent,
} = require('../settings/platform-settings.service');
const { enrollmentService } = require('../enrollment/services/enrollment.service');
const {
  reconcileTaskUnlocks,
  getTeamConcurrencyInfo,
  WORKABLE_TASK_STATUSES,
} = require('../tasks/services/task-unlock.service');
const logger = require('../../libs/logger');

const TEAM_NAME_MIN = 3;
const TEAM_NAME_MAX = 60;
const COLLEGE_MIN = 3;
const COLLEGE_MAX = 160;
const INVITE_EXPIRY_DAYS = 7;
const GITHUB_REPO_URL_RE =
  /^https:\/\/github\.com\/[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]+\/?$/;
const SEAT_HOLDING_STATUSES = [MEMBER_STATUS.JOINED, MEMBER_STATUS.INVITED];

function teamMemberDto(member) {
  if (!member) return null;
  return {
    _id: member.id,
    teamId: member.teamId,
    userId: member.userId || null,
    name: member.user?.name || member.name || null,
    email: member.email,
    college: member.collegeSnapshot || member.user?.college || null,
    status: member.status,
    isLeader: Boolean(member.isLeader),
    invitedAt: member.invitedAt || null,
    joinedAt: member.joinedAt || null,
    inviteExpiresAt: member.inviteExpiresAt || null,
  };
}

function teamDto(team, meta = {}) {
  if (!team) return null;
  const allMembers = team.members || [];
  const joinedCount = allMembers.filter((m) => m.status === MEMBER_STATUS.JOINED).length;
  const seatsUsed = allMembers.filter((m) => SEAT_HOLDING_STATUSES.includes(m.status)).length;
  const targetSize = Math.max(MIN_TEAM_SIZE, Number(team.targetSize) || MIN_TEAM_SIZE);
  const isPaid = Boolean(team.paidAt || team.status === TEAM_STATUS.ACTIVE);

  return {
    _id: team.id,
    name: team.name,
    leaderId: team.leaderId,
    leader: team.leader
      ? {
          _id: team.leader.id,
          name: team.leader.name,
          email: team.leader.email,
          college: team.leader.college || null,
        }
      : null,
    planId: team.planId,
    plan: team.plan
      ? {
          _id: team.plan.id,
          durationMonths: team.plan.durationMonths,
          basePrice: team.plan.basePrice,
          discountPercent: Number(team.plan.discountPercent) || 0,
          currency: team.plan.currency || 'INR',
          designation: team.plan.designation
            ? {
                _id: team.plan.designation.id,
                name: team.plan.designation.name,
                slug: team.plan.designation.slug,
              }
            : null,
          domain: team.plan.domain
            ? {
                _id: team.plan.domain.id,
                name: team.plan.domain.name,
                slug: team.plan.domain.slug,
              }
            : null,
        }
      : null,
    targetSize,
    parallelTaskLimit: team.parallelTaskLimit ?? null,
    college: team.college || '',
    repoUrl: team.repoUrl || null,
    status: team.status,
    paidAt: team.paidAt || null,
    isPaid,
    membersCount: joinedCount,
    seatsUsed,
    minMembers: MIN_TEAM_SIZE,
    maxMembers: MAX_TEAM_SIZE,
    ...(meta.groupDiscountPercent !== undefined && {
      groupDiscountPercent: meta.groupDiscountPercent,
    }),
    ...(meta.hasPendingPayment !== undefined && {
      hasPendingPayment: Boolean(meta.hasPendingPayment),
    }),
    ...(meta.isCompleted !== undefined && {
      isCompleted: Boolean(meta.isCompleted),
    }),
    members: allMembers.map(teamMemberDto),
    createdAt: team.createdAt || null,
  };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

async function hasActivePendingTeamPayment(teamId) {
  const now = new Date();
  const pending = await prisma.payment.findFirst({
    where: {
      enrollment: { teamId },
      status: { in: [PAYMENT_STATUS.CREATED, PAYMENT_STATUS.PENDING] },
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    },
    select: { id: true },
  });
  return Boolean(pending);
}

async function isTeamCompleted(teamId) {
  const enrollments = await prisma.enrollment.findMany({
    where: { teamId, status: { not: ENROLLMENT_STATUS.CANCELLED } },
    select: { status: true },
  });
  return enrollments.length > 0 && enrollments.every((e) => e.status === ENROLLMENT_STATUS.COMPLETED);
}

async function checkTeamAccess(teamId, user, { leaderOnly = false, joinedOnly = false } = {}) {
  const team = await prisma.team.findUnique({
    where: { id: teamId },
    include: {
      leader: true,
      plan: { include: { designation: true, domain: true } },
      members: {
        include: { user: true },
        orderBy: [{ isLeader: 'desc' }, { invitedAt: 'asc' }],
      },
    },
  });

  if (!team) throw ApiError.notFound('Team not found.');

  if (leaderOnly) {
    if (team.leaderId !== user.id && !user.roles.includes(ROLES.ADMIN)) {
      throw ApiError.forbidden('FORBIDDEN', 'Only the team leader can do this.');
    }
    return team;
  }

  const isLeader = team.leaderId === user.id;
  const member = team.members.find(
    (m) =>
      (m.userId === user.id || m.email.toLowerCase() === user.email.toLowerCase()) &&
      [MEMBER_STATUS.JOINED, ...(joinedOnly ? [] : [MEMBER_STATUS.INVITED])].includes(m.status),
  );

  const allowed = isLeader || Boolean(member) || user.roles.includes(ROLES.ADMIN);
  if (!allowed) {
    throw ApiError.forbidden('FORBIDDEN', "You're not a member of this team.");
  }

  return team;
}

async function computeTeamReadiness(team) {
  // Exclude both DECLINED and REMOVED (cancelled/removed) rows
  const activeMembers = (team.members || []).filter((m) =>
    SEAT_HOLDING_STATUSES.includes(m.status),
  );
  const plan =
    team.plan || (await prisma.internshipPlan.findUnique({ where: { id: team.planId } }));

  const memberAssessments =
    plan && activeMembers.some((m) => m.userId)
      ? await prisma.assessmentAttempt.findMany({
          where: {
            userId: { in: activeMembers.map((m) => m.userId).filter(Boolean) },
            designationId: plan.designationId,
          },
        })
      : [];
  const assessedUserIds = new Set(memberAssessments.map((a) => a.userId));

  const successPayment = await prisma.payment.findFirst({
    where: {
      enrollment: { teamId: team.id },
      status: PAYMENT_STATUS.SUCCESS,
      flagged: false,
    },
    select: { id: true, userId: true, paidAt: true, updatedAt: true },
  });

  const isPaid = Boolean(team.paidAt || team.status === TEAM_STATUS.ACTIVE || successPayment);
  const hasPendingPayment = isPaid ? false : await hasActivePendingTeamPayment(team.id);
  const groupDiscountPercent = await getGroupDiscountPercent(prisma);
  const targetSize = Math.max(MIN_TEAM_SIZE, Number(team.targetSize) || MIN_TEAM_SIZE);
  const teamCollegeNorm = team.collegeNormalized || normalizeCollegeName(team.college);

  const memberStatusList = activeMembers.map((m) => {
    const isJoined = m.status === MEMBER_STATUS.JOINED;
    const isAssessed = m.userId ? assessedUserIds.has(m.userId) : false;
    const memberCollege = m.collegeSnapshot || m.user?.college || null;
    const collegeVerified =
      isJoined &&
      (!teamCollegeNorm || normalizeCollegeName(memberCollege) === teamCollegeNorm);

    return {
      memberId: m.id,
      userId: m.userId || null,
      name: m.user?.name || m.name || null,
      email: m.email,
      college: memberCollege,
      isLeader: Boolean(m.isLeader),
      status: m.status,
      joined: isJoined,
      assessed: isAssessed,
      collegeVerified,
      coveredByLeader: !m.isLeader,
      // Single-payer model: once leader pays, all joined seats are paid/covered
      paid: isPaid && isJoined,
    };
  });

  const joinedCount = memberStatusList.filter((m) => m.joined).length;
  const seatsUsed = memberStatusList.length;

  return {
    teamId: team.id,
    status: team.status,
    targetSize,
    college: team.college || '',
    seatsUsed,
    joinedCount,
    isPaid,
    paidAt: team.paidAt || successPayment?.paidAt || null,
    hasPendingPayment,
    canLeaderPay: !isPaid && team.status !== TEAM_STATUS.DISBANDED,
    groupDiscountPercent,
    ready: isPaid,
    members: memberStatusList,
  };
}

// ─── Handlers ────────────────────────────────────────────────────────────────

const getMyTeams = asyncHandler(async (req, res) => {
  const memberships = await prisma.teamMember.findMany({
    where: {
      userId: req.user.id,
      status: MEMBER_STATUS.JOINED,
    },
    select: { teamId: true },
  });
  const joinedTeamIds = memberships.map((m) => m.teamId);

  const [teams, groupDiscountPercent] = await Promise.all([
    prisma.team.findMany({
      where: {
        OR: [{ leaderId: req.user.id }, { id: { in: joinedTeamIds } }],
      },
      include: {
        leader: true,
        plan: { include: { designation: true, domain: true } },
        members: {
          include: { user: true },
          orderBy: [{ isLeader: 'desc' }, { invitedAt: 'asc' }],
        },
      },
      orderBy: { createdAt: 'desc' },
    }),
    getGroupDiscountPercent(prisma),
  ]);

  const items = teams.map((t) => teamDto(t, { groupDiscountPercent }));
  ok(res, { items, page: 1, limit: items.length, total: items.length });
});

const getInviteDetails = asyncHandler(async (req, res) => {
  const { token } = req.params;

  const member = await prisma.teamMember.findUnique({
    where: { inviteToken: token },
    include: {
      team: {
        include: {
          leader: { select: { id: true, name: true, email: true, college: true } },
          plan: { include: { designation: true, domain: true } },
          members: {
            select: {
              id: true,
              teamId: true,
              userId: true,
              email: true,
              name: true,
              collegeSnapshot: true,
              status: true,
              isLeader: true,
              invitedAt: true,
              joinedAt: true,
              inviteExpiresAt: true,
            },
          },
        },
      },
    },
  });

  if (!member) throw ApiError.notFound('Invite not found.');

  const [groupDiscountPercent, completed] = await Promise.all([
    getGroupDiscountPercent(prisma).catch(() => 10),
    isTeamCompleted(member.teamId).catch(() => false),
  ]);

  ok(res, {
    inviteToken: member.inviteToken,
    email: member.email,
    status: member.status,
    invitedAt: member.invitedAt,
    expiresAt: member.inviteExpiresAt,
    team: teamDto(member.team, { groupDiscountPercent, isCompleted: completed }),
  });
});

const acceptInvite = asyncHandler(async (req, res) => {
  const { token } = req.params;
  const submittedCollege = typeof req.body?.college === 'string' ? req.body.college.trim() : '';
  const submittedTermsVersion =
    req.body?.termsVersion !== undefined && req.body?.termsVersion !== null
      ? Number(req.body.termsVersion)
      : null;

  const member = await prisma.teamMember.findUnique({
    where: { inviteToken: token },
    include: {
      team: {
        include: {
          members: true,
          plan: { include: { designation: true, domain: true } },
        },
      },
    },
  });

  if (!member) throw ApiError.notFound('Invite not found.');
  if (member.status !== MEMBER_STATUS.INVITED) {
    throw ApiError.conflict('INVALID_TRANSITION', 'This invite has already been responded to.');
  }

  if (member.inviteExpiresAt && new Date() > member.inviteExpiresAt) {
    throw ApiError.gone(
      'INVITE_EXPIRED',
      'This invite link has expired. Ask the leader to resend it.',
    );
  }

  // Email match guard (personal emails allowed, must match the invited address)
  if (member.email.toLowerCase() !== String(req.user.email || '').toLowerCase()) {
    throw ApiError.forbidden(
      'EMAIL_MISMATCH',
      `This invite was sent to ${member.email}. Sign in with that account to accept it.`,
    );
  }

  const team = member.team;
  if (!team || team.status === TEAM_STATUS.DISBANDED) {
    throw ApiError.conflict('INVALID_TRANSITION', 'This team was disbanded and can no longer be joined.');
  }

  // Prevent joining an already-completed team internship
  if (await isTeamCompleted(team.id)) {
    throw ApiError.conflict(
      'TEAM_COMPLETED',
      'This team has already completed its internship and can no longer accept new members.',
    );
  }

  const targetSize = Math.max(MIN_TEAM_SIZE, Number(team.targetSize) || MIN_TEAM_SIZE);
  const currentJoined = team.members.filter((m) => m.status === MEMBER_STATUS.JOINED).length;
  if (currentJoined >= targetSize) {
    throw ApiError.conflict('TEAM_FULL', `All ${targetSize} seats on this team are already filled.`);
  }

  // Same-College Verification
  const freshUser = await prisma.user.findUnique({
    where: { id: req.user.id },
    select: { id: true, name: true, email: true, college: true },
  });
  const teamCollegeNorm = team.collegeNormalized || normalizeCollegeName(team.college);
  const userCollegeRaw = (freshUser?.college || '').trim();
  const userCollegeNorm = normalizeCollegeName(userCollegeRaw);

  let resolvedMemberCollege = userCollegeRaw || submittedCollege;

  if (teamCollegeNorm) {
    if (userCollegeNorm) {
      if (userCollegeNorm !== teamCollegeNorm) {
        throw ApiError.forbidden(
          'COLLEGE_MISMATCH',
          `This team is restricted to students from "${team.college}". Your profile lists "${userCollegeRaw}".`,
        );
      }
      resolvedMemberCollege = userCollegeRaw;
    } else {
      if (!submittedCollege || submittedCollege.length < COLLEGE_MIN) {
        throw ApiError.validationError([
          {
            field: 'college',
            message: `Enter your college name (this team is for ${team.college} students).`,
          },
        ]);
      }
      if (normalizeCollegeName(submittedCollege) !== teamCollegeNorm) {
        throw ApiError.forbidden(
          'COLLEGE_MISMATCH',
          `This team is restricted to students from "${team.college}". All group members must belong to the same college.`,
        );
      }
      resolvedMemberCollege = submittedCollege;
    }
  }

  // Optional terms version check
  let acceptedTermsVersion = null;
  if (submittedTermsVersion !== null) {
    const latestTerms = await prisma.termsVersion.findFirst({ orderBy: { version: 'desc' } });
    if (latestTerms && submittedTermsVersion !== latestTerms.version) {
      throw ApiError.conflict(
        'TERMS_OUTDATED',
        `Terms were updated to version ${latestTerms.version}. Please review and accept again.`,
      );
    }
    acceptedTermsVersion = latestTerms ? latestTerms.version : submittedTermsVersion;
  }

  const now = new Date();
  const isTeamPaid = Boolean(team.paidAt || team.status === TEAM_STATUS.ACTIVE);

  await prisma.$transaction(async (tx) => {
    // Save college to user's profile if it was previously blank
    if (!userCollegeNorm && resolvedMemberCollege) {
      await tx.user.update({
        where: { id: req.user.id },
        data: { college: resolvedMemberCollege },
      });
    }

    const updatedMember = await tx.teamMember.update({
      where: { id: member.id },
      data: {
        userId: req.user.id,
        name: req.user.name,
        collegeSnapshot: resolvedMemberCollege || null,
        termsAcceptedVersion: acceptedTermsVersion,
        status: MEMBER_STATUS.JOINED,
        joinedAt: now,
      },
    });

    // Pay-First flow: if team leader already paid, activate this teammate's Enrollment immediately
    if (isTeamPaid) {
      const leaderEnrollment = await tx.enrollment.findFirst({
        where: {
          teamId: team.id,
          userId: team.leaderId,
          status: { in: [ENROLLMENT_STATUS.ACTIVE, ENROLLMENT_STATUS.IN_PROGRESS] },
        },
        orderBy: { createdAt: 'desc' },
      });

      await enrollmentService.ensureMemberEnrollmentForActiveTeam(tx, {
        team,
        member: updatedMember,
        leaderEnrollment,
        now,
      });
    }
  });

  // Dynamically open the next parallel task slot for the newly joined teammate!
  if (isTeamPaid) {
    try {
      await reconcileTaskUnlocks({ teamId: team.id });
    } catch (err) {
      logger.warn(`[Teams] Task unlock reconciliation on acceptInvite failed for ${team.id}: ${err.message}`);
    }
  }

  // Notify team leader
  try {
    await createNotification({
      userId: team.leaderId,
      type: 'TEAM_MEMBER_JOINED',
      title: `${req.user.name || req.user.email} joined ${team.name}`,
      message: isTeamPaid
        ? `${req.user.name || 'Your teammate'} accepted the invite. Their internship is now active and a new parallel task slot has been unlocked.`
        : `${req.user.name || 'Your teammate'} accepted your team invite.`,
      link: `/team/${team.id}`,
      metadata: { teamId: team.id, memberUserId: req.user.id },
    });
  } catch (err) {
    logger.warn(`[Teams] Failed to notify team leader on join: ${err.message}`);
  }

  const [updatedTeam, groupDiscountPercent] = await Promise.all([
    checkTeamAccess(member.teamId, req.user),
    getGroupDiscountPercent(prisma),
  ]);
  ok(res, teamDto(updatedTeam, { groupDiscountPercent }));
});

const declineInvite = asyncHandler(async (req, res) => {
  const { token } = req.params;

  const member = await prisma.teamMember.findUnique({
    where: { inviteToken: token },
  });

  if (!member) throw ApiError.notFound('Invite not found.');
  if (member.status !== MEMBER_STATUS.INVITED) {
    throw ApiError.conflict('INVALID_TRANSITION', 'This invite has already been responded to.');
  }

  await prisma.teamMember.update({
    where: { id: member.id },
    data: { status: MEMBER_STATUS.DECLINED },
  });

  ok(res, { message: 'You declined the invite.' });
});

const createTeam = asyncHandler(async (req, res) => {
  const name = String(req.body.name || '').trim();
  const planId = String(req.body.planId || '').trim();
  const rawSize =
    req.body.targetSize !== undefined && req.body.targetSize !== null && req.body.targetSize !== ''
      ? Number(req.body.targetSize)
      : MIN_TEAM_SIZE;

  const freshLeader = await prisma.user.findUnique({
    where: { id: req.user.id },
    select: { id: true, name: true, email: true, college: true },
  });
  const submittedCollege = typeof req.body.college === 'string' ? req.body.college.trim() : '';
  const leaderProfileCollege = (freshLeader?.college || '').trim();
  const college = submittedCollege || leaderProfileCollege;
  const collegeNormalized = normalizeCollegeName(college);

  const details = [];
  if (name.length < TEAM_NAME_MIN || name.length > TEAM_NAME_MAX) {
    details.push({
      field: 'name',
      message: `Team name must be ${TEAM_NAME_MIN} to ${TEAM_NAME_MAX} characters.`,
    });
  }

  if (!Number.isInteger(rawSize) || rawSize < MIN_TEAM_SIZE || rawSize > MAX_TEAM_SIZE) {
    details.push({
      field: 'targetSize',
      message: `Choose a team size between ${MIN_TEAM_SIZE} and ${MAX_TEAM_SIZE} members (including you).`,
    });
  }

  if (!college || college.length < COLLEGE_MIN || college.length > COLLEGE_MAX || !collegeNormalized) {
    details.push({
      field: 'college',
      message: `Enter your college / university name (${COLLEGE_MIN}–${COLLEGE_MAX} characters). All team members must be from the same college.`,
    });
  } else if (
    leaderProfileCollege &&
    normalizeCollegeName(leaderProfileCollege) !== collegeNormalized
  ) {
    details.push({
      field: 'college',
      message: `College must match your profile college ("${leaderProfileCollege}").`,
    });
  }

  const plan = planId
    ? await prisma.internshipPlan.findUnique({
        where: { id: planId },
        include: { designation: true, domain: true },
      })
    : null;

  if (!plan || plan.status !== PUBLISH_STATUS.PUBLISHED) {
    details.push({ field: 'planId', message: 'Choose a published internship plan.' });
  }

  if (details.length > 0) throw ApiError.validationError(details);

  const [team, groupDiscountPercent] = await Promise.all([
    prisma.$transaction(async (tx) => {
      if (!leaderProfileCollege && college) {
        await tx.user.update({
          where: { id: req.user.id },
          data: { college },
        });
      }

      const t = await tx.team.create({
        data: {
          name,
          leaderId: req.user.id,
          planId: plan.id,
          targetSize: rawSize,
          college,
          collegeNormalized,
          status: TEAM_STATUS.FORMING,
        },
      });

      await tx.teamMember.create({
        data: {
          teamId: t.id,
          userId: req.user.id,
          email: req.user.email,
          name: req.user.name,
          collegeSnapshot: college,
          status: MEMBER_STATUS.JOINED,
          isLeader: true,
          joinedAt: new Date(),
        },
      });

      return tx.team.findUnique({
        where: { id: t.id },
        include: {
          leader: true,
          plan: { include: { designation: true, domain: true } },
          members: { include: { user: true } },
        },
      });
    }),
    getGroupDiscountPercent(prisma),
  ]);

  created(res, teamDto(team, { groupDiscountPercent, hasPendingPayment: false, isCompleted: false }));
});

const getTeamById = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const team = await checkTeamAccess(id, req.user);
  const [groupDiscountPercent, hasPendingPayment, completed] = await Promise.all([
    getGroupDiscountPercent(prisma),
    team.paidAt || team.status === TEAM_STATUS.ACTIVE
      ? Promise.resolve(false)
      : hasActivePendingTeamPayment(team.id),
    isTeamCompleted(team.id),
  ]);
  ok(res, teamDto(team, { groupDiscountPercent, hasPendingPayment, isCompleted: completed }));
});

const inviteMembers = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const team = await checkTeamAccess(id, req.user, { leaderOnly: true });

  if (team.status === TEAM_STATUS.DISBANDED) {
    throw ApiError.conflict('INVALID_TRANSITION', 'This team was disbanded.');
  }
  if (await isTeamCompleted(team.id)) {
    throw ApiError.conflict(
      'TEAM_COMPLETED',
      'This team has completed its internship and can no longer invite new members.',
    );
  }

  const emails = Array.isArray(req.body.emails)
    ? [...new Set(req.body.emails.map((e) => String(e || '').trim().toLowerCase()).filter(Boolean))]
    : [];

  const targetSize = Math.max(MIN_TEAM_SIZE, Number(team.targetSize) || MIN_TEAM_SIZE);
  const details = [];
  if (emails.length === 0) {
    details.push({ field: 'emails', message: 'Add at least one email address.' });
  } else if (emails.length > MAX_INVITES_PER_REQUEST) {
    details.push({
      field: 'emails',
      message: `You can invite up to ${MAX_INVITES_PER_REQUEST} people.`,
    });
  }

  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const invalid = emails.find((e) => !emailRegex.test(e));
  if (invalid) {
    details.push({ field: 'emails', message: `${invalid} is not a valid email address.` });
  }

  if (emails.some((e) => e === req.user.email.toLowerCase())) {
    details.push({
      field: 'emails',
      message: "You're the team leader, so you don't need an invite.",
    });
  }

  // Count only seat-holding statuses (JOINED + INVITED) — excludes DECLINED & REMOVED
  const currentCount = team.members.filter((m) => SEAT_HOLDING_STATUSES.includes(m.status)).length;
  const newEmails = emails.filter((email) => {
    const existing = team.members.find((m) => m.email.toLowerCase() === email);
    return !(existing && SEAT_HOLDING_STATUSES.includes(existing.status));
  });

  if (currentCount + newEmails.length > targetSize) {
    details.push({
      field: 'emails',
      message: `This team has ${targetSize} seats (${currentCount} currently used).`,
    });
  }

  if (details.length > 0) throw ApiError.validationError(details);

  const expiresAt = new Date(Date.now() + INVITE_EXPIRY_DAYS * 24 * 60 * 60 * 1000);
  const isPaid = Boolean(team.paidAt || team.status === TEAM_STATUS.ACTIVE);
  const createdMembers = [];

  for (const email of newEmails) {
    const token = generateRandomToken();
    const member = await prisma.teamMember.create({
      data: {
        teamId: team.id,
        email,
        status: MEMBER_STATUS.INVITED,
        isLeader: false,
        inviteToken: token,
        inviteExpiresAt: expiresAt,
      },
    });

    createdMembers.push(member);

    try {
      await sendTeamInviteEmail(email, req.user.name, team.name, token, {
        college: team.college,
        isPaid,
      });
    } catch (err) {
      logger.warn('Failed to send team invite email:', err.message);
    }
  }

  created(res, { items: createdMembers.map(teamMemberDto) });
});

const resendInvite = asyncHandler(async (req, res) => {
  const { id, inviteId } = req.params;
  const team = await checkTeamAccess(id, req.user, { leaderOnly: true });

  if (team.status === TEAM_STATUS.DISBANDED || (await isTeamCompleted(team.id))) {
    throw ApiError.conflict('INVALID_TRANSITION', 'This team can no longer resend invites.');
  }

  const member = team.members.find((m) => m.id === inviteId);
  if (!member || member.isLeader) throw ApiError.notFound('Invite not found.');
  if (member.status !== MEMBER_STATUS.INVITED) {
    throw ApiError.conflict('INVALID_TRANSITION', 'Only pending invites can be sent again.');
  }

  const token = generateRandomToken();
  const expiresAt = new Date(Date.now() + INVITE_EXPIRY_DAYS * 24 * 60 * 60 * 1000);
  const isPaid = Boolean(team.paidAt || team.status === TEAM_STATUS.ACTIVE);

  const updated = await prisma.teamMember.update({
    where: { id: member.id },
    data: {
      inviteToken: token,
      invitedAt: new Date(),
      inviteExpiresAt: expiresAt,
    },
  });

  try {
    await sendTeamInviteEmail(member.email, req.user.name, team.name, token, {
      college: team.college,
      isPaid,
    });
  } catch (err) {
    logger.warn('Failed to resend team invite email:', err.message);
  }

  ok(res, teamMemberDto(updated));
});

const cancelInvite = asyncHandler(async (req, res) => {
  const { id, inviteId } = req.params;
  const team = await checkTeamAccess(id, req.user, { leaderOnly: true });

  if (team.status === TEAM_STATUS.DISBANDED || (await isTeamCompleted(team.id))) {
    throw ApiError.conflict('INVALID_TRANSITION', 'This team can no longer cancel invites.');
  }

  const member = team.members.find((m) => m.id === inviteId);
  if (!member || member.isLeader) throw ApiError.notFound('Invite not found.');
  if (member.status !== MEMBER_STATUS.INVITED) {
    throw ApiError.conflict('INVALID_TRANSITION', 'Only pending invites can be cancelled.');
  }

  await prisma.teamMember.update({
    where: { id: member.id },
    data: { status: MEMBER_STATUS.REMOVED },
  });

  noContent(res);
});

/**
 * PATCH /teams/:id/size — Leader adjusts targetSize (2..5) BEFORE payment.
 */
const updateTeamSize = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const team = await checkTeamAccess(id, req.user, { leaderOnly: true });

  if (team.status === TEAM_STATUS.DISBANDED) {
    throw ApiError.conflict('INVALID_TRANSITION', 'This team was disbanded.');
  }
  if (team.paidAt || team.status === TEAM_STATUS.ACTIVE) {
    throw ApiError.conflict(
      'TEAM_ALREADY_PAID',
      'Team size is locked after payment has been completed.',
    );
  }
  if (await hasActivePendingTeamPayment(team.id)) {
    throw ApiError.conflict(
      'PAYMENT_IN_PROGRESS',
      'Team size cannot be changed while a payment session is in progress.',
    );
  }

  const nextSize = Number(req.body?.targetSize);
  if (!Number.isInteger(nextSize) || nextSize < MIN_TEAM_SIZE || nextSize > MAX_TEAM_SIZE) {
    throw ApiError.validationError([
      {
        field: 'targetSize',
        message: `Team size must be between ${MIN_TEAM_SIZE} and ${MAX_TEAM_SIZE} members (including you).`,
      },
    ]);
  }

  const seatsUsed = team.members.filter((m) => SEAT_HOLDING_STATUSES.includes(m.status)).length;
  if (nextSize < seatsUsed) {
    throw ApiError.validationError([
      {
        field: 'targetSize',
        message: `You currently have ${seatsUsed} seats in use. Cancel pending invites or remove members before lowering the size to ${nextSize}.`,
      },
    ]);
  }

  const updated = await prisma.team.update({
    where: { id: team.id },
    data: { targetSize: nextSize },
    include: {
      leader: true,
      plan: { include: { designation: true, domain: true } },
      members: {
        include: { user: true },
        orderBy: [{ isLeader: 'desc' }, { invitedAt: 'asc' }],
      },
    },
  });

  // Cancel any stale PENDING_PAYMENT enrollment so next checkout recalculates price for the new size
  await prisma.enrollment.updateMany({
    where: {
      teamId: team.id,
      status: ENROLLMENT_STATUS.PENDING_PAYMENT,
    },
    data: { status: ENROLLMENT_STATUS.CANCELLED },
  });

  const groupDiscountPercent = await getGroupDiscountPercent(prisma);
  ok(res, teamDto(updated, { groupDiscountPercent, hasPendingPayment: false }));
});

/**
 * PATCH /teams/:id/task-limit — Leader sets optional parallel open task cap (1..joinedCount or null=auto).
 */
const updateTeamTaskLimit = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const team = await checkTeamAccess(id, req.user, { leaderOnly: true });

  if (team.status !== TEAM_STATUS.ACTIVE) {
    throw ApiError.conflict(
      'INVALID_TRANSITION',
      'Parallel task limit can only be adjusted once the team is active.',
    );
  }

  const joinedCount = Math.max(
    1,
    team.members.filter((m) => m.status === MEMBER_STATUS.JOINED).length,
  );
  const raw = req.body?.parallelTaskLimit;
  let nextLimit = null;

  if (raw !== null && raw !== undefined && raw !== '' && raw !== 'auto') {
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > joinedCount) {
      throw ApiError.validationError([
        {
          field: 'parallelTaskLimit',
          message: `Choose a parallel task limit between 1 and ${joinedCount} (your joined member count).`,
        },
      ]);
    }
    nextLimit = parsed;
  }

  const updated = await prisma.team.update({
    where: { id: team.id },
    data: { parallelTaskLimit: nextLimit },
    include: {
      leader: true,
      plan: { include: { designation: true, domain: true } },
      members: {
        include: { user: true },
        orderBy: [{ isLeader: 'desc' }, { invitedAt: 'asc' }],
      },
    },
  });

  const unlockResult = await reconcileTaskUnlocks({ teamId: team.id });
  const groupDiscountPercent = await getGroupDiscountPercent(prisma);

  ok(res, {
    ...teamDto(updated, { groupDiscountPercent }),
    effectiveParallelLimit: unlockResult.limit,
    unlockedTaskIds: unlockResult.unlockedIds,
  });
});

/**
 * PATCH /teams/:id/leader — Leader transfers leadership to another JOINED member.
 */
const transferLeadership = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const team = await checkTeamAccess(id, req.user, { leaderOnly: true });

  if (team.status === TEAM_STATUS.DISBANDED) {
    throw ApiError.conflict('INVALID_TRANSITION', 'This team was disbanded.');
  }
  if (!team.paidAt && team.status !== TEAM_STATUS.ACTIVE && (await hasActivePendingTeamPayment(team.id))) {
    throw ApiError.conflict(
      'PAYMENT_IN_PROGRESS',
      'Leadership cannot be transferred while a payment session is in progress.',
    );
  }

  const newLeaderUserId = String(req.body?.userId || '').trim();
  if (!newLeaderUserId) {
    throw ApiError.validationError([{ field: 'userId', message: 'Choose a teammate to make leader.' }]);
  }
  if (newLeaderUserId === team.leaderId) {
    throw ApiError.validationError([{ field: 'userId', message: 'This member is already the team leader.' }]);
  }

  const targetMember = team.members.find(
    (m) => m.userId === newLeaderUserId && m.status === MEMBER_STATUS.JOINED,
  );
  if (!targetMember) {
    throw ApiError.notFound('Selected teammate has not joined this team.');
  }

  const previousLeaderId = team.leaderId;

  const updated = await prisma.$transaction(async (tx) => {
    await tx.teamMember.updateMany({
      where: { teamId: team.id, isLeader: true },
      data: { isLeader: false },
    });
    await tx.teamMember.update({
      where: { id: targetMember.id },
      data: { isLeader: true },
    });
    return tx.team.update({
      where: { id: team.id },
      data: { leaderId: newLeaderUserId },
      include: {
        leader: true,
        plan: { include: { designation: true, domain: true } },
        members: {
          include: { user: true },
          orderBy: [{ isLeader: 'desc' }, { invitedAt: 'asc' }],
        },
      },
    });
  });

  await addAudit({
    actorId: req.user.id,
    action: 'TEAM_LEADER_TRANSFERRED',
    entityType: 'Team',
    entityId: team.id,
    before: { leaderId: previousLeaderId },
    after: { leaderId: newLeaderUserId },
    ip: req.ip,
  });

  try {
    await createNotification({
      userId: newLeaderUserId,
      type: 'TEAM_LEADER_TRANSFERRED',
      title: `You're now the leader of ${team.name}`,
      message: `${req.user.name || 'Your previous leader'} transferred team leadership to you.`,
      link: `/team/${team.id}`,
      metadata: { teamId: team.id },
    });
  } catch (err) {
    logger.warn(`[Teams] Failed to notify new leader: ${err.message}`);
  }

  const groupDiscountPercent = await getGroupDiscountPercent(prisma);
  ok(res, teamDto(updated, { groupDiscountPercent }));
});

/**
 * DELETE /teams/:id/members/:memberId — Leader removes a JOINED non-leader member BEFORE payment.
 */
const removeTeamMember = asyncHandler(async (req, res) => {
  const { id, memberId } = req.params;
  const team = await checkTeamAccess(id, req.user, { leaderOnly: true });

  if (team.status === TEAM_STATUS.DISBANDED) {
    throw ApiError.conflict('INVALID_TRANSITION', 'This team was disbanded.');
  }
  if (team.paidAt || team.status === TEAM_STATUS.ACTIVE) {
    throw ApiError.conflict(
      'TEAM_ALREADY_PAID',
      'Joined members cannot be removed after payment. Contact an administrator if a seat adjustment is needed.',
    );
  }

  const member = team.members.find((m) => m.id === memberId);
  if (!member || member.isLeader) {
    throw ApiError.notFound('Team member not found.');
  }
  if (member.status !== MEMBER_STATUS.JOINED) {
    throw ApiError.conflict('INVALID_TRANSITION', 'Only joined members can be removed here.');
  }

  await prisma.teamMember.update({
    where: { id: member.id },
    data: { status: MEMBER_STATUS.REMOVED },
  });

  noContent(res);
});

const getTeamReadiness = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const team = await checkTeamAccess(id, req.user);
  const readiness = await computeTeamReadiness(team);
  ok(res, readiness);
});

const updateTeamRepo = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const team = await checkTeamAccess(id, req.user, { leaderOnly: true });

  if (team.status === TEAM_STATUS.DISBANDED) {
    throw ApiError.conflict('INVALID_TRANSITION', 'This team was disbanded.');
  }

  const repoUrl = String(req.body.repoUrl || '').trim().replace(/\/+$/, '');
  if (!GITHUB_REPO_URL_RE.test(repoUrl)) {
    throw ApiError.validationError([
      {
        field: 'repoUrl',
        message: 'Use a repository URL like https://github.com/owner/repository.',
      },
    ]);
  }

  const updated = await prisma.team.update({
    where: { id: team.id },
    data: { repoUrl },
    include: {
      leader: true,
      plan: { include: { designation: true, domain: true } },
      members: { include: { user: true } },
    },
  });

  const groupDiscountPercent = await getGroupDiscountPercent(prisma);
  ok(res, teamDto(updated, { groupDiscountPercent }));
});

const getTeamProgress = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const team = await checkTeamAccess(id, req.user, { joinedOnly: true });

  const [progress, concurrency] = await Promise.all([
    prisma.taskProgress.findMany({
      where: { teamId: team.id },
      include: {
        task: true,
        assignedTo: { select: { id: true, name: true, email: true } },
      },
      orderBy: { task: { sequence: 'asc' } },
    }),
    getTeamConcurrencyInfo(team.id),
  ]);

  const progressIds = progress.map((p) => p.id);
  const submissions = await prisma.taskSubmission.findMany({
    where: { taskProgressId: { in: progressIds } },
    include: { submittedBy: true },
  });

  const memberIds = [
    team.leaderId,
    ...team.members
      .filter((m) => m.status === MEMBER_STATUS.JOINED && m.userId)
      .map((m) => m.userId),
  ];

  const uniqueMemberIds = [...new Set(memberIds)];
  const userMap = new Map();
  team.members.forEach((m) => {
    if (m.userId) userMap.set(m.userId, m.user?.name || m.name);
  });
  userMap.set(team.leaderId, team.leader?.name);

  const contributions = uniqueMemberIds.map((userId) => {
    const mine = submissions.filter((s) => s.submittedById === userId);
    const lastSubmittedAt =
      mine
        .map((s) => s.submittedAt)
        .filter(Boolean)
        .sort((a, b) => b.getTime() - a.getTime())[0] || null;
    const activeAssigned = progress.find(
      (p) => p.assignedToId === userId && WORKABLE_TASK_STATUSES.includes(p.status),
    );

    return {
      userId,
      name: userMap.get(userId) || 'Team member',
      submissions: mine.length,
      lastSubmittedAt,
      activeTask: activeAssigned
        ? {
            progressId: activeAssigned.id,
            title: activeAssigned.task?.title || 'Task',
            sequence: activeAssigned.task?.sequence || null,
            status: activeAssigned.status,
          }
        : null,
    };
  });

  ok(res, {
    teamId: team.id,
    parallelLimit: concurrency?.effectiveLimit || 1,
    joinedCount: concurrency?.joinedCount || uniqueMemberIds.length,
    unapprovedCap: concurrency?.unapprovedCap || 2,
    tasks: progress.map((p) => ({
      _id: p.id,
      enrollmentId: p.enrollmentId,
      teamId: p.teamId,
      taskId: p.taskId,
      status: p.status,
      assignedTo: p.assignedTo
        ? { _id: p.assignedTo.id, name: p.assignedTo.name, email: p.assignedTo.email }
        : null,
      assignedAt: p.assignedAt || null,
      startedAt: p.startedAt,
      submittedAt: p.submittedAt,
      approvedAt: p.approvedAt,
      attempts: p.attempts,
      lastReviewStatus: p.lastReviewStatus,
      task: p.task
        ? {
            _id: p.task.id,
            title: p.task.title,
            sequence: p.task.sequence,
            dayNumber: p.task.dayNumber,
            estimatedHours: p.task.estimatedHours,
            requiresTrainerReview: p.task.requiresTrainerReview,
          }
        : null,
    })),
    contributions,
  });
});

module.exports = {
  getMyTeams,
  getInviteDetails,
  acceptInvite,
  declineInvite,
  createTeam,
  getTeamById,
  inviteMembers,
  resendInvite,
  cancelInvite,
  updateTeamSize,
  updateTeamTaskLimit,
  transferLeadership,
  removeTeamMember,
  getTeamReadiness,
  updateTeamRepo,
  getTeamProgress,
  computeTeamReadiness,
};
