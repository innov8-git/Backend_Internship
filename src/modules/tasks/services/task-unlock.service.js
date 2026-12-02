'use strict';

const { prisma: defaultPrisma } = require('../../../database');
const { TASK_STATUS, TEAM_STATUS, MEMBER_STATUS } = require('../../../common/constants');

/**
 * Tasks a team member can currently work on (counted against concurrency window K).
 * Under Option B, SUBMITTED tasks leave the workable window immediately so the next task opens.
 */
const WORKABLE_TASK_STATUSES = [
  TASK_STATUS.AVAILABLE,
  TASK_STATUS.IN_PROGRESS,
  TASK_STATUS.CHANGES_REQUESTED,
];

/**
 * Unapproved tasks (workable + waiting for trainer review), capped at 2 * K as an anti-spam guard.
 */
const UNAPPROVED_TASK_STATUSES = [
  ...WORKABLE_TASK_STATUSES,
  TASK_STATUS.SUBMITTED,
];

const MAX_UNAPPROVED_MULTIPLIER = 2;

function parseJsonArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Computes the active concurrency settings for a team:
 * - joinedCount: count of JOINED members (minimum 1)
 * - effectiveLimit (K): min(parallelTaskLimit ?? joinedCount, joinedCount)
 * - unapprovedCap: 2 * K (up to K workable + K submitted awaiting review)
 */
async function getTeamConcurrencyInfo(teamId, db = defaultPrisma) {
  if (!teamId) return null;

  const team = await db.team.findUnique({
    where: { id: teamId },
    select: {
      id: true,
      status: true,
      targetSize: true,
      parallelTaskLimit: true,
      paidAt: true,
      members: {
        where: { status: MEMBER_STATUS.JOINED },
        select: { id: true, userId: true },
      },
    },
  });

  if (!team) return null;

  const joinedCount = Math.max(1, (team.members || []).length);
  const requestedLimit =
    team.parallelTaskLimit !== null && team.parallelTaskLimit !== undefined
      ? Math.max(1, Math.round(Number(team.parallelTaskLimit)))
      : null;
  const effectiveLimit = requestedLimit ? Math.min(requestedLimit, joinedCount) : joinedCount;
  const unapprovedCap = effectiveLimit * MAX_UNAPPROVED_MULTIPLIER;

  return {
    teamId: team.id,
    status: team.status,
    isActive: team.status === TEAM_STATUS.ACTIVE,
    targetSize: team.targetSize || joinedCount,
    joinedCount,
    parallelTaskLimit: requestedLimit,
    effectiveLimit,
    unapprovedCap,
  };
}

/**
 * Single source of truth for unlocking tasks across activation, project sync, teammate join,
 * task submission (Option B), trainer approval, and leader task-limit adjustments.
 *
 * - Individual (teamId == null): strict prerequisiteTaskIds unlocking (1 task at a time on linear templates).
 * - Active Team (teamId != null): Option B sliding window of size K with 2*K unapproved safety cap.
 *   Never re-locks tasks that are already open.
 */
async function reconcileTaskUnlocks({ enrollmentId = null, teamId = null, db = defaultPrisma } = {}) {
  if (teamId) {
    const info = await getTeamConcurrencyInfo(teamId, db);
    if (!info || !info.isActive) {
      return {
        mode: 'TEAM_CONCURRENCY',
        limit: info?.effectiveLimit || 0,
        joinedCount: info?.joinedCount || 0,
        unapprovedCap: info?.unapprovedCap || 0,
        workableCount: 0,
        unapprovedCount: 0,
        unlockedIds: [],
      };
    }

    const allProgress =
      (await db.taskProgress.findMany({
        where: { teamId },
        include: { task: true },
        orderBy: [{ task: { sequence: 'asc' } }, { createdAt: 'asc' }],
      })) || [];

    const workableCount = allProgress.filter((p) => WORKABLE_TASK_STATUSES.includes(p.status)).length;
    const unapprovedCount = allProgress.filter((p) => UNAPPROVED_TASK_STATUSES.includes(p.status)).length;
    const lockedRows = allProgress.filter((p) => p.status === TASK_STATUS.LOCKED);

    const slotsByWorkable = Math.max(0, info.effectiveLimit - workableCount);
    const slotsByCap = Math.max(0, info.unapprovedCap - unapprovedCount);
    const toUnlockCount = Math.min(slotsByWorkable, slotsByCap, lockedRows.length);

    const unlockedIds = [];
    for (let i = 0; i < toUnlockCount; i += 1) {
      const row = lockedRows[i];
      await db.taskProgress.update({
        where: { id: row.id },
        data: { status: TASK_STATUS.AVAILABLE },
      });
      unlockedIds.push(row.id);
    }

    return {
      mode: 'TEAM_CONCURRENCY',
      limit: info.effectiveLimit,
      joinedCount: info.joinedCount,
      unapprovedCap: info.unapprovedCap,
      workableCount: workableCount + unlockedIds.length,
      unapprovedCount: unapprovedCount + unlockedIds.length,
      unlockedIds,
    };
  }

  if (!enrollmentId) {
    return { mode: 'PREREQUISITE', limit: 1, unlockedIds: [] };
  }

  const allProgress =
    (await db.taskProgress.findMany({
      where: { enrollmentId },
      include: { task: true },
      orderBy: [{ task: { sequence: 'asc' } }, { createdAt: 'asc' }],
    })) || [];

  const scopeTaskIds = new Set(allProgress.map((p) => p.taskId));
  const approvedTaskIds = new Set(
    allProgress.filter((p) => p.status === TASK_STATUS.APPROVED).map((p) => p.taskId),
  );
  const lockedRows = allProgress.filter((p) => p.status === TASK_STATUS.LOCKED);

  const unlockedIds = [];
  for (const row of lockedRows) {
    const rawPrereqs = parseJsonArray(row.task?.prerequisiteTaskIds);
    const validPrereqs = rawPrereqs.filter((pid) => scopeTaskIds.has(pid));
    const allPrereqsApproved =
      validPrereqs.length === 0 || validPrereqs.every((pid) => approvedTaskIds.has(pid));

    if (allPrereqsApproved) {
      await db.taskProgress.update({
        where: { id: row.id },
        data: { status: TASK_STATUS.AVAILABLE },
      });
      unlockedIds.push(row.id);
    }
  }

  return {
    mode: 'PREREQUISITE',
    limit: 1,
    unlockedIds,
  };
}

module.exports = {
  WORKABLE_TASK_STATUSES,
  UNAPPROVED_TASK_STATUSES,
  MAX_UNAPPROVED_MULTIPLIER,
  getTeamConcurrencyInfo,
  reconcileTaskUnlocks,
};
