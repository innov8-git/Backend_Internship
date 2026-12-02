'use strict';

const { prisma: defaultPrisma } = require('../../../database');
const {
  SCHEDULE_STATUS,
  ENROLLMENT_STATUS,
  ENROLLMENT_TYPE,
  PAYMENT_STATUS,
  TASK_STATUS,
  TEAM_STATUS,
  MEMBER_STATUS,
} = require('../../../common/constants');
const { reconcileTaskUnlocks } = require('../../tasks/services/task-unlock.service');
const { recordTpoEarningForPayment } = require('../../tpo/services/tpo-earnings.service');
const logger = require('../../../libs/logger');

/**
 * Enrollment Service
 * Core business domain logic for enrollments, schedule assignment, task seeding,
 * Pay-First team activation (activating leader + all joined teammates), and post-payment fulfillment.
 */
class EnrollmentService {
  constructor({ prisma = defaultPrisma, emailService = null } = {}) {
    this.prisma = prisma;
    this.emailService = emailService;
  }

  /**
   * Idempotently ensures a joined teammate has an ACTIVE enrollment covered by the team leader's
   * consolidated payment, copying schedule/project/track metadata from the leader's enrollment.
   */
  async ensureMemberEnrollmentForActiveTeam(prismaClient, { team, member, leaderEnrollment, now = new Date() }) {
    if (!team || !member?.userId || member.userId === leaderEnrollment?.userId) {
      return null;
    }
    if (typeof prismaClient.enrollment?.create !== 'function') {
      return null;
    }

    const existing = await prismaClient.enrollment.findFirst({
      where: {
        userId: member.userId,
        teamId: team.id,
        status: { not: ENROLLMENT_STATUS.CANCELLED },
      },
      orderBy: { createdAt: 'desc' },
    });

    const leaderSnap =
      leaderEnrollment?.priceSnapshot && typeof leaderEnrollment.priceSnapshot === 'object'
        ? leaderEnrollment.priceSnapshot
        : {};
    const memberSnapshot = {
      coveredByLeaderPayment: true,
      paidByLeaderId: team.leaderId,
      seatCount: Number(leaderSnap.seatCount) || team.targetSize || 2,
      unitBasePrice: leaderSnap.unitBasePrice ?? leaderSnap.basePrice ?? 0,
      unitIndividualPrice: leaderSnap.unitIndividualPrice ?? leaderSnap.unitBasePrice ?? 0,
      groupDiscountPercent: Number(leaderSnap.groupDiscountPercent) || 0,
      effectivePerMember: leaderSnap.effectivePerMember ?? 0,
      basePrice: leaderSnap.unitBasePrice ?? 0,
      discountPercent: Number(leaderSnap.groupDiscountPercent) || 0,
      payableAmount: 0,
      currency: leaderSnap.currency || 'INR',
    };

    if (existing) {
      if (
        [ENROLLMENT_STATUS.ACTIVE, ENROLLMENT_STATUS.IN_PROGRESS, ENROLLMENT_STATUS.COMPLETED].includes(
          existing.status,
        )
      ) {
        return existing;
      }
      return prismaClient.enrollment.update({
        where: { id: existing.id },
        data: {
          status: ENROLLMENT_STATUS.ACTIVE,
          paymentStatus: PAYMENT_STATUS.SUCCESS,
          activatedAt: existing.activatedAt || now,
          scheduleTemplateId: leaderEnrollment?.scheduleTemplateId || existing.scheduleTemplateId || null,
          scheduleVersion: leaderEnrollment?.scheduleVersion || existing.scheduleVersion || null,
          projectId: leaderEnrollment?.projectId || existing.projectId || null,
          projectAssignedAt: leaderEnrollment?.projectAssignedAt || existing.projectAssignedAt || null,
          track: leaderEnrollment?.track || existing.track || 'web',
          termsAcceptedVersion: member.termsAcceptedVersion || leaderEnrollment?.termsAcceptedVersion || null,
          priceSnapshot: memberSnapshot,
        },
      });
    }

    const createdEnrollment = await prismaClient.enrollment.create({
      data: {
        userId: member.userId,
        teamId: team.id,
        planId: team.planId || leaderEnrollment?.planId,
        enrollmentType: ENROLLMENT_TYPE.TEAM,
        scheduleTemplateId: leaderEnrollment?.scheduleTemplateId || null,
        scheduleVersion: leaderEnrollment?.scheduleVersion || null,
        projectId: leaderEnrollment?.projectId || null,
        projectAssignedAt: leaderEnrollment?.projectAssignedAt || null,
        track: leaderEnrollment?.track || 'web',
        termsAcceptedVersion: member.termsAcceptedVersion || leaderEnrollment?.termsAcceptedVersion || null,
        priceSnapshot: memberSnapshot,
        status: ENROLLMENT_STATUS.ACTIVE,
        paymentStatus: PAYMENT_STATUS.SUCCESS,
        activatedAt: now,
      },
    });

    if (
      member.termsAcceptedVersion &&
      typeof prismaClient.termsAcceptance?.create === 'function'
    ) {
      try {
        await prismaClient.termsAcceptance.create({
          data: {
            userId: member.userId,
            enrollmentId: createdEnrollment.id,
            termsVersion: member.termsAcceptedVersion,
          },
        });
      } catch (err) {
        logger.warn(`[EnrollmentService] Failed to create member TermsAcceptance: ${err.message}`);
      }
    }

    return createdEnrollment;
  }

  /**
   * Activates an enrollment upon verified payment.
   * Idempotent: If enrollment is already ACTIVE, returns immediately without re-processing.
   *
   * For Team enrollments (Pay-First consolidated leader payment):
   * 1. Marks the Leader's enrollment ACTIVE + SUCCESS.
   * 2. Marks Team status = ACTIVE & paidAt = now (locking targetSize permanently).
   * 3. Creates/activates Enrollment rows for any teammates who already joined.
   * 4. Seeds shared TaskProgress rows and opens K = joinedCount tasks via reconcileTaskUnlocks().
   * 5. Credits full-team TPO commission (if referred) and notifies teammates & admins.
   *
   * @param {string} enrollmentId
   * @param {Object} [options]
   * @returns {Promise<Object>}
   */
  async activateEnrollmentEngine(enrollmentId, options = {}) {
    const prismaClient = options.prisma || this.prisma;
    const sendEmailFn = options.sendEmailFn || this.emailService?.sendPaymentSuccessEmail;

    if (!enrollmentId || typeof enrollmentId !== 'string') {
      logger.warn('[EnrollmentService] Invalid enrollmentId passed to activateEnrollmentEngine:', enrollmentId);
      return null;
    }

    const enrollment = await prismaClient.enrollment.findUnique({
      where: { id: enrollmentId },
      include: { plan: true, user: true },
    });

    if (!enrollment) {
      logger.warn(`[EnrollmentService] Enrollment ${enrollmentId} not found for activation.`);
      return null;
    }

    // Idempotency: If already ACTIVE, return early without re-seeding tasks or duplicate emails
    if (enrollment.status === ENROLLMENT_STATUS.ACTIVE) {
      logger.info(`[EnrollmentService] Enrollment ${enrollmentId} is already ACTIVE. Returning idempotently.`);
      return enrollment;
    }

    if (enrollment.status !== ENROLLMENT_STATUS.PENDING_PAYMENT) {
      logger.warn(
        `[EnrollmentService] Enrollment ${enrollmentId} has status "${enrollment.status}" (expected PENDING_PAYMENT). Skipping activation.`
      );
      return enrollment;
    }

    const now = new Date();

    // Resolve Schedule Template (prefer explicit templateId, fallback to generic published template)
    let template = null;
    if (enrollment.scheduleTemplateId) {
      template = await prismaClient.scheduleTemplate.findUnique({
        where: { id: enrollment.scheduleTemplateId },
      });
    }

    if (!template && enrollment.plan) {
      template = await prismaClient.scheduleTemplate.findFirst({
        where: {
          designationId: enrollment.plan.designationId,
          domainId: enrollment.plan.domainId,
          durationMonths: enrollment.plan.durationMonths,
          projectId: null,
          status: SCHEDULE_STATUS.PUBLISHED,
        },
        orderBy: { version: 'desc' },
      });
      // Fallback without projectId filter if a legacy mock/DB only matches without it
      if (!template) {
        template = await prismaClient.scheduleTemplate.findFirst({
          where: {
            designationId: enrollment.plan.designationId,
            domainId: enrollment.plan.domainId,
            durationMonths: enrollment.plan.durationMonths,
            status: SCHEDULE_STATUS.PUBLISHED,
          },
          orderBy: { version: 'desc' },
        });
      }
    }

    // Update Enrollment to ACTIVE & SUCCESS
    const updatedEnrollment = await prismaClient.enrollment.update({
      where: { id: enrollmentId },
      data: {
        status: ENROLLMENT_STATUS.ACTIVE,
        paymentStatus: PAYMENT_STATUS.SUCCESS,
        activatedAt: now,
        scheduleTemplateId: template ? template.id : enrollment.scheduleTemplateId,
        scheduleVersion: template ? template.version : enrollment.scheduleVersion,
      },
      include: { plan: true, user: true },
    });

    // Activate Team BEFORE unlocking tasks so reconcileTaskUnlocks sees team.status === ACTIVE
    let activatedTeam = null;
    let joinedTeammates = [];
    if (enrollment.teamId) {
      try {
        activatedTeam = await prismaClient.team.update({
          where: { id: enrollment.teamId },
          data: {
            status: TEAM_STATUS.ACTIVE,
            paidAt: now,
          },
        });
      } catch (teamErr) {
        logger.warn(`[EnrollmentService] Team activation error for team ${enrollment.teamId}: ${teamErr.message}`);
      }

      // Activate/create enrollments for any teammates who already joined prior to payment
      try {
        if (typeof prismaClient.teamMember?.findMany === 'function') {
          const members = await prismaClient.teamMember.findMany({
            where: {
              teamId: enrollment.teamId,
              status: MEMBER_STATUS.JOINED,
            },
            include: { user: { select: { id: true, name: true, email: true } } },
          });
          joinedTeammates = (members || []).filter((m) => m.userId && m.userId !== enrollment.userId);

          const teamRef = activatedTeam || {
            id: enrollment.teamId,
            leaderId: enrollment.userId,
            planId: enrollment.planId,
            targetSize: enrollment.priceSnapshot?.seatCount || 2,
          };

          for (const member of joinedTeammates) {
            await this.ensureMemberEnrollmentForActiveTeam(prismaClient, {
              team: teamRef,
              member,
              leaderEnrollment: updatedEnrollment,
              now,
            });
          }
        }
      } catch (memberErr) {
        logger.warn(
          `[EnrollmentService] Failed to activate joined teammate enrollments for team ${enrollment.teamId}: ${memberErr.message}`,
        );
      }
    }

    // Seed TaskProgress records
    const canReconcile =
      typeof prismaClient.taskProgress?.findMany === 'function' &&
      typeof prismaClient.taskProgress?.update === 'function';

    if (template) {
      const tasks = await prismaClient.taskDefinition.findMany({
        where: { templateId: template.id },
        orderBy: { sequence: 'asc' },
      });

      const templateTaskIds = new Set((tasks || []).map((t) => t.id));

      for (const task of tasks || []) {
        let prerequisites = [];
        if (task.prerequisiteTaskIds) {
          prerequisites = Array.isArray(task.prerequisiteTaskIds)
            ? task.prerequisiteTaskIds
            : JSON.parse(task.prerequisiteTaskIds || '[]');
        }
        const validPrereqs = prerequisites.filter((pid) => templateTaskIds.has(pid));
        // For team enrollments with full Prisma client, seed LOCKED and let reconcileTaskUnlocks open K tasks.
        // For individual enrollments (or minimal mocks), preserve prerequisite-based initialStatus.
        const initialStatus =
          enrollment.teamId && canReconcile
            ? TASK_STATUS.LOCKED
            : validPrereqs.length > 0
              ? TASK_STATUS.LOCKED
              : TASK_STATUS.AVAILABLE;

        const existingProgress = await prismaClient.taskProgress.findFirst({
          where: enrollment.teamId
            ? { teamId: enrollment.teamId, taskId: task.id }
            : { enrollmentId: enrollment.id, taskId: task.id },
        });

        if (!existingProgress) {
          await prismaClient.taskProgress.create({
            data: {
              enrollmentId: enrollment.id,
              teamId: enrollment.teamId || null,
              taskId: task.id,
              status: initialStatus,
            },
          });
        }
      }

      if (enrollment.teamId && canReconcile) {
        try {
          await reconcileTaskUnlocks({
            enrollmentId: enrollment.id,
            teamId: enrollment.teamId,
            db: prismaClient,
          });
        } catch (unlockErr) {
          logger.warn(
            `[EnrollmentService] Team task unlock reconciliation failed for ${enrollment.teamId}: ${unlockErr.message}`,
          );
        }
      }
    }

    // Idempotently record full-team / individual TPO commission if a SUCCESS payment exists
    try {
      if (
        typeof prismaClient.payment?.findFirst === 'function' &&
        typeof prismaClient.tpoEarning?.findFirst === 'function'
      ) {
        const successPayment = await prismaClient.payment.findFirst({
          where: { enrollmentId: enrollment.id, status: PAYMENT_STATUS.SUCCESS },
          orderBy: { createdAt: 'desc' },
        });
        if (successPayment) {
          const seatCount =
            Number(updatedEnrollment.priceSnapshot?.seatCount) ||
            activatedTeam?.targetSize ||
            1;
          await recordTpoEarningForPayment(prismaClient, {
            enrollmentId: enrollment.id,
            paymentId: successPayment.id,
            studentId: enrollment.userId,
            paymentAmountPaise: successPayment.amount,
            currency: successPayment.currency || 'INR',
            seatCount,
            explicitTpoId: updatedEnrollment.priceSnapshot?.tpoId || null,
            explicitReferralCode: updatedEnrollment.priceSnapshot?.referralCode || null,
          });
        }
      }
    } catch (tpoErr) {
      logger.warn(`[EnrollmentService] TPO earning record error: ${tpoErr.message}`);
    }

    // Notify joined teammates that team leader completed payment and tasks are live
    if (joinedTeammates.length > 0) {
      try {
        const { createNotificationsForUsers } = require('../../notifications/services/notifications.service');
        await createNotificationsForUsers(
          joinedTeammates.map((m) => m.userId),
          {
            type: 'TEAM_ACTIVATED',
            title: `Team ${activatedTeam?.name || ''} is now active!`.trim(),
            message: `${enrollment.user?.name || 'Your team leader'} completed the consolidated team payment. Your shared internship and tasks are ready.`,
            link: '/tasks',
            metadata: { teamId: enrollment.teamId },
          },
        );
      } catch (teammateNotifErr) {
        logger.warn(`[EnrollmentService] Teammate notification error: ${teammateNotifErr.message}`);
      }
    }

    // Alert admins that a new paid enrollment needs manual project & trainer assignment
    try {
      const { notifyAdmins } = require('../../notifications/services/notifications.service');
      const seatCount = Number(updatedEnrollment.priceSnapshot?.seatCount) || activatedTeam?.targetSize || 1;
      const isTeam = Boolean(enrollment.teamId);
      await notifyAdmins({
        type: 'ENROLLMENT_NEEDS_ALLOCATION',
        title: isTeam
          ? `New active team: ${activatedTeam?.name || enrollment.user?.name || 'Team'}`
          : `New active enrollment: ${enrollment.user?.name || 'Student'}`,
        message: isTeam
          ? `${enrollment.user?.name || 'Team leader'} completed consolidated payment for ${seatCount} members. Assign their capstone project and mentor.`
          : `${enrollment.user?.name || 'A student'} completed payment. Assign their capstone project and mentor.`,
        link: '/admin/project-assignments',
        metadata: {
          enrollmentId: enrollment.id,
          userId: enrollment.userId,
          teamId: enrollment.teamId || null,
          seatCount,
        },
      });
    } catch (notifErr) {
      logger.warn(`[EnrollmentService] Admin notification error: ${notifErr.message}`);
    }

    // Send Payment Success Email
    if (updatedEnrollment.user) {
      try {
        const snap = updatedEnrollment.priceSnapshot || {};
        const amount = snap.payableAmount ? (snap.payableAmount / 100).toFixed(2) : '0';

        if (typeof sendEmailFn === 'function') {
          await sendEmailFn(
            updatedEnrollment.user.email,
            updatedEnrollment.user.name,
            updatedEnrollment.id,
            amount
          );
        } else {
          try {
            const emailModule = require('../../../libs/email');
            if (typeof emailModule.sendPaymentSuccessEmail === 'function') {
              await emailModule.sendPaymentSuccessEmail(
                updatedEnrollment.user.email,
                updatedEnrollment.user.name,
                updatedEnrollment.id,
                amount
              );
            }
          } catch {
            // Handled gracefully if email template/function is not yet declared
          }
        }
      } catch (emailErr) {
        logger.warn(`[EnrollmentService] Failed to send payment confirmation email: ${emailErr.message}`);
      }
    }

    // Auto-create offer letter record with PENDING status
    if (prismaClient?.offerLetter) {
      try {
        await prismaClient.offerLetter.upsert({
          where: { enrollmentId },
          update: {},
          create: {
            enrollmentId,
            userId: enrollment.userId,
            status: 'PENDING',
          },
        });
      } catch (offerErr) {
        logger.warn(`[EnrollmentService] Failed to create offer letter for enrollment ${enrollmentId}: ${offerErr.message}`);
      }
    }

    logger.info(`[EnrollmentService] Enrollment ${enrollmentId} successfully activated.`);
    return updatedEnrollment;
  }
}

const enrollmentService = new EnrollmentService();

const activateEnrollmentEngine = (enrollmentId, options) =>
  enrollmentService.activateEnrollmentEngine(enrollmentId, options);

module.exports = {
  EnrollmentService,
  enrollmentService,
  activateEnrollmentEngine,
};
