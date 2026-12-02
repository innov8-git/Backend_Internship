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
const {
  ROLES,
  USER_STATUS,
  ENROLLMENT_STATUS,
  TEAM_STATUS,
  MEMBER_STATUS,
} = require('../../common/constants');
const { addAudit } = require('../audit-log/audit-log.service');
const {
  createNotification,
  createNotificationsForUsers,
} = require('../notifications/services/notifications.service');
const logger = require('../../libs/logger');

const VALID_CHANGE_REQUEST_STATUSES = ['PENDING', 'APPROVED', 'REJECTED'];
const ACTIVE_CHANGE_ENROLLMENT_STATUSES = [
  ENROLLMENT_STATUS.ACTIVE,
  ENROLLMENT_STATUS.IN_PROGRESS,
];

// ─── Admin: List all trainer change requests ─────────────────────────────────

const listTrainerChangeRequests = asyncHandler(async (req, res) => {
  const { page, limit, skip } = parsePagination(req.query, 10);
  const search = req.query.search ? String(req.query.search).trim() : null;
  const rawStatus = req.query.status ? String(req.query.status).trim().toUpperCase() : null;
  const status = rawStatus && VALID_CHANGE_REQUEST_STATUSES.includes(rawStatus) ? rawStatus : null;

  const { field: sortField, order: sortOrder } = parseSort(
    req.query.sort,
    'createdAt:desc',
    ['createdAt', 'status', 'student'],
  );
  const orderBy =
    sortField === 'student'
      ? { student: { name: sortOrder } }
      : { [sortField]: sortOrder };

  const andClauses = [];

  if (status) {
    andClauses.push({ status });
  }

  if (search) {
    andClauses.push({
      OR: [
        { student: { name: { contains: search, mode: 'insensitive' } } },
        { student: { email: { contains: search, mode: 'insensitive' } } },
        { reason: { contains: search, mode: 'insensitive' } },
      ],
    });
  }

  const where = andClauses.length > 0 ? { AND: andClauses } : {};

  const [total, requests] = await Promise.all([
    prisma.trainerChangeRequest.count({ where }),
    prisma.trainerChangeRequest.findMany({
      where,
      include: {
        student: { select: { id: true, name: true, email: true, phone: true, avatarUrl: true } },
        enrollment: {
          include: {
            trainerAssignments: {
              where: { active: true },
              orderBy: { assignedAt: 'desc' },
              include: {
                trainer: { select: { id: true, name: true, email: true } },
              },
              take: 1,
            },
            team: {
              include: {
                trainerAssignments: {
                  where: { active: true },
                  orderBy: { assignedAt: 'desc' },
                  include: {
                    trainer: { select: { id: true, name: true, email: true } },
                  },
                  take: 1,
                },
              },
            },
          },
        },
        resolvedBy: { select: { id: true, name: true } },
      },
      orderBy,
      skip,
      take: limit,
    }),
  ]);

  const recordedTrainerIds = [...new Set(requests.map((r) => r.currentTrainerId).filter(Boolean))];
  const recordedTrainers = recordedTrainerIds.length
    ? await prisma.user.findMany({
        where: { id: { in: recordedTrainerIds } },
        select: { id: true, name: true },
      })
    : [];
  const trainerNameById = new Map(recordedTrainers.map((t) => [t.id, t.name]));

  const items = requests.map((r) => {
    const activeAssignment =
      r.enrollment?.trainerAssignments?.[0] ||
      r.enrollment?.team?.trainerAssignments?.[0] ||
      null;
    const currentTrainerId = r.currentTrainerId || activeAssignment?.trainerId || null;
    const currentTrainerName =
      (r.currentTrainerId && trainerNameById.get(r.currentTrainerId)) ||
      activeAssignment?.trainer?.name ||
      'Unknown';

    return {
      _id: r.id,
      studentId: r.studentId,
      studentName: r.student?.name || 'Unknown',
      studentEmail: r.student?.email || '',
      studentPhone: r.mobile || r.student?.phone || '',
      studentAvatar: r.student?.avatarUrl || null,
      enrollmentId: r.enrollmentId,
      teamId: r.enrollment?.teamId || null,
      currentTrainerId,
      currentTrainerName,
      reason: r.reason,
      status: r.status,
      newTrainerId: r.newTrainerId || null,
      resolvedBy: r.resolvedBy ? { _id: r.resolvedBy.id, name: r.resolvedBy.name } : null,
      resolvedAt: r.resolvedAt || null,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  });

  ok(res, paginatedResponse(items, total, page, limit));
});

// ─── Admin: Resolve a trainer change request ─────────────────────────────────

const resolveTrainerChangeRequest = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { newTrainerId, status: requestedStatus } = req.body;
  const adminId = req.user.id;

  const changeRequest = await prisma.trainerChangeRequest.findUnique({
    where: { id },
    include: {
      student: { select: { id: true, name: true } },
      enrollment: {
        include: {
          trainerAssignments: {
            where: { active: true },
            orderBy: { assignedAt: 'desc' },
          },
          team: {
            include: {
              members: {
                where: { status: MEMBER_STATUS.JOINED },
                select: { userId: true },
              },
              trainerAssignments: {
                where: { active: true },
                orderBy: { assignedAt: 'desc' },
              },
            },
          },
        },
      },
    },
  });

  if (!changeRequest) {
    throw ApiError.notFound('Change request not found.');
  }

  if (changeRequest.status !== 'PENDING') {
    throw ApiError.conflict('ALREADY_RESOLVED', 'This change request has already been resolved.');
  }

  const normalizedStatus = String(requestedStatus || '').toUpperCase();

  if (normalizedStatus === 'APPROVED') {
    if (!newTrainerId) {
      throw ApiError.validationError([
        { field: 'newTrainerId', message: 'Select a new trainer to assign.' },
      ]);
    }

    const enrollment = changeRequest.enrollment;
    if (!enrollment || !ACTIVE_CHANGE_ENROLLMENT_STATUSES.includes(enrollment.status)) {
      throw ApiError.unprocessable(
        'ENROLLMENT_NOT_ACTIVE',
        'Cannot assign a new trainer to an inactive or unpaid enrollment.',
      );
    }

    const teamId = enrollment.teamId || null;
    if (teamId && enrollment.team?.status === TEAM_STATUS.DISBANDED) {
      throw ApiError.unprocessable(
        'TEAM_DISBANDED',
        'Cannot assign a trainer to a disbanded team.',
      );
    }

    // Verify new trainer exists, has TRAINER role, and is active/approved
    const newTrainer = await prisma.user.findUnique({
      where: { id: newTrainerId },
      include: {
        userRoles: { include: { role: true } },
        trainerProfile: { select: { isApproved: true } },
      },
    });

    if (!newTrainer) {
      throw ApiError.notFound('Selected trainer not found.');
    }

    const isTrainer = newTrainer.userRoles.some((ur) => ur.role?.name === ROLES.TRAINER);
    if (!isTrainer) {
      throw ApiError.validationError([
        { field: 'newTrainerId', message: 'Selected user is not a trainer.' },
      ]);
    }
    if (newTrainer.status !== USER_STATUS.ACTIVE || newTrainer.trainerProfile?.isApproved === false) {
      throw ApiError.validationError([
        { field: 'newTrainerId', message: 'Selected trainer account is not active.' },
      ]);
    }

    const currentActiveAssignment =
      enrollment.trainerAssignments?.[0] || enrollment.team?.trainerAssignments?.[0] || null;
    if (currentActiveAssignment?.trainerId === newTrainerId) {
      throw ApiError.conflict(
        'SAME_TRAINER',
        'Selected trainer is already assigned to this enrollment.',
      );
    }

    const previousTrainerId = changeRequest.currentTrainerId || currentActiveAssignment?.trainerId || null;
    const now = new Date();

    // Transaction: deactivate old assignments (team + enrollment if team), create new one, update request
    const newAssignment = await prisma.$transaction(async (tx) => {
      if (teamId) {
        const teamEnrollments = await tx.enrollment.findMany({
          where: { teamId },
          select: { id: true },
        });
        const teamEnrollmentIds = teamEnrollments.map((e) => e.id);

        await tx.trainerAssignment.updateMany({
          where: {
            active: true,
            OR: [
              { teamId },
              ...(teamEnrollmentIds.length > 0 ? [{ enrollmentId: { in: teamEnrollmentIds } }] : []),
            ],
          },
          data: { active: false, unassignedAt: now },
        });
      } else {
        await tx.trainerAssignment.updateMany({
          where: { enrollmentId: changeRequest.enrollmentId, active: true },
          data: { active: false, unassignedAt: now },
        });
      }

      const createdAssignment = await tx.trainerAssignment.create({
        data: {
          trainerId: newTrainerId,
          enrollmentId: teamId ? null : changeRequest.enrollmentId,
          teamId,
          active: true,
          assignedAt: now,
        },
      });

      // Update the change request
      await tx.trainerChangeRequest.update({
        where: { id },
        data: {
          status: 'APPROVED',
          newTrainerId,
          currentTrainerId: previousTrainerId,
          resolvedById: adminId,
          resolvedAt: now,
        },
      });

      return createdAssignment;
    });

    // Notify student (and all joined team members if team enrollment)
    const recipientIds = teamId
      ? [
          changeRequest.studentId,
          ...(enrollment.team?.members?.map((m) => m.userId) || []),
        ]
      : [changeRequest.studentId];

    try {
      await createNotificationsForUsers(recipientIds, {
        type: 'TRAINER_CHANGED',
        title: teamId ? 'Team Trainer Changed Successfully' : 'Trainer Changed Successfully',
        message: teamId
          ? `A trainer change request for team ${enrollment.team?.name || 'your team'} was approved. ${newTrainer.name} is now your assigned trainer.`
          : `Your request to change trainer has been approved. A new trainer (${newTrainer.name}) has been assigned.`,
        link: '/dashboard',
        metadata: { changeRequestId: id, newTrainerId, teamId },
      });

      const targetLabel = teamId
        ? `team ${enrollment.team?.name || 'assigned team'}`
        : changeRequest.student?.name || 'a student';
      await createNotification({
        userId: newTrainerId,
        type: 'TRAINER_ASSIGNED',
        title: `New assignment: ${targetLabel}`,
        message: `You have been assigned to review submissions for ${targetLabel}.`,
        link: '/trainer',
        metadata: {
          assignmentId: newAssignment.id,
          enrollmentId: newAssignment.enrollmentId,
          teamId: newAssignment.teamId,
        },
      });
    } catch (err) {
      logger.warn(`Failed to notify users about trainer change: ${err.message}`);
    }

    await addAudit({
      actorId: adminId,
      action: 'TRAINER_CHANGE_APPROVED',
      entityType: 'TrainerChangeRequest',
      entityId: id,
      before: { status: 'PENDING', trainerId: previousTrainerId, teamId },
      after: { status: 'APPROVED', newTrainerId, teamId },
      ip: req.ip,
    });

    ok(res, { message: 'Trainer changed successfully.', status: 'APPROVED', teamId });
  } else if (normalizedStatus === 'REJECTED') {
    await prisma.trainerChangeRequest.update({
      where: { id },
      data: {
        status: 'REJECTED',
        resolvedById: adminId,
        resolvedAt: new Date(),
      },
    });

    // Notify student
    try {
      await createNotificationsForUsers([changeRequest.studentId], {
        type: 'TRAINER_CHANGE_REJECTED',
        title: 'Trainer Change Request Rejected',
        message: 'Your request to change trainer has been reviewed and was not approved. You will continue with your current trainer.',
        link: '/dashboard',
        metadata: { changeRequestId: id },
      });
    } catch (err) {
      logger.warn(`Failed to notify student about rejection: ${err.message}`);
    }

    await addAudit({
      actorId: adminId,
      action: 'TRAINER_CHANGE_REJECTED',
      entityType: 'TrainerChangeRequest',
      entityId: id,
      before: { status: 'PENDING' },
      after: { status: 'REJECTED' },
      ip: req.ip,
    });

    ok(res, { message: 'Change request rejected.', status: 'REJECTED' });
  } else {
    throw ApiError.validationError([
      { field: 'status', message: 'Status must be APPROVED or REJECTED.' },
    ]);
  }
});

module.exports = {
  listTrainerChangeRequests,
  resolveTrainerChangeRequest,
};

