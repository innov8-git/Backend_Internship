const nodemailer = require('nodemailer');
const config = require('../../config');
const logger = require('../logger');
const { prisma } = require('../../database');
const { getOtpEmailTemplate } = require('./templates/otp.template');
const { getWelcomeTrainerEmailTemplate } = require('./templates/welcome-trainer.template');
const { getPaymentSuccessEmailTemplate } = require('./templates/payment-success.template');
const { getPaymentFailedEmailTemplate } = require('./templates/payment-failed.template');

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
async function sendEmail({ to, subject, html, template = 'generic', link = null, payload = null }) {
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
    return { ...job, status: 'FAILED' };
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

module.exports = {
  sendEmail,
  sendOtpEmail,
  sendVerificationEmail,
  sendPasswordResetEmail,
  sendTrainerWelcomeEmail,
  sendPaymentSuccessEmail,
  sendPaymentFailedEmail,
  sendCertificateIssuedEmail,
  sendTeamInviteEmail,
  sendProjectAssignedEmail,
  sendTaskSubmittedEmail,
  sendTaskReviewedEmail,
  getTransporter,
};
