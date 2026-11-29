'use strict';

const {
  ReceiptService,
} = require('../../../modules/payments/services/receipt.service');
const { downloadReceipt } = require('../../../modules/payments/payments.controller');
const { PAYMENT_STATUS, ROLES } = require('../../../common/constants');
const { ApiError } = require('../../../utils');

describe('Unit: PDF Receipt Generator & Download (PAY-15)', () => {
  let mockPrisma;
  let receiptService;

  const sampleStudent = {
    id: 'usr_student_01',
    role: ROLES.STUDENT,
    name: 'Rohan Verma',
    email: 'rohan@example.com',
  };

  const sampleAdmin = {
    id: 'usr_admin_99',
    role: ROLES.ADMIN,
    name: 'Admin User',
    email: 'admin@alfre.in',
  };

  const sampleOtherStudent = {
    id: 'usr_student_02',
    role: ROLES.STUDENT,
    name: 'Other Student',
    email: 'other@example.com',
  };

  const sampleSuccessPayment = {
    id: 'pay_succ_123',
    userId: 'usr_student_01',
    enrollmentId: 'enr_456',
    orderId: 'ORD_ENR_12345678_ABCD',
    amount: 4999,
    status: PAYMENT_STATUS.SUCCESS,
    provider: 'hdfc',
    method: 'UPI',
    receiptId: 'REC-202611-ABCD99',
    paidAt: new Date('2026-11-23T10:00:00Z'),
    user: sampleStudent,
    enrollment: {
      id: 'enr_456',
      plan: {
        id: 'plan_789',
        name: 'Full Stack Engineering',
        durationMonths: 6,
        designation: { name: 'Software Development Engineer' },
        domain: { name: 'Information Technology' },
      },
    },
  };

  beforeEach(() => {
    mockPrisma = {
      payment: {
        findFirst: jest.fn(),
        update: jest.fn(),
      },
    };

    receiptService = new ReceiptService({ prisma: mockPrisma });
  });

  describe('Validation & Authorization Checks', () => {
    it('should throw badRequest if paymentId is missing or empty', async () => {
      await expect(receiptService.generateReceipt(null)).rejects.toThrow(ApiError);
      await expect(receiptService.generateReceipt('')).rejects.toThrow(ApiError);
      await expect(receiptService.generateReceipt(12345)).rejects.toThrow(ApiError);
    });

    it('should throw notFound if payment record does not exist', async () => {
      mockPrisma.payment.findFirst.mockResolvedValue(null);

      await expect(
        receiptService.generateReceipt('non_existent_pay', sampleStudent)
      ).rejects.toThrow(ApiError);

      expect(mockPrisma.payment.findFirst).toHaveBeenCalledWith({
        where: {
          OR: [
            { id: 'non_existent_pay' },
            { orderId: 'non_existent_pay' },
            { hdfcOrderId: 'non_existent_pay' },
            { enrollmentId: 'non_existent_pay' },
          ],
        },
        include: expect.any(Object),
      });
    });

    it('should throw forbidden 403 if another student attempts to download someone else receipt', async () => {
      mockPrisma.payment.findFirst.mockResolvedValue(sampleSuccessPayment);

      await expect(
        receiptService.generateReceipt(sampleSuccessPayment.id, sampleOtherStudent)
      ).rejects.toThrow(ApiError);
    });

    it('should allow payment owner student to generate receipt', async () => {
      mockPrisma.payment.findFirst.mockResolvedValue(sampleSuccessPayment);

      const result = await receiptService.generateReceipt(
        sampleSuccessPayment.id,
        sampleStudent
      );

      expect(result).toBeDefined();
      expect(result.filename).toBe(`receipt-${sampleSuccessPayment.orderId}.pdf`);
    });

    it('should allow ADMIN user to generate any student receipt', async () => {
      mockPrisma.payment.findFirst.mockResolvedValue(sampleSuccessPayment);

      const result = await receiptService.generateReceipt(
        sampleSuccessPayment.id,
        sampleAdmin
      );

      expect(result).toBeDefined();
      expect(result.receiptId).toBe('REC-202611-ABCD99');
    });

    it('should throw badRequest if payment status is not SUCCESS (e.g. FAILED, CREATED, PENDING)', async () => {
      const pendingPayment = {
        ...sampleSuccessPayment,
        status: PAYMENT_STATUS.PENDING,
      };
      mockPrisma.payment.findFirst.mockResolvedValue(pendingPayment);

      await expect(
        receiptService.generateReceipt(pendingPayment.id, sampleStudent)
      ).rejects.toThrow(ApiError);

      const failedPayment = {
        ...sampleSuccessPayment,
        status: PAYMENT_STATUS.FAILED,
      };
      mockPrisma.payment.findFirst.mockResolvedValue(failedPayment);

      await expect(
        receiptService.generateReceipt(failedPayment.id, sampleStudent)
      ).rejects.toThrow(ApiError);
    });
  });

  describe('Receipt ID Handling & PDF Generation', () => {
    it('should generate and persist unique receiptId if not already present on payment', async () => {
      const paymentWithoutReceipt = {
        ...sampleSuccessPayment,
        receiptId: null,
      };

      mockPrisma.payment.findFirst.mockResolvedValue(paymentWithoutReceipt);
      mockPrisma.payment.update.mockResolvedValue({
        ...paymentWithoutReceipt,
        receiptId: 'REC-GENERATED-1',
      });

      const result = await receiptService.generateReceipt(
        paymentWithoutReceipt.id,
        sampleStudent
      );

      expect(mockPrisma.payment.update).toHaveBeenCalledWith({
        where: { id: paymentWithoutReceipt.id },
        data: { receiptId: expect.stringMatching(/^REC-\d+-[A-Z0-9]+$/) },
      });
      expect(result.receiptId).toMatch(/^REC-\d+-[A-Z0-9]+$/);
    });

    it('should produce a valid PDF buffer starting with standard %PDF signature', async () => {
      mockPrisma.payment.findFirst.mockResolvedValue(sampleSuccessPayment);

      const result = await receiptService.generateReceipt(
        sampleSuccessPayment.id,
        sampleStudent
      );

      expect(Buffer.isBuffer(result.buffer)).toBe(true);
      expect(result.buffer.length).toBeGreaterThan(500); // Standard minimal PDF size

      // Verify PDF magic bytes '%PDF'
      const pdfHeader = result.buffer.slice(0, 4).toString('utf-8');
      expect(pdfHeader).toBe('%PDF');

      expect(result.contentType).toBe('application/pdf');
      expect(result.filename).toBe(`receipt-${sampleSuccessPayment.orderId}.pdf`);
    });
  });

  describe('PaymentsController: downloadReceipt Endpoint', () => {
    let mockReq;
    let mockRes;
    let mockNext;

    beforeEach(() => {
      mockReq = {
        params: { id: 'pay_succ_123' },
        user: sampleStudent,
      };
      mockRes = {
        setHeader: jest.fn(),
        end: jest.fn(),
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      };
      mockNext = jest.fn();
    });

    it('should set headers and stream the generated PDF buffer to client', async () => {
      const samplePdfBuffer = Buffer.from('%PDF-1.4 test mock buffer');
      const mockResult = {
        buffer: samplePdfBuffer,
        filename: 'receipt-ORD_ENR_123.pdf',
        contentType: 'application/pdf',
      };

      const { receiptService: realReceiptService } = require('../../../modules/payments/services/receipt.service');
      const generateSpy = jest
        .spyOn(realReceiptService, 'generateReceipt')
        .mockResolvedValue(mockResult);

      await downloadReceipt(mockReq, mockRes, mockNext);

      expect(generateSpy).toHaveBeenCalledWith('pay_succ_123', sampleStudent);
      expect(mockRes.setHeader).toHaveBeenCalledWith('Content-Type', 'application/pdf');
      expect(mockRes.setHeader).toHaveBeenCalledWith(
        'Content-Disposition',
        'attachment; filename="receipt-ORD_ENR_123.pdf"'
      );
      expect(mockRes.setHeader).toHaveBeenCalledWith('Content-Length', samplePdfBuffer.length);
      expect(mockRes.end).toHaveBeenCalledWith(samplePdfBuffer);

      generateSpy.mockRestore();
    });
  });
});
