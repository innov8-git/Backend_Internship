'use strict';

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

/**
 * One-time idempotent backfill script:
 * 1. Seeds default PlatformSetting `group_discount_percent = 10` if missing.
 * 2. Backfills `targetSize` and `paidAt` on existing Team rows.
 * 3. Reconciles parallel open tasks for all existing ACTIVE teams.
 */
const { prisma } = require('../src/database');
const { TEAM_STATUS, MEMBER_STATUS } = require('../src/common/constants');
const {
  GROUP_DISCOUNT_KEY,
  DEFAULT_GROUP_DISCOUNT_PERCENT,
  MIN_TEAM_SIZE,
  MAX_TEAM_SIZE,
  normalizeCollegeName,
} = require('../src/modules/settings/platform-settings.service');
const { reconcileTaskUnlocks } = require('../src/modules/tasks/services/task-unlock.service');

async function main() {
  // 1. Ensure default group discount setting exists
  await prisma.platformSetting.upsert({
    where: { key: GROUP_DISCOUNT_KEY },
    create: {
      key: GROUP_DISCOUNT_KEY,
      value: { percent: DEFAULT_GROUP_DISCOUNT_PERCENT },
    },
    update: {},
  });

  // 1b. Ensure at least one TermsVersion row exists so /enroll checkout never 404s
  const existingTerms = await prisma.termsVersion.findFirst({ orderBy: { version: 'desc' } });
  if (!existingTerms) {
    await prisma.termsVersion.upsert({
      where: { version: 1 },
      update: {},
      create: {
        version: 1,
        content:
          '# Terms and Conditions (v1)\n\nWelcome to the ALFRE Internship Portal. By enrolling in an individual or group internship program, you agree to complete your assigned tasks with academic integrity, uphold same-college eligibility for group projects, and follow all milestone review guidelines. For group enrollments, the Team Leader makes one consolidated upfront payment covering all team seats with the applicable group discount; teammates join at ₹0.',
        publishedAt: new Date(),
      },
    });
  }

  // 2. Backfill existing teams
  const teams = await prisma.team.findMany({
    include: {
      leader: { select: { college: true } },
      members: { select: { status: true } },
    },
  });

  let updatedTeams = 0;
  let unlockedTotal = 0;

  for (const team of teams) {
    const activeCount = team.members.filter((m) =>
      [MEMBER_STATUS.JOINED, MEMBER_STATUS.INVITED].includes(m.status),
    ).length;
    const targetSize = Math.max(MIN_TEAM_SIZE, Math.min(MAX_TEAM_SIZE, activeCount || MIN_TEAM_SIZE));
    const college = team.college || team.leader?.college || '';
    const collegeNormalized = normalizeCollegeName(college);

    const updateData = {};
    if (!team.targetSize || team.targetSize < MIN_TEAM_SIZE) {
      updateData.targetSize = targetSize;
    }
    if (!team.college && college) {
      updateData.college = college;
      updateData.collegeNormalized = collegeNormalized;
    }
    if (team.status === TEAM_STATUS.ACTIVE && !team.paidAt) {
      updateData.paidAt = team.updatedAt || team.createdAt || new Date();
    }

    if (Object.keys(updateData).length > 0) {
      await prisma.team.update({ where: { id: team.id }, data: updateData });
      updatedTeams += 1;
    }

    if (team.status === TEAM_STATUS.ACTIVE) {
      const result = await reconcileTaskUnlocks({ teamId: team.id });
      unlockedTotal += result.unlockedIds.length;
    }
  }

  console.log(
    `[reconcile-team-tasks] Done. Checked ${teams.length} teams, updated ${updatedTeams}, unlocked ${unlockedTotal} tasks.`,
  );
}

main()
  .catch((err) => {
    console.error('[reconcile-team-tasks] Failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
