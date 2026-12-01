'use strict';

/**
 * Offer Letter email template — styled to match the company branding.
 * Auto-filled by the platform when an admin clicks "Send Offer Letter".
 *
 * @param {object} options
 * @param {string} options.studentName
 * @param {string} options.designationName  – e.g. "Software Intern"
 * @param {string} options.department       – e.g. "Development"
 * @param {string} options.joiningDate      – formatted date string
 * @param {string} options.duration         – e.g. "3 Months"
 * @param {string} [options.companyName]    – defaults to "Alfre"
 * @param {string} [options.projectTitle]   – capstone project name (optional)
 * @param {string} [options.signatoryName]  – defaults to "MR. DHANANJAY PISAL"
 * @param {string} [options.signatoryTitle] – defaults to "Director"
 * @returns {{ subject: string, html: string }}
 */
function getOfferLetterEmailTemplate({
  studentName,
  designationName = 'Software Intern',
  department = 'Development',
  joiningDate,
  duration = '3 Months',
  companyName = 'Alfre',
  projectTitle,
  signatoryName = 'MR. DHANANJAY PISAL',
  signatoryTitle = 'Director',
}) {
  const today = new Date().toLocaleDateString('en-IN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });

  const subject = `Internship Offer Letter — ${companyName}`;

  const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Offer Letter</title>
</head>
<body style="margin:0;padding:0;background:#f4f5f7;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7;">
    <tr>
      <td align="center" style="padding:32px 16px;">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0"
               style="background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.08);">

          <!-- Header -->
          <tr>
            <td style="background:linear-gradient(135deg,#1e293b 0%,#334155 100%);padding:32px 40px;text-align:center;">
              <h1 style="margin:0;font-size:28px;font-weight:700;color:#ffffff;letter-spacing:1px;">
                OFFER LETTER
              </h1>
              <p style="margin:6px 0 0;font-size:14px;color:#94a3b8;text-transform:uppercase;letter-spacing:2px;">
                Internship Program
              </p>
            </td>
          </tr>

          <!-- Body -->
          <tr>
            <td style="padding:36px 40px 20px;">
              <p style="margin:0 0 20px;font-size:15px;color:#334155;line-height:1.7;">
                Dear <strong style="color:#0f172a;">${studentName || 'Candidate'}</strong>,
              </p>
              <p style="margin:0 0 20px;font-size:15px;color:#334155;line-height:1.7;">
                We are pleased to offer you an internship position at
                <strong style="color:#0f172a;">${companyName}</strong>. After reviewing your profile and
                assessment, we are confident that your skills and enthusiasm will be a valuable
                addition to our team.
              </p>

              <!-- Details Card -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0"
                     style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;margin:24px 0;">
                <tr>
                  <td style="padding:24px 28px;">
                    <p style="margin:0 0 16px;font-size:16px;font-weight:700;color:#0f172a;">
                      Internship Details
                    </p>
                    <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                      <tr>
                        <td style="padding:6px 0;font-size:14px;color:#64748b;width:140px;">Designation:</td>
                        <td style="padding:6px 0;font-size:14px;font-weight:600;color:#0f172a;">${designationName}</td>
                      </tr>
                      <tr>
                        <td style="padding:6px 0;font-size:14px;color:#64748b;">Department:</td>
                        <td style="padding:6px 0;font-size:14px;font-weight:600;color:#0f172a;">${department}</td>
                      </tr>
                      <tr>
                        <td style="padding:6px 0;font-size:14px;color:#64748b;">Joining Date:</td>
                        <td style="padding:6px 0;font-size:14px;font-weight:600;color:#0f172a;">${joiningDate || 'To be communicated'}</td>
                      </tr>
                      <tr>
                        <td style="padding:6px 0;font-size:14px;color:#64748b;">Duration:</td>
                        <td style="padding:6px 0;font-size:14px;font-weight:600;color:#0f172a;">${duration}</td>
                      </tr>
                      ${projectTitle ? `
                      <tr>
                        <td style="padding:6px 0;font-size:14px;color:#64748b;">Project:</td>
                        <td style="padding:6px 0;font-size:14px;font-weight:600;color:#0f172a;">${projectTitle}</td>
                      </tr>
                      ` : ''}
                    </table>
                  </td>
                </tr>
              </table>

              <!-- Guidelines -->
              <p style="margin:20px 0 12px;font-size:15px;color:#334155;line-height:1.7;">
                <strong>Joining Guidelines:</strong>
              </p>
              <ul style="margin:0 0 20px;padding-left:20px;font-size:14px;color:#475569;line-height:2;">
                <li>Report on your joining date as mentioned above.</li>
                <li>Carry a valid government-issued ID proof.</li>
                <li>Complete all onboarding tasks assigned on the portal before your start date.</li>
                <li>Maintain professional conduct throughout the internship duration.</li>
              </ul>

              <p style="margin:0 0 20px;font-size:15px;color:#334155;line-height:1.7;">
                We look forward to your contribution and wish you a rewarding learning experience
                at <strong>${companyName}</strong>.
              </p>

              <p style="margin:0 0 6px;font-size:14px;color:#334155;">Warm regards,</p>
            </td>
          </tr>

          <!-- Signatory -->
          <tr>
            <td style="padding:0 40px 36px;">
              <table role="presentation" cellpadding="0" cellspacing="0">
                <tr>
                  <td style="border-top:2px solid #1e293b;padding-top:12px;">
                    <p style="margin:0;font-size:15px;font-weight:700;color:#0f172a;">${signatoryName}</p>
                    <p style="margin:2px 0 0;font-size:13px;color:#64748b;">${signatoryTitle}</p>
                    <p style="margin:2px 0 0;font-size:13px;color:#64748b;">${companyName}</p>
                  </td>
                </tr>
              </table>
              <p style="margin:20px 0 0;font-size:12px;color:#94a3b8;">
                Date of Issue: ${today}
              </p>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:20px 40px;text-align:center;">
              <p style="margin:0;font-size:12px;color:#94a3b8;line-height:1.6;">
                This is a system-generated offer letter from the ${companyName} Internship Portal.<br/>
                Please do not reply to this email. For queries, contact your program coordinator.
              </p>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  return { subject, html };
}

module.exports = { getOfferLetterEmailTemplate };
