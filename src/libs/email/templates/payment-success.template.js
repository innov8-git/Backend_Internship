'use strict';

/**
 * Generate responsive HTML email for payment confirmation and enrollment activation.
 *
 * @param {object} options
 * @param {string} [options.name] - Student full name
 * @param {string} options.orderId - Payment Order ID
 * @param {string|number} options.amount - Paid amount (e.g. "499.00")
 * @param {string} [options.planName] - Name of the internship plan
 * @param {number} [options.durationMonths] - Duration in months
 * @param {string} [options.dashboardUrl] - Direct URL to student workspace/dashboard
 * @returns {{ subject: string, html: string }}
 */
function getPaymentSuccessEmailTemplate({
  name = 'Student',
  orderId,
  amount,
  planName = 'Internship Program',
  durationMonths,
  dashboardUrl = 'http://localhost:5173/dashboard',
}) {
  const formattedAmount = typeof amount === 'number' ? amount.toFixed(2) : String(amount || '0.00');
  const subject = `Payment Confirmed — ₹${formattedAmount} for ${planName} | ALFRE`;
  const durationText = durationMonths ? `${durationMonths} Month${durationMonths > 1 ? 's' : ''}` : 'Full Program';
  const currentDate = new Date().toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Payment Confirmed — ALFRE</title>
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
      background: linear-gradient(135deg, #059669 0%, #10b981 100%);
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
      color: #d1fae5;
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
      background-color: #f8fafc;
      border: 1px solid #e2e8f0;
      border-radius: 12px;
      padding: 20px;
      margin-bottom: 28px;
    }
    .details-row {
      display: flex;
      justify-content: space-between;
      padding: 10px 0;
      border-bottom: 1px solid #f1f5f9;
      font-size: 14px;
    }
    .details-row:last-child {
      border-bottom: none;
      padding-bottom: 0;
    }
    .details-label {
      color: #64748b;
      font-weight: 500;
    }
    .details-value {
      font-weight: 600;
      color: #0f172a;
      text-align: right;
    }
    .amount-highlight {
      color: #059669;
      font-size: 18px;
      font-weight: 700;
    }
    .btn-container {
      text-align: center;
      margin: 32px 0 24px;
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
    .notice {
      background-color: #f0fdf4;
      border-left: 4px solid #22c55e;
      padding: 14px 16px;
      border-radius: 0 8px 8px 0;
      font-size: 13px;
      color: #166534;
      line-height: 1.5;
      margin-bottom: 24px;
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
        <div class="header-icon">&#10003;</div>
        <h1>Payment Successful!</h1>
        <p>Your internship enrollment is now active</p>
      </div>

      <div class="content">
        <p class="greeting">
          Hi <strong>${name}</strong>,<br>
          Thank you for confirming your enrollment. We have successfully received your payment via HDFC SmartGateway. Your learning workspace is ready and Day 1 tasks are now unlocked.
        </p>

        <div class="details-box">
          <table style="width: 100%; border-collapse: collapse;">
            <tr style="border-bottom: 1px solid #e2e8f0;">
              <td style="padding: 10px 0; color: #64748b; font-size: 14px;">Order ID</td>
              <td style="padding: 10px 0; font-weight: 600; text-align: right; color: #0f172a; font-size: 14px; font-family: monospace;">${orderId}</td>
            </tr>
            <tr style="border-bottom: 1px solid #e2e8f0;">
              <td style="padding: 10px 0; color: #64748b; font-size: 14px;">Internship Plan</td>
              <td style="padding: 10px 0; font-weight: 600; text-align: right; color: #0f172a; font-size: 14px;">${planName}</td>
            </tr>
            <tr style="border-bottom: 1px solid #e2e8f0;">
              <td style="padding: 10px 0; color: #64748b; font-size: 14px;">Duration</td>
              <td style="padding: 10px 0; font-weight: 600; text-align: right; color: #0f172a; font-size: 14px;">${durationText}</td>
            </tr>
            <tr style="border-bottom: 1px solid #e2e8f0;">
              <td style="padding: 10px 0; color: #64748b; font-size: 14px;">Date</td>
              <td style="padding: 10px 0; font-weight: 600; text-align: right; color: #0f172a; font-size: 14px;">${currentDate}</td>
            </tr>
            <tr style="border-bottom: 1px solid #e2e8f0;">
              <td style="padding: 10px 0; color: #64748b; font-size: 14px;">Payment Gateway</td>
              <td style="padding: 10px 0; font-weight: 600; text-align: right; color: #0f172a; font-size: 14px;">HDFC SmartGateway</td>
            </tr>
            <tr>
              <td style="padding: 12px 0 0 0; color: #64748b; font-size: 15px; font-weight: 600;">Amount Paid</td>
              <td style="padding: 12px 0 0 0; font-weight: 700; text-align: right; color: #059669; font-size: 18px;">₹${formattedAmount}</td>
            </tr>
          </table>
        </div>

        <div class="notice">
          <strong>Tax Invoice Note:</strong> Your official tax invoice / receipt has been generated. You can download the PDF receipt directly from your student portal under Payments & Billing.
        </div>

        <div class="btn-container">
          <a href="${dashboardUrl}" class="cta-btn" target="_blank">Access Your Learning Dashboard &rarr;</a>
        </div>
      </div>

      <div class="footer">
        <p>If you have any questions or require assistance, please reply to this email or reach us at <a href="mailto:support@alfre.in" style="color: #4f46e5; text-decoration: none;">support@alfre.in</a>.</p>
        <p>&copy; ${new Date().getFullYear()} ALFRE Internship Portal. All rights reserved.</p>
      </div>
    </div>
  </div>
</body>
</html>`;

  return { subject, html };
}

module.exports = {
  getPaymentSuccessEmailTemplate,
};
