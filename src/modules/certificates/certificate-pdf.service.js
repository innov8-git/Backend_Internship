'use strict';

/**
 * Certificate PDF generator (A4 portrait) — recreates the "TO WHOMSOEVER IT MAY CONCERN" design
 * with vector graphics (blue sweeps, soft waves, dotted edges, gold seal) and embedded fonts.
 *
 * One function serves admin preview, student download and the email attachment.
 */

const path = require('path');
const PDFDocument = require('pdfkit');
const {
  SIGNATORY,
  ordinalDateParts,
  pronounFor,
  departmentLabel,
} = require('./certificate-details');

const FONT_DIR = path.join(__dirname, '..', '..', 'assets', 'certificates', 'fonts');
const FONTS = {
  heading: path.join(FONT_DIR, 'Montserrat-Bold.ttf'),
  name: path.join(FONT_DIR, 'BricolageGrotesque-SemiBold.ttf'),
  body: path.join(FONT_DIR, 'Arimo-Regular.ttf'),
  bodyBold: path.join(FONT_DIR, 'Arimo-Bold.ttf'),
};

const COLORS = {
  blue: '#3D63E6',
  blueDeep: '#2747C8',
  navy: '#0B2A55',
  nameBlue: '#3352C9',
  text: '#1F2937',
  muted: '#6B7280',
  wave: '#E9EDF8',
  waveDeep: '#DCE3F5',
  dot: '#1E3A8A',
};

// ─── Background ──────────────────────────────────────────────────────────────

/** Small deterministic PRNG so the dotted texture is identical on every render. */
function seeded(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function drawDots(doc, { fromY, toY, side, W }) {
  const rand = seeded(side === 'left' ? 7 : 13);
  const step = 5.2;
  const span = toY - fromY;
  doc.save();
  for (let y = fromY; y <= toY; y += step) {
    // Band width swells in the middle and tapers at both ends.
    const t = (y - fromY) / span;
    const band = 6 + 34 * Math.sin(Math.PI * t);
    for (let d = 3; d <= band; d += step) {
      const density = 1 - d / (band + 6);
      if (rand() > density) continue;
      const x = side === 'left' ? d : W - d;
      doc.circle(x, y, 0.85).fillOpacity(0.35 + 0.5 * density).fill(COLORS.dot);
    }
  }
  doc.restore();
}

function drawSeal(doc, cx, cy, R) {
  // Scalloped outer rim
  const bumps = 26;
  const points = 260;
  doc.save();
  for (let i = 0; i <= points; i += 1) {
    const a = (i / points) * Math.PI * 2;
    const r = R + 2.6 * Math.cos(bumps * a);
    const x = cx + r * Math.cos(a);
    const y = cy + r * Math.sin(a);
    if (i === 0) doc.moveTo(x, y);
    else doc.lineTo(x, y);
  }
  doc.closePath();
  const rim = doc.linearGradient(cx - R, cy - R, cx + R, cy + R);
  rim.stop(0, '#F6D77A').stop(0.45, '#C9962E').stop(0.7, '#F1CF6B').stop(1, '#A87316');
  doc.fill(rim);

  // Outer ring
  const ring = doc.linearGradient(cx + R, cy - R, cx - R, cy + R);
  ring.stop(0, '#B07A1C').stop(0.5, '#F3D27A').stop(1, '#9C6A12');
  doc.circle(cx, cy, R * 0.82).fill(ring);

  // Inner disc with a soft radial sheen
  const disc = doc.radialGradient(cx - R * 0.15, cy - R * 0.2, 2, cx, cy, R * 0.72);
  disc.stop(0, '#FBEAB0').stop(0.55, '#DDAF4A').stop(1, '#B9861F');
  doc.circle(cx, cy, R * 0.72).fill(disc);

  // Fine engraved ring
  doc.circle(cx, cy, R * 0.6).lineWidth(0.8).strokeOpacity(0.55).stroke('#8A5C0F');
  doc.restore();
}

function drawBackground(doc) {
  const W = doc.page.width;
  const H = doc.page.height;

  doc.save();
  doc.rect(0, 0, W, H).fill('#FFFFFF');

  // Soft waves across the top
  doc.moveTo(120, 0).bezierCurveTo(260, 70, 420, 5, W, 60).lineTo(W, 0).closePath()
    .fillOpacity(0.9).fill(COLORS.wave);
  doc.moveTo(250, 0).bezierCurveTo(360, 40, 470, 10, W, 120).lineTo(W, 0).closePath()
    .fillOpacity(0.55).fill(COLORS.waveDeep);
  doc.moveTo(330, 0).bezierCurveTo(430, 35, 520, 20, W, 30).lineTo(W, 0).closePath()
    .fillOpacity(0.7).fill('#F3F5FC');

  // Soft wave across the bottom
  doc.moveTo(0, 790).bezierCurveTo(140, 760, 300, 830, 440, 800)
    .bezierCurveTo(500, 788, 550, 800, W, 770).lineTo(W, H).lineTo(0, H).closePath()
    .fillOpacity(0.85).fill(COLORS.wave);
  doc.moveTo(0, 818).bezierCurveTo(160, 800, 320, 850, W, 815).lineTo(W, H).lineTo(0, H).closePath()
    .fillOpacity(0.6).fill(COLORS.waveDeep);

  // Left crescent wave running down the edge
  doc.moveTo(0, 130).bezierCurveTo(70, 300, 55, 560, 0, 770).closePath()
    .fillOpacity(0.7).fill('#F2F4FA');
  doc.moveTo(0, 150).bezierCurveTo(58, 310, 46, 560, 0, 740)
    .lineWidth(1.2).strokeOpacity(0.5).stroke('#D5DBEA');

  // Top-left blue sweep with a white swoosh crossing it
  doc.fillOpacity(1).strokeOpacity(1);
  doc.moveTo(0, 0).lineTo(165, 0).bezierCurveTo(95, 25, 35, 80, 0, 165).closePath().fill(COLORS.blue);
  doc.moveTo(0, 210).bezierCurveTo(35, 105, 120, 25, 245, 0).lineTo(195, 0)
    .bezierCurveTo(100, 22, 30, 90, 0, 175).closePath().fill('#FFFFFF');
  doc.moveTo(0, 210).bezierCurveTo(35, 105, 120, 25, 245, 0)
    .lineWidth(1).strokeOpacity(0.6).stroke('#D3D9E8');
  doc.moveTo(0, 175).bezierCurveTo(30, 90, 100, 22, 195, 0)
    .lineWidth(0.8).strokeOpacity(0.45).stroke('#C9D1E4');

  // Bottom-right blue sweep with a white swoosh crossing it
  doc.strokeOpacity(1);
  doc.moveTo(W, 700).bezierCurveTo(W - 20, 770, W - 60, 815, W - 120, H).lineTo(W, H).closePath()
    .fill(COLORS.blue);
  doc.moveTo(W, 625).bezierCurveTo(W - 30, 735, W - 105, 810, W - 185, H).lineTo(W - 135, H)
    .bezierCurveTo(W - 75, 812, W - 25, 755, W, 680).closePath().fill('#FFFFFF');
  doc.moveTo(W, 625).bezierCurveTo(W - 30, 735, W - 105, 810, W - 185, H)
    .lineWidth(1).strokeOpacity(0.6).stroke('#D3D9E8');
  doc.moveTo(W, 680).bezierCurveTo(W - 25, 755, W - 75, 812, W - 135, H)
    .lineWidth(0.8).strokeOpacity(0.45).stroke('#C9D1E4');

  // Right crescent wave
  doc.moveTo(W, 240).bezierCurveTo(W - 45, 420, W - 40, 600, W, 700).closePath()
    .fillOpacity(0.55).fill('#F2F4FA');
  doc.restore();

  // Dotted texture along both edges
  drawDots(doc, { fromY: 175, toY: 595, side: 'left', W });
  drawDots(doc, { fromY: 255, toY: 815, side: 'right', W });

  drawSeal(doc, W / 2, 119, 47);
}

// ─── Text layout ─────────────────────────────────────────────────────────────

/** Fit a single line inside maxWidth by shrinking the font size. */
function fittedSize(doc, font, text, preferred, maxWidth) {
  doc.font(font).fontSize(preferred);
  const width = doc.widthOfString(text);
  return width > maxWidth ? Math.floor((preferred * maxWidth) / width * 10) / 10 : preferred;
}

/**
 * Minimal rich-text engine: words made of runs ({ text, sup?, bold? }), wrapped to maxWidth and
 * centered line by line. pdfkit can't raise a superscript inside centered wrapped text, so we
 * measure and place each run ourselves.
 */
function layoutParagraph(doc, words, { size, maxWidth }) {
  const supSize = size * 0.62;
  const runWidth = (run) => {
    doc.font(run.bold ? 'CertBodyBold' : 'CertBody').fontSize(run.sup ? supSize : size);
    return doc.widthOfString(run.text);
  };
  doc.font('CertBody').fontSize(size);
  const space = doc.widthOfString(' ');

  const lines = [];
  let current = [];
  let width = 0;
  for (const word of words) {
    const w = word.reduce((sum, run) => sum + runWidth(run), 0);
    const next = current.length ? width + space + w : w;
    if (current.length && next > maxWidth) {
      lines.push({ words: current, width });
      current = [{ runs: word, width: w }];
      width = w;
    } else {
      current.push({ runs: word, width: w });
      width = next;
    }
  }
  if (current.length) lines.push({ words: current, width });
  return { lines, space, supSize };
}

function drawParagraph(doc, words, { top, size, lineHeight, maxWidth, color }) {
  const W = doc.page.width;
  const { lines, space, supSize } = layoutParagraph(doc, words, { size, maxWidth });
  let y = top;
  for (const line of lines) {
    let x = (W - line.width) / 2;
    line.words.forEach((word, i) => {
      if (i > 0) x += space;
      for (const run of word.runs) {
        doc.font(run.bold ? 'CertBodyBold' : 'CertBody').fontSize(run.sup ? supSize : size).fillColor(color);
        const rise = run.sup ? -size * 0.02 : 0;
        doc.text(run.text, x, y + rise, { lineBreak: false });
        x += doc.widthOfString(run.text);
      }
    });
    y += lineHeight;
  }
  return y;
}

/** "plain text" -> words; each word one plain run. */
function plainWords(text) {
  return String(text).split(/\s+/).filter(Boolean).map((w) => [{ text: w }]);
}

/** '2026-12-12' -> words ['12' + sup 'th', 'December', '2026'] */
function dateWords(dateOnly) {
  const p = ordinalDateParts(dateOnly);
  if (!p) return [];
  return [[{ text: p.day }, { text: p.suffix, sup: true }], ...plainWords(p.rest)];
}

function bodyParagraphs(details) {
  const pronoun = pronounFor(details.salutation);
  const first = [
    ...plainWords(`This is to certify that ${pronoun} was employed with ${details.companyName} as a`),
    ...plainWords(details.designation),
    ...plainWords(`in the ${departmentLabel(details.department)} from`),
    ...dateWords(details.startDate),
    ...plainWords('to'),
    ...dateWords(details.endDate),
  ];
  // Trailing period attached to the last word.
  first[first.length - 1] = [...first[first.length - 1], { text: '.' }];

  const second = plainWords(
    'During this period, the employee performed the assigned responsibilities and completed the work ' +
      'with dedication and sincerity. We appreciate their contribution to the organization and wish ' +
      'them all the best for their future career.',
  );
  return [first, second];
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * @param {object} params
 * @param {object} params.details      resolved certificate details (see certificate-details.js)
 * @param {string} [params.certificateNo]
 * @param {string} [params.verifyUrl]  absolute public verification URL
 * @param {boolean} [params.preview]   adds a "PREVIEW" watermark (admin review before approval)
 * @returns {Promise<Buffer>}
 */
function generateCertificatePdf({ details, certificateNo, verifyUrl, preview = false }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      layout: 'portrait',
      margin: 0,
      info: {
        Title: certificateNo ? `Certificate ${certificateNo}` : 'Certificate (preview)',
        Author: details.companyName,
        Subject: `Certificate for ${details.studentName}`,
      },
    });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.registerFont('CertHeading', FONTS.heading);
    doc.registerFont('CertName', FONTS.name);
    doc.registerFont('CertBody', FONTS.body);
    doc.registerFont('CertBodyBold', FONTS.bodyBold);

    const W = doc.page.width;
    drawBackground(doc);

    // Heading
    const heading = 'TO WHOMSOEVER IT MAY CONCERN';
    const headingSize = fittedSize(doc, 'CertHeading', heading, 26.5, W - 80);
    doc.font('CertHeading').fontSize(headingSize).fillColor(COLORS.navy)
      .text(heading, 0, 236, { width: W, align: 'center', characterSpacing: 0.3, lineBreak: false });

    // Presented-to line
    doc.font('CertBody').fontSize(11.5).fillColor(COLORS.text)
      .text('This certificate is proudly presented to', 0, 317, { width: W, align: 'center' });

    // Name
    const fullName = [details.salutation, details.studentName].filter(Boolean).join(' ');
    const nameSize = fittedSize(doc, 'CertName', fullName, 34, W - 110);
    doc.font('CertName').fontSize(nameSize).fillColor(COLORS.nameBlue)
      .text(fullName, 0, 370 + (34 - nameSize) / 2, { width: W, align: 'center', lineBreak: false });

    // Body
    const [first, second] = bodyParagraphs(details);
    const bodyOpts = { size: 12.6, lineHeight: 23, maxWidth: 455, color: COLORS.text };
    const afterFirst = drawParagraph(doc, first, { ...bodyOpts, top: 447 });
    drawParagraph(doc, second, { ...bodyOpts, top: afterFirst });

    // Signatory
    doc.font('CertBodyBold').fontSize(12.5).fillColor(COLORS.navy)
      .text(SIGNATORY.name, 0, 691, { width: W, align: 'center' });
    doc.font('CertBody').fontSize(11.5).fillColor(COLORS.text)
      .text(SIGNATORY.title, 0, 783, { width: W, align: 'center' });

    // Certificate number + verification (small, unobtrusive)
    if (certificateNo) {
      const line = verifyUrl
        ? `Certificate No: ${certificateNo}   |   Verify at ${verifyUrl}`
        : `Certificate No: ${certificateNo}`;
      doc.font('CertBody').fontSize(7.5).fillColor(COLORS.muted)
        .text(line, 40, 812, { width: W - 80, align: 'center', lineBreak: false });
    }

    if (preview) {
      doc.save();
      doc.rotate(-35, { origin: [W / 2, doc.page.height / 2] });
      doc.font('CertHeading').fontSize(96).fillOpacity(0.07).fillColor('#0B2A55')
        .text('PREVIEW', 0, doc.page.height / 2 - 55, { width: W, align: 'center', lineBreak: false });
      doc.restore();
    }

    doc.end();
  });
}

module.exports = { generateCertificatePdf };
