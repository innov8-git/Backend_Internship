'use strict';

const PDFDocument = require('pdfkit');

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getOrdinalSuffix(day) {
  const mod100 = day % 100;
  if (mod100 >= 11 && mod100 <= 13) return 'th';
  switch (day % 10) {
    case 1:
      return 'st';
    case 2:
      return 'nd';
    case 3:
      return 'rd';
    default:
      return 'th';
  }
}

/**
 * Formats a Date or date-like value as e.g. "12th December 2026".
 * If a pre-formatted non-ISO text string is provided, returns it trimmed.
 */
function formatOfferLetterDate(value) {
  if (!value) {
    return formatOfferLetterDate(new Date());
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return String(value).trim();
  }
  const day = date.getDate();
  const month = date.toLocaleString('en-US', { month: 'long' });
  const year = date.getFullYear();
  return `${day}${getOrdinalSuffix(day)} ${month} ${year}`;
}

/**
 * Offer Letter email template matching the final portrait certificate-style layout.
 * Dynamic details (name, duration, company, designation, department, joiningDate)
 * are populated from the student's enrollment and user record.
 */
function getOfferLetterEmailTemplate({
  studentName,
  designationName = 'Software Intern',
  department = 'Development',
  joiningDate,
  duration = '3 Months',
  companyName = 'Alfre',
  signatoryName = 'Mr. Dhananjay Pisal',
  signatoryTitle = 'Director',
}) {
  const safeStudentName = escapeHtml(studentName || 'Student');
  const safeCompany = escapeHtml(companyName || 'Alfre');
  const safeDesignation = escapeHtml(designationName || 'Software Intern');
  const safeDepartment = escapeHtml(department || 'Development');
  const safeDuration = escapeHtml(duration || '3 Months');
  const safeJoiningDate = escapeHtml(
    joiningDate ? formatOfferLetterDate(joiningDate) : formatOfferLetterDate(new Date()),
  );
  const safeSignatoryName = escapeHtml(signatoryName || 'Mr. Dhananjay Pisal');
  const safeSignatoryTitle = escapeHtml(signatoryTitle || 'Director');

  const subject = `Internship Offer Letter — ${companyName || 'Alfre'}`;

  const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Internship Offer Letter</title>
</head>
<body style="margin:0;padding:0;background:#eef2f7;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef2f7;">
    <tr>
      <td align="center" style="padding:32px 16px;">
        <table role="presentation" width="620" cellpadding="0" cellspacing="0"
               style="background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #dbe4f0;box-shadow:0 6px 24px rgba(15,45,82,0.08);">
          <!-- Top Accent Bar -->
          <tr>
            <td style="height:10px;background:linear-gradient(90deg,#1d4ed8 0%,#3b82f6 55%,#cbd5e1 100%);font-size:0;line-height:0;">&nbsp;</td>
          </tr>

          <!-- Emblem & Title -->
          <tr>
            <td align="center" style="padding:40px 44px 12px;">
              <div style="display:inline-block;width:64px;height:64px;line-height:64px;border-radius:50%;background:linear-gradient(135deg,#fff3b0 0%,#d4af37 50%,#a87b16 100%);border:3px solid #f6e27a;box-shadow:0 2px 8px rgba(168,123,22,0.35);font-size:24px;color:#785109;font-weight:700;">
                &#9733;
              </div>
              <h1 style="margin:24px 0 0;font-size:24px;font-weight:800;color:#0f2d52;letter-spacing:2px;text-transform:uppercase;">
                INTERNSHIP OFFER LETTER
              </h1>
            </td>
          </tr>

          <!-- Presented To -->
          <tr>
            <td align="center" style="padding:22px 44px 8px;">
              <p style="margin:0 0 12px;font-size:14px;color:#334155;">
                This certificate is proudly presented to
              </p>
              <p style="margin:0;font-family:Georgia,'Times New Roman',serif;font-size:32px;font-weight:700;color:#2457a7;line-height:1.25;">
                ${safeStudentName}
              </p>
            </td>
          </tr>

          <!-- Body Copy -->
          <tr>
            <td align="center" style="padding:20px 48px 16px;">
              <p style="margin:0 0 16px;font-size:15px;color:#1e293b;line-height:1.75;text-align:center;">
                We are pleased to offer you an internship at <strong>${safeCompany}</strong> for the position of
                ${safeDesignation} in the ${safeDepartment} Department. Your internship will start from
                <strong>${safeJoiningDate}</strong> and will be for a duration of <strong>${safeDuration}</strong>.
              </p>
              <p style="margin:0 0 14px;font-size:15px;color:#1e293b;line-height:1.75;text-align:center;">
                During this period, you will get an opportunity to learn new skills and gain practical experience by
                working on company projects.
              </p>
              <p style="margin:0;font-size:15px;color:#1e293b;line-height:1.75;text-align:center;">
                We welcome you to our team and wish you all the best for your future.
              </p>
            </td>
          </tr>

          <!-- Signatory -->
          <tr>
            <td align="center" style="padding:44px 44px 36px;">
              <p style="margin:0 0 28px;font-size:16px;font-weight:700;color:#0f172a;">
                ${safeSignatoryName}
              </p>
              <p style="margin:0;font-size:14px;color:#334155;">
                ${safeSignatoryTitle}
              </p>
            </td>
          </tr>

          <!-- Footer / Attachment Notice -->
          <tr>
            <td style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:18px 36px;text-align:center;">
              <p style="margin:0;font-size:12px;color:#64748b;line-height:1.6;">
                Your official <strong>Internship Offer Letter (PDF)</strong> is attached to this email so you can
                download and save it for your records.
              </p>
            </td>
          </tr>

          <!-- Bottom Accent Bar -->
          <tr>
            <td style="height:10px;background:linear-gradient(90deg,#cbd5e1 0%,#3b82f6 45%,#1d4ed8 100%);font-size:0;line-height:0;">&nbsp;</td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`.trim();

  return { subject, html };
}

function drawGoldSeal(doc, cx, cy, outerRadius) {
  const spikes = 24;
  const innerRadius = outerRadius * 0.88;

  // Scalloped outer rosette
  doc.save();
  doc.moveTo(cx + outerRadius, cy);
  for (let i = 1; i <= spikes * 2; i += 1) {
    const angle = (i * Math.PI) / spikes;
    const r = i % 2 === 0 ? outerRadius : innerRadius;
    doc.lineTo(cx + Math.cos(angle) * r, cy + Math.sin(angle) * r);
  }
  doc.closePath();
  const outerGrad = doc.linearGradient(cx - outerRadius, cy - outerRadius, cx + outerRadius, cy + outerRadius);
  outerGrad.stop(0, '#F6E27A').stop(0.5, '#D4AF37').stop(1, '#9E7216');
  doc.fill(outerGrad);

  // Concentric brushed metallic ring
  const ringGrad = doc.radialGradient(cx, cy, 4, cx, cy, outerRadius * 0.78);
  ringGrad.stop(0, '#FFF5C0').stop(0.55, '#E5BE53').stop(1, '#B8891E');
  doc.circle(cx, cy, outerRadius * 0.78).fill(ringGrad);

  // Subtle metallic starburst wedges
  const rays = 12;
  for (let i = 0; i < rays; i += 2) {
    const a1 = (i * 2 * Math.PI) / rays;
    const a2 = ((i + 1) * 2 * Math.PI) / rays;
    const r = outerRadius * 0.74;
    doc
      .save()
      .moveTo(cx, cy)
      .lineTo(cx + Math.cos(a1) * r, cy + Math.sin(a1) * r)
      .lineTo(cx + Math.cos(a2) * r, cy + Math.sin(a2) * r)
      .closePath()
      .fillOpacity(0.22)
      .fill('#FFF8DC')
      .restore();
  }

  doc.circle(cx, cy, outerRadius * 0.78).lineWidth(1).stroke('#9A7018');
  doc.circle(cx, cy, outerRadius * 0.65).lineWidth(0.75).stroke('#FBE89C');
  doc.restore();
}

function drawCornerDecorations(doc, width, height) {
  // Top-left sweeping waves
  doc.save();
  doc
    .moveTo(0, 0)
    .lineTo(255, 0)
    .bezierCurveTo(175, 48, 85, 118, 0, 215)
    .closePath()
    .fill('#E9EEF5');

  doc
    .moveTo(0, 0)
    .lineTo(185, 0)
    .bezierCurveTo(128, 38, 60, 92, 0, 160)
    .closePath()
    .fill('#3B82F6');

  doc
    .moveTo(0, 0)
    .lineTo(148, 0)
    .bezierCurveTo(96, 30, 42, 70, 0, 125)
    .closePath()
    .fill('#F1F5F9');

  doc
    .moveTo(0, 0)
    .lineTo(122, 0)
    .bezierCurveTo(75, 22, 32, 55, 0, 96)
    .closePath()
    .fill('#1D4ED8');
  doc.restore();

  // Bottom-right mirrored sweeping waves
  doc.save();
  doc
    .moveTo(width, height)
    .lineTo(width - 255, height)
    .bezierCurveTo(width - 175, height - 48, width - 85, height - 118, width, height - 215)
    .closePath()
    .fill('#E9EEF5');

  doc
    .moveTo(width, height)
    .lineTo(width - 185, height)
    .bezierCurveTo(width - 128, height - 38, width - 60, height - 92, width, height - 160)
    .closePath()
    .fill('#3B82F6');

  doc
    .moveTo(width, height)
    .lineTo(width - 148, height)
    .bezierCurveTo(width - 96, height - 30, width - 42, height - 70, width, height - 125)
    .closePath()
    .fill('#F1F5F9');

  doc
    .moveTo(width, height)
    .lineTo(width - 122, height)
    .bezierCurveTo(width - 75, height - 22, width - 32, height - 55, width, height - 96)
    .closePath()
    .fill('#1D4ED8');
  doc.restore();

  // Side dotted curved pattern along left and right edges
  doc.save();
  for (let row = 0; row < 28; row += 1) {
    const t = row / 27;
    const y = 215 + t * 380;
    const curveShift = Math.sin(t * Math.PI) * 14;
    for (let col = 0; col < 5; col += 1) {
      const alpha = 0.72 - col * 0.14;
      const dotRadius = 1.35 - col * 0.14;
      const xLeft = 8 + col * 8 + curveShift * 0.45;
      const xRight = width - 8 - col * 8 - curveShift * 0.45;
      doc.fillOpacity(alpha).fillColor('#1E3A5F');
      doc.circle(xLeft, y, dotRadius).fill();
      doc.circle(xRight, y, dotRadius).fill();
    }
  }
  doc.restore();
}

/**
 * Generates a downloadable PDF buffer matching the portrait Offer Letter design.
 */
function generateOfferLetterPdfBuffer({
  studentName,
  designationName = 'Software Intern',
  department = 'Development',
  joiningDate,
  duration = '3 Months',
  companyName = 'Alfre',
  signatoryName = 'Mr. Dhananjay Pisal',
  signatoryTitle = 'Director',
}) {
  const displayStudent = String(studentName || 'Student').trim();
  const displayCompany = String(companyName || 'Alfre').trim();
  const displayDesignation = String(designationName || 'Software Intern').trim();
  const displayDepartment = String(department || 'Development').trim();
  const displayDuration = String(duration || '3 Months').trim();
  const displayJoiningDate = joiningDate
    ? formatOfferLetterDate(joiningDate)
    : formatOfferLetterDate(new Date());
  const displaySignatoryName = String(signatoryName || 'Mr. Dhananjay Pisal').trim();
  const displaySignatoryTitle = String(signatoryTitle || 'Director').trim();

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      layout: 'portrait',
      size: 'A4',
      margin: 0,
      info: {
        Title: `Internship Offer Letter - ${displayStudent}`,
        Author: displayCompany,
      },
    });
    const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const width = doc.page.width;
    const height = doc.page.height;

    // White canvas
    doc.rect(0, 0, width, height).fill('#FFFFFF');

    // Wave corners, dots & top gold seal
    drawCornerDecorations(doc, width, height);
    drawGoldSeal(doc, width / 2, 128, 42);

    // Main title
    doc
      .font('Helvetica-Bold')
      .fontSize(24)
      .fillColor('#0F2D52')
      .text('INTERNSHIP OFFER LETTER', 50, 232, {
        width: width - 100,
        align: 'center',
        characterSpacing: 1.4,
      });

    // Subtitle
    doc
      .font('Helvetica')
      .fontSize(12.5)
      .fillColor('#1E293B')
      .text('This certificate is proudly presented to', 60, 326, {
        width: width - 120,
        align: 'center',
      });

    // Student Name
    doc
      .font('Times-Bold')
      .fontSize(31)
      .fillColor('#2457A7')
      .text(displayStudent, 55, 360, {
        width: width - 110,
        align: 'center',
      });

    // Body copy (centered with inline bold emphasis for company, joining date, and duration)
    const bodyX = 76;
    const bodyWidth = width - bodyX * 2;
    const bodyOptions = {
      width: bodyWidth,
      align: 'center',
      lineGap: 5,
    };

    doc
      .font('Helvetica')
      .fontSize(12.5)
      .fillColor('#1E293B')
      .text('We are pleased to offer you an internship at ', bodyX, 434, {
        ...bodyOptions,
        continued: true,
      })
      .font('Helvetica-Bold')
      .text(displayCompany, { continued: true })
      .font('Helvetica')
      .text(
        ` for the position of ${displayDesignation} in the ${displayDepartment} Department. Your internship will start from `,
        { continued: true },
      )
      .font('Helvetica-Bold')
      .text(displayJoiningDate, { continued: true })
      .font('Helvetica')
      .text(' and will be for a duration of ', { continued: true })
      .font('Helvetica-Bold')
      .text(displayDuration, { continued: true })
      .font('Helvetica')
      .text('.', { continued: false });

    doc.moveDown(0.55);
    doc
      .font('Helvetica')
      .fontSize(12.5)
      .fillColor('#1E293B')
      .text(
        'During this period, you will get an opportunity to learn new skills and gain practical experience by working on company projects.',
        bodyX,
        doc.y,
        bodyOptions,
      );

    doc.moveDown(0.45);
    doc
      .font('Helvetica')
      .fontSize(12.5)
      .fillColor('#1E293B')
      .text(
        'We welcome you to our team and wish you all the best for your future.',
        bodyX,
        doc.y,
        bodyOptions,
      );

    // Signatory block
    doc
      .font('Helvetica-Bold')
      .fontSize(14)
      .fillColor('#0F172A')
      .text(displaySignatoryName, 70, 672, {
        width: width - 140,
        align: 'center',
      });

    doc
      .font('Helvetica')
      .fontSize(12.5)
      .fillColor('#1E293B')
      .text(displaySignatoryTitle, 70, 762, {
        width: width - 140,
        align: 'center',
      });

    doc.end();
  });
}

module.exports = {
  getOfferLetterEmailTemplate,
  generateOfferLetterPdfBuffer,
  formatOfferLetterDate,
};
