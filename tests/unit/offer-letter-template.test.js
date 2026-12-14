'use strict';

const mockSendMail = jest.fn().mockResolvedValue({ messageId: 'msg-1' });

jest.mock('nodemailer', () => ({
  createTransport: jest.fn(() => ({
    sendMail: mockSendMail,
  })),
}));

jest.mock('../../src/database', () => ({
  prisma: {
    emailJob: {
      create: jest.fn().mockResolvedValue({ id: 'job-1' }),
      update: jest.fn().mockResolvedValue({ id: 'job-1', status: 'SENT' }),
    },
  },
}));

jest.mock('../../src/libs/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const {
  getOfferLetterEmailTemplate,
  generateOfferLetterPdfBuffer,
  formatOfferLetterDate,
  layoutRichTextLines,
} = require('../../src/libs/email/templates/offer-letter.template');
const { sendOfferLetterEmail } = require('../../src/libs/email');

describe('Final Offer Letter Template & PDF Email Attachment', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('formats joining dates with ordinal day, month name, and year', () => {
    expect(formatOfferLetterDate(new Date(2026, 11, 1))).toBe('1st December 2026');
    expect(formatOfferLetterDate(new Date(2026, 11, 2))).toBe('2nd December 2026');
    expect(formatOfferLetterDate(new Date(2026, 11, 3))).toBe('3rd December 2026');
    expect(formatOfferLetterDate(new Date(2026, 11, 12))).toBe('12th December 2026');
    expect(formatOfferLetterDate('12th December 2026')).toBe('12th December 2026');
  });

  it('renders HTML email using the student name, company, duration, and updated copy', () => {
    const { subject, html } = getOfferLetterEmailTemplate({
      studentName: 'Ms. Namira A S',
      designationName: 'Trainee Software Developer',
      department: 'Development',
      joiningDate: new Date(2026, 11, 12),
      duration: '6 Months',
      companyName: 'Inlarge Software Pvt Ltd',
    });

    expect(subject).toBe('Internship Offer Letter — Inlarge Software Pvt Ltd');
    expect(html).toContain('INTERNSHIP OFFER LETTER');
    expect(html).toContain('This certificate is proudly presented to');
    expect(html).toContain('Ms. Namira A S');
    expect(html).toContain('Inlarge Software Pvt Ltd');
    expect(html).toContain('Trainee Software Developer');
    expect(html).toContain('12th December 2026');
    expect(html).toContain('6 Months');
    expect(html).toContain('Mr. Dhananjay Pisal');
    expect(html).toContain('Director');
    expect(html).toContain('attached to this email');
  });

  it('generates a valid downloadable PDF buffer matching the offer letter layout', async () => {
    const pdfBuffer = await generateOfferLetterPdfBuffer({
      studentName: 'Ms. Namira A S',
      designationName: 'Trainee Software Developer',
      department: 'Development',
      joiningDate: '12th December 2026',
      duration: '6 Months',
      companyName: 'Inlarge Software Pvt Ltd',
    });

    expect(Buffer.isBuffer(pdfBuffer)).toBe(true);
    expect(pdfBuffer.length).toBeGreaterThan(1500);
    expect(pdfBuffer.subarray(0, 5).toString('utf8')).toBe('%PDF-');
  });

  it('wraps mixed bold and regular tokens within maxWidth without overlapping text', async () => {
    const PDFDocument = require('pdfkit');
    const doc = new PDFDocument({ size: 'A4', margin: 0 });
    const maxWidth = 443;
    const lines = layoutRichTextLines(
      doc,
      [
        { text: 'We are pleased to offer you an internship at ' },
        { text: 'V-Proteins Private Limited', bold: true },
        { text: ' for the position of Trainee Software Engineer in the Insurance Department. Your internship will start from ' },
        { text: '10th December 2026', bold: true },
        { text: ' and will be for a duration of ' },
        { text: '3 Months', bold: true },
        { text: '.' },
      ],
      maxWidth,
      12.5,
    );

    expect(lines.length).toBeGreaterThanOrEqual(3);
    for (const line of lines) {
      const totalWidth = line.reduce((sum, token) => sum + token.width, 0);
      expect(totalWidth).toBeLessThanOrEqual(maxWidth);
      expect(line[line.length - 1].isSpace).toBe(false);
    }

    const pdfBuffer = await generateOfferLetterPdfBuffer({
      studentName: 'Tanuja Patil',
      designationName: 'Trainee Software Engineer',
      department: 'Insurance',
      joiningDate: '10th December 2026',
      duration: '3 Months',
      companyName: 'V-Proteins',
    });
    expect(pdfBuffer.subarray(0, 5).toString('utf8')).toBe('%PDF-');
  });

  it('attaches the generated PDF offer letter when emailing the student', async () => {
    const result = await sendOfferLetterEmail({
      to: 'namira@example.com',
      studentName: 'Ms. Namira A S',
      designationName: 'Trainee Software Developer',
      department: 'Development',
      joiningDate: '12th December 2026',
      duration: '6 Months',
      companyName: 'Inlarge Software Pvt Ltd',
    });

    expect(result.status).toBe('SENT');
    expect(mockSendMail).toHaveBeenCalledTimes(1);
    const mailArgs = mockSendMail.mock.calls[0][0];
    expect(mailArgs.to).toBe('namira@example.com');
    expect(mailArgs.attachments).toHaveLength(1);
    expect(mailArgs.attachments[0]).toEqual(
      expect.objectContaining({
        filename: 'Offer-Letter-Ms-Namira-A-S.pdf',
        contentType: 'application/pdf',
      }),
    );
    expect(Buffer.isBuffer(mailArgs.attachments[0].content)).toBe(true);
    expect(mailArgs.attachments[0].content.subarray(0, 5).toString('utf8')).toBe('%PDF-');
  });
});
