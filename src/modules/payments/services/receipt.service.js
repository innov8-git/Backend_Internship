'use strict';

const PDFDocument = require('pdfkit');
const { prisma: defaultPrisma } = require('../../../database');
const { PAYMENT_STATUS, ROLES } = require('../../../common/constants');
const { ApiError } = require('../../../utils');
const logger = require('../../../libs/logger');

/**
 * Receipt Service
 * Dynamic PDF generator and tax invoice builder for successful payments.
 */
class ReceiptService {
  constructor({ prisma = defaultPrisma } = {}) {
    this.prisma = prisma;
  }

  /**
   * Generates a tax invoice / payment receipt PDF buffer.
   *
   * @param {string} paymentId - ID or OrderID of the payment record
   * @param {Object} [user] - Authenticated user context for authorization checks
   * @returns {Promise<{ buffer: Buffer, filename: string, contentType: string, receiptId: string, payment: Object }>}
   */
  async generateReceipt(paymentId, user = null) {
    if (!paymentId || typeof paymentId !== 'string') {
      throw ApiError.badRequest('INVALID_PAYMENT_ID', 'Payment ID must be a non-empty string.');
    }

    const payment = await this.prisma.payment.findFirst({
      where: {
        OR: [
          { id: paymentId },
          { orderId: paymentId },
          { hdfcOrderId: paymentId },
          { enrollmentId: paymentId },
        ],
      },
      include: {
        user: true,
        enrollment: {
          include: {
            team: true,
            plan: {
              include: {
                designation: true,
                domain: true,
              },
            },
          },
        },
      },
    });

    if (!payment) {
      throw ApiError.notFound('PAYMENT_NOT_FOUND', 'Payment record not found.');
    }

    // Authorization Check: Student can only download their own receipt; Admin can download any
    if (user) {
      const isAdmin = user.role === ROLES.ADMIN;
      const isOwner = payment.userId === user.id;

      if (!isAdmin && !isOwner) {
        throw ApiError.forbidden(
          'FORBIDDEN',
          'You are not authorized to access or download this payment receipt.'
        );
      }
    }

    // Status Check: Receipt only available for SUCCESS payments
    if (payment.status !== PAYMENT_STATUS.SUCCESS) {
      throw ApiError.badRequest(
        'RECEIPT_NOT_AVAILABLE',
        `Receipt is only available for successful payments. Current payment status is "${payment.status}".`
      );
    }

    // Generate receiptId if not already set
    let receiptId = payment.receiptId;
    if (!receiptId) {
      const cleanSlice = (payment.orderId || payment.id).replace(/[^a-zA-Z0-9]/g, '').slice(-6).toUpperCase();
      receiptId = `REC-${Date.now()}-${cleanSlice}`;

      try {
        await this.prisma.payment.update({
          where: { id: payment.id },
          data: { receiptId },
        });
        payment.receiptId = receiptId;
      } catch (err) {
        logger.warn(`[ReceiptService] Failed to persist receiptId for payment ${payment.id}: ${err.message}`);
      }
    }

    const buffer = await this._buildPdfBuffer(payment, receiptId);
    const filename = `receipt-${payment.orderId || payment.id}.pdf`;

    return {
      buffer,
      filename,
      contentType: 'application/pdf',
      receiptId,
      payment,
    };
  }

  /**
   * Internal PDFKit document generation.
   *
   * @param {Object} payment
   * @param {string} receiptId
   * @returns {Promise<Buffer>}
   */
  _buildPdfBuffer(payment, receiptId) {
    return new Promise((resolve, reject) => {
      try {
        const doc = new PDFDocument({
          size: 'A4',
          margin: 40,
          info: {
            Title: `Payment Receipt - ${payment.orderId}`,
            Author: 'ALFRE Internship Portal',
            Subject: 'Official Payment Receipt & Tax Invoice',
            Creator: 'ALFRE Financial Engine',
          },
        });

        const chunks = [];
        doc.on('data', (chunk) => chunks.push(chunk));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', (err) => reject(err));

        const studentName = payment.user?.name || 'Enrolled Student';
        const studentEmail = payment.user?.email || 'N/A';
        const planName =
          payment.enrollment?.plan?.designation?.name ||
          payment.enrollment?.plan?.name ||
          'Professional Internship Program';
        const domainName = payment.enrollment?.plan?.domain?.name || 'Engineering & Technology';
        const durationMonths = payment.enrollment?.plan?.durationMonths || 3;
        const rawAmount = Number(payment.amount || 0);
        // Payments amount in database is stored in paise (e.g. 180000 = ₹1,800.00). Normalize to rupees:
        const totalAmount = rawAmount > 500 ? Math.round((rawAmount / 100) * 100) / 100 : rawAmount;
        // Financials: GST inclusive calculation (18%)
        const baseAmount = Math.round((totalAmount / 1.18) * 100) / 100;
        const gstAmount = Math.round((totalAmount - baseAmount) * 100) / 100;
        const paymentDate = (payment.paidAt || payment.updatedAt || new Date()).toLocaleDateString('en-IN', {
          day: '2-digit',
          month: 'short',
          year: 'numeric',
        });
        const paymentMethod = payment.method || payment.provider?.toUpperCase() || 'HDFC SmartGateway';

        // --- PDF Rendering ---
        // Top Header Accent Bar
        doc.rect(0, 0, 595.28, 8).fill('#4F46E5');

        // Brand & Organization
        doc.fillColor('#1E1B4B').fontSize(22).font('Helvetica-Bold').text('ALFRE INTERNSHIP PORTAL', 40, 35);
        doc.fillColor('#64748B').fontSize(9).font('Helvetica').text('Excellence in Technology, Mentorship & Industrial Training', 40, 62);
        doc.text('Website: alfre.in  |  Support: support@alfre.in', 40, 74);

        // Invoice Title & Status Badge
        doc.fillColor('#0F172A').fontSize(14).font('Helvetica-Bold').text('PAYMENT RECEIPT / TAX INVOICE', 350, 35, { align: 'right', width: 205 });
        doc.fillColor('#059669').fontSize(10).font('Helvetica-Bold').text('STATUS: PAID', 350, 53, { align: 'right', width: 205 });
        doc.fillColor('#64748B').fontSize(9).font('Helvetica').text(`Receipt No: ${receiptId}`, 350, 67, { align: 'right', width: 205 });
        doc.text(`Date: ${paymentDate}`, 350, 79, { align: 'right', width: 205 });

        // Divider
        doc.strokeColor('#E2E8F0').lineWidth(1).moveTo(40, 100).lineTo(555, 100).stroke();

        // 2-Column Info Section
        const topSectionY = 115;
        // Box 1: Billed To
        doc.rect(40, topSectionY, 245, 80).fillAndStroke('#F8FAFC', '#E2E8F0');
        doc.fillColor('#4F46E5').fontSize(10).font('Helvetica-Bold').text('BILLED TO', 52, topSectionY + 10);
        doc.fillColor('#0F172A').fontSize(11).font('Helvetica-Bold').text(studentName, 52, topSectionY + 26);
        doc.fillColor('#475569').fontSize(9).font('Helvetica').text(`Email: ${studentEmail}`, 52, topSectionY + 42);
        doc.text(`Student ID: ${(payment.userId || '').slice(0, 16)}...`, 52, topSectionY + 56);

        // Box 2: Payment Details
        doc.rect(310, topSectionY, 245, 80).fillAndStroke('#F8FAFC', '#E2E8F0');
        doc.fillColor('#4F46E5').fontSize(10).font('Helvetica-Bold').text('PAYMENT DETAILS', 322, topSectionY + 10);
        doc.fillColor('#0F172A').fontSize(9).font('Helvetica-Bold').text('Order ID:', 322, topSectionY + 26);
        doc.fillColor('#475569').fontSize(9).font('Helvetica').text(payment.orderId, 380, topSectionY + 26);
        doc.fillColor('#0F172A').fontSize(9).font('Helvetica-Bold').text('Gateway:', 322, topSectionY + 42);
        doc.fillColor('#475569').fontSize(9).font('Helvetica').text('HDFC SmartGateway', 380, topSectionY + 42);
        doc.fillColor('#0F172A').fontSize(9).font('Helvetica-Bold').text('Method:', 322, topSectionY + 56);
        doc.fillColor('#475569').fontSize(9).font('Helvetica').text(paymentMethod, 380, topSectionY + 56);

        // Table Header
        const tableY = 215;
        doc.rect(40, tableY, 515, 24).fill('#F1F5F9');
        doc.fillColor('#334155').fontSize(9).font('Helvetica-Bold');
        doc.text('DESCRIPTION / INTERNSHIP PROGRAM', 52, tableY + 7);
        doc.text('DOMAIN', 300, tableY + 7);
        doc.text('DURATION', 410, tableY + 7);
        doc.text('AMOUNT (INR)', 470, tableY + 7, { align: 'right', width: 75 });

        // Table Row
        const rowY = tableY + 28;
        const snapshot = payment.enrollment?.priceSnapshot || {};
        const isTeamOrder =
          payment.enrollment?.enrollmentType === 'TEAM' ||
          Boolean(payment.enrollment?.teamId) ||
          Number(snapshot.seatCount) > 1;
        const seatCount = Number(snapshot.seatCount) || payment.enrollment?.team?.targetSize || 1;
        const groupDisc = Number(snapshot.groupDiscountPercent) || 0;
        const teamName = payment.enrollment?.team?.name || null;
        const teamCollege = payment.enrollment?.team?.college || null;

        const itemTitle = isTeamOrder
          ? `${planName} (Group · ${seatCount} Members)`
          : planName;
        const itemSubline = isTeamOrder
          ? [
              teamName ? `Team: ${teamName}` : null,
              teamCollege ? `College: ${teamCollege}` : null,
              groupDisc > 0 ? `Group Discount: ${groupDisc}%` : null,
            ]
              .filter(Boolean)
              .join(' | ') || `Enrollment ID: ${payment.enrollmentId}`
          : `Enrollment ID: ${payment.enrollmentId}`;

        doc.fillColor('#0F172A').fontSize(9).font('Helvetica-Bold').text(itemTitle, 52, rowY);
        doc.fillColor('#64748B').fontSize(8).font('Helvetica').text(itemSubline, 52, rowY + 13, { width: 240 });
        doc.fillColor('#334155').fontSize(9).font('Helvetica').text(domainName, 300, rowY);
        doc.text(`${durationMonths} Months`, 410, rowY);
        doc.fillColor('#0F172A').fontSize(9).font('Helvetica-Bold').text(`Rs. ${totalAmount.toFixed(2)}`, 470, rowY, { align: 'right', width: 75 });

        // Table Divider
        doc.strokeColor('#E2E8F0').lineWidth(1).moveTo(40, rowY + 32).lineTo(555, rowY + 32).stroke();

        // Financial Breakdown Table (Bottom Right)
        const summaryY = rowY + 45;
        doc.fillColor('#64748B').fontSize(9).font('Helvetica');
        doc.text('Taxable Value (Base Fee):', 340, summaryY, { align: 'right', width: 120 });
        doc.fillColor('#0F172A').text(`Rs. ${baseAmount.toFixed(2)}`, 470, summaryY, { align: 'right', width: 75 });

        doc.fillColor('#64748B').text('GST (18% Inclusive):', 340, summaryY + 16, { align: 'right', width: 120 });
        doc.fillColor('#0F172A').text(`Rs. ${gstAmount.toFixed(2)}`, 470, summaryY + 16, { align: 'right', width: 75 });

        doc.strokeColor('#E2E8F0').lineWidth(1).moveTo(340, summaryY + 32).lineTo(555, summaryY + 32).stroke();

        doc.fillColor('#0F172A').fontSize(11).font('Helvetica-Bold');
        doc.text('Total Paid:', 340, summaryY + 38, { align: 'right', width: 120 });
        doc.fillColor('#059669').fontSize(12).text(`Rs. ${totalAmount.toFixed(2)}`, 470, summaryY + 37, { align: 'right', width: 75 });

        // Terms and Verification Note Box (Bottom Left)
        doc.rect(40, summaryY, 260, 60).fillAndStroke('#F8FAFC', '#E2E8F0');
        doc.fillColor('#4F46E5').fontSize(8).font('Helvetica-Bold').text('TAX INVOICE DETAILS', 50, summaryY + 8);
        doc.fillColor('#64748B').fontSize(7.5).font('Helvetica')
          .text('Place of Supply: Applicable State / India', 50, summaryY + 20)
          .text('Nature of Service: Professional Training & Mentorship', 50, summaryY + 30)
          .text('Transaction Verified via HDFC Bank SmartGateway S2S', 50, summaryY + 40);

        // Footer
        const footerY = 720;
        doc.strokeColor('#E2E8F0').lineWidth(1).moveTo(40, footerY).lineTo(555, footerY).stroke();
        doc.fillColor('#94A3B8').fontSize(8).font('Helvetica')
          .text('This is a computer-generated tax invoice issued by ALFRE. No physical signature is required.', 40, footerY + 10, { align: 'center', width: 515 })
          .text('For billing questions or corporate sponsorship receipts, please contact support@alfre.in.', 40, footerY + 22, { align: 'center', width: 515 });

        doc.end();
      } catch (err) {
        reject(err);
      }
    });
  }
}

const receiptService = new ReceiptService();

module.exports = {
  ReceiptService,
  receiptService,
};
