'use strict';

/**
 * Generate responsive HTML email for payment failure and retry guidance.
 *
 * @param {object} options
 * @param {string} [options.name] - Student full name
 * @param {string} options.orderId - Payment Order ID
 * @param {string|number} options.amount - Attempted amount (e.g. "499.00")
 * @param {string} [options.reason] - Decline / Failure reason provided by bank
 * @param {string} [options.retryUrl] - Direct URL to retry payment checkout
 * @returns {{ subject: string, html: string }}
 */
function getPaymentFailedEmailTemplate({
  name = 'Student',
  orderId,
  amount,
  reason = 'The transaction was declined by the card issuer or issuing bank.',
  retryUrl = 'http://localhost:5173/payment',
}) {
  const formattedAmount = typeof amount === 'number' ? amount.toFixed(2) : String(amount || '0.00');
  const subject = `Payment Notice — Action Required for Order #${orderId} | ALFRE`;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Payment Unsuccessful — ALFRE</title>
  <style>
    body {
      margin: 0;
      padding: 0;
      background-color: #f8fafc;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
      color: #1e293b;
      -webkit-font-smoothing: antialiased;
    }
    .wrapper {
      width: 100%;
      table-layout: fixed;
      background-color: #f8fafc;
      padding: 40px 0;
    }
    .container {
      max-width: 580px;
      margin: 0 auto;
      background-color: #ffffff;
      border-radius: 16px;
      border: 1px solid #e2e8f0;
      overflow: hidden;
      box-shadow: 0 10px 15px -3px rgba(0, 0, 0, 0.05), 0 4px 6px -2px rgba(0, 0, 0, 0.025);
    }
    .header {
      background: linear-gradient(135deg, #dc2626 0%, #ef4444 100%);
      padding: 36px 24px;
      text-align: center;
      color: #ffffff;
    }
    .header-icon {
      display: inline-block;
      width: 56px;
      height: 56px;
      line-height: 56px;
      background-color: rgba(255, 255, 255, 0.2);
      border-radius: 50%;
      margin-bottom: 12px;
      font-size: 28px;
    }
    .header h1 {
      margin: 0;
      font-size: 24px;
      font-weight: 700;
      letter-spacing: -0.5px;
    }
    .header p {
      margin: 8px 0 0;
      font-size: 15px;
      color: #fee2e2;
    }
    .content {
      padding: 32px 30px;
    }
    .greeting {
      font-size: 16px;
      line-height: 1.6;
      margin-bottom: 24px;
      color: #334155;
    }
    .details-box {
      background-color: #fef2f2;
      border: 1px solid #fecaca;
      border-radius: 12px;
      padding: 20px;
      margin-bottom: 24px;
    }
    .details-row {
      display: flex;
      justify-content: space-between;
      padding: 8px 0;
      font-size: 14px;
    }
    .details-label {
      color: #7f1d1d;
      font-weight: 500;
    }
    .details-value {
      font-weight: 600;
      color: #991b1b;
      text-align: right;
    }
    .guidance-box {
      background-color: #f8fafc;
      border: 1px solid #e2e8f0;
      border-radius: 12px;
      padding: 20px;
      margin-bottom: 28px;
      font-size: 14px;
      color: #475569;
    }
    .guidance-box h3 {
      margin: 0 0 12px 0;
      font-size: 15px;
      color: #0f172a;
    }
    .guidance-box ul {
      margin: 0;
      padding-left: 20px;
      line-height: 1.6;
    }
    .btn-container {
      text-align: center;
      margin: 28px 0 24px;
    }
    .cta-btn {
      display: inline-block;
      background: linear-gradient(135deg, #4f46e5 0%, #6366f1 100%);
      color: #ffffff !important;
      text-decoration: none;
      font-weight: 600;
      font-size: 15px;
      padding: 14px 32px;
      border-radius: 10px;
      box-shadow: 0 4px 6px -1px rgba(79, 70, 229, 0.25);
    }
    .footer {
      border-top: 1px solid #e2e8f0;
      padding: 24px 30px;
      background-color: #f8fafc;
      text-align: center;
      font-size: 12px;
      color: #94a3b8;
      line-height: 1.5;
    }
  </style>
</head>
<body>
  <div class="wrapper">
    <div class="container">
      <div class="header">
        <div class="header-icon">&#9888;</div>
        <h1>Payment Unsuccessful</h1>
        <p>Your transaction could not be processed</p>
      </div>

      <div class="content">
        <p class="greeting">
          Hi <strong>${name}</strong>,<br>
          We were unable to complete your payment attempt via HDFC SmartGateway. Do not worry — no amount was debited from your account, and your reserved enrollment spot remains intact.
        </p>

        <div class="details-box">
          <table style="width: 100%; border-collapse: collapse;">
            <tr style="border-bottom: 1px solid #fecaca;">
              <td style="padding: 8px 0; color: #7f1d1d; font-size: 14px;">Order ID</td>
              <td style="padding: 8px 0; font-weight: 600; text-align: right; color: #991b1b; font-size: 14px; font-family: monospace;">${orderId}</td>
            </tr>
            <tr style="border-bottom: 1px solid #fecaca;">
              <td style="padding: 8px 0; color: #7f1d1d; font-size: 14px;">Attempted Amount</td>
              <td style="padding: 8px 0; font-weight: 700; text-align: right; color: #991b1b; font-size: 15px;">₹${formattedAmount}</td>
            </tr>
            <tr>
              <td style="padding: 10px 0 0 0; color: #7f1d1d; font-size: 14px; vertical-align: top;">Bank Feedback</td>
              <td style="padding: 10px 0 0 0; font-weight: 600; text-align: right; color: #b91c1c; font-size: 13px;">${reason}</td>
            </tr>
          </table>
        </div>

        <div class="guidance-box">
          <h3>Common reasons for payment issues:</h3>
          <ul>
            <li>Insufficient balance or temporary transaction limits on your bank card / account.</li>
            <li>OTP timeout or authentication decline during 3D Secure / bank verification.</li>
            <li>UPI app approval window expired on your mobile device.</li>
          </ul>
        </div>

        <div class="btn-container">
          <a href="${retryUrl}" class="cta-btn" target="_blank">Retry Payment Securely &rarr;</a>
        </div>
      </div>

      <div class="footer">
        <p>If money was deducted from your account, banks typically reverse it within 3&ndash;5 working days. Contact us at <a href="mailto:support@alfre.in" style="color: #4f46e5; text-decoration: none;">support@alfre.in</a> for immediate assistance.</p>
        <p>&copy; ${new Date().getFullYear()} ALFRE Internship Portal. All rights reserved.</p>
      </div>
    </div>
  </div>
</body>
</html>`;

  return { subject, html };
}

module.exports = {
  getPaymentFailedEmailTemplate,
};
