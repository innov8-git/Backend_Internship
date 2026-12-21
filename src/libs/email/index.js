const nodemailer = require('nodemailer');
const config = require('../../config');
const logger = require('../logger');
const { prisma } = require('../../database');
const { getOtpEmailTemplate } = require('./templates/otp.template');
const { getWelcomeTrainerEmailTemplate } = require('./templates/welcome-trainer.template');
const { getPaymentSuccessEmailTemplate } = require('./templates/payment-success.template');
const { getPaymentFailedEmailTemplate } = require('./templates/payment-failed.template');
const { getWelcomeTpoEmailTemplate } = require('./templates/welcome-tpo.template');
const {
  getOfferLetterEmailTemplate,
  generateOfferLetterPdfBuffer,
} = require('./templates/offer-letter.template');
const { getCertificateIssuedEmailTemplate } = require('./templates/certificate-issued.template');

let transporter = null;

/**
 * Get or create the Nodemailer transporter.
 */
function getTransporter() {
  if (transporter) return transporter;

  transporter = nodemailer.createTransport({
    host: config.email.host,
    port: config.email.port,
    secure: config.email.port === 465,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
    auth: {
      user: config.email.user,
      pass: config.email.pass,
    },
  });

  return transporter;
}

/**
 * Send an email and log it to the email_jobs table.
 * @param {object} options
 * @param {string} options.to - Recipient email
 * @param {string} options.subject - Email subject
 * @param {string} options.html - HTML body
 * @param {string} [options.template] - Template name (for logging)
 * @param {string} [options.link] - Link included in email (for logging)
 * @param {object} [options.payload] - Additional payload (for logging)
 * @returns {Promise<object>} EmailJob record
 */
async function sendEmail({
  to,
  subject,
  html,
  template = 'generic',
  link = null,
  payload = null,
  attachments = null,
}) {
  // Create the email job record first
  const job = await prisma.emailJob.create({
    data: {
      to,
      template,
      subject,
      link,
      payload,
      status: 'PENDING',
    },
  });

  try {
    const transport = getTransporter();
    await transport.sendMail({
      from: config.email.from,
      to,
      subject,
      html,
      ...(Array.isArray(attachments) && attachments.length > 0 ? { attachments } : {}),
    });

    // Update job status to SENT
    await prisma.emailJob.update({
      where: { id: job.id },
      data: { status: 'SENT', sentAt: new Date() },
    });

    logger.info(`📧 Email sent to ${to}: ${subject}`);
    return { ...job, status: 'SENT', sentAt: new Date() };
  } catch (err) {
    // Update job status to FAILED
    await prisma.emailJob.update({
      where: { id: job.id },
      data: { status: 'FAILED' },
    });

    logger.error(`📧 Email failed to ${to}: ${err.message}`);
    return { ...job, status: 'FAILED', error: err.message };
  }
}

/**
 * Send an OTP code email.
 * @param {object} options
 * @param {string} options.to - Recipient email
 * @param {string} options.otp - 6-digit numeric OTP
 * @param {string} options.purpose - OTP Purpose ('REGISTRATION_VERIFY', 'LOGIN', 'PASSWORD_RESET')
 * @param {string} [options.name] - User's name
 */
async function sendOtpEmail({ to, otp, purpose, name = 'there' }) {
  const { subject, html } = getOtpEmailTemplate({ otp, purpose, name });
  return sendEmail({
    to,
    subject,
    html,
    template: `otp-${purpose.toLowerCase()}`,
    payload: { otp: '******', purpose },
  });
}

/**
 * Send a verification email.
 */
async function sendVerificationEmail(email, name, token) {
  const verifyUrl = `${config.clientUrl}/verify-email?token=${token}`;
  const html = `
    <h2>Welcome to the Internship Portal, ${name}!</h2>
    <p>Please verify your email address by clicking the link below:</p>
    <p><a href="${verifyUrl}" style="display:inline-block;padding:12px 24px;background:#4F46E5;color:white;text-decoration:none;border-radius:8px;">Verify Email</a></p>
    <p>This link will expire in 24 hours.</p>
    <p>If you didn't create an account, you can safely ignore this email.</p>
  `;
  return sendEmail({
    to: email,
    subject: 'Verify your email — Internship Portal',
    html,
    template: 'email-verification',
    link: verifyUrl,
    payload: { name },
  });
}

/**
 * Send a password reset email.
 */
async function sendPasswordResetEmail(email, name, token) {
  const resetUrl = `${config.clientUrl}/reset-password?token=${token}`;
  const html = `
    <h2>Password Reset</h2>
    <p>Hi ${name}, you requested a password reset.</p>
    <p><a href="${resetUrl}" style="display:inline-block;padding:12px 24px;background:#4F46E5;color:white;text-decoration:none;border-radius:8px;">Reset Password</a></p>
    <p>This link will expire in 1 hour. If you didn't request this, ignore this email.</p>
  `;
  return sendEmail({
    to: email,
    subject: 'Reset your password — Internship Portal',
    html,
    template: 'password-reset',
    link: resetUrl,
    payload: { name },
  });
}

/**
 * Send a welcome email to a newly created trainer with their login credentials.
 * @param {object} options
 * @param {string} options.to - Trainer email
 * @param {string} options.name - Trainer full name
 * @param {string} options.email - Trainer login email
 * @param {string} options.password - Plain-text password
 * @param {string} [options.loginUrl] - Client login URL
 */
async function sendTrainerWelcomeEmail({ to, name, email, password, loginUrl }) {
  const resolvedLoginUrl = loginUrl || `${config.clientUrl || 'http://localhost:5173'}/login`;
  const { subject, html } = getWelcomeTrainerEmailTemplate({
    name,
    email,
    password,
    loginUrl: resolvedLoginUrl,
  });

  return sendEmail({
    to,
    subject,
    html,
    template: 'welcome-trainer',
    link: resolvedLoginUrl,
    payload: { name, email },
  });
}

/**
 * Send a payment confirmation email.
 * Supports both named object arguments: { to, name, orderId, amount, planName, durationMonths, dashboardUrl }
 * and positional arguments: (to, name, orderId, amount, planName, durationMonths)
 */
async function sendPaymentSuccessEmail(arg1, arg2, arg3, arg4, arg5, arg6) {
  let to;
  let name = 'Student';
  let orderId;
  let amount;
  let planName = 'Internship Plan';
  let durationMonths;
  let dashboardUrl;

  if (typeof arg1 === 'object' && arg1 !== null) {
    to = arg1.to;
    name = arg1.name || name;
    orderId = arg1.orderId;
    amount = arg1.amount;
    planName = arg1.planName || planName;
    durationMonths = arg1.durationMonths;
    dashboardUrl = arg1.dashboardUrl;
  } else {
    to = arg1;
    name = arg2 || name;
    orderId = arg3;
    amount = arg4;
    planName = arg5 || planName;
    durationMonths = arg6;
  }

  const resolvedDashboardUrl = dashboardUrl || `${config.clientUrl || 'http://localhost:5173'}/dashboard`;
  const { subject, html } = getPaymentSuccessEmailTemplate({
    name,
    orderId,
    amount,
    planName,
    durationMonths,
    dashboardUrl: resolvedDashboardUrl,
  });

  return sendEmail({
    to,
    subject,
    html,
    template: 'payment-success',
    link: resolvedDashboardUrl,
    payload: { orderId, amount, planName },
  });
}

async function sendTpoWelcomeEmail({ to, name, college, referralCode, email, password, loginUrl }) {
  const resolvedLoginUrl = loginUrl || `${config.clientUrl || 'http://localhost:5173'}/login`;
  const { subject, html } = getWelcomeTpoEmailTemplate({
    name,
    college,
    referralCode,
    email,
    password,
    loginUrl: resolvedLoginUrl,
  });

  return sendEmail({
    to,
    subject,
    html,
    template: 'welcome-tpo',
    link: resolvedLoginUrl,
    payload: { name, email, referralCode },
  });
}

/**
 * Send a payment failed / decline guidance email.
 * Supports both named object arguments: { to, name, orderId, amount, reason, retryUrl }
 * and positional arguments: (to, name, orderId, amount, reason, retryUrl)
 */
async function sendPaymentFailedEmail(arg1, arg2, arg3, arg4, arg5, arg6) {
  let to;
  let name = 'Student';
  let orderId;
  let amount;
  let reason = 'The transaction was declined by the card issuer or issuing bank.';
  let retryUrl;

  if (typeof arg1 === 'object' && arg1 !== null) {
    to = arg1.to;
    name = arg1.name || name;
    orderId = arg1.orderId;
    amount = arg1.amount;
    reason = arg1.reason || reason;
    retryUrl = arg1.retryUrl;
  } else {
    to = arg1;
    name = arg2 || name;
    orderId = arg3;
    amount = arg4;
    reason = arg5 || reason;
    retryUrl = arg6;
  }

  const resolvedRetryUrl = retryUrl || `${config.clientUrl || 'http://localhost:5173'}/payment`;
  const { subject, html } = getPaymentFailedEmailTemplate({
    name,
    orderId,
    amount,
    reason,
    retryUrl: resolvedRetryUrl,
  });

  return sendEmail({
    to,
    subject,
    html,
    template: 'payment-failed',
    link: resolvedRetryUrl,
    payload: { orderId, amount, reason },
  });
}

/**
 * Send a certificate-issued email (optionally with the generated PDF attached).
 * Supports both an options object `{ to, name, certificateNo, details, pdfBuffer }`
 * and the legacy positional signature `(to, name, certificateNo, designationName)`.
 */
async function sendCertificateIssuedEmail(arg1, arg2, arg3, arg4) {
  let to;
  let name;
  let certificateNo;
  let details = {};
  let pdfBuffer = null;

  if (typeof arg1 === 'object' && arg1 !== null) {
    to = arg1.to;
    name = arg1.name || arg1.details?.studentName;
    certificateNo = arg1.certificateNo;
    details = arg1.details || {};
    pdfBuffer = arg1.pdfBuffer || null;
  } else {
    to = arg1;
    name = arg2;
    certificateNo = arg3;
    details = { designation: arg4 || 'Internship', studentName: arg2 };
  }

  const baseUrl = config.clientUrl || 'http://localhost:5173';
  const verifyUrl = `${baseUrl}/verify/${encodeURIComponent(certificateNo)}`;
  const portalUrl = `${baseUrl}/certificate`;

  const { subject, html } = getCertificateIssuedEmailTemplate({
    studentName: details.studentName || name || 'Graduate',
    salutation: details.salutation || '',
    certificateNo,
    companyName: details.companyName,
    designation: details.designation,
    department: details.department,
    startDate: details.startDate,
    endDate: details.endDate,
    verifyUrl,
    portalUrl,
  });

  const attachments = pdfBuffer
    ? [
        {
          filename: `Certificate-${certificateNo}.pdf`,
          content: pdfBuffer,
          contentType: 'application/pdf',
        },
      ]
    : null;

  return sendEmail({
    to,
    subject,
    html,
    template: 'certificate-issued',
    link: verifyUrl,
    payload: {
      certificateNo,
      designationName: details.designation || 'Internship',
      hasAttachment: Boolean(pdfBuffer),
    },
    attachments,
  });
}

async function sendTeamInviteEmail(to, leaderName, teamName, token, options = {}) {
  const inviteUrl = `${config.clientUrl || 'http://localhost:5173'}/team/invite/${encodeURIComponent(token)}`;
  const collegeLine = options?.college
    ? `<p><strong>College requirement:</strong> This team is for students of <strong>${options.college}</strong>.</p>`
    : '';
  const paymentLine = options?.isPaid
    ? `<p><strong>No payment required from you:</strong> Your team leader has already covered the consolidated team fee — accept the invite to join and start right away.</p>`
    : `<p><strong>No individual payment required:</strong> Your team leader handles the consolidated team payment.</p>`;
  const html = `
    <h2>You're invited to join team ${teamName}!</h2>
    <p><strong>${leaderName || 'A teammate'}</strong> invited you to collaborate on their internship team.</p>
    ${collegeLine}
    ${paymentLine}
    <p><a href="${inviteUrl}" style="display:inline-block;padding:12px 24px;background:#4F46E5;color:white;text-decoration:none;border-radius:8px;">View Invitation</a></p>
  `;
  return sendEmail({
    to,
    subject: `Team invite: Join ${teamName}`,
    html,
    template: 'team-invite',
    link: inviteUrl,
    payload: { teamName, leaderName, college: options?.college || null, isPaid: Boolean(options?.isPaid) },
  });
}

async function sendProjectAssignedEmail({ to, name, projectTitle, domainName, track, taskCount }) {
  const tasksUrl = `${config.clientUrl || 'http://localhost:5173'}/tasks`;
  const html = `
    <h2>Your Capstone Project & Tasks Are Ready!</h2>
    <p>Hi ${name || 'Student'}, an administrator has assigned you the <strong>${projectTitle}</strong> project (${domainName || 'Domain'} · ${track === 'app' ? 'Mobile App' : 'Web Development'} track).</p>
    <p>${taskCount} structured task${taskCount === 1 ? '' : 's'} have been unlocked on your task board and schedule.</p>
    <p><a href="${tasksUrl}" style="display:inline-block;padding:12px 24px;background:#4F46E5;color:white;text-decoration:none;border-radius:8px;">View Your Tasks</a></p>
  `;
  return sendEmail({
    to,
    subject: `Project Assigned: ${projectTitle}`,
    html,
    template: 'project-assigned',
    link: tasksUrl,
    payload: { projectTitle, domainName, track, taskCount },
  });
}

async function sendTaskSubmittedEmail({ to, trainerName, studentName, taskTitle, submissionId }) {
  const reviewUrl = `${config.clientUrl || 'http://localhost:5173'}/trainer/review/${encodeURIComponent(submissionId)}`;
  const html = `
    <h2>New Submission Waiting for Review</h2>
    <p>Hi ${trainerName || 'Trainer'}, <strong>${studentName || 'a student'}</strong> submitted work for <strong>${taskTitle || 'a task'}</strong>.</p>
    <p><a href="${reviewUrl}" style="display:inline-block;padding:12px 24px;background:#4F46E5;color:white;text-decoration:none;border-radius:8px;">Review Submission</a></p>
  `;
  return sendEmail({
    to,
    subject: `New Submission: ${taskTitle || 'Task'} — ${studentName || 'Student'}`,
    html,
    template: 'task-submitted',
    link: reviewUrl,
    payload: { submissionId, studentName, taskTitle },
  });
}

async function sendTaskReviewedEmail({ to, studentName, taskTitle, decision, feedback, taskProgressId }) {
  const taskUrl = `${config.clientUrl || 'http://localhost:5173'}/tasks/${encodeURIComponent(taskProgressId)}?tab=history`;
  const labels = {
    APPROVED: 'Approved',
    CHANGES_REQUESTED: 'Changes Requested',
    REJECTED: 'Rejected',
    ESCALATED: 'Escalated for Lead Review',
  };
  const label = labels[decision] || decision;
  const html = `
    <h2>Task Review Update: ${label}</h2>
    <p>Hi ${studentName || 'Student'}, your submission for <strong>${taskTitle || 'your task'}</strong> was marked <strong>${label}</strong>.</p>
    ${feedback ? `<blockquote style="border-left:3px solid #cbd5e1;padding-left:12px;color:#334155;">${feedback}</blockquote>` : ''}
    <p><a href="${taskUrl}" style="display:inline-block;padding:12px 24px;background:#4F46E5;color:white;text-decoration:none;border-radius:8px;">View Task & Feedback</a></p>
  `;
  return sendEmail({
    to,
    subject: `Task ${label}: ${taskTitle || 'Your submission'}`,
    html,
    template: 'task-reviewed',
    link: taskUrl,
    payload: { taskProgressId, decision },
  });
}

/**
 * Send an offer letter email to a student.
 * @param {object} options
 * @param {string} options.to - Student email
 * @param {string} options.studentName
 * @param {string} [options.designationName]
 * @param {string} [options.department]
 * @param {string} [options.joiningDate]
 * @param {string} [options.duration]
 * @param {string} [options.companyName]
 * @param {string} [options.projectTitle]
 */
async function sendOfferLetterEmail({
  to,
  studentName,
  designationName,
  department,
  joiningDate,
  duration,
  companyName,
  projectTitle,
}) {
  const { subject, html } = getOfferLetterEmailTemplate({
    studentName,
    designationName,
    department,
    joiningDate,
    duration,
    companyName,
    projectTitle,
  });

  const pdfBuffer = await generateOfferLetterPdfBuffer({
    studentName,
    designationName,
    department,
    joiningDate,
    duration,
    companyName,
  });

  const safeSlug = String(studentName || 'Student')
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'Student';

  return sendEmail({
    to,
    subject,
    html,
    template: 'offer-letter',
    payload: { studentName, designationName, department, joiningDate, duration, companyName, projectTitle },
    attachments: [
      {
        filename: `Offer-Letter-${safeSlug}.pdf`,
        content: pdfBuffer,
        contentType: 'application/pdf',
      },
    ],
  });
}

module.exports = {
  sendEmail,
  sendOtpEmail,
  sendVerificationEmail,
  sendPasswordResetEmail,
  sendTrainerWelcomeEmail,
  sendTpoWelcomeEmail,
  sendPaymentSuccessEmail,
  sendPaymentFailedEmail,
  sendCertificateIssuedEmail,
  sendTeamInviteEmail,
  sendProjectAssignedEmail,
  sendTaskSubmittedEmail,
  sendTaskReviewedEmail,
  sendOfferLetterEmail,
  getTransporter,
};
