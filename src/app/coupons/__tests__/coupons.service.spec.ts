/**
 * ROTEIRO — previewByCode (GET /coupons/events/:eventId/preview)
 * ==============================================================
 * Preview público do link de checkout. SEMPRE 200 `{ data: preview | null }`, nunca lança.
 *  - kind discrimina coupon vs voucher
 *  - AGE não entra (endpoint próprio)
 *  - preview é só exibição: NÃO rejeita por CPF/uso/mínimo
 *  - inexistente/expirado/inativo/voucher-usado/sem-code → null
 *  - voucher tem prioridade sobre cupom de mesmo código
 */
import { Test, TestingModule } from '@nestjs/testing';
import { CouponsService } from '../coupons.service';
import { PrismaService } from '../../../prisma/prisma.service';
import { OrganizationAuditService } from '../../../common/services/organization-audit.service';

describe('CouponsService.previewByCode', () => {
  let service: CouponsService;
  let client: any;
  const mockPrisma = { getReadClient: jest.fn(), getWriteClient: jest.fn() };

  const setup = ({ event = { id: 'evt-1' }, coupon = null, voucher = null, reserved = 0 }: any) => {
    client = {
      event: { findUnique: jest.fn().mockResolvedValue(event) },
      coupon: { findUnique: jest.fn().mockResolvedValue(coupon) },
      voucher: { findUnique: jest.fn().mockResolvedValue(voucher) },
    };
    mockPrisma.getReadClient.mockReturnValue(client);
    // getWriteClient é usado SÓ para somar as reservas ATIVAS do cupom (pedidos
    // PENDING não-expirados). `reserved` controla o total reservado no cenário.
    mockPrisma.getWriteClient.mockReturnValue({
      $queryRaw: jest.fn().mockResolvedValue([{ reserved }]),
    });
  };

  const future = new Date('2099-01-01');
  const past = new Date('2000-01-01');
  const baseCoupon = (over: any = {}) => ({
    id: 'cpn-1', code: 'OFF50', value: 50, type: 'PERCENTAGE', couponType: 'DISCOUNT',
    applyToProducts: false, appliesTo: 'all', minCartValue: null, minQuantity: null,
    status: 'ACTIVE', expiryDate: null, deletedAt: null, ...over,
  });
  const baseVoucher = (over: any = {}) => ({
    code: 'CORTESIA', appliesTo: '["t1","t2"]', status: 'ACTIVE',
    expiryDate: null, usedAt: null, deletedAt: null,
    reservedByOrderId: null, reservedUntil: null, ...over,
  });

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [CouponsService, { provide: PrismaService, useValue: mockPrisma }, { provide: OrganizationAuditService, useValue: { record: jest.fn(), recordForEvent: jest.fn() } }],
    }).compile();
    service = module.get<CouponsService>(CouponsService);
  });
  afterEach(() => jest.clearAllMocks());

  it('CUPOM DISCOUNT → kind=coupon com couponType/type/value/applyToProducts + escopo/condições', async () => {
    setup({ coupon: baseCoupon() });
    const res = await service.previewByCode('evt-1', 'off50');
    expect(res.data).toEqual({
      kind: 'coupon', code: 'OFF50', couponType: 'DISCOUNT', type: 'PERCENTAGE', value: 50,
      applyToProducts: false, appliesTo: 'all', minCartValue: null, minQuantity: null,
      remaining: null, // sem maxUsage → sem limite (o interceptor remove null no response real)
    });
  });

  it('CUPOM com appliesTo (lista) + condições → retorna ingressos cobertos + minCartValue/minQuantity', async () => {
    setup({ coupon: baseCoupon({ appliesTo: '["tk-A","tk-B"]', minCartValue: 5000, minQuantity: 2 }) });
    const res: any = await service.previewByCode('evt-1', 'OFF50');
    expect(res.data.appliesTo).toEqual(['tk-A', 'tk-B']); // normalizado de JSON string → array
    expect(res.data.minCartValue).toBe(5000);
    expect(res.data.minQuantity).toBe(2);
  });

  it('CUPOM QUANTITY → também previewável (kind=coupon)', async () => {
    setup({ coupon: baseCoupon({ couponType: 'QUANTITY', type: 'FIXED', value: 1000 }) });
    const res: any = await service.previewByCode('evt-1', 'OFF50');
    expect(res.data.kind).toBe('coupon');
    expect(res.data.couponType).toBe('QUANTITY');
    expect(res.data.value).toBe(1000);
  });

  it('CUPOM AGE → NÃO entra no preview do link → data null', async () => {
    setup({ coupon: baseCoupon({ couponType: 'AGE' }) });
    const res = await service.previewByCode('evt-1', 'OFF50');
    expect(res.data).toBeNull();
  });

  it('VOUCHER usável → kind=voucher + appliesTo normalizado em array', async () => {
    setup({ voucher: baseVoucher() });
    const res: any = await service.previewByCode('evt-1', 'cortesia');
    expect(res.data.kind).toBe('voucher');
    expect(res.data.code).toBe('CORTESIA');
    expect(res.data.appliesTo).toEqual(['t1', 't2']);
  });

  it('VOUCHER appliesTo "all" → mantém "all"', async () => {
    setup({ voucher: baseVoucher({ appliesTo: 'all' }) });
    const res: any = await service.previewByCode('evt-1', 'CORTESIA');
    expect(res.data.appliesTo).toBe('all');
  });

  it('VOUCHER tem prioridade sobre cupom de mesmo código', async () => {
    setup({ coupon: baseCoupon(), voucher: baseVoucher() });
    const res: any = await service.previewByCode('evt-1', 'X');
    expect(res.data.kind).toBe('voucher');
  });

  it('preview NÃO rejeita por restrição de CPF / mínimo (só exibição)', async () => {
    // cupom com cpfList e minCartValue alto, mas com uso disponível → ainda deve exibir
    setup({ coupon: baseCoupon({ cpfListStatus: 'ENABLED', maxUsage: 10, usageCount: 5, minCartValue: 999999 }) });
    const res: any = await service.previewByCode('evt-1', 'OFF50');
    expect(res.data.kind).toBe('coupon');
  });

  it('cupom ESGOTADO (usageCount >= maxUsage) → null (espelha COUPON_EXHAUSTED do apply)', async () => {
    setup({ coupon: baseCoupon({ maxUsage: 1, usageCount: 5 }) });
    expect((await service.previewByCode('evt-1', 'OFF50')).data).toBeNull();
  });

  it('cupom no limite exato (usageCount == maxUsage) → null (esgotado)', async () => {
    setup({ coupon: baseCoupon({ maxUsage: 3, usageCount: 3 }) });
    expect((await service.previewByCode('evt-1', 'OFF50')).data).toBeNull();
  });

  it('cupom com uso ainda disponível (usageCount < maxUsage) → exibe', async () => {
    setup({ coupon: baseCoupon({ maxUsage: 3, usageCount: 2 }) });
    expect((await service.previewByCode('evt-1', 'OFF50')).data).not.toBeNull();
  });

  it('cupom sem limite (maxUsage null) → exibe independente do usageCount', async () => {
    setup({ coupon: baseCoupon({ maxUsage: null, usageCount: 999 }) });
    expect((await service.previewByCode('evt-1', 'OFF50')).data).not.toBeNull();
  });

  it('DISCOUNT com maxUsage → expõe remaining (maxUsage − usageCount)', async () => {
    setup({ coupon: baseCoupon({ couponType: 'DISCOUNT', maxUsage: 5, usageCount: 3 }) });
    const res: any = await service.previewByCode('evt-1', 'OFF50');
    expect(res.data.remaining).toBe(2);
  });

  it('DISCOUNT sem maxUsage → remaining null (sem limite)', async () => {
    setup({ coupon: baseCoupon({ couponType: 'DISCOUNT', maxUsage: null, usageCount: 9 }) });
    const res: any = await service.previewByCode('evt-1', 'OFF50');
    expect(res.data.remaining).toBeNull();
  });

  it('QUANTITY com maxUsage → remaining null (all-or-nothing por pedido, não por unidade)', async () => {
    setup({ coupon: baseCoupon({ couponType: 'QUANTITY', maxUsage: 5, usageCount: 1, minQuantity: 2 }) });
    const res: any = await service.previewByCode('evt-1', 'OFF50');
    expect(res.data.remaining).toBeNull();
  });

  it('código inexistente → data null (HTTP 200, não 404)', async () => {
    setup({ coupon: null, voucher: null });
    const res = await service.previewByCode('evt-1', 'NOPE');
    expect(res.data).toBeNull();
  });

  it('cupom expirado (data) → null', async () => {
    setup({ coupon: baseCoupon({ expiryDate: past }) });
    expect((await service.previewByCode('evt-1', 'OFF50')).data).toBeNull();
  });

  it('cupom expirado/inativo (status) → null', async () => {
    setup({ coupon: baseCoupon({ status: 'INACTIVE' }) });
    expect((await service.previewByCode('evt-1', 'OFF50')).data).toBeNull();
  });

  it('cupom soft-deleted → null', async () => {
    setup({ coupon: baseCoupon({ deletedAt: new Date() }) });
    expect((await service.previewByCode('evt-1', 'OFF50')).data).toBeNull();
  });

  it('voucher já utilizado → null (não exibe)', async () => {
    setup({ voucher: baseVoucher({ usedAt: new Date(), status: 'USED' }) });
    expect((await service.previewByCode('evt-1', 'CORTESIA')).data).toBeNull();
  });

  it('voucher expirado (data futura ok / passada → null)', async () => {
    setup({ voucher: baseVoucher({ expiryDate: past }) });
    expect((await service.previewByCode('evt-1', 'CORTESIA')).data).toBeNull();
    setup({ voucher: baseVoucher({ expiryDate: future }) });
    expect((await service.previewByCode('evt-1', 'CORTESIA')).data).not.toBeNull();
  });

  it('sem code → null (não dispara lookup)', async () => {
    setup({});
    const res = await service.previewByCode('evt-1', undefined);
    expect(res.data).toBeNull();
    expect(client.coupon.findUnique).not.toHaveBeenCalled();
  });

  it('evento inexistente → null', async () => {
    setup({ event: null, coupon: baseCoupon() });
    expect((await service.previewByCode('evt-1', 'OFF50')).data).toBeNull();
  });

  // ── Reservas ATIVAS contam no limite (vendas + reservas) ──────────────────
  describe('limite considerando reservas ativas', () => {
    it('limite 10, 9 vendidos + 1 RESERVADO → 10/10 esgotado → null', async () => {
      setup({ coupon: baseCoupon({ maxUsage: 10, usageCount: 9 }), reserved: 1 });
      expect((await service.previewByCode('evt-1', 'OFF50')).data).toBeNull();
    });

    it('limite 10, 9 vendidos + 0 reservados (reserva liberada/expirou) → exibe, remaining 1', async () => {
      setup({ coupon: baseCoupon({ couponType: 'DISCOUNT', maxUsage: 10, usageCount: 9 }), reserved: 0 });
      const res: any = await service.previewByCode('evt-1', 'OFF50');
      expect(res.data).not.toBeNull();
      expect(res.data.remaining).toBe(1);
    });

    it('remaining desconta as reservas: max 10, 5 vendidos, 2 reservados → remaining 3', async () => {
      setup({ coupon: baseCoupon({ couponType: 'DISCOUNT', maxUsage: 10, usageCount: 5 }), reserved: 2 });
      const res: any = await service.previewByCode('evt-1', 'OFF50');
      expect(res.data.remaining).toBe(3);
    });

    it('sem maxUsage → não consulta reservas e exibe (sem limite)', async () => {
      setup({ coupon: baseCoupon({ maxUsage: null, usageCount: 999 }), reserved: 5 });
      expect((await service.previewByCode('evt-1', 'OFF50')).data).not.toBeNull();
      expect(mockPrisma.getWriteClient().$queryRaw).not.toHaveBeenCalled();
    });
  });

  // ── Voucher reservado por pedido ativo some do preview ────────────────────
  describe('voucher reservado', () => {
    it('reservado por pedido ATIVO (reservedUntil futuro) → null', async () => {
      setup({ voucher: baseVoucher({ reservedByOrderId: 'ord-1', reservedUntil: future }) });
      expect((await service.previewByCode('evt-1', 'CORTESIA')).data).toBeNull();
    });

    it('reserva EXPIRADA (reservedUntil passado) → exibe (carrinho abandonado liberado)', async () => {
      setup({ voucher: baseVoucher({ reservedByOrderId: 'ord-1', reservedUntil: past }) });
      expect((await service.previewByCode('evt-1', 'CORTESIA')).data).not.toBeNull();
    });

    it('sem reserva (reservedByOrderId null) → exibe', async () => {
      setup({ voucher: baseVoucher() });
      expect((await service.previewByCode('evt-1', 'CORTESIA')).data).not.toBeNull();
    });
  });

  // ── AGE eligibility: esgotamento também conta reservas ativas ─────────────
  describe('getApplicableAgeCoupons (limite com reservas)', () => {
    // Nascido em 2009-06-15 → 20 anos na data do evento (2030-01-01).
    const dob20 = new Date('2009-06-15');
    const ageCoupon = (over: any = {}) => ({
      id: 'age-1', code: 'JOVEM', couponType: 'AGE', type: 'PERCENTAGE', value: 20,
      ageRule: null, ageValue: null, minAge: 18, maxAge: 25, appliesTo: 'all',
      applyToProducts: false, minCartValue: null, note: null,
      usageCount: 9, maxUsage: 10, ...over,
    });
    const setupAge = ({ coupons = [] as any[], reserved = 0 }: any) => {
      mockPrisma.getReadClient.mockReturnValue({
        event: { findUnique: jest.fn().mockResolvedValue({ id: 'evt-1', eventDate: new Date('2030-01-01') }) },
        // Filtra pelo couponType do where: a mesma chamada busca AGE e QUANTITY.
        coupon: {
          findMany: jest.fn(({ where }: any) =>
            Promise.resolve(
              coupons.filter((c: any) =>
                where.couponType?.in ? where.couponType.in.includes(c.couponType) : c.couponType === where.couponType,
              ),
            ),
          ),
        },
      });
      mockPrisma.getWriteClient.mockReturnValue({
        $queryRaw: jest.fn().mockResolvedValue([{ reserved }]),
      });
    };

    // Cupons QUANTITY vão junto (pro /ingressos mostrar o desconto) — até pra anônimo.
    const qtyCoupon = (over: any = {}) => ({
      id: 'q-1', couponType: 'QUANTITY', type: 'PERCENTAGE', value: 10, appliesTo: null,
      applyToProducts: false, minCartValue: null, minQuantity: 3, maxQuantity: 5,
      usageCount: 0, maxUsage: null, ...over,
    });

    it('anônimo recebe os cupons QUANTITY, sem contadores de uso', async () => {
      setupAge({ coupons: [qtyCoupon()] });
      const res: any = await service.getApplicableAgeCoupons('evt-1', null);
      expect(res.data.applicable).toBe(false);
      expect(res.data.quantityCoupons).toHaveLength(1);
      expect(res.data.quantityCoupons[0]).toMatchObject({
        id: 'q-1', type: 'PERCENTAGE', value: 10, appliesTo: 'all', minQuantity: 3, maxQuantity: 5,
      });
      expect(res.data.quantityCoupons[0]).not.toHaveProperty('usageCount');
      expect(res.data.quantityCoupons[0]).not.toHaveProperty('maxUsage');
    });

    it('ageCoupons: faixas públicas de todos os AGE (selos), fora lista exclusiva e esgotados', async () => {
      setupAge({
        coupons: [
          ageCoupon({ id: 'a-ok', minAge: null, maxAge: 10, maxUsage: null }),
          ageCoupon({ id: 'a-lista', cpfListStatus: 'ENABLED', maxUsage: null }),
          ageCoupon({ id: 'a-esgotado', usageCount: 10, maxUsage: 10 }),
        ],
      });
      const res: any = await service.getApplicableAgeCoupons('evt-1', null);
      expect(res.data.ageCoupons).toEqual([
        { id: 'a-ok', type: 'PERCENTAGE', value: 20, appliesTo: 'all', createdAt: undefined, minAge: null, maxAge: 10 },
      ]);
    });

    it('manualCouponTicketIds: só os ingressos dos cupons de código, sem código/valor', async () => {
      const manual = (over: any) => ({
        couponType: 'DISCOUNT', code: 'SEGREDO', type: 'PERCENTAGE', value: 10, usageCount: 0, maxUsage: null, ...over,
      });
      setupAge({
        coupons: [
          manual({ id: 'm-1', appliesTo: '["t-1","t-2"]' }),
          manual({ id: 'm-2', appliesTo: 't-2' }),
          manual({ id: 'm-esgotado', appliesTo: 't-3', usageCount: 5, maxUsage: 5 }),
        ],
      });
      const res: any = await service.getApplicableAgeCoupons('evt-1', null);
      expect(res.data.manualCouponTicketIds).toEqual(['t-1', 't-2']);
      expect(res.data.quantityCoupons).toEqual([]);
      expect(JSON.stringify(res.data)).not.toContain('SEGREDO');

      setupAge({ coupons: [manual({ id: 'm-all', appliesTo: null })] });
      const all: any = await service.getApplicableAgeCoupons('evt-1', { dateOfBirth: dob20 });
      expect(all.data.manualCouponTicketIds).toEqual(['all']);
    });

    it('cupom QUANTITY esgotado (vendas + reservas) fica de fora', async () => {
      setupAge({ coupons: [qtyCoupon({ usageCount: 4, maxUsage: 5 })], reserved: 1 });
      const res: any = await service.getApplicableAgeCoupons('evt-1', { dateOfBirth: dob20 });
      expect(res.data.quantityCoupons).toEqual([]);
    });

    it('9 vendidos + 1 RESERVADO → 10/10 esgotado → NÃO aplicável', async () => {
      setupAge({ coupons: [ageCoupon({ usageCount: 9, maxUsage: 10 })], reserved: 1 });
      const res: any = await service.getApplicableAgeCoupons('evt-1', { dateOfBirth: dob20 });
      expect(res.data.applicable).toBe(false);
    });

    it('9 vendidos + 0 reservados (reserva liberada) → aplicável', async () => {
      setupAge({ coupons: [ageCoupon({ usageCount: 9, maxUsage: 10 })], reserved: 0 });
      const res: any = await service.getApplicableAgeCoupons('evt-1', { dateOfBirth: dob20 });
      expect(res.data.applicable).toBe(true);
    });

    it('sem maxUsage → aplicável sem consultar reservas', async () => {
      setupAge({ coupons: [ageCoupon({ maxUsage: null, usageCount: 999 })], reserved: 7 });
      const res: any = await service.getApplicableAgeCoupons('evt-1', { dateOfBirth: dob20 });
      expect(res.data.applicable).toBe(true);
      expect(mockPrisma.getWriteClient().$queryRaw).not.toHaveBeenCalled();
    });

    // ── Lista exclusiva de documento (idade E lista) ───────────────────────
    it('lista ENABLED + CPF do comprador NA lista → aplicável', async () => {
      setupAge({
        coupons: [ageCoupon({ maxUsage: null, cpfListStatus: 'ENABLED', cpfList: ['11111111111'], documentList: null })],
        reserved: 0,
      });
      const res: any = await service.getApplicableAgeCoupons('evt-1', {
        dateOfBirth: dob20, documentType: 'CPF', documentNumber: '111.111.111-11',
      });
      expect(res.data.applicable).toBe(true);
    });

    it('lista ENABLED + CPF do comprador FORA da lista → NÃO aplicável (mesmo na faixa)', async () => {
      setupAge({
        coupons: [ageCoupon({ maxUsage: null, cpfListStatus: 'ENABLED', cpfList: ['11111111111'], documentList: null })],
        reserved: 0,
      });
      const res: any = await service.getApplicableAgeCoupons('evt-1', {
        dateOfBirth: dob20, documentType: 'CPF', documentNumber: '99999999999',
      });
      expect(res.data.applicable).toBe(false);
      expect(res.data.appliedCoupon).toBeNull();
    });

    it('lista ENABLED + comprador SEM documento → NÃO aplicável (segurança)', async () => {
      setupAge({
        coupons: [ageCoupon({ maxUsage: null, cpfListStatus: 'ENABLED', cpfList: ['11111111111'], documentList: null })],
        reserved: 0,
      });
      const res: any = await service.getApplicableAgeCoupons('evt-1', { dateOfBirth: dob20 });
      expect(res.data.applicable).toBe(false);
    });

    it('lista DISABLED → aplicável independente do documento (lista ignorada)', async () => {
      setupAge({
        coupons: [ageCoupon({ maxUsage: null, cpfListStatus: 'DISABLED', cpfList: ['11111111111'] })],
        reserved: 0,
      });
      const res: any = await service.getApplicableAgeCoupons('evt-1', {
        dateOfBirth: dob20, documentType: 'CPF', documentNumber: '99999999999',
      });
      expect(res.data.applicable).toBe(true);
    });
  });

  // ── findAll: status EFETIVO por validade (lista organizador/admin) ─────────
  describe('findAll (status efetivo por validade)', () => {
    const setupList = (coupons: any[]) => {
      mockPrisma.getReadClient.mockReturnValue({
        coupon: {
          findMany: jest.fn().mockResolvedValue(coupons),
          count: jest.fn().mockResolvedValue(coupons.length),
        },
      });
    };
    const listCoupon = (over: any = {}) => ({
      id: 'c1', code: 'X', status: 'ACTIVE', expiryDate: null, appliesTo: 'all', ...over,
    });

    it('ATIVO com validade VENCIDA → EXPIRED', async () => {
      setupList([listCoupon({ status: 'ACTIVE', expiryDate: past })]);
      const res: any = await service.findAll('evt-1');
      expect(res.data.coupons[0].status).toBe('EXPIRED');
    });

    it('ATIVO com validade FUTURA → ATIVO', async () => {
      setupList([listCoupon({ status: 'ACTIVE', expiryDate: future })]);
      const res: any = await service.findAll('evt-1');
      expect(res.data.coupons[0].status).toBe('ACTIVE');
    });

    it('ATIVO sem validade → ATIVO', async () => {
      setupList([listCoupon({ status: 'ACTIVE', expiryDate: null })]);
      const res: any = await service.findAll('evt-1');
      expect(res.data.coupons[0].status).toBe('ACTIVE');
    });

    it('INACTIVE vencido → preserva INACTIVE (desligado manual, não vira EXPIRED)', async () => {
      setupList([listCoupon({ status: 'INACTIVE', expiryDate: past })]);
      const res: any = await service.findAll('evt-1');
      expect(res.data.coupons[0].status).toBe('INACTIVE');
    });

    it('já EXPIRED → permanece EXPIRED', async () => {
      setupList([listCoupon({ status: 'EXPIRED', expiryDate: past })]);
      const res: any = await service.findAll('evt-1');
      expect(res.data.coupons[0].status).toBe('EXPIRED');
    });

    // ── Filtro ?status= considera a validade EFETIVA (where consistente) ──────
    const captureWhere = async (status: string) => {
      const findMany = jest.fn().mockResolvedValue([]);
      mockPrisma.getReadClient.mockReturnValue({
        coupon: { findMany, count: jest.fn().mockResolvedValue(0) },
      });
      await service.findAll('evt-1', { status } as any);
      return findMany.mock.calls[0][0].where;
    };

    it('filtro ACTIVE → status ACTIVE E não vencido (exclui ATIVO vencido)', async () => {
      const where = await captureWhere('ACTIVE');
      expect(where.status).toBe('ACTIVE');
      expect(where.OR).toEqual([
        { expiryDate: null },
        { expiryDate: { gte: expect.any(Date) } },
      ]);
    });

    it('filtro EXPIRED → EXPIRED no banco OU ATIVO vencido (inclui ATIVO vencido)', async () => {
      const where = await captureWhere('EXPIRED');
      expect(where.status).toBeUndefined();
      expect(where.OR).toEqual([
        { status: 'EXPIRED' },
        { status: 'ACTIVE', expiryDate: { lt: expect.any(Date) } },
      ]);
    });

    it('filtro INACTIVE → status cru (sem condição de data)', async () => {
      const where = await captureWhere('INACTIVE');
      expect(where.status).toBe('INACTIVE');
      expect(where.OR).toBeUndefined();
    });
  });
});

// Faixa min/max do cupom QUANTITY (2026-09-30): ambos opcionais, ao menos um obrigatório.
describe('CouponsService.validateCouponData (QUANTITY)', () => {
  const service = new CouponsService({} as any, {} as any);
  const validate = (over: any) =>
    (service as any).validateCouponData({ couponType: 'QUANTITY', type: 'PERCENTAGE', value: 10, ...over });

  it('sem mínimo e sem máximo → rejeita', () => {
    expect(() => validate({ minQuantity: null, maxQuantity: null })).toThrow('mínima, a máxima');
  });

  it('só mínimo, só máximo ou os dois → aceita', () => {
    expect(() => validate({ minQuantity: 3 })).not.toThrow();
    expect(() => validate({ maxQuantity: 5 })).not.toThrow();
    expect(() => validate({ minQuantity: 3, maxQuantity: 5 })).not.toThrow();
    expect(() => validate({ minQuantity: 3, maxQuantity: 3 })).not.toThrow();
  });

  it('máximo menor que o mínimo → rejeita', () => {
    expect(() => validate({ minQuantity: 5, maxQuantity: 3 })).toThrow('menor que a mínima');
  });
});

// 1 cupom automático por ingresso (2026-11-06).
describe('CouponsService.assertOneAutoCouponPerTicket', () => {
  const setup = (rows: any[]) => {
    const findMany = jest.fn().mockResolvedValue(rows);
    const prisma = { getWriteClient: () => ({ coupon: { findMany } }) };
    return { service: new CouponsService(prisma as any, {} as any) as any, findMany };
  };
  const check = (appliesTo: any, rows: any[]) => setup(rows).service.assertOneAutoCouponPerTicket('evt-1', appliesTo);
  const row = (ids: string[] | string | null) => ({ appliesTo: Array.isArray(ids) ? JSON.stringify(ids) : ids });

  it('sem outro automático → permite', async () => {
    await expect(check('all', [])).resolves.toBeUndefined();
  });

  it('ingressos diferentes → permite', async () => {
    await expect(check(['t-10k'], [row(['t-5k'])])).resolves.toBeUndefined();
  });

  it('ingresso em comum → barra com código e a mensagem do painel', async () => {
    await expect(check(['t-10k', 't-5k'], [row(['t-5k'])])).rejects.toMatchObject({
      response: {
        code: 'AUTO_COUPON_TICKET_CONFLICT',
        message: 'Os ingressos selecionados já possuem desconto automático por quantidade.',
      },
    });
  });

  it('"all" (novo ou existente) cruza com qualquer ingresso → barra', async () => {
    await expect(check('all', [row(['t-5k'])])).rejects.toThrow('desconto automático');
    await expect(check(['t-5k'], [row('all')])).rejects.toThrow('desconto automático');
    await expect(check(['t-5k'], [row(null)])).rejects.toThrow('desconto automático');
  });

  it('consulta só automáticos em vigor e ignora o próprio cupom', async () => {
    const { service, findMany } = setup([]);
    await service.assertOneAutoCouponPerTicket('evt-1', 'all', 'c1');
    const { where } = findMany.mock.calls[0][0];
    expect(where).toMatchObject({
      eventId: 'evt-1',
      couponType: { in: ['QUANTITY', 'AGE'] },
      deletedAt: null,
      status: { not: 'EXPIRED' },
      id: { not: 'c1' },
    });
  });
});

describe('CouponsService.update: quando valida 1 automático por ingresso', () => {
  const base = { id: 'c1', eventId: 'evt-1', couponType: 'QUANTITY', status: 'ACTIVE', expiryDate: null, usageCount: 0, appliesTo: JSON.stringify(['t-5k', 't-10k']), code: null };
  const setup = (coupon: any) => {
    const db = {
      coupon: {
        findUnique: jest.fn().mockResolvedValue(coupon),
        findMany: jest.fn().mockResolvedValue([{ appliesTo: 'all' }]),
        update: jest.fn().mockResolvedValue(coupon),
      },
    };
    const prisma = { getWriteClient: () => db, getReadClient: () => db };
    const service = new CouponsService(prisma as any, { recordForEvent: jest.fn() } as any) as any;
    service.verifyOrganizerAccess = jest.fn();
    return { service, db };
  };

  it('mesmos ingressos em outra ordem → não valida (legado com 2 automáticos segue editável)', async () => {
    const { service, db } = setup(base);
    await service.update('u1', 'evt-1', 'c1', { note: 'x', appliesTo: ['t-10k', 't-5k'] });
    expect(db.coupon.findMany).not.toHaveBeenCalled();
    expect(db.coupon.update).toHaveBeenCalled();
  });

  it('muda os ingressos → valida e barra', async () => {
    const { service, db } = setup(base);
    await expect(service.update('u1', 'evt-1', 'c1', { appliesTo: ['t-21k'] })).rejects.toThrow('desconto automático');
    expect(db.coupon.update).not.toHaveBeenCalled();
  });

  it('cupom vencido → valida, pois a edição pode revalidá-lo', async () => {
    const { service } = setup({ ...base, expiryDate: new Date('2020-01-01') });
    await expect(service.update('u1', 'evt-1', 'c1', { expiryDate: '2099-01-01' })).rejects.toThrow('desconto automático');
  });

  it('cupom de desconto (manual) nunca valida', async () => {
    const { service, db } = setup({ ...base, couponType: 'DISCOUNT', code: 'X' });
    await service.update('u1', 'evt-1', 'c1', { appliesTo: ['t-21k'] });
    expect(db.coupon.findMany).not.toHaveBeenCalled();
  });
});

// Sobreposição de faixa etária (2026-10-29): só barra quando os cupons cobrem algum ingresso em comum.
describe('CouponsService.assertNoAgeOverlap', () => {
  const existing = (over: any = {}) => ({ id: 'e1', minAge: 11, maxAge: 18, appliesTo: JSON.stringify(['t-5k']), ...over });
  const check = (dto: any, rows: any[]) => {
    const prisma = { getReadClient: () => ({ coupon: { findMany: jest.fn().mockResolvedValue(rows) } }) };
    return (new CouponsService(prisma as any, {} as any) as any).assertNoAgeOverlap('evt-1', dto);
  };

  it('ingressos diferentes → permite faixas sobrepostas', async () => {
    await expect(check({ minAge: 0, maxAge: 18, appliesTo: ['t-10k'] }, [existing()])).resolves.toBeUndefined();
  });

  it('ingresso em comum → barra', async () => {
    await expect(check({ minAge: 0, maxAge: 18, appliesTo: ['t-10k', 't-5k'] }, [existing()])).rejects.toThrow('sobrepõe');
  });

  it('"all" (novo ou existente) cruza com qualquer ingresso → barra', async () => {
    await expect(check({ minAge: 0, maxAge: 18, appliesTo: 'all' }, [existing()])).rejects.toThrow('sobrepõe');
    await expect(check({ minAge: 0, maxAge: 18, appliesTo: ['t-10k'] }, [existing({ appliesTo: 'all' })])).rejects.toThrow('sobrepõe');
  });

  it('mesmo ingresso sem cruzar a faixa → permite', async () => {
    await expect(check({ minAge: 0, maxAge: 10, appliesTo: ['t-5k'] }, [existing()])).resolves.toBeUndefined();
  });
});
