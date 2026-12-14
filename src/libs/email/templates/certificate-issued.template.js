'use strict';

const { formatOrdinalDate, departmentLabel } = require('../../../modules/certificates/certificate-details');

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Certificate Issued email template — sent when an admin approves & sends a certificate.
 * The PDF is attached to the email; the body summarizes the approved details and links to verification.
 */
function getCertificateIssuedEmailTemplate({
  studentName,
  salutation = '',
  certificateNo,
  companyName = 'Inlarge Software',
  designation = 'Intern',
  department = 'Development',
  startDate,
  endDate,
  verifyUrl,
  portalUrl,
}) {
  const displayName = [salutation, studentName].filter(Boolean).join(' ') || 'Graduate';
  const period =
    startDate && endDate ? `${formatOrdinalDate(startDate)} to ${formatOrdinalDate(endDate)}` : null;

  const subject = `Your Internship Certificate (${certificateNo}) is Ready — ${companyName}`;

  const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Internship Certificate</title>
</head>
<body style="margin:0;padding:0;background:#f4f5f7;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7;">
    <tr>
      <td align="center" style="padding:32px 16px;">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0"
               style="background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.08);">
          <tr>
            <td style="background:linear-gradient(135deg,#0B2A55 0%,#2747C8 100%);padding:32px 40px;text-align:center;">
              <h1 style="margin:0;font-size:24px;font-weight:700;color:#ffffff;letter-spacing:0.8px;">
                CERTIFICATE OF COMPLETION
              </h1>
              <p style="margin:8px 0 0;font-size:13px;color:#bfdbfe;text-transform:uppercase;letter-spacing:1.8px;">
                ${escapeHtml(companyName)}
              </p>
            </td>
          </tr>

          <tr>
            <td style="padding:32px 40px;">
              <p style="margin:0 0 16px;font-size:15px;color:#334155;line-height:1.6;">
                Dear <strong style="color:#0f172a;">${escapeHtml(displayName)}</strong>,
              </p>
              <p style="margin:0 0 20px;font-size:15px;color:#334155;line-height:1.6;">
                Congratulations! Your internship completion certificate has been approved and is attached to this email as a PDF. You can also download it anytime from your student portal.
              </p>

              <table role="presentation" width="100%" cellpadding="0" cellspacing="0"
                     style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;margin:20px 0;">
                <tr>
                  <td style="padding:18px 22px;">
                    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:14px;color:#334155;">
                      <tr>
                        <td style="padding:5px 0;color:#64748b;width:40%;">Certificate Number</td>
                        <td style="padding:5px 0;font-weight:600;color:#0f172a;font-family:monospace;">${escapeHtml(certificateNo)}</td>
                      </tr>
                      <tr>
                        <td style="padding:5px 0;color:#64748b;">Role</td>
                        <td style="padding:5px 0;font-weight:600;color:#0f172a;">${escapeHtml(designation)}</td>
                      </tr>
                      <tr>
                        <td style="padding:5px 0;color:#64748b;">Department</td>
                        <td style="padding:5px 0;font-weight:600;color:#0f172a;">${escapeHtml(departmentLabel(department))}</td>
                      </tr>
                      ${
                        period
                          ? `<tr>
                        <td style="padding:5px 0;color:#64748b;">Duration</td>
                        <td style="padding:5px 0;font-weight:600;color:#0f172a;">${escapeHtml(period)}</td>
                      </tr>`
                          : ''
                      }
                    </table>
                  </td>
                </tr>
              </table>

              <table role="presentation" cellpadding="0" cellspacing="0" style="margin:24px 0 8px;">
                <tr>
                  ${
                    verifyUrl
                      ? `<td style="padding-right:12px;">
                    <a href="${escapeHtml(verifyUrl)}"
                       style="display:inline-block;padding:12px 22px;background:#2747C8;color:#ffffff;text-decoration:none;border-radius:8px;font-size:14px;font-weight:600;">
                      Verify Certificate
                    </a>
                  </td>`
                      : ''
                  }
                  ${
                    portalUrl
                      ? `<td>
                    <a href="${escapeHtml(portalUrl)}"
                       style="display:inline-block;padding:12px 22px;background:#f1f5f9;color:#0f172a;text-decoration:none;border-radius:8px;font-size:14px;font-weight:600;">
                      Open Student Portal
                    </a>
                  </td>`
                      : ''
                  }
                </tr>
              </table>

              <p style="margin:24px 0 0;font-size:13px;color:#64748b;line-height:1.6;">
                We appreciate your contribution and wish you all the best for your future career.
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
  `.trim();

  return { subject, html };
}

module.exports = { getCertificateIssuedEmailTemplate };
