'use strict';

/**
 * Certificate "details" — the editable data printed on a certificate.
 *
 * While a certificate is PENDING_APPROVAL the admin can edit these fields; on "Approve & Send"
 * they are frozen into `certificate.details` so re-downloads / verification always reproduce
 * exactly what the admin approved, even if the user, plan or env changes later.
 */

const Joi = require('joi');

const SIGNATORY = Object.freeze({ name: 'Mr. Dhananjay Pisal', title: 'Director' });
const SALUTATIONS = Object.freeze(['Mr.', 'Ms.', 'Mx.', 'Dr.', '']);
const DEFAULT_COMPANY_NAME = 'Inlarge Software';
const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

function defaultCompanyName() {
  return (process.env.CERT_COMPANY_NAME || '').trim() || DEFAULT_COMPANY_NAME;
}

/** Date | string -> 'YYYY-MM-DD' (date-only, no timezone drift), or null. */
function toDateOnly(value) {
  if (!value) return null;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  // Use IST-friendly local calendar date of the server.
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function addMonths(dateOnly, months) {
  const [y, m, d] = dateOnly.split('-').map(Number);
  const date = new Date(y, m - 1 + months, d);
  return toDateOnly(date);
}

function ordinalSuffix(day) {
  const n = Number(day);
  if (n % 100 >= 11 && n % 100 <= 13) return 'th';
  switch (n % 10) {
    case 1: return 'st';
    case 2: return 'nd';
    case 3: return 'rd';
    default: return 'th';
  }
}

/** 'YYYY-MM-DD' -> { day: '12', suffix: 'th', rest: 'December 2026' } */
function ordinalDateParts(dateOnly) {
  const [y, m, d] = String(dateOnly || '').split('-').map(Number);
  if (!y || !m || !d) return null;
  return { day: String(d), suffix: ordinalSuffix(d), rest: `${MONTHS[m - 1]} ${y}` };
}

/** 'YYYY-MM-DD' -> '12th December 2026' (plain text, for emails / logs). */
function formatOrdinalDate(dateOnly) {
  const p = ordinalDateParts(dateOnly);
  return p ? `${p.day}${p.suffix} ${p.rest}` : '';
}

/** Subject pronoun for the body text, derived from the salutation the admin picked. */
function pronounFor(salutation) {
  if (salutation === 'Mr.') return 'he';
  if (salutation === 'Ms.') return 'she';
  return 'they';
}

function departmentLabel(department) {
  const value = String(department || '').trim();
  if (!value) return '';
  return /department$/i.test(value) ? value : `${value} Department`;
}

/** Initial draft built from the enrollment when all tasks are approved. */
function buildDefaultDetails({ user, enrollment }) {
  const plan = enrollment?.plan;
  const snap = enrollment?.priceSnapshot || {};
  const startDate = toDateOnly(enrollment?.activatedAt || enrollment?.createdAt) || toDateOnly(new Date());
  let endDate = toDateOnly(enrollment?.completedAt) || toDateOnly(new Date());
  if (endDate < startDate) endDate = plan?.durationMonths ? addMonths(startDate, plan.durationMonths) : startDate;

  return {
    salutation: '',
    studentName: user?.name || '',
    companyName: defaultCompanyName(),
    designation: snap.designationName || plan?.designation?.name || 'Intern',
    department: plan?.domain?.name || 'Development',
    startDate,
    endDate,
  };
}

/** Merge a (possibly partial / legacy-null) stored details object over freshly computed defaults. */
function resolveDetails(certificate) {
  const defaults = buildDefaultDetails({ user: certificate?.user, enrollment: certificate?.enrollment });
  const stored = certificate?.details && typeof certificate.details === 'object' ? certificate.details : {};
  return { ...defaults, ...stored };
}

const detailsSchema = Joi.object({
  salutation: Joi.string().valid(...SALUTATIONS).allow('').messages({
    'any.only': 'Choose Mr., Ms., Mx., Dr. or no salutation.',
  }),
  studentName: Joi.string().trim().min(2).max(80).messages({
    'string.empty': 'Student name is required.',
    'string.min': 'Student name is too short.',
  }),
  companyName: Joi.string().trim().min(2).max(80).messages({
    'string.empty': 'Company name is required.',
  }),
  designation: Joi.string().trim().min(2).max(80).messages({
    'string.empty': 'Role / designation is required.',
  }),
  department: Joi.string().trim().min(2).max(80).messages({
    'string.empty': 'Department is required.',
  }),
  startDate: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).messages({
    'string.pattern.base': 'Start date must be a valid date.',
  }),
  endDate: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).messages({
    'string.pattern.base': 'End date must be a valid date.',
  }),
}).options({ abortEarly: false, stripUnknown: true });

/**
 * Validate a partial update. Returns { value, errors } where errors is [{ field, message }].
 * Cross-field rule (end >= start) is checked against the merged result.
 */
function validateDetailsUpdate(current, patch) {
  const { value, error } = detailsSchema.validate(patch || {});
  const errors = error
    ? error.details.map((d) => ({ field: d.path.join('.'), message: d.message }))
    : [];
  const merged = { ...current, ...(value || {}) };
  if (!errors.length && merged.startDate && merged.endDate && merged.endDate < merged.startDate) {
    errors.push({ field: 'endDate', message: 'End date cannot be before the start date.' });
  }
  return { value: merged, errors };
}

/** Full validation used right before approval — every field must be present. */
function validateDetailsComplete(details) {
  const required = ['studentName', 'companyName', 'designation', 'department', 'startDate', 'endDate'];
  const errors = required
    .filter((key) => !String(details?.[key] || '').trim())
    .map((field) => ({ field, message: 'This field is required before approval.' }));
  if (!errors.length) {
    const { errors: more } = validateDetailsUpdate({}, details);
    errors.push(...more);
  }
  return errors;
}

module.exports = {
  SIGNATORY,
  SALUTATIONS,
  buildDefaultDetails,
  resolveDetails,
  validateDetailsUpdate,
  validateDetailsComplete,
  ordinalDateParts,
  formatOrdinalDate,
  pronounFor,
  departmentLabel,
  toDateOnly,
};
