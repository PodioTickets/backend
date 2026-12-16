/**
 * ============================================================================
 *  resolveActiveBatch — regra de FUSO do lote (wall-clock BRT +3h)
 * ============================================================================
 *  REGRESSÃO QUE ISTO TRAVA: `startDate`/`endDate` do lote são WALL-CLOCK
 *  gravados como UTC (ex.: "2030-01-10T09:30:00Z" = 09:30 no horário de Brasília
 *  pretendido pelo organizador). Comparar esse valor CRU com o instante real
 *  (`now`) abria/fechava o lote 3h CEDO no Brasil — o que fazia a tela do evento
 *  mostrar "Esgotado" ainda dentro do horário. A regra correta interpreta o
 *  wall-clock em BRT (UTC-3) via `eventWindowInstant` (+3h), a MESMA convenção da
 *  janela de inscrição (orders.reserve / registrations).
 * ============================================================================
 */
import { areBatchPeriodsUnchanged, getBatchPeriodError, getClosedBatchIds, resolveActiveBatch, type BatchWithSold } from '../batch-active.util';

/** Lote BY_TIME com defaults; sobrescreva o que o caso precisar. */
function batch(over: Partial<BatchWithSold> = {}): BatchWithSold {
  return {
    id: over.id ?? 'b',
    quantity: over.quantity ?? 10,
    availableQuantity: over.availableQuantity ?? 10,
    price: over.price ?? 10000,
    startDate: over.startDate ?? null,
    endDate: over.endDate ?? null,
    sortOrder: over.sortOrder ?? 0,
    triggerType: over.triggerType ?? 'BY_TIME',
    quantitySold: over.quantitySold ?? 0,
  };
}

describe('resolveActiveBatch — fuso wall-clock BRT (+3h)', () => {
  // 2º lote com startDate wall-clock 12:00Z (= 12:00 BRT pretendido). O instante
  // real dessa virada é 15:00Z. Entre 12:00Z e 15:00Z o 2º lote AINDA NÃO deve abrir.
  const first = batch({ id: 'l1', sortOrder: 0, price: 5000 });
  const second = batch({
    id: 'l2',
    sortOrder: 1,
    price: 8000,
    startDate: new Date('2030-01-10T12:00:00.000Z'),
  });

  it('NÃO avança pro 2º lote no wall-clock cru (12:00Z) — abriria 3h cedo', () => {
    const now = new Date('2030-01-10T12:00:00.000Z');
    const { batch: active, batchNumber } = resolveActiveBatch([first, second], now);
    expect(active.id).toBe('l1');
    expect(batchNumber).toBe(1);
  });

  it('ainda no 1º lote 1min antes do instante real da virada (14:59Z)', () => {
    const now = new Date('2030-01-10T14:59:00.000Z');
    const { batch: active } = resolveActiveBatch([first, second], now);
    expect(active.id).toBe('l1');
  });

  it('avança pro 2º lote no instante real em BRT (15:00Z = 12:00 BRT)', () => {
    const now = new Date('2030-01-10T15:00:00.000Z');
    const { batch: active, batchNumber } = resolveActiveBatch([first, second], now);
    expect(active.id).toBe('l2');
    expect(batchNumber).toBe(2);
  });

  it('lote único sem datas: sempre ativo (status pelo saldo)', () => {
    const now = new Date('2030-01-10T12:00:00.000Z');
    const disponivel = resolveActiveBatch([batch({ availableQuantity: 3 })], now);
    expect(disponivel.status).toBe('AVAILABLE');
    const esgotado = resolveActiveBatch([batch({ availableQuantity: 0 })], now);
    expect(esgotado.status).toBe('SOLD_OUT');
  });

  it('AFTER_PREVIOUS_SOLD_OUT ignora datas: só abre quando o anterior vende tudo', () => {
    const l1 = batch({ id: 'l1', sortOrder: 0, quantity: 5, quantitySold: 4 });
    const l2 = batch({ id: 'l2', sortOrder: 1, triggerType: 'AFTER_PREVIOUS_SOLD_OUT' });
    const now = new Date('2030-01-10T20:00:00.000Z');
    expect(resolveActiveBatch([l1, l2], now).batch.id).toBe('l1');

    const l1SoldOut = batch({ id: 'l1', sortOrder: 0, quantity: 5, quantitySold: 5 });
    expect(resolveActiveBatch([l1SoldOut, l2], now).batch.id).toBe('l2');
  });
});

describe('resolveActiveBatch — janela BY_TIME encerra + lote anterior esgotado', () => {
  // Instante real da virada = wall-clock +3h. endDate 18:00Z → encerra às 21:00Z.
  const window = {
    start: new Date('2030-03-01T09:00:00.000Z'), // abre 12:00Z real
    end: new Date('2030-03-01T18:00:00.000Z'), // encerra 21:00Z real
  };

  it('lote por tempo com estoque, DENTRO da janela → disponível', () => {
    const l1 = batch({ id: 'l1', sortOrder: 0, startDate: window.start, endDate: window.end, availableQuantity: 5 });
    const now = new Date('2030-03-01T15:00:00.000Z'); // dentro (12:00–21:00 real)
    const r = resolveActiveBatch([l1], now);
    expect(r.batch.id).toBe('l1');
    expect(r.status).toBe('AVAILABLE');
  });

  it('BUG REPORTADO: lote por tempo ENCERRADO com estoque, sem fallback → ESGOTADO (não "disponível")', () => {
    const l1 = batch({ id: 'l1', sortOrder: 0, startDate: window.start, endDate: window.end, availableQuantity: 5 });
    const now = new Date('2030-03-01T22:00:00.000Z'); // após 21:00Z real
    const r = resolveActiveBatch([l1], now);
    expect(r.batch.id).toBe('l1');
    expect(r.status).toBe('SOLD_OUT');
  });

  it('lote por tempo encerra e o PRÓXIMO por tempo ainda não abriu (intervalo) → ESGOTADO', () => {
    const l1 = batch({ id: 'l1', sortOrder: 0, startDate: window.start, endDate: window.end, availableQuantity: 3 });
    const l2 = batch({ id: 'l2', sortOrder: 1, startDate: new Date('2030-03-05T09:00:00.000Z'), availableQuantity: 10 });
    const now = new Date('2030-03-02T00:00:00.000Z'); // depois da janela de l1, antes de l2
    const r = resolveActiveBatch([l1, l2], now);
    expect(r.status).toBe('SOLD_OUT');
  });

  it('lote POR DATA ativou → o anterior com sobra NÃO volta, nem quando o atual encerra', () => {
    const l1 = batch({ id: 'l1', sortOrder: 0, quantity: 5, quantitySold: 5, availableQuantity: 0 });
    const l2 = batch({ id: 'l2', sortOrder: 1, triggerType: 'AFTER_PREVIOUS_SOLD_OUT', quantity: 10, quantitySold: 4, availableQuantity: 6 });
    const l3 = batch({ id: 'l3', sortOrder: 2, startDate: window.start, endDate: window.end, availableQuantity: 2 });
    const r = resolveActiveBatch([l1, l2, l3], new Date('2030-03-01T22:00:00.000Z')); // após a janela de l3
    expect(r.batch.id).toBe('l3');
    expect(r.status).toBe('SOLD_OUT');
  });

  it('lote POR DATA esgotado + cancelamento no anterior → a vaga NÃO volta à venda', () => {
    const l1 = batch({ id: 'l1', sortOrder: 0, startDate: window.start, quantity: 5, quantitySold: 4, availableQuantity: 1 });
    const l2 = batch({ id: 'l2', sortOrder: 1, startDate: new Date('2030-03-01T12:00:00.000Z'), quantity: 5, quantitySold: 5, availableQuantity: 0 });
    const r = resolveActiveBatch([l1, l2], new Date('2030-03-01T22:00:00.000Z'));
    expect(r.batch.id).toBe('l2');
    expect(r.status).toBe('SOLD_OUT');
  });

  it('lote POR ESGOTAMENTO ativo + cancelamento no anterior → o anterior volta até revender a vaga', () => {
    const l2 = batch({ id: 'l2', sortOrder: 1, triggerType: 'AFTER_PREVIOUS_SOLD_OUT', quantity: 5, quantitySold: 2, availableQuantity: 3 });
    const l1 = (sold: number) =>
      batch({ id: 'l1', sortOrder: 0, startDate: window.start, endDate: window.end, quantity: 5, quantitySold: sold, availableQuantity: 5 - sold });
    for (const now of [new Date('2030-03-01T15:00:00.000Z'), new Date('2030-03-01T22:00:00.000Z')]) {
      // dentro e DEPOIS da janela do l1: nos dois casos a vaga é revendida
      const voltou = resolveActiveBatch([l1(4), l2], now);
      expect(voltou.batch.id).toBe('l1');
      expect(voltou.status).toBe('AVAILABLE');
      expect(resolveActiveBatch([l1(5), l2], now).batch.id).toBe('l2'); // revendida → segue no l2
    }
  });

  it('períodos fora de ordem: vale o lote cuja data chegou por último, não o de maior posição', () => {
    const l1 = batch({ id: 'l1', sortOrder: 0 });
    const l2 = batch({ id: 'l2', sortOrder: 1, startDate: new Date('2030-03-05T00:00:00.000Z'), endDate: new Date('2030-03-10T00:00:00.000Z') });
    const l3 = batch({ id: 'l3', sortOrder: 2, startDate: window.start, endDate: window.end });
    const r = resolveActiveBatch([l1, l2, l3], new Date('2030-03-06T00:00:00.000Z'));
    expect(r.batch.id).toBe('l2');
    expect(r.status).toBe('AVAILABLE');
  });
});

describe('resolveActiveBatch — LIMBO entre por tempo (encerrado) e por esgotamento', () => {
  // L1 esgotado; L2 por tempo iniciou, ENCERROU sem esgotar (sobra estoque); L3 por
  // esgotamento (não abre, pois L2 não esgotou). O ingresso fica ESGOTADO, e um
  // cancelamento do L1 não o reabre (o L2 por data já tinha assumido — regra 15/12).
  function limboBatches(l1Available: number) {
    return [
      batch({
        id: 'l1',
        sortOrder: 0,
        startDate: new Date('2030-01-01T00:00:00.000Z'),
        endDate: new Date('2030-02-01T00:00:00.000Z'), // encerrado
        quantity: 5,
        quantitySold: 5,
        availableQuantity: l1Available,
      }),
      batch({
        id: 'l2',
        sortOrder: 1,
        startDate: new Date('2030-02-01T00:00:00.000Z'),
        endDate: new Date('2030-03-01T00:00:00.000Z'), // encerrado
        quantity: 5,
        quantitySold: 2, // NÃO esgotou
        availableQuantity: 3, // sobra estoque, mas janela acabou
      }),
      batch({ id: 'l3', sortOrder: 2, triggerType: 'AFTER_PREVIOUS_SOLD_OUT', quantity: 5, availableQuantity: 5 }),
    ];
  }
  const now = new Date('2030-03-15T00:00:00.000Z'); // após a janela do L2

  it('sem cancelamento: ingresso ESGOTADO (L2 não esgotou + janela acabou → L3 não abre)', () => {
    const r = resolveActiveBatch(limboBatches(0), now);
    // O L2 (ativo) tem estoque sobrando mas a janela encerrou → NÃO vende; L3 não abre.
    expect(r.status).toBe('SOLD_OUT');
  });

  it('cancelamento do L1 NÃO reabre o L1', () => {
    const r = resolveActiveBatch(limboBatches(1), now);
    expect(r.batch.id).toBe('l2');
    expect(r.status).toBe('SOLD_OUT');
  });
});

describe('resolveActiveBatch — progressão SEQUENCIAL (respeita a ordem dos lotes)', () => {
  it('BUG: L1 esgota mas L2 (por tempo) NÃO iniciou → NÃO pode abrir o L3 (por esgotamento)', () => {
    const l1 = batch({ id: 'l1', sortOrder: 0, quantity: 5, quantitySold: 5, availableQuantity: 0 }); // esgotado
    const l2 = batch({
      id: 'l2',
      sortOrder: 1,
      startDate: new Date('2030-05-01T12:00:00.000Z'), // futuro (não iniciou)
      quantity: 5,
      availableQuantity: 5,
    });
    const l3 = batch({ id: 'l3', sortOrder: 2, triggerType: 'AFTER_PREVIOUS_SOLD_OUT', quantity: 5, availableQuantity: 5 });
    const now = new Date('2030-03-01T12:00:00.000Z'); // antes de L2 iniciar
    const r = resolveActiveBatch([l1, l2, l3], now);
    // Trava no L1 (esgotado): L2 ainda não abriu → L3 NÃO abre. Ingresso aguarda L2.
    expect(r.batch.id).toBe('l1');
    expect(r.status).toBe('SOLD_OUT');
  });

  it('quando o tempo do L2 chega (com vaga), ele vira o ativo — não pula pro L3', () => {
    const l1 = batch({ id: 'l1', sortOrder: 0, quantity: 5, quantitySold: 5, availableQuantity: 0 });
    const l2 = batch({
      id: 'l2',
      sortOrder: 1,
      startDate: new Date('2030-03-01T06:00:00.000Z'), // inst 09:00Z
      quantity: 5,
      availableQuantity: 5,
    });
    const l3 = batch({ id: 'l3', sortOrder: 2, triggerType: 'AFTER_PREVIOUS_SOLD_OUT', quantity: 5, availableQuantity: 5 });
    const now = new Date('2030-03-01T15:00:00.000Z'); // após L2 abrir
    const r = resolveActiveBatch([l1, l2, l3], now);
    expect(r.batch.id).toBe('l2');
    expect(r.status).toBe('AVAILABLE');
  });

  it('L3 (por esgotamento) só abre depois do L2 (por tempo) iniciar E esgotar', () => {
    const l1 = batch({ id: 'l1', sortOrder: 0, quantity: 5, quantitySold: 5, availableQuantity: 0 });
    const l2 = batch({
      id: 'l2',
      sortOrder: 1,
      startDate: new Date('2030-03-01T06:00:00.000Z'), // já iniciou
      quantity: 5,
      quantitySold: 5, // esgotou
      availableQuantity: 0,
    });
    const l3 = batch({ id: 'l3', sortOrder: 2, triggerType: 'AFTER_PREVIOUS_SOLD_OUT', quantity: 5, availableQuantity: 5 });
    const now = new Date('2030-03-01T15:00:00.000Z');
    const r = resolveActiveBatch([l1, l2, l3], now);
    expect(r.batch.id).toBe('l3');
    expect(r.status).toBe('AVAILABLE');
  });
});

describe('resolveActiveBatch — esgotamento automático do ingresso (autoSoldOutAt)', () => {
  // Wall-clock 18:00Z = 18:00 BRT → instante real 21:00Z. Lote com vaga e sem janela.
  const only = batch({ id: 'l1' });
  const at = new Date('2030-05-01T18:00:00.000Z');

  it('segue AVAILABLE até o instante real em BRT (21:00Z), mesmo após o wall-clock cru', () => {
    expect(resolveActiveBatch([only], new Date('2030-05-01T21:00:00.000Z'), at).status).toBe('AVAILABLE');
  });

  it('vira SOLD_OUT depois do instante, mesmo com vaga', () => {
    const r = resolveActiveBatch([only], new Date('2030-05-01T21:00:01.000Z'), at);
    expect(r.status).toBe('SOLD_OUT');
    expect(r.batch.id).toBe('l1');
  });

  it('null/ausente = comportamento antigo', () => {
    const now = new Date('2031-01-01T00:00:00.000Z');
    expect(resolveActiveBatch([only], now, null).status).toBe('AVAILABLE');
    expect(resolveActiveBatch([only], now).status).toBe('AVAILABLE');
  });
});

describe('resolveActiveBatch — lote POR DATA abre na data mesmo com lotes anteriores com vaga (23/11)', () => {
  const start = new Date('2030-04-01T09:00:00.000Z'); // 09:00 BRT = 12:00Z real
  const after = new Date('2030-04-01T12:00:00.000Z');

  it('L1 com vaga + L2 por data → L2 vira o ativo na data', () => {
    const l1 = batch({ id: 'l1', sortOrder: 0, quantity: 10, quantitySold: 3, availableQuantity: 7 });
    const l2 = batch({ id: 'l2', sortOrder: 1, startDate: start, availableQuantity: 10 });
    expect(resolveActiveBatch([l1, l2], new Date('2030-04-01T11:59:00.000Z')).batch.id).toBe('l1');
    const r = resolveActiveBatch([l1, l2], after);
    expect(r.batch.id).toBe('l2');
    expect(r.batchNumber).toBe(2);
    expect(r.status).toBe('AVAILABLE');
  });

  it('BUG: lote por esgotamento no meio (anterior com vaga) NÃO trava o lote por data seguinte', () => {
    const l1 = batch({ id: 'l1', sortOrder: 0, quantity: 10, quantitySold: 3, availableQuantity: 7 });
    const l2 = batch({ id: 'l2', sortOrder: 1, triggerType: 'AFTER_PREVIOUS_SOLD_OUT', availableQuantity: 10 });
    const l3 = batch({ id: 'l3', sortOrder: 2, startDate: start, availableQuantity: 10 });
    const r = resolveActiveBatch([l1, l2, l3], after);
    expect(r.batch.id).toBe('l3');
    expect(r.status).toBe('AVAILABLE');
  });

  it('lote por data anterior ainda futuro NÃO trava um posterior cuja data já chegou', () => {
    const l1 = batch({ id: 'l1', sortOrder: 0, availableQuantity: 10 });
    const l2 = batch({ id: 'l2', sortOrder: 1, startDate: new Date('2030-06-01T00:00:00.000Z'), availableQuantity: 10 });
    const l3 = batch({ id: 'l3', sortOrder: 2, startDate: start, availableQuantity: 10 });
    expect(resolveActiveBatch([l1, l2, l3], after).batch.id).toBe('l3');
  });

  it('lote por data esgota → fallback NÃO reabre lote por esgotamento que nunca abriu', () => {
    const l1 = batch({ id: 'l1', sortOrder: 0, quantity: 10, quantitySold: 10, availableQuantity: 0 });
    const l2 = batch({ id: 'l2', sortOrder: 1, startDate: new Date('2030-06-01T00:00:00.000Z'), availableQuantity: 10 });
    const l3 = batch({ id: 'l3', sortOrder: 2, triggerType: 'AFTER_PREVIOUS_SOLD_OUT', availableQuantity: 10 });
    const l4 = batch({ id: 'l4', sortOrder: 3, startDate: start, quantity: 5, quantitySold: 5, availableQuantity: 0 });
    const r = resolveActiveBatch([l1, l2, l3, l4], after);
    expect(r.batch.id).toBe('l4');
    expect(r.status).toBe('SOLD_OUT');
  });
});

describe('getClosedBatchIds — lote por data ativou, os anteriores zeram (15/12)', () => {
  const l1 = batch({ id: 'l1', sortOrder: 0, startDate: new Date('2030-04-01T00:00:00.000Z') });
  const l2 = batch({ id: 'l2', sortOrder: 1, triggerType: 'AFTER_PREVIOUS_SOLD_OUT' });
  const l3 = batch({ id: 'l3', sortOrder: 2, startDate: new Date('2030-04-10T00:00:00.000Z') });
  const l4 = batch({ id: 'l4', sortOrder: 3, triggerType: 'AFTER_PREVIOUS_SOLD_OUT' });
  const l5 = batch({ id: 'l5', sortOrder: 4, startDate: new Date('2030-05-01T00:00:00.000Z') });
  const closed = (now: string) => [...getClosedBatchIds([l1, l2, l3, l4, l5], new Date(now))];

  it('antes da virada ninguém encerra; futuro também não', () => {
    expect(closed('2030-03-01T00:00:00.000Z')).toEqual([]);
    expect(closed('2030-04-10T02:59:00.000Z')).toEqual([]); // 1 min antes da virada em BRT
  });

  it('na virada encerram o anterior e o "ao esgotar" ligado a ele; os seguintes não', () => {
    expect(closed('2030-04-10T03:00:00.000Z')).toEqual(['l1', 'l2']);
    expect(closed('2030-05-02T00:00:00.000Z')).toEqual(['l1', 'l2', 'l3', 'l4']);
  });
});

describe('getBatchPeriodError — início/término obrigatórios e sem cruzamento (15/12)', () => {
  const p = (startDate: string | null, endDate: string | null, triggerType = 'BY_TIME') => ({ startDate, endDate, triggerType });
  const lote1 = p(null, null);
  const jan1a10 = p('2030-01-01T00:00:00Z', '2030-01-10T23:59:59.999Z');

  it.each([
    ['iguais', '2030-01-01T00:00:00Z', '2030-01-10T23:59:59.999Z'],
    ['começa dentro', '2030-01-05T00:00:00Z', '2030-01-20T23:59:59.999Z'],
    ['contido', '2030-01-03T00:00:00Z', '2030-01-04T23:59:59.999Z'],
    ['engloba', '2029-12-01T00:00:00Z', '2030-02-01T23:59:59.999Z'],
  ])('recusa cruzamento: %s', (_caso, inicio, fim) => {
    expect(getBatchPeriodError([lote1, jan1a10, p(inicio, fim)])).toMatch(/lotes 2 e 3 se cruzam/);
  });

  it('aceita em sequência, encostados no mesmo minuto e fora de ordem', () => {
    expect(
      getBatchPeriodError([
        lote1,
        p('2030-01-11T00:00:00Z', '2030-01-20T12:00:59.999Z'),
        p('2030-01-20T12:00:00Z', '2030-01-30T23:59:59.999Z'),
        jan1a10,
      ]),
    ).toBeNull();
  });

  it('exige os dois nos lotes por data; lote 1 e "ao esgotar o anterior" dispensam', () => {
    const fim = '2030-02-10T23:59:59.999Z';
    expect(getBatchPeriodError([lote1])).toBeNull();
    expect(getBatchPeriodError([jan1a10, p('2030-01-05T00:00:00Z', fim)])).toBeNull();
    expect(getBatchPeriodError([jan1a10, p('2030-02-01T00:00:00Z', null)])).toMatch(/lote 2\./);
    expect(getBatchPeriodError([jan1a10, p(null, fim)])).toMatch(/lote 2\./);
    expect(getBatchPeriodError([jan1a10, p(null, null, 'AFTER_PREVIOUS_SOLD_OUT')])).toBeNull();
  });

  it('recusa término anterior ao início', () => {
    expect(getBatchPeriodError([lote1, p('2030-01-10T00:00:00Z', '2030-01-01T23:59:59.999Z')])).toMatch(/não pode ser anterior/);
  });
});

describe('areBatchPeriodsUnchanged — data incorreta já salva não trava as vagas (16/12)', () => {
  const salvo = [
    { id: 'l1', startDate: null, endDate: null, triggerType: 'BY_TIME' },
    { id: 'l2', startDate: new Date('2030-01-05T00:00:00Z'), endDate: null, triggerType: 'BY_TIME' },
    { id: 'l3', startDate: null, endDate: new Date('2030-01-09T00:00:00Z'), triggerType: 'AFTER_PREVIOUS_SOLD_OUT' },
  ];
  const l1 = { id: 'l1' };
  const l2 = { id: 'l2', startDate: '2030-01-05T00:00:00.000Z', triggerType: 'BY_TIME' };
  const l3 = { id: 'l3', triggerType: 'AFTER_PREVIOUS_SOLD_OUT' };

  it('iguais às do banco (ou lote removido) → true', () => {
    expect(areBatchPeriodsUnchanged([l1, l2, l3], salvo)).toBe(true);
    expect(areBatchPeriodsUnchanged([l1, l2], salvo)).toBe(true);
  });

  it('data, tipo ou lote novo → false', () => {
    expect(areBatchPeriodsUnchanged([l1, { ...l2, startDate: '2030-01-06T00:00:00.000Z' }], salvo)).toBe(false);
    expect(areBatchPeriodsUnchanged([l1, { ...l2, triggerType: 'AFTER_PREVIOUS_SOLD_OUT' }], salvo)).toBe(false);
    expect(areBatchPeriodsUnchanged([l1, l2, l3, { startDate: '2030-02-01T00:00:00.000Z' }], salvo)).toBe(false);
  });
});
