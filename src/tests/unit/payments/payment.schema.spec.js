'use strict';

const { Prisma } = require('@prisma/client');

describe('Unit: Payment Schema & Prisma Model (PAY-01)', () => {
  it('should expose Payment and PaymentEvent model definitions in Prisma DMMF', () => {
    expect(Prisma.dmmf).toBeDefined();
    expect(Prisma.dmmf.datamodel).toBeDefined();

    const paymentModel = Prisma.dmmf.datamodel.models.find((m) => m.name === 'Payment');
    expect(paymentModel).toBeDefined();

    const paymentEventModel = Prisma.dmmf.datamodel.models.find((m) => m.name === 'PaymentEvent');
    expect(paymentEventModel).toBeDefined();
  });

  it('should contain all required HDFC SmartGateway tracking fields in Payment model', () => {
    const paymentModel = Prisma.dmmf.datamodel.models.find((m) => m.name === 'Payment');
    const fieldNames = paymentModel.fields.map((f) => f.name);

    // Existing core fields
    expect(fieldNames).toContain('id');
    expect(fieldNames).toContain('enrollmentId');
    expect(fieldNames).toContain('userId');
    expect(fieldNames).toContain('orderId');
    expect(fieldNames).toContain('provider');
    expect(fieldNames).toContain('amount');
    expect(fieldNames).toContain('currency');
    expect(fieldNames).toContain('status');
    expect(fieldNames).toContain('gatewayReference');

    // New HDFC & tracking fields added in PAY-01
    expect(fieldNames).toContain('hdfcOrderId');
    expect(fieldNames).toContain('hdfcSessionId');
    expect(fieldNames).toContain('paymentUrl');
    expect(fieldNames).toContain('method');
    expect(fieldNames).toContain('receiptId');
    expect(fieldNames).toContain('paidAt');
    expect(fieldNames).toContain('refundId');
    expect(fieldNames).toContain('refundAmount');
    expect(fieldNames).toContain('refundStatus');
    expect(fieldNames).toContain('failureReason');
    expect(fieldNames).toContain('expiresAt');
  });

  it('should ensure unique constraints are properly configured on Payment and PaymentEvent', () => {
    const paymentModel = Prisma.dmmf.datamodel.models.find((m) => m.name === 'Payment');
    const hdfcOrderField = paymentModel.fields.find((f) => f.name === 'hdfcOrderId');
    const receiptIdField = paymentModel.fields.find((f) => f.name === 'receiptId');

    expect(hdfcOrderField.isUnique).toBe(true);
    expect(receiptIdField.isUnique).toBe(true);

    const paymentEventModel = Prisma.dmmf.datamodel.models.find((m) => m.name === 'PaymentEvent');
    const eventIdField = paymentEventModel.fields.find((f) => f.name === 'eventId');
    expect(eventIdField.isUnique).toBe(true);
  });
});
