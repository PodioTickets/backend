/**
 * Total de pedido PENDING recalculado por PATCH (participantes, vaga, cupom, produtos).
 *
 * Regressão (dez/2026): o checkout reenvia os produtos sozinho depois do /pay. O PATCH
 * gravava `finalAmount` sem a taxa já congelada pelo /pay → o pedido era confirmado com o
 * total errado e o repasse (`finalAmount − serviceFee`) descontava a taxa do organizador.
 * E se o total muda com um PIX já gerado, o QR em aberto passa a cobrar o valor errado.
 */
import { ConflictException } from '@nestjs/common';
import { OrdersService } from '../orders.service';

const build = (cielo: any = {}) =>
  new OrdersService(
    {} as any,
    cielo,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    { record: () => {} } as any,
  ) as any;

describe('OrdersService.priceAfterPatch', () => {
  it('antes do /pay (sem taxa gravada) o total é só a base', () => {
    const svc = build();
    expect(svc.priceAfterPatch({ serviceFee: 0, event: { participantFeePercent: 6 } }, 7500)).toEqual({
      finalAmount: 7500,
    });
  });

  it('depois do /pay mantém a taxa congelada no total (caso #2b1d8441)', () => {
    const svc = build();
    expect(svc.priceAfterPatch({ serviceFee: 450, participantFeePercent: 6 }, 7500)).toEqual({
      finalAmount: 7950,
      serviceFee: 450,
    });
  });

  it('base mudou depois do /pay: recalcula a taxa com o percentual congelado no pedido', () => {
    const svc = build();
    expect(
      svc.priceAfterPatch({ serviceFee: 450, participantFeePercent: 6, event: { participantFeePercent: 10 } }, 15000),
    ).toEqual({ finalAmount: 15900, serviceFee: 900 });
  });
});

describe('OrdersService.unchangedWhilePaymentPending', () => {
  const svc = build();

  it('sem pagamento em andamento o PATCH segue normal', () => {
    expect(svc.unchangedWhilePaymentPending({ payment: null }, true)).toBe(false);
    expect(svc.unchangedWhilePaymentPending({ payment: { status: 'FAILED' } }, true)).toBe(false);
  });

  it('pagamento em andamento + reenvio idêntico: não grava (pedido fica como o /pay deixou)', () => {
    expect(svc.unchangedWhilePaymentPending({ payment: { status: 'PENDING', method: 'PIX' } }, false)).toBe(true);
  });

  it('pagamento em andamento + mudança de verdade: recusa', () => {
    const err = (() => {
      try {
        svc.unchangedWhilePaymentPending({ payment: { status: 'PENDING', method: 'CREDIT_CARD' } }, true);
      } catch (e) {
        return e as any;
      }
    })();
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'PAYMENT_IN_PROGRESS' });
  });
});

describe('OrdersService.patchCoupon com PIX gerado', () => {
  const orderWithPix = (code: string | null) => ({
    id: 'o1',
    userId: 'u1',
    eventId: 'e1',
    status: 'PENDING',
    totalAmount: 7500,
    discount: 750,
    serviceFee: 405,
    participantFeePercent: 6,
    finalAmount: 7155,
    coupon: code ? { id: 'c1', code, couponType: 'DISCOUNT', type: 'PERCENTAGE', value: 10 } : null,
    voucher: null,
    reservedTickets: [],
    pendingParticipants: [],
    pendingProducts: [],
    payment: { id: 'p1', method: 'PIX', status: 'PENDING', amount: 7155, transactionId: 'tx-1', metadata: {} },
    event: { participantFeePercent: 6 },
  });
  const withOrder = (order: any) => {
    const update = jest.fn();
    const client = { order: { findUnique: jest.fn().mockResolvedValue(order), update, updateMany: update } };
    const prisma = { getWriteClient: () => client, getReadClient: () => client };
    const svc = new OrdersService(prisma as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {
      record: () => {},
    } as any) as any;
    return { svc, update };
  };

  it('reaplicar o mesmo cupom não grava nada', async () => {
    const { svc, update } = withOrder(orderWithPix('ATIVA20'));
    const res = await svc.patchCoupon('u1', 'o1', { couponCode: 'ativa20' });
    expect(update).not.toHaveBeenCalled();
    expect(res.finalAmount).toBe(7155);
    expect(res.serviceFee).toBe(405);
  });

  it('trocar o cupom com o PIX em aberto é recusado', async () => {
    const { svc, update } = withOrder(orderWithPix('ATIVA20'));
    const err = await svc.patchCoupon('u1', 'o1', { couponCode: 'OUTRO10' }).catch((e: any) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'PAYMENT_IN_PROGRESS' });
    expect(update).not.toHaveBeenCalled();
  });
});
