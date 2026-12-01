'use strict';

const { prisma: defaultPrisma } = require('../../../database');
const {
  SCHEDULE_STATUS,
  ENROLLMENT_STATUS,
  PAYMENT_STATUS,
  TASK_STATUS,
  TEAM_STATUS,
} = require('../../../common/constants');
const logger = require('../../../libs/logger');

/**
 * Enrollment Service
 * Core business domain logic for enrollments, schedule assignment, task seeding,
 * team status transitions, and post-payment fulfillment.
 */
class EnrollmentService {
  constructor({ prisma = defaultPrisma, emailService = null } = {}) {
    this.prisma = prisma;
    this.emailService = emailService;
  }

  /**
   * Activates an enrollment upon verified payment.
   * Idempotent: If enrollment is already ACTIVE, returns immediately without re-processing.
   *
   * 1. Validates enrollment state (only activates PENDING_PAYMENT).
   * 2. Resolves ScheduleTemplate (by templateId or published fallback).
   * 3. Updates enrollment: status = ACTIVE, paymentStatus = SUCCESS, activatedAt.
   * 4. Seeds TaskProgress records (Day 1 / zero-prereq = AVAILABLE, others = LOCKED).
   * 5. Activates Team if this is a team enrollment (team.status = ACTIVE).
   * 6. Dispatches payment success email.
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

    // Resolve Schedule Template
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
          status: SCHEDULE_STATUS.PUBLISHED,
        },
        orderBy: { version: 'desc' },
      });
    }

    // Update Enrollment to ACTIVE & SUCCESS
    const updatedEnrollment = await prismaClient.enrollment.update({
      where: { id: enrollmentId },
      data: {
        status: ENROLLMENT_STATUS.ACTIVE,
        paymentStatus: PAYMENT_STATUS.SUCCESS,
        activatedAt: new Date(),
        scheduleTemplateId: template ? template.id : enrollment.scheduleTemplateId,
        scheduleVersion: template ? template.version : enrollment.scheduleVersion,
      },
      include: { plan: true, user: true },
    });

    // Seed TaskProgress records
    if (template) {
      const tasks = await prismaClient.taskDefinition.findMany({
        where: { templateId: template.id },
        orderBy: { sequence: 'asc' },
      });

      const templateTaskIds = new Set(tasks.map((t) => t.id));

      for (const task of tasks) {
        let prerequisites = [];
        if (task.prerequisiteTaskIds) {
          prerequisites = Array.isArray(task.prerequisiteTaskIds)
            ? task.prerequisiteTaskIds
            : JSON.parse(task.prerequisiteTaskIds || '[]');
        }
        const validPrereqs = prerequisites.filter((pid) => templateTaskIds.has(pid));
        const initialStatus = validPrereqs.length > 0 ? TASK_STATUS.LOCKED : TASK_STATUS.AVAILABLE;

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
    }

    // Activate Team if applicable
    if (enrollment.teamId) {
      try {
        await prismaClient.team.update({
          where: { id: enrollment.teamId },
          data: { status: TEAM_STATUS.ACTIVE },
        });
      } catch (teamErr) {
        logger.warn(`[EnrollmentService] Team activation error for team ${enrollment.teamId}: ${teamErr.message}`);
      }
    }

    // Alert admins that a new paid enrollment needs manual project & trainer assignment
    try {
      const { notifyAdmins } = require('../../notifications/services/notifications.service');
      await notifyAdmins({
        type: 'ENROLLMENT_NEEDS_ALLOCATION',
        title: `New active enrollment: ${enrollment.user?.name || 'Student'}`,
        message: `${enrollment.user?.name || 'A student'} completed payment. Assign their capstone project and mentor.`,
        link: '/admin/project-assignments',
        metadata: { enrollmentId: enrollment.id, userId: enrollment.userId },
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
