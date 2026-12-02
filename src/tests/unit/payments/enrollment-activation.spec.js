'use strict';

const {
  EnrollmentService,
  activateEnrollmentEngine,
} = require('../../../modules/enrollment/services/enrollment.service');
const {
  ENROLLMENT_STATUS,
  PAYMENT_STATUS,
  SCHEDULE_STATUS,
  TASK_STATUS,
  TEAM_STATUS,
} = require('../../../common/constants');

describe('Unit: Enrollment Activation Engine (PAY-13)', () => {
  let mockPrisma;
  let mockEmailFn;
  let enrollmentService;

  beforeEach(() => {
    mockEmailFn = jest.fn().mockResolvedValue(true);

    mockPrisma = {
      enrollment: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        update: jest.fn(),
      },
      scheduleTemplate: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
      },
      taskDefinition: {
        findMany: jest.fn(),
      },
      taskProgress: {
        findFirst: jest.fn(),
        create: jest.fn(),
      },
      team: {
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      teamMember: {
        findMany: jest.fn(),
      },
    };

    enrollmentService = new EnrollmentService({
      prisma: mockPrisma,
      emailService: { sendPaymentSuccessEmail: mockEmailFn },
    });
  });

  describe('Validation & Idempotency', () => {
    it('should return null and warn if enrollmentId is missing or invalid', async () => {
      const resNull = await enrollmentService.activateEnrollmentEngine(null);
      const resEmpty = await enrollmentService.activateEnrollmentEngine('');
      const resNum = await enrollmentService.activateEnrollmentEngine(12345);

      expect(resNull).toBeNull();
      expect(resEmpty).toBeNull();
      expect(resNum).toBeNull();
      expect(mockPrisma.enrollment.findUnique).not.toHaveBeenCalled();
    });

    it('should return null if enrollment does not exist in the database', async () => {
      mockPrisma.enrollment.findUnique.mockResolvedValue(null);

      const result = await enrollmentService.activateEnrollmentEngine('enr_non_existent');

      expect(result).toBeNull();
      expect(mockPrisma.enrollment.findUnique).toHaveBeenCalledWith({
        where: { id: 'enr_non_existent' },
        include: { plan: true, user: true },
      });
      expect(mockPrisma.enrollment.update).not.toHaveBeenCalled();
    });

    it('should exit idempotently without modifying state if enrollment is already ACTIVE', async () => {
      const activeEnrollment = {
        id: 'enr_active_001',
        status: ENROLLMENT_STATUS.ACTIVE,
        paymentStatus: PAYMENT_STATUS.SUCCESS,
        userId: 'usr_001',
      };
      mockPrisma.enrollment.findUnique.mockResolvedValue(activeEnrollment);

      const result = await enrollmentService.activateEnrollmentEngine('enr_active_001');

      expect(result).toEqual(activeEnrollment);
      expect(mockPrisma.enrollment.update).not.toHaveBeenCalled();
      expect(mockPrisma.taskDefinition.findMany).not.toHaveBeenCalled();
      expect(mockEmailFn).not.toHaveBeenCalled();
    });

    it('should exit early without changes if enrollment is not in PENDING_PAYMENT status', async () => {
      const cancelledEnrollment = {
        id: 'enr_canc_001',
        status: 'CANCELLED',
        paymentStatus: PAYMENT_STATUS.FAILED,
      };
      mockPrisma.enrollment.findUnique.mockResolvedValue(cancelledEnrollment);

      const result = await enrollmentService.activateEnrollmentEngine('enr_canc_001');

      expect(result).toEqual(cancelledEnrollment);
      expect(mockPrisma.enrollment.update).not.toHaveBeenCalled();
      expect(mockPrisma.taskProgress.create).not.toHaveBeenCalled();
    });
  });

  describe('Successful Activation & Schedule Association', () => {
    it('should activate enrollment and seed tasks using explicit scheduleTemplateId', async () => {
      const pendingEnrollment = {
        id: 'enr_pending_01',
        status: ENROLLMENT_STATUS.PENDING_PAYMENT,
        paymentStatus: PAYMENT_STATUS.PENDING,
        scheduleTemplateId: 'tmpl_explicit_1',
        user: { id: 'usr_1', email: 'student@example.com', name: 'John Doe' },
        priceSnapshot: { payableAmount: 50000 },
        plan: { id: 'plan_1' },
      };

      const template = {
        id: 'tmpl_explicit_1',
        version: 2,
        status: SCHEDULE_STATUS.PUBLISHED,
      };

      const taskDefs = [
        { id: 'task_1', sequence: 1, prerequisiteTaskIds: [] },
        { id: 'task_2', sequence: 2, prerequisiteTaskIds: ['task_1'] },
      ];

      mockPrisma.enrollment.findUnique.mockResolvedValue(pendingEnrollment);
      mockPrisma.scheduleTemplate.findUnique.mockResolvedValue(template);
      mockPrisma.enrollment.update.mockResolvedValue({
        ...pendingEnrollment,
        status: ENROLLMENT_STATUS.ACTIVE,
        paymentStatus: PAYMENT_STATUS.SUCCESS,
        scheduleVersion: 2,
      });
      mockPrisma.taskDefinition.findMany.mockResolvedValue(taskDefs);
      mockPrisma.taskProgress.findFirst.mockResolvedValue(null);
      mockPrisma.taskProgress.create.mockImplementation(({ data }) => Promise.resolve({ id: 'prog_' + data.taskId, ...data }));

      const result = await enrollmentService.activateEnrollmentEngine('enr_pending_01');

      expect(result.status).toBe(ENROLLMENT_STATUS.ACTIVE);
      expect(result.paymentStatus).toBe(PAYMENT_STATUS.SUCCESS);

      // Verify task seeding: Day 1 task available, Day 2 locked
      expect(mockPrisma.taskProgress.create).toHaveBeenCalledTimes(2);
      expect(mockPrisma.taskProgress.create).toHaveBeenCalledWith({
        data: {
          enrollmentId: 'enr_pending_01',
          teamId: null,
          taskId: 'task_1',
          status: TASK_STATUS.AVAILABLE,
        },
      });
      expect(mockPrisma.taskProgress.create).toHaveBeenCalledWith({
        data: {
          enrollmentId: 'enr_pending_01',
          teamId: null,
          taskId: 'task_2',
          status: TASK_STATUS.LOCKED,
        },
      });

      // Email dispatched
      expect(mockEmailFn).toHaveBeenCalledWith(
        'student@example.com',
        'John Doe',
        'enr_pending_01',
        '500.00'
      );
    });

    it('should resolve schedule template via fallback query when scheduleTemplateId is missing', async () => {
      const pendingEnrollment = {
        id: 'enr_fallback_02',
        status: ENROLLMENT_STATUS.PENDING_PAYMENT,
        paymentStatus: PAYMENT_STATUS.PENDING,
        scheduleTemplateId: null,
        user: { id: 'usr_2', email: 'jane@example.com', name: 'Jane Doe' },
        plan: {
          id: 'plan_fallback',
          designationId: 'desig_web_dev',
          domainId: 'domain_tech',
          durationMonths: 3,
        },
      };

      const publishedTemplate = {
        id: 'tmpl_published_auto',
        version: 3,
      };

      mockPrisma.enrollment.findUnique.mockResolvedValue(pendingEnrollment);
      mockPrisma.scheduleTemplate.findFirst.mockResolvedValue(publishedTemplate);
      mockPrisma.enrollment.update.mockResolvedValue({
        ...pendingEnrollment,
        status: ENROLLMENT_STATUS.ACTIVE,
        scheduleTemplateId: 'tmpl_published_auto',
        scheduleVersion: 3,
      });
      mockPrisma.taskDefinition.findMany.mockResolvedValue([]);

      await enrollmentService.activateEnrollmentEngine('enr_fallback_02');

      expect(mockPrisma.scheduleTemplate.findFirst).toHaveBeenCalledWith({
        where: {
          designationId: 'desig_web_dev',
          domainId: 'domain_tech',
          durationMonths: 3,
          projectId: null,
          status: SCHEDULE_STATUS.PUBLISHED,
        },
        orderBy: { version: 'desc' },
      });
      expect(mockPrisma.enrollment.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            scheduleTemplateId: 'tmpl_published_auto',
            scheduleVersion: 3,
          }),
        })
      );
    });

    it('should skip creating task progress if progress row already exists (prevent duplicates)', async () => {
      const pendingEnrollment = {
        id: 'enr_dup_check',
        status: ENROLLMENT_STATUS.PENDING_PAYMENT,
        scheduleTemplateId: 'tmpl_1',
        user: { email: 'test@example.com', name: 'Tester' },
        plan: {},
      };

      mockPrisma.enrollment.findUnique.mockResolvedValue(pendingEnrollment);
      mockPrisma.scheduleTemplate.findUnique.mockResolvedValue({ id: 'tmpl_1', version: 1 });
      mockPrisma.enrollment.update.mockResolvedValue({ ...pendingEnrollment, status: ENROLLMENT_STATUS.ACTIVE });
      mockPrisma.taskDefinition.findMany.mockResolvedValue([
        { id: 'task_already_seeded', sequence: 1, prerequisiteTaskIds: [] },
      ]);
      // Existing progress found
      mockPrisma.taskProgress.findFirst.mockResolvedValue({ id: 'prog_existing', taskId: 'task_already_seeded' });

      await enrollmentService.activateEnrollmentEngine('enr_dup_check');

      expect(mockPrisma.taskProgress.create).not.toHaveBeenCalled();
    });
  });

  describe('Team Activation & Integration', () => {
    it('should activate team and set teamId on task progress when enrollment is part of a team', async () => {
      const teamEnrollment = {
        id: 'enr_team_001',
        teamId: 'team_alpha_99',
        status: ENROLLMENT_STATUS.PENDING_PAYMENT,
        scheduleTemplateId: 'tmpl_team_1',
        user: { email: 'leader@example.com', name: 'Team Leader' },
        plan: {},
      };

      mockPrisma.enrollment.findUnique.mockResolvedValue(teamEnrollment);
      mockPrisma.scheduleTemplate.findUnique.mockResolvedValue({ id: 'tmpl_team_1', version: 1 });
      mockPrisma.enrollment.update.mockResolvedValue({
        ...teamEnrollment,
        status: ENROLLMENT_STATUS.ACTIVE,
      });
      mockPrisma.taskDefinition.findMany.mockResolvedValue([
        { id: 'team_task_1', sequence: 1, prerequisiteTaskIds: [] },
      ]);
      mockPrisma.taskProgress.findFirst.mockResolvedValue(null);
      mockPrisma.taskProgress.create.mockResolvedValue({ id: 'prog_team_1' });
      mockPrisma.team.update.mockResolvedValue({ id: 'team_alpha_99', status: TEAM_STATUS.ACTIVE });

      await enrollmentService.activateEnrollmentEngine('enr_team_001');

      // Team activated
      expect(mockPrisma.team.update).toHaveBeenCalledWith({
        where: { id: 'team_alpha_99' },
        data: { status: TEAM_STATUS.ACTIVE, paidAt: expect.any(Date) },
      });

      // Task seeded with teamId
      expect(mockPrisma.taskProgress.create).toHaveBeenCalledWith({
        data: {
          enrollmentId: 'enr_team_001',
          teamId: 'team_alpha_99',
          taskId: 'team_task_1',
          status: TASK_STATUS.AVAILABLE,
        },
      });
    });

    it('should handle team activation failure gracefully without failing enrollment update', async () => {
      const teamEnrollment = {
        id: 'enr_team_err',
        teamId: 'team_broken',
        status: ENROLLMENT_STATUS.PENDING_PAYMENT,
        scheduleTemplateId: 'tmpl_1',
        user: { email: 'user@example.com', name: 'User' },
      };

      mockPrisma.enrollment.findUnique.mockResolvedValue(teamEnrollment);
      mockPrisma.scheduleTemplate.findUnique.mockResolvedValue({ id: 'tmpl_1' });
      mockPrisma.enrollment.update.mockResolvedValue({ ...teamEnrollment, status: ENROLLMENT_STATUS.ACTIVE });
      mockPrisma.taskDefinition.findMany.mockResolvedValue([]);
      mockPrisma.team.update.mockRejectedValue(new Error('DB Foreign key constraint violation on team'));

      const result = await enrollmentService.activateEnrollmentEngine('enr_team_err');

      expect(result).toBeDefined();
      expect(result.status).toBe(ENROLLMENT_STATUS.ACTIVE);
    });
  });

  describe('Email Resilience', () => {
    it('should not throw or abort transaction if email dispatch fails', async () => {
      const enrollment = {
        id: 'enr_email_err',
        status: ENROLLMENT_STATUS.PENDING_PAYMENT,
        scheduleTemplateId: 'tmpl_1',
        user: { email: 'student@example.com', name: 'Student' },
      };

      mockPrisma.enrollment.findUnique.mockResolvedValue(enrollment);
      mockPrisma.scheduleTemplate.findUnique.mockResolvedValue({ id: 'tmpl_1' });
      mockPrisma.enrollment.update.mockResolvedValue({ ...enrollment, status: ENROLLMENT_STATUS.ACTIVE });
      mockPrisma.taskDefinition.findMany.mockResolvedValue([]);
      mockEmailFn.mockRejectedValue(new Error('SMTP connection timed out'));

      const result = await enrollmentService.activateEnrollmentEngine('enr_email_err');

      expect(result.status).toBe(ENROLLMENT_STATUS.ACTIVE);
      expect(mockEmailFn).toHaveBeenCalled();
    });
  });

  describe('Standalone Export Backward Compatibility', () => {
    it('should allow invoking activateEnrollmentEngine as standalone function with custom options', async () => {
      const enrollment = {
        id: 'enr_standalone_01',
        status: ENROLLMENT_STATUS.PENDING_PAYMENT,
        user: { email: 'direct@test.com', name: 'Direct User' },
      };

      mockPrisma.enrollment.findUnique.mockResolvedValue(enrollment);
      mockPrisma.scheduleTemplate.findFirst.mockResolvedValue(null);
      mockPrisma.enrollment.update.mockResolvedValue({ ...enrollment, status: ENROLLMENT_STATUS.ACTIVE });

      const customEmailFn = jest.fn().mockResolvedValue(true);
      const result = await activateEnrollmentEngine('enr_standalone_01', {
        prisma: mockPrisma,
        sendEmailFn: customEmailFn,
      });

      expect(result.status).toBe(ENROLLMENT_STATUS.ACTIVE);
      expect(customEmailFn).toHaveBeenCalledWith(
        'direct@test.com',
        'Direct User',
        'enr_standalone_01',
        '0'
      );
    });
  });
});
