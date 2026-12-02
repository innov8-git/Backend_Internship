'use strict';

jest.mock('../../src/modules/audit-log/audit-log.service', () => ({
  addAudit: jest.fn().mockResolvedValue(null),
}));

const {
  normalizeCollegeName,
  getGroupDiscountPercent,
  setGroupDiscountPercent,
  calculateGroupPricing,
  DEFAULT_GROUP_DISCOUNT_PERCENT,
  MIN_TEAM_SIZE,
  MAX_TEAM_SIZE,
} = require('../../src/modules/settings/platform-settings.service');
const {
  reconcileTaskUnlocks,
  getTeamConcurrencyInfo,
} = require('../../src/modules/tasks/services/task-unlock.service');
const {
  calculateCommissionPaise,
  recordTpoEarningForPayment,
} = require('../../src/modules/tpo/services/tpo-earnings.service');
const { EnrollmentService } = require('../../src/modules/enrollment/services/enrollment.service');
const {
  TASK_STATUS,
  TEAM_STATUS,
  MEMBER_STATUS,
  ENROLLMENT_STATUS,
  PAYMENT_STATUS,
  SCHEDULE_STATUS,
  TPO_COMMISSION_TYPE,
} = require('../../src/common/constants');

function makeTaskProgressRows(count, { teamId = 'team-1', enrollmentId = 'enr-1', statuses = [] } = {}) {
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    const seq = i + 1;
    const taskId = `task-${seq}`;
    const prevTaskId = i > 0 ? `task-${i}` : null;
    rows.push({
      id: `prog-${seq}`,
      enrollmentId,
      teamId,
      taskId,
      status: statuses[i] || TASK_STATUS.LOCKED,
      task: {
        id: taskId,
        sequence: seq,
        title: `Task ${seq}`,
        prerequisiteTaskIds: prevTaskId ? [prevTaskId] : [],
      },
    });
  }
  return rows;
}

describe('Group Discount, Same-College, Pay-First & Parallel Task Allocation', () => {
  describe('Platform Settings & Option A Group Pricing', () => {
    test('enforces 2–5 team size bounds including leader', () => {
      expect(MIN_TEAM_SIZE).toBe(2);
      expect(MAX_TEAM_SIZE).toBe(5);
      expect(DEFAULT_GROUP_DISCOUNT_PERCENT).toBe(10);
    });

    test('normalizes college names across casing, dots, commas, and whitespace', () => {
      expect(normalizeCollegeName('M.I.T., Pune')).toBe('mit pune');
      expect(normalizeCollegeName('  mit   pune ')).toBe('mit pune');
      expect(normalizeCollegeName('COEP - Technological University')).toBe(
        'coep technological university',
      );
      expect(normalizeCollegeName('COEP Technological University')).toBe(
        'coep technological university',
      );
    });

    test('Option A pricing: applies 10% group discount when plan discount is 0%', () => {
      const res = calculateGroupPricing({
        unitBasePrice: 200000, // ₹2,000
        planDiscountPercent: 0,
        groupDiscountPercent: 10,
        seatCount: 4,
      });

      expect(res.totalBasePrice).toBe(800000);
      expect(res.groupSubtotal).toBe(800000);
      expect(res.groupSavings).toBe(80000);
      expect(res.payableAmount).toBe(720000); // ₹7,200
      expect(res.effectivePerMember).toBe(180000); // ₹1,800/member
    });

    test('Option A pricing: stacks extra group discount ON TOP of plan discount so group is always cheaper than solo', () => {
      const res = calculateGroupPricing({
        unitBasePrice: 200000, // ₹2,000
        planDiscountPercent: 15, // solo pays ₹1,700
        groupDiscountPercent: 10, // extra 10% off ₹1,700 -> ₹1,530
        seatCount: 5,
      });

      expect(res.unitIndividualPrice).toBe(170000);
      expect(res.groupSubtotal).toBe(850000);
      expect(res.payableAmount).toBe(765000); // ₹7,650 for 5 members
      expect(res.effectivePerMember).toBe(153000); // ₹1,530 < ₹1,700 solo
      expect(res.effectivePerMember).toBeLessThan(res.unitIndividualPrice);
    });

    test('reads default 10% when setting missing and updates via admin validation (0..90%)', async () => {
      const mockDb = {
        platformSetting: {
          findUnique: jest.fn().mockResolvedValue(null),
          upsert: jest.fn().mockResolvedValue({
            key: 'group_discount_percent',
            value: { percent: 15 },
            updatedAt: new Date(),
            updatedBy: 'admin-1',
          }),
        },
      };

      expect(await getGroupDiscountPercent(mockDb)).toBe(10);

      const updated = await setGroupDiscountPercent(15, { actorId: 'admin-1', db: mockDb });
      expect(updated.groupDiscountPercent).toBe(15);

      await expect(setGroupDiscountPercent(-5, { actorId: 'admin-1', db: mockDb })).rejects.toThrow();
      await expect(setGroupDiscountPercent(95, { actorId: 'admin-1', db: mockDb })).rejects.toThrow();
    });
  });

  describe('Task Unlocking Engine (Individual vs Option B Team Sliding Window)', () => {
    test('individual enrollment opens strictly 1 task at a time via prerequisites', async () => {
      const rows = makeTaskProgressRows(5, { teamId: null });
      const mockDb = {
        taskProgress: {
          findMany: jest.fn().mockImplementation(async () => rows),
          update: jest.fn().mockImplementation(async ({ where, data }) => {
            const match = rows.find((r) => r.id === where.id);
            match.status = data.status;
            return match;
          }),
        },
      };

      const initial = await reconcileTaskUnlocks({ enrollmentId: 'enr-1', teamId: null, db: mockDb });
      expect(initial.mode).toBe('PREREQUISITE');
      expect(initial.unlockedIds).toEqual(['prog-1']);
      expect(rows.map((r) => r.status)).toEqual([
        TASK_STATUS.AVAILABLE,
        TASK_STATUS.LOCKED,
        TASK_STATUS.LOCKED,
        TASK_STATUS.LOCKED,
        TASK_STATUS.LOCKED,
      ]);

      // Submitting Task 1 does NOT unlock Task 2 for solo student
      rows[0].status = TASK_STATUS.SUBMITTED;
      const onSubmit = await reconcileTaskUnlocks({ enrollmentId: 'enr-1', teamId: null, db: mockDb });
      expect(onSubmit.unlockedIds).toEqual([]);

      // Approving Task 1 unlocks Task 2
      rows[0].status = TASK_STATUS.APPROVED;
      const onApprove = await reconcileTaskUnlocks({ enrollmentId: 'enr-1', teamId: null, db: mockDb });
      expect(onApprove.unlockedIds).toEqual(['prog-2']);
    });

    test('active team of 4 opens 4 tasks initially, unlocks Task 5 immediately on SUBMITTED (Option B), and respects 2*K anti-spam cap', async () => {
      const rows = makeTaskProgressRows(12);
      const mockDb = {
        team: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'team-1',
            status: TEAM_STATUS.ACTIVE,
            targetSize: 4,
            parallelTaskLimit: null,
            paidAt: new Date(),
            members: [
              { id: 'm1', userId: 'u1' },
              { id: 'm2', userId: 'u2' },
              { id: 'm3', userId: 'u3' },
              { id: 'm4', userId: 'u4' },
            ],
          }),
        },
        taskProgress: {
          findMany: jest.fn().mockImplementation(async () => rows),
          update: jest.fn().mockImplementation(async ({ where, data }) => {
            const match = rows.find((r) => r.id === where.id);
            match.status = data.status;
            return match;
          }),
        },
      };

      // Initial unlock: 4 open tasks
      const init = await reconcileTaskUnlocks({ teamId: 'team-1', db: mockDb });
      expect(init.limit).toBe(4);
      expect(init.unapprovedCap).toBe(8);
      expect(init.unlockedIds).toEqual(['prog-1', 'prog-2', 'prog-3', 'prog-4']);

      // All 4 start -> Member 2 submits Task 2 (out of order) -> Task 5 opens immediately!
      rows[0].status = TASK_STATUS.IN_PROGRESS;
      rows[1].status = TASK_STATUS.SUBMITTED;
      rows[2].status = TASK_STATUS.IN_PROGRESS;
      rows[3].status = TASK_STATUS.IN_PROGRESS;

      const afterSubmit1 = await reconcileTaskUnlocks({ teamId: 'team-1', db: mockDb });
      expect(afterSubmit1.unlockedIds).toEqual(['prog-5']);
      expect(rows[4].status).toBe(TASK_STATUS.AVAILABLE);

      // Submit 3 more tasks (total 4 SUBMITTED + 4 workable = 8 unapproved = 2*K cap)
      rows[0].status = TASK_STATUS.SUBMITTED;
      rows[2].status = TASK_STATUS.SUBMITTED;
      rows[3].status = TASK_STATUS.SUBMITTED;
      const fillToCap = await reconcileTaskUnlocks({ teamId: 'team-1', db: mockDb });
      expect(fillToCap.unlockedIds).toEqual(['prog-6', 'prog-7', 'prog-8']);

      // Now 4 SUBMITTED + 4 AVAILABLE = 8 (at 2*K cap). Submitting Task 5 must NOT unlock Task 9!
      rows[4].status = TASK_STATUS.SUBMITTED;
      const atCap = await reconcileTaskUnlocks({ teamId: 'team-1', db: mockDb });
      expect(atCap.unlockedIds).toEqual([]);
      expect(rows[8].status).toBe(TASK_STATUS.LOCKED);

      // Trainer approves Task 2 -> unapproved drops from 8 to 7 -> Task 9 unlocks immediately!
      rows[1].status = TASK_STATUS.APPROVED;
      const afterApprove = await reconcileTaskUnlocks({ teamId: 'team-1', db: mockDb });
      expect(afterApprove.unlockedIds).toEqual(['prog-9']);
    });

    test('Pay-First dynamic scaling: opens 1 -> 2 -> 3 -> 5 tasks as teammates accept invites', async () => {
      const rows = makeTaskProgressRows(8);
      let joinedCount = 1;
      const mockDb = {
        team: {
          findUnique: jest.fn().mockImplementation(async () => ({
            id: 'team-1',
            status: TEAM_STATUS.ACTIVE,
            targetSize: 5,
            parallelTaskLimit: null,
            paidAt: new Date(),
            members: Array.from({ length: joinedCount }, (_, idx) => ({
              id: `m-${idx + 1}`,
              userId: `u-${idx + 1}`,
            })),
          })),
        },
        taskProgress: {
          findMany: jest.fn().mockImplementation(async () => rows),
          update: jest.fn().mockImplementation(async ({ where, data }) => {
            const match = rows.find((r) => r.id === where.id);
            match.status = data.status;
            return match;
          }),
        },
      };

      const step1 = await reconcileTaskUnlocks({ teamId: 'team-1', db: mockDb });
      expect(step1.unlockedIds).toEqual(['prog-1']);

      joinedCount = 2;
      const step2 = await reconcileTaskUnlocks({ teamId: 'team-1', db: mockDb });
      expect(step2.unlockedIds).toEqual(['prog-2']);

      joinedCount = 5;
      const step5 = await reconcileTaskUnlocks({ teamId: 'team-1', db: mockDb });
      expect(step5.unlockedIds).toEqual(['prog-3', 'prog-4', 'prog-5']);
    });

    test('never re-locks open tasks on CHANGES_REQUESTED and respects leader parallelTaskLimit override', async () => {
      const rows = makeTaskProgressRows(6, {
        statuses: [
          TASK_STATUS.CHANGES_REQUESTED,
          TASK_STATUS.IN_PROGRESS,
          TASK_STATUS.IN_PROGRESS,
          TASK_STATUS.LOCKED,
          TASK_STATUS.LOCKED,
          TASK_STATUS.LOCKED,
        ],
      });
      const mockDb = {
        team: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'team-1',
            status: TEAM_STATUS.ACTIVE,
            targetSize: 4,
            parallelTaskLimit: 2,
            paidAt: new Date(),
            members: [
              { id: 'm1', userId: 'u1' },
              { id: 'm2', userId: 'u2' },
              { id: 'm3', userId: 'u3' },
              { id: 'm4', userId: 'u4' },
            ],
          }),
        },
        taskProgress: {
          findMany: jest.fn().mockImplementation(async () => rows),
          update: jest.fn(),
        },
      };

      const info = await getTeamConcurrencyInfo('team-1', mockDb);
      expect(info.effectiveLimit).toBe(2);

      // workableCount is 3 (> 2): must NOT re-lock any task and must NOT unlock Task 4
      const res = await reconcileTaskUnlocks({ teamId: 'team-1', db: mockDb });
      expect(res.unlockedIds).toEqual([]);
      expect(mockDb.taskProgress.update).not.toHaveBeenCalled();
    });

    test('handles fewer project tasks than team size cleanly without error', async () => {
      const rows = makeTaskProgressRows(3);
      const mockDb = {
        team: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'team-1',
            status: TEAM_STATUS.ACTIVE,
            targetSize: 5,
            parallelTaskLimit: null,
            paidAt: new Date(),
            members: [1, 2, 3, 4, 5].map((n) => ({ id: `m${n}`, userId: `u${n}` })),
          }),
        },
        taskProgress: {
          findMany: jest.fn().mockImplementation(async () => rows),
          update: jest.fn().mockImplementation(async ({ where, data }) => {
            const match = rows.find((r) => r.id === where.id);
            match.status = data.status;
            return match;
          }),
        },
      };

      const res = await reconcileTaskUnlocks({ teamId: 'team-1', db: mockDb });
      expect(res.unlockedIds).toEqual(['prog-1', 'prog-2', 'prog-3']);
    });
  });

  describe('Full-Team TPO Referral Commission', () => {
    test('multiplies FIXED commission by seatCount and applies PERCENTAGE to full consolidated payment', async () => {
      expect(calculateCommissionPaise(720000, TPO_COMMISSION_TYPE.PERCENTAGE, 1000, 4)).toBe(72000);
      expect(calculateCommissionPaise(720000, TPO_COMMISSION_TYPE.FIXED, 20000, 4)).toBe(80000);

      const mockDb = {
        tpoEarning: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockImplementation(async ({ data }) => ({ id: 'earn-1', ...data })),
        },
        enrollment: {
          findUnique: jest.fn().mockResolvedValue({
            priceSnapshot: { seatCount: 4 },
          }),
        },
        tpo: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'tpo-1',
            referralCode: 'TPO-MIT-01',
            commissionType: TPO_COMMISSION_TYPE.FIXED,
            commissionValue: 25000,
          }),
        },
      };

      const earning = await recordTpoEarningForPayment(mockDb, {
        enrollmentId: 'enr-leader',
        paymentId: 'pay-team-1',
        studentId: 'leader-1',
        paymentAmountPaise: 720000,
        explicitTpoId: 'tpo-1',
      });

      expect(earning.earnedAmountPaise).toBe(100000); // 25000 * 4 seats
    });
  });

  describe('EnrollmentService Pay-First Multi-Member Activation', () => {
    test('activates leader + already-joined teammates and unlocks K parallel tasks on payment', async () => {
      const progressRows = [];
      const createdEnrollments = [];

      const mockPrisma = {
        enrollment: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'enr-leader',
            userId: 'u-leader',
            teamId: 'team-1',
            planId: 'plan-1',
            status: ENROLLMENT_STATUS.PENDING_PAYMENT,
            scheduleTemplateId: 'tmpl-1',
            priceSnapshot: { seatCount: 4, payableAmount: 720000, unitBasePrice: 200000, groupDiscountPercent: 10 },
            plan: { id: 'plan-1', designationId: 'd1', domainId: 'dom1', durationMonths: 3 },
            user: { id: 'u-leader', name: 'Asha', email: 'asha@gmail.com' },
          }),
          findFirst: jest.fn().mockResolvedValue(null),
          update: jest.fn().mockResolvedValue({
            id: 'enr-leader',
            userId: 'u-leader',
            teamId: 'team-1',
            planId: 'plan-1',
            status: ENROLLMENT_STATUS.ACTIVE,
            paymentStatus: PAYMENT_STATUS.SUCCESS,
            scheduleTemplateId: 'tmpl-1',
            scheduleVersion: 1,
            priceSnapshot: { seatCount: 4, payableAmount: 720000, unitBasePrice: 200000, groupDiscountPercent: 10 },
            user: { id: 'u-leader', name: 'Asha', email: 'asha@gmail.com' },
          }),
          create: jest.fn().mockImplementation(async ({ data }) => {
            const row = { id: `enr-${data.userId}`, ...data };
            createdEnrollments.push(row);
            return row;
          }),
        },
        scheduleTemplate: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'tmpl-1',
            version: 1,
            status: SCHEDULE_STATUS.PUBLISHED,
          }),
        },
        team: {
          update: jest.fn().mockResolvedValue({
            id: 'team-1',
            name: 'Byte Builders',
            leaderId: 'u-leader',
            planId: 'plan-1',
            targetSize: 4,
            status: TEAM_STATUS.ACTIVE,
            paidAt: new Date(),
          }),
          findUnique: jest.fn().mockResolvedValue({
            id: 'team-1',
            status: TEAM_STATUS.ACTIVE,
            targetSize: 4,
            parallelTaskLimit: null,
            paidAt: new Date(),
            members: [
              { id: 'tm-1', userId: 'u-leader' },
              { id: 'tm-2', userId: 'u-mate-1' },
            ],
          }),
        },
        teamMember: {
          findMany: jest.fn().mockResolvedValue([
            { id: 'tm-1', userId: 'u-leader', status: MEMBER_STATUS.JOINED },
            { id: 'tm-2', userId: 'u-mate-1', status: MEMBER_STATUS.JOINED, termsAcceptedVersion: 1 },
          ]),
        },
        taskDefinition: {
          findMany: jest.fn().mockResolvedValue([
            { id: 't1', sequence: 1, prerequisiteTaskIds: [] },
            { id: 't2', sequence: 2, prerequisiteTaskIds: ['t1'] },
            { id: 't3', sequence: 3, prerequisiteTaskIds: ['t2'] },
          ]),
        },
        taskProgress: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockImplementation(async ({ data }) => {
            const row = {
              id: `tp-${data.taskId}`,
              ...data,
              task: { id: data.taskId, sequence: Number(data.taskId.slice(1)) },
            };
            progressRows.push(row);
            return row;
          }),
          findMany: jest.fn().mockImplementation(async () => progressRows),
          update: jest.fn().mockImplementation(async ({ where, data }) => {
            const match = progressRows.find((r) => r.id === where.id);
            match.status = data.status;
            return match;
          }),
        },
      };

      const service = new EnrollmentService({
        prisma: mockPrisma,
        emailService: { sendPaymentSuccessEmail: jest.fn().mockResolvedValue(true) },
      });

      await service.activateEnrollmentEngine('enr-leader');

      // Teammate who already joined gets an ACTIVE enrollment covered by leader
      expect(createdEnrollments).toHaveLength(1);
      expect(createdEnrollments[0].userId).toBe('u-mate-1');
      expect(createdEnrollments[0].status).toBe(ENROLLMENT_STATUS.ACTIVE);
      expect(createdEnrollments[0].priceSnapshot.coveredByLeaderPayment).toBe(true);
      expect(createdEnrollments[0].priceSnapshot.payableAmount).toBe(0);

      // 2 joined members -> 2 tasks unlocked, 3rd stays LOCKED
      expect(progressRows.map((p) => p.status)).toEqual([
        TASK_STATUS.AVAILABLE,
        TASK_STATUS.AVAILABLE,
        TASK_STATUS.LOCKED,
      ]);
    });
  });
});
