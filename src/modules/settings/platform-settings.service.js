'use strict';

const { prisma: defaultPrisma } = require('../../database');
const { ApiError } = require('../../utils');
const { addAudit } = require('../audit-log/audit-log.service');

const GROUP_DISCOUNT_KEY = 'group_discount_percent';
const DEFAULT_GROUP_DISCOUNT_PERCENT = 10;
const MIN_GROUP_DISCOUNT_PERCENT = 0;
const MAX_GROUP_DISCOUNT_PERCENT = 90;

const MIN_TEAM_SIZE = 2;
const MAX_TEAM_SIZE = 5; // including team leader
const MAX_INVITES_PER_REQUEST = MAX_TEAM_SIZE - 1;

/**
 * Canonicalizes a college / university name for same-college matching.
 * e.g. "M.I.T., Pune" and "mit  pune" -> "mit pune"
 */
function normalizeCollegeName(raw) {
  if (raw === null || raw === undefined) return '';
  return String(raw)
    .trim()
    .toLowerCase()
    .replace(/[.'"]+/g, '')
    .replace(/[,\-&()/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Reads the admin-configured overall group discount percentage (0..90).
 * Falls back gracefully to DEFAULT_GROUP_DISCOUNT_PERCENT (10) if not yet seeded.
 */
async function getGroupDiscountPercent(db = defaultPrisma) {
  try {
    if (!db?.platformSetting || typeof db.platformSetting.findUnique !== 'function') {
      return DEFAULT_GROUP_DISCOUNT_PERCENT;
    }
    const row = await db.platformSetting.findUnique({
      where: { key: GROUP_DISCOUNT_KEY },
    });
    if (!row) return DEFAULT_GROUP_DISCOUNT_PERCENT;
    const raw =
      typeof row.value === 'number'
        ? row.value
        : typeof row.value === 'object' && row.value !== null
          ? Number(row.value.percent ?? row.value.value)
          : Number(row.value);
    if (!Number.isFinite(raw) || raw < MIN_GROUP_DISCOUNT_PERCENT || raw > MAX_GROUP_DISCOUNT_PERCENT) {
      return DEFAULT_GROUP_DISCOUNT_PERCENT;
    }
    return raw;
  } catch {
    return DEFAULT_GROUP_DISCOUNT_PERCENT;
  }
}

/**
 * Updates the overall group registration discount percentage (Admin only).
 */
async function setGroupDiscountPercent(rawPercent, { actorId = null, ip = null, db = defaultPrisma } = {}) {
  const numeric = Number(rawPercent);
  if (
    rawPercent === '' ||
    rawPercent === null ||
    rawPercent === undefined ||
    !Number.isFinite(numeric) ||
    numeric < MIN_GROUP_DISCOUNT_PERCENT ||
    numeric > MAX_GROUP_DISCOUNT_PERCENT
  ) {
    throw ApiError.validationError([
      {
        field: 'groupDiscountPercent',
        message: `Group discount must be a number between ${MIN_GROUP_DISCOUNT_PERCENT} and ${MAX_GROUP_DISCOUNT_PERCENT}.`,
      },
    ]);
  }

  const rounded = Math.round(numeric * 100) / 100;
  const previous = await getGroupDiscountPercent(db);

  const saved = await db.platformSetting.upsert({
    where: { key: GROUP_DISCOUNT_KEY },
    create: {
      key: GROUP_DISCOUNT_KEY,
      value: { percent: rounded },
      updatedBy: actorId || null,
    },
    update: {
      value: { percent: rounded },
      updatedBy: actorId || null,
    },
  });

  if (actorId) {
    await addAudit({
      actorId,
      action: 'GROUP_DISCOUNT_UPDATED',
      entityType: 'PlatformSetting',
      entityId: GROUP_DISCOUNT_KEY,
      before: { groupDiscountPercent: previous },
      after: { groupDiscountPercent: rounded },
      ip,
    });
  }

  return {
    groupDiscountPercent: rounded,
    updatedAt: saved.updatedAt,
    updatedBy: saved.updatedBy || null,
  };
}

/**
 * Option A consolidated group pricing (in integer paise):
 * Applies the admin-configured groupDiscountPercent ON TOP of the plan's individual discounted price,
 * guaranteeing that registering in a group is always cheaper than solo.
 */
function calculateGroupPricing({
  unitBasePrice,
  planDiscountPercent = 0,
  groupDiscountPercent = DEFAULT_GROUP_DISCOUNT_PERCENT,
  seatCount = MIN_TEAM_SIZE,
}) {
  const base = Math.max(0, Math.round(Number(unitBasePrice) || 0));
  const seats = Math.max(1, Math.round(Number(seatCount) || 1));
  const planDisc = Math.max(0, Math.min(MAX_GROUP_DISCOUNT_PERCENT, Number(planDiscountPercent) || 0));
  const groupDisc = Math.max(0, Math.min(MAX_GROUP_DISCOUNT_PERCENT, Number(groupDiscountPercent) || 0));

  const unitIndividualPrice = Math.round(base * (1 - planDisc / 100));
  const totalBasePrice = base * seats;
  const groupSubtotal = unitIndividualPrice * seats;
  const payableAmount = Math.round(groupSubtotal * (1 - groupDisc / 100));
  const groupSavings = Math.max(0, groupSubtotal - payableAmount);
  const totalSavings = Math.max(0, totalBasePrice - payableAmount);
  const effectivePerMember = Math.round(payableAmount / seats);
  const effectiveDiscountPercent =
    totalBasePrice > 0
      ? Math.round(((totalBasePrice - payableAmount) / totalBasePrice) * 10000) / 100
      : 0;

  return {
    seatCount: seats,
    unitBasePrice: base,
    planDiscountPercent: planDisc,
    unitIndividualPrice,
    totalBasePrice,
    groupSubtotal,
    groupDiscountPercent: groupDisc,
    groupSavings,
    totalSavings,
    payableAmount,
    effectivePerMember,
    effectiveDiscountPercent,
  };
}

module.exports = {
  GROUP_DISCOUNT_KEY,
  DEFAULT_GROUP_DISCOUNT_PERCENT,
  MIN_GROUP_DISCOUNT_PERCENT,
  MAX_GROUP_DISCOUNT_PERCENT,
  MIN_TEAM_SIZE,
  MAX_TEAM_SIZE,
  MAX_INVITES_PER_REQUEST,
  normalizeCollegeName,
  getGroupDiscountPercent,
  setGroupDiscountPercent,
  calculateGroupPricing,
};
