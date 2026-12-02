'use strict';

process.env.NODE_ENV = 'test';

const mockTx = {
  enrollment: { findMany: jest.fn() },
  trainerAssignment: { updateMany: jest.fn(), create: jest.fn() },
  trainerChangeRequest: { update: jest.fn() },
};

const mockPrisma = {
  user: { findUnique: jest.fn(), findMany: jest.fn() },
  enrollment: { findFirst: jest.fn(), findMany: jest.fn() },
  trainerChangeRequest: {
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
  },
  notification: { create: jest.fn(), createMany: jest.fn() },
  auditLog: { create: jest.fn() },
  $transaction: jest.fn(async (cb) => cb(mockTx)),
};

jest.mock('../../src/database', () => ({ prisma: mockPrisma }));
jest.mock('../../src/modules/audit-log/audit-log.service', () => ({
  addAudit: jest.fn().mockResolvedValue({}),
}));

const request = require('supertest');
const app = require('../../src/app');
const { generateAccessToken } = require('../../src/utils');
const { invalidateAuthUserCache } = require('../../src/common/guards');

const ADMIN_ID = 'admin-1';
const STUDENT_ID = 'student-1';
const TEAMMATE_ID = 'student-2';
const OLD_TRAINER_ID = 'trainer-old';
const NEW_TRAINER_ID = 'trainer-new';

function makeAuthUser(id, roleName) {
  return {
    id,
    name: `${roleName} User`,
    email: `${roleName.toLowerCase()}@example.com`,
    status: 'ACTIVE',
    emailVerified: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    userRoles: [{ role: { name: roleName, rolePermissions: [] } }],
  };
}

function bearerFor(id, roleName) {
  const token = generateAccessToken({
    sub: id,
    email: `${roleName.toLowerCase()}@example.com`,
    roles: [roleName],
  });
  return `Bearer ${token}`;
}

describe('Trainer Change Requests (individual & team)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    invalidateAuthUserCache();
    mockPrisma.notification.create.mockResolvedValue({ id: 'notif-1' });
    mockPrisma.notification.createMany.mockResolvedValue({ count: 1 });
  });

  describe('POST /api/v1/enrollments/change-trainer-request', () => {
    test('rejects PENDING_PAYMENT and CANCELLED enrollments', async () => {
      for (const status of ['PENDING_PAYMENT', 'CANCELLED']) {
        invalidateAuthUserCache();
        mockPrisma.user.findUnique.mockResolvedValueOnce(makeAuthUser(STUDENT_ID, 'STUDENT'));
        mockPrisma.enrollment.findFirst.mockResolvedValueOnce({
          id: 'enr-1',
          userId: STUDENT_ID,
          status,
          trainerAssignments: [],
          team: null,
        });

        const res = await request(app)
          .post('/api/v1/enrollments/change-trainer-request')
          .set('Authorization', bearerFor(STUDENT_ID, 'STUDENT'))
          .send({
            enrollmentId: 'enr-1',
            reason: 'Need a trainer aligned with backend schedule.',
            mobile: '9876543210',
          });

        expect(res.status).toBe(422);
        expect(res.body.error.code).toBe('ENROLLMENT_NOT_ACTIVE');
        expect(mockPrisma.trainerChangeRequest.create).not.toHaveBeenCalled();
      }
    });

    test('records team currentTrainerId when submitted for an ACTIVE team enrollment', async () => {
      mockPrisma.user.findUnique.mockResolvedValueOnce(makeAuthUser(STUDENT_ID, 'STUDENT'));
      mockPrisma.enrollment.findFirst.mockResolvedValueOnce({
        id: 'enr-team-1',
        userId: STUDENT_ID,
        teamId: 'team-1',
        status: 'ACTIVE',
        trainerAssignments: [],
        team: {
          id: 'team-1',
          trainerAssignments: [{ trainerId: OLD_TRAINER_ID }],
        },
      });
      mockPrisma.trainerChangeRequest.findFirst.mockResolvedValueOnce(null);
      mockPrisma.trainerChangeRequest.create.mockResolvedValueOnce({
        id: 'req-1',
        status: 'PENDING',
      });

      const res = await request(app)
        .post('/api/v1/enrollments/change-trainer-request')
        .set('Authorization', bearerFor(STUDENT_ID, 'STUDENT'))
        .send({
          enrollmentId: 'enr-team-1',
          reason: 'Team needs a mentor available during evening hours.',
          mobile: '9876543210',
        });

      expect(res.status).toBe(200);
      expect(mockPrisma.trainerChangeRequest.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          studentId: STUDENT_ID,
          enrollmentId: 'enr-team-1',
          currentTrainerId: OLD_TRAINER_ID,
          status: 'PENDING',
        }),
      });
    });
  });

  describe('GET /api/v1/admin/trainer-change-requests', () => {
    test('resolves currentTrainerName from team assignment or stored currentTrainerId', async () => {
      mockPrisma.user.findUnique.mockResolvedValueOnce(makeAuthUser(ADMIN_ID, 'ADMIN'));
      mockPrisma.trainerChangeRequest.count.mockResolvedValueOnce(1);
      mockPrisma.trainerChangeRequest.findMany.mockResolvedValueOnce([
        {
          id: 'req-1',
          studentId: STUDENT_ID,
          enrollmentId: 'enr-team-1',
          currentTrainerId: null,
          reason: 'Schedule mismatch with team mentor.',
          mobile: '9876543210',
          status: 'PENDING',
          newTrainerId: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          student: { id: STUDENT_ID, name: 'Asha', email: 'asha@example.com', phone: null, avatarUrl: null },
          enrollment: {
            teamId: 'team-1',
            trainerAssignments: [],
            team: {
              trainerAssignments: [
                { trainerId: OLD_TRAINER_ID, trainer: { id: OLD_TRAINER_ID, name: 'Old Mentor', email: 'old@example.com' } },
              ],
            },
          },
          resolvedBy: null,
        },
      ]);

      const res = await request(app)
        .get('/api/v1/admin/trainer-change-requests')
        .set('Authorization', bearerFor(ADMIN_ID, 'ADMIN'));

      expect(res.status).toBe(200);
      expect(res.body.data.items[0]).toMatchObject({
        _id: 'req-1',
        teamId: 'team-1',
        currentTrainerId: OLD_TRAINER_ID,
        currentTrainerName: 'Old Mentor',
      });
    });
  });

  describe('PATCH /api/v1/admin/trainer-change-requests/:id', () => {
    test('updates team trainerAssignment and deactivates old team/enrollment assignments on APPROVED', async () => {
      mockPrisma.user.findUnique
        .mockResolvedValueOnce(makeAuthUser(ADMIN_ID, 'ADMIN'))
        .mockResolvedValueOnce({
          id: NEW_TRAINER_ID,
          name: 'New Mentor',
          status: 'ACTIVE',
          trainerProfile: { isApproved: true },
          userRoles: [{ role: { name: 'TRAINER' } }],
        });

      mockPrisma.trainerChangeRequest.findUnique.mockResolvedValueOnce({
        id: 'req-1',
        studentId: STUDENT_ID,
        enrollmentId: 'enr-team-1',
        currentTrainerId: OLD_TRAINER_ID,
        status: 'PENDING',
        student: { id: STUDENT_ID, name: 'Asha' },
        enrollment: {
          id: 'enr-team-1',
          teamId: 'team-1',
          status: 'IN_PROGRESS',
          trainerAssignments: [],
          team: {
            id: 'team-1',
            name: 'Alpha Squad',
            status: 'ACTIVE',
            members: [{ userId: STUDENT_ID }, { userId: TEAMMATE_ID }],
            trainerAssignments: [{ id: 'ta-old', trainerId: OLD_TRAINER_ID, active: true }],
          },
        },
      });

      mockTx.enrollment.findMany.mockResolvedValueOnce([
        { id: 'enr-team-1' },
        { id: 'enr-team-2' },
      ]);
      mockTx.trainerAssignment.updateMany.mockResolvedValueOnce({ count: 1 });
      mockTx.trainerAssignment.create.mockResolvedValueOnce({
        id: 'ta-new',
        trainerId: NEW_TRAINER_ID,
        enrollmentId: null,
        teamId: 'team-1',
      });
      mockTx.trainerChangeRequest.update.mockResolvedValueOnce({ id: 'req-1', status: 'APPROVED' });

      const res = await request(app)
        .patch('/api/v1/admin/trainer-change-requests/req-1')
        .set('Authorization', bearerFor(ADMIN_ID, 'ADMIN'))
        .send({ status: 'APPROVED', newTrainerId: NEW_TRAINER_ID });

      expect(res.status).toBe(200);
      expect(mockTx.trainerAssignment.updateMany).toHaveBeenCalledWith({
        where: {
          active: true,
          OR: [
            { teamId: 'team-1' },
            { enrollmentId: { in: ['enr-team-1', 'enr-team-2'] } },
          ],
        },
        data: { active: false, unassignedAt: expect.any(Date) },
      });
      expect(mockTx.trainerAssignment.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          trainerId: NEW_TRAINER_ID,
          enrollmentId: null,
          teamId: 'team-1',
          active: true,
        }),
      });
      expect(mockPrisma.notification.createMany).toHaveBeenCalledWith({
        data: expect.arrayContaining([
          expect.objectContaining({ userId: STUDENT_ID, type: 'TRAINER_CHANGED' }),
          expect.objectContaining({ userId: TEAMMATE_ID, type: 'TRAINER_CHANGED' }),
        ]),
      });
    });

    test('updates enrollment assignment cleanly for individual enrollment', async () => {
      mockPrisma.user.findUnique
        .mockResolvedValueOnce(makeAuthUser(ADMIN_ID, 'ADMIN'))
        .mockResolvedValueOnce({
          id: NEW_TRAINER_ID,
          name: 'New Mentor',
          status: 'ACTIVE',
          trainerProfile: { isApproved: true },
          userRoles: [{ role: { name: 'TRAINER' } }],
        });

      mockPrisma.trainerChangeRequest.findUnique.mockResolvedValueOnce({
        id: 'req-2',
        studentId: STUDENT_ID,
        enrollmentId: 'enr-ind-1',
        currentTrainerId: OLD_TRAINER_ID,
        status: 'PENDING',
        student: { id: STUDENT_ID, name: 'Asha' },
        enrollment: {
          id: 'enr-ind-1',
          teamId: null,
          status: 'ACTIVE',
          trainerAssignments: [{ id: 'ta-old', trainerId: OLD_TRAINER_ID, active: true }],
          team: null,
        },
      });

      mockTx.trainerAssignment.updateMany.mockResolvedValueOnce({ count: 1 });
      mockTx.trainerAssignment.create.mockResolvedValueOnce({
        id: 'ta-new-ind',
        trainerId: NEW_TRAINER_ID,
        enrollmentId: 'enr-ind-1',
        teamId: null,
      });
      mockTx.trainerChangeRequest.update.mockResolvedValueOnce({ id: 'req-2', status: 'APPROVED' });

      const res = await request(app)
        .patch('/api/v1/admin/trainer-change-requests/req-2')
        .set('Authorization', bearerFor(ADMIN_ID, 'ADMIN'))
        .send({ status: 'APPROVED', newTrainerId: NEW_TRAINER_ID });

      expect(res.status).toBe(200);
      expect(mockTx.trainerAssignment.updateMany).toHaveBeenCalledWith({
        where: { enrollmentId: 'enr-ind-1', active: true },
        data: { active: false, unassignedAt: expect.any(Date) },
      });
      expect(mockTx.trainerAssignment.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          trainerId: NEW_TRAINER_ID,
          enrollmentId: 'enr-ind-1',
          teamId: null,
          active: true,
        }),
      });
    });

    test('rejects approving with the same currently assigned trainer', async () => {
      mockPrisma.user.findUnique
        .mockResolvedValueOnce(makeAuthUser(ADMIN_ID, 'ADMIN'))
        .mockResolvedValueOnce({
          id: OLD_TRAINER_ID,
          name: 'Old Mentor',
          status: 'ACTIVE',
          trainerProfile: { isApproved: true },
          userRoles: [{ role: { name: 'TRAINER' } }],
        });

      mockPrisma.trainerChangeRequest.findUnique.mockResolvedValueOnce({
        id: 'req-3',
        studentId: STUDENT_ID,
        enrollmentId: 'enr-team-1',
        currentTrainerId: OLD_TRAINER_ID,
        status: 'PENDING',
        student: { id: STUDENT_ID, name: 'Asha' },
        enrollment: {
          id: 'enr-team-1',
          teamId: 'team-1',
          status: 'ACTIVE',
          trainerAssignments: [],
          team: {
            id: 'team-1',
            name: 'Alpha Squad',
            status: 'ACTIVE',
            members: [],
            trainerAssignments: [{ id: 'ta-old', trainerId: OLD_TRAINER_ID, active: true }],
          },
        },
      });

      const res = await request(app)
        .patch('/api/v1/admin/trainer-change-requests/req-3')
        .set('Authorization', bearerFor(ADMIN_ID, 'ADMIN'))
        .send({ status: 'APPROVED', newTrainerId: OLD_TRAINER_ID });

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('SAME_TRAINER');
    });
  });
});
