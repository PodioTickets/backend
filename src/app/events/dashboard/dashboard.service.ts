import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as crypto from 'crypto';
import { PrismaService } from '../../../prisma/prisma.service';
import { CacheRedisService } from '../../../common/services/cache-redis.service';
import { OrganizerMemberAccessService } from '../../organizations/organizer-member-access.service';
import { TicketsService } from '../../tickets/tickets.service';
import { GeoService } from '../../../common/services/geo.service';
import { RepasseService } from '../../repasse/repasse.service';
import { DashboardOverviewQueryDto } from './dto/overview.dto';
import { DashboardRankingsQueryDto } from './dto/rankings.dto';
import { DashboardSecondaryQueryDto } from './dto/secondary.dto';
import { lotDepletionStatus } from './lot-depletion.util';
import { resolveActiveBatch } from '../../tickets/batch-active.util';
import { NO_INTEREST_VARIATION_NAME } from '../../../common/utils/product-variation.util';
import { eventWindowInstant } from '../../../common/utils/brt-date.util';
import {
  DashboardPeriod,
  calculateDateRange,
  dashboardNow,
  getComparisonBounds,
  percentChange,
  eachBrtDayKeys,
  eachBrtHourKeys,
  lastSixBrtMonthKeys,
  DateRange,
} from './dashboard-period.util';

/**
 * Linhas brutas vindas do Postgres — `BIGINT` chega como `bigint` em JS.
 * Helpers `toNum` cuidam da conversão pra `number` (centavos cabem em Number.MAX_SAFE_INTEGER).
 */
interface MetricsAggregateRow {
  order_count: bigint;
  net_revenue: bigint;
}
interface RegCountsRow {
  paid_regs: bigint;
  cancelled_regs: bigint;
  refunded_regs: bigint;
}
interface OrderBucketRow {
  bucket_key: string;
  status_bucket: 'confirmed' | 'canceled' | 'refunded' | 'other';
  net_revenue: bigint;
  order_count: bigint;
}
interface RegBucketRow {
  bucket_key: string;
  confirmed: bigint;
  canceled: bigint;
  refunded: bigint;
}
interface TicketRankingRow {
  item_id: string;
  item_name: string;
  category_name: string | null;
  is_modality: boolean;
  quantity: bigint;
  total_net: bigint;
}
interface PurchaseLocationRow {
  neighborhood: string | null;
  city: string;
  state: string | null;
  purchases: bigint;
}
interface HeatmapRow {
  dow: number;
  hour: number;
  sales: bigint;
}

const CACHE_TTL_OVERVIEW = 30;
const CACHE_TTL_RANKINGS = 30;
const CACHE_TTL_SECONDARY = 60;

/**
 * Teto de locais enviados ao geocoding/mapa (cada um vira um lookup + item de
 * fila no worker). Os locais além do teto continuam somando no total das
 * cidades — só não viram ponto no mapa.
 */
const MAP_LOCATIONS_LIMIT = 500;
/** Teto defensivo da agregação por bairro (protege o payload do cache). */
const MAX_LOCATION_ROWS = 5000;

/** Normalização de cidade/UF (caixa + acento) — MESMA regra no card e no mapa. */
const normalizeGeoText = (s: string) =>
  s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Top cidades do card do dashboard — derivadas da MESMA lista que alimenta o
 * mapa de calor (compras por bairro do endereço de COBRANÇA, 1 por pedido pago).
 * Somar os bairros aqui é o que garante que card e mapa não divirjam: antes o
 * card vinha de outra query (1 por INSCRIÇÃO, sobre o espelho `User.city`), então
 * todo pedido com mais de um ingresso — ou com billing diferente do cadastro —
 * abria uma diferença entre o número do card e o do mapa.
 * Todas as cidades, da que mais vende para a que menos (quadro do mapa, 2026-11-13). O tamanho
 * já é limitado pelo `MAX_LOCATION_ROWS` da agregação por bairro.
 */
function buildTopCities(
  locations: { city: string; state?: string; purchases: number }[],
): { city: string; state?: string; purchases: number }[] {
  const merged = new Map<string, { city: string; state?: string; purchases: number }>();
  for (const l of locations) {
    const key = `${normalizeGeoText(l.city)}|${l.state ? normalizeGeoText(l.state) : ''}`;
    const existing = merged.get(key);
    if (existing) {
      existing.purchases += l.purchases;
    } else {
      merged.set(key, { city: l.city, state: l.state, purchases: l.purchases });
    }
  }
  return Array.from(merged.values())
    .sort((a, b) => b.purchases - a.purchases);
}

@Injectable()
export class DashboardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: CacheRedisService,
    private readonly organizerMemberAccess: OrganizerMemberAccessService,
    private readonly ticketsService: TicketsService,
    private readonly geo: GeoService,
    private readonly repasseService: RepasseService,
  ) {}

  // ============================================================
  // OVERVIEW — métricas KPI + chart de tendência
  // ============================================================

  async getOverview(userId: string, eventId: string, query: DashboardOverviewQueryDto) {
    await this.assertAccess(userId, eventId);

    const period = query.period ?? DashboardPeriod.GERAL;
    const ticketIds = query.ticketIds ?? null;

    const cacheKey = this.buildCacheKey('overview', eventId, { period, ticketIds });
    const cached = await this.cache.getJson<unknown>(cacheKey);
    if (cached) return cached;

    const prismaRead = this.prisma.getReadClient();
    const eventConfig = await prismaRead.event.findUnique({
      where: { id: eventId },
      select: { organizerFeePercent: true, eventDate: true },
    });
    const organizerFeeRate = (eventConfig?.organizerFeePercent ?? 0) / 100;

    const now = dashboardNow(eventConfig?.eventDate);
    const dateRange = calculateDateRange(period, now);
    const comparison = getComparisonBounds(dateRange, now, period);
    const chartRange = this.effectiveChartRange(period, dateRange, now);

    const [
      currentAgg,
      currentRegs,
      prevAgg,
      prevRegs,
      orderBuckets,
      regBuckets,
      financial,
    ] = await Promise.all([
      this.queryMetricsAggregate(eventId, dateRange, ticketIds, organizerFeeRate),
      this.queryRegCounts(eventId, dateRange, ticketIds),
      comparison
        ? this.queryMetricsAggregate(
            eventId,
            { start: comparison.prevStart, end: comparison.prevEndExclusive },
            ticketIds,
            organizerFeeRate,
          )
        : Promise.resolve({ order_count: BigInt(0), net_revenue: BigInt(0) } as MetricsAggregateRow),
      comparison
        ? this.queryRegCounts(
            eventId,
            { start: comparison.prevStart, end: comparison.prevEndExclusive },
            ticketIds,
          )
        : Promise.resolve({
            paid_regs: BigInt(0),
            cancelled_regs: BigInt(0),
            refunded_regs: BigInt(0),
          } as RegCountsRow),
      this.queryChartOrderBuckets(eventId, period, chartRange, ticketIds, organizerFeeRate),
      this.queryChartRegBuckets(eventId, period, chartRange, ticketIds),
      period === DashboardPeriod.GERAL && !ticketIds?.length
        ? this.repasseService.computeBreakdownForEvent(eventId)
        : Promise.resolve(null),
    ]);

    // "Geral" sem filtro de ingresso = total do evento → mesma soma dos cards da aba
    // Financeiro (Saldo + Aguardando liberação + Parcelados + Total já repassado), que
    // já desconta taxa de estorno e deságio de antecipação. Demais filtros seguem o SQL.
    const salesNet = Number(currentAgg.net_revenue);
    const netRevenue = financial
      ? financial.breakdown.saldoParaSaque +
        financial.breakdown.aguardandoLiberacao +
        financial.breakdown.valorRetido +
        financial.breakdown.parceladosAReceber +
        financial.completedWithdrawalsTotal
      : salesNet;
    const orderCount = Number(currentAgg.order_count);
    const totalRegistrations = Number(currentRegs.paid_regs);
    const cancellations = Number(currentRegs.cancelled_regs);
    const refunds = Number(currentRegs.refunded_regs);
    // Ticket médio é métrica de VENDA: fica no líquido por pedido, sem taxas de estorno.
    const averageTicket = orderCount > 0 ? salesNet / orderCount : 0;

    const prevNetRevenue = Number(prevAgg.net_revenue);
    const prevOrderCount = Number(prevAgg.order_count);
    const prevTotalRegistrations = Number(prevRegs.paid_regs);
    const prevAverageTicket = prevOrderCount > 0 ? prevNetRevenue / prevOrderCount : 0;

    const totalFinalized = totalRegistrations + cancellations;
    const cancellationRate = totalFinalized > 0 ? (cancellations / totalFinalized) * 100 : 0;
    const refundRate = totalFinalized > 0 ? (refunds / totalFinalized) * 100 : 0;

    const chartData = this.assembleChartData(period, dateRange, orderBuckets, regBuckets, now);

    const response = {
      message: 'Dashboard overview fetched successfully',
      data: {
        period: {
          selected: period,
          startDate: dateRange.start?.toISOString() ?? null,
          endDate: dateRange.end?.toISOString() ?? null,
        },
        metrics: {
          netRevenue,
          netRevenueChange: comparison ? percentChange(netRevenue, prevNetRevenue) : 0,
          averageTicket,
          averageTicketChange: comparison ? percentChange(averageTicket, prevAverageTicket) : 0,
          totalRegistrations,
          totalRegistrationsChange: comparison
            ? percentChange(totalRegistrations, prevTotalRegistrations)
            : 0,
          cancellations,
          cancellationsStatus: this.statusFromRate(cancellationRate, { warn: 5, critical: 10 }),
          refunds,
          refundsStatus: this.statusFromRate(refundRate, { warn: 2, critical: 5 }),
        },
        registrationsTrend: {
          amount: netRevenue,
          change: comparison ? percentChange(netRevenue, prevNetRevenue) : 0,
          confirmed: totalRegistrations,
          canceled: cancellations,
          refunded: refunds,
          chartData,
        },
      },
    };

    await this.cache.setJson(cacheKey, response, CACHE_TTL_OVERVIEW);
    return response;
  }

  // ============================================================
  // RANKINGS — ticketRanking, tickets, topProductVariations, lotsNearDepletion
  // ============================================================

  async getRankings(userId: string, eventId: string, query: DashboardRankingsQueryDto) {
    await this.assertAccess(userId, eventId);

    const period = query.period ?? DashboardPeriod.GERAL;
    const ticketIds = query.ticketIds ?? null;
    const ticketRankingPage = query.ticketRankingPage ?? 1;
    const ticketRankingLimit = query.ticketRankingLimit ?? 10;
    const ticketsPage = query.ticketsPage ?? 1;
    const ticketsLimit = query.ticketsLimit ?? 20;

    const cacheKey = this.buildCacheKey('rankings', eventId, {
      period,
      ticketIds,
      ticketRankingPage,
      ticketRankingLimit,
      ticketsPage,
      ticketsLimit,
    });
    const cached = await this.cache.getJson<unknown>(cacheKey);
    if (cached) return cached;

    const prismaRead = this.prisma.getReadClient();
    const eventConfig = await prismaRead.event.findUnique({
      where: { id: eventId },
      select: { organizerFeePercent: true, eventDate: true },
    });
    const organizerFeeRate = (eventConfig?.organizerFeePercent ?? 0) / 100;
    const dateRange = calculateDateRange(period, dashboardNow(eventConfig?.eventDate));

    const [
      rankingRows,
      tickets,
      topProductVariations,
      lotsNearDepletion,
      salesByPaymentMethod,
      soldValueByBatchId,
      registrationsByKit,
    ] = await Promise.all([
      this.queryTicketRanking(eventId, dateRange, ticketIds, organizerFeeRate),
      this.ticketsService.findAll(eventId, {
        page: ticketsPage,
        limit: ticketsLimit,
        includeInactive: true,
      }),
      this.buildTopProductVariations(eventId, dateRange, ticketIds, organizerFeeRate),
      this.buildLotsNearDepletion(eventId),
      this.buildSalesByPaymentMethod(eventId, dateRange, ticketIds, organizerFeeRate),
      this.querySoldValueByBatch(eventId),
      // Só no modal "Detalhes do ingresso" (um ingresso filtrado).
      ticketIds?.length === 1 ? this.queryRegistrationsByKit(eventId, dateRange, ticketIds) : [],
    ]);

    const total = rankingRows.length;
    const start = (ticketRankingPage - 1) * ticketRankingLimit;
    const pagedRanking = rankingRows
      .slice(start, start + ticketRankingLimit)
      .map((r) => ({
        ticketId: r.item_id,
        name: r.item_name,
        category: r.category_name ?? 'Sem categoria',
        quantity: Number(r.quantity),
        total: Number(r.total_net),
      }));

    // Líquido do organizador POR INGRESSO (centavos), reusando o mesmo rateio do
    // ticketRanking (fonte única de verdade: queryTicketRanking → mesma fórmula do
    // repasse/computeRefundImpact, já considera cupom e produtos via finalAmount).
    // Sem query extra: derivamos do rankingRows já carregado. Só itens de ticket
    // (is_modality=false) têm item_id == ticket.id.
    const netByTicketId = new Map<string, number>(
      rankingRows
        .filter((r) => !r.is_modality)
        .map((r) => [r.item_id, Number(r.total_net)]),
    );
    const ticketsWithNet = this.injectOrganizerNetIntoTickets(tickets, netByTicketId, soldValueByBatchId);

    const response = {
      message: 'Dashboard rankings fetched successfully',
      data: {
        ticketRanking: {
          data: pagedRanking,
          pagination: {
            page: ticketRankingPage,
            limit: ticketRankingLimit,
            total,
            totalPages: Math.ceil(total / ticketRankingLimit),
          },
          // Soma de TODAS as páginas (cabeçalho do card).
          totals: {
            quantity: rankingRows.reduce((sum, r) => sum + Number(r.quantity), 0),
            total: rankingRows.reduce((sum, r) => sum + Number(r.total_net), 0),
          },
        },
        tickets: ticketsWithNet,
        topProductVariations,
        registrationsByKit,
        lotsNearDepletion,
        salesByPaymentMethod,
      },
    };

    await this.cache.setJson(cacheKey, response, CACHE_TTL_RANKINGS);
    return response;
  }

  // ============================================================
  // SECONDARY — topCities, salesHeatmap, mostAnsweredQuestions
  // ============================================================

  async getSecondary(userId: string, eventId: string, query: DashboardSecondaryQueryDto) {
    await this.assertAccess(userId, eventId);

    const period = query.period ?? DashboardPeriod.GERAL;
    const ticketIds = query.ticketIds ?? null;

    // Cacheamos SÓ as agregações pesadas (SQL). As coordenadas do geocoding NÃO
    // entram no cache — são resolvidas FRESCAS a cada request (lookup barato por
    // índice em GeoCache). Assim o polling do front vê o mapa preencher em tempo
    // real conforme o worker geocodifica, sem esperar o TTL de 60s expirar.
    type SecondaryBase = {
      salesHeatmap: Awaited<ReturnType<DashboardService['queryHeatmap']>>;
      mostAnsweredQuestions: Awaited<ReturnType<DashboardService['buildMostAnsweredQuestions']>>;
      purchaseLocationsRaw: Awaited<ReturnType<DashboardService['queryPurchasesByLocation']>>;
    };

    const cacheKey = this.buildCacheKey('secondary', eventId, { period, ticketIds });
    let base = await this.cache.getJson<SecondaryBase>(cacheKey);
    if (!base) {
      const ev = await this.prisma
        .getReadClient()
        .event.findUnique({ where: { id: eventId }, select: { eventDate: true } });
      const dateRange = calculateDateRange(period, dashboardNow(ev?.eventDate));
      const [salesHeatmap, mostAnsweredQuestions, purchaseLocationsRaw] = await Promise.all([
        this.queryHeatmap(eventId, dateRange, ticketIds),
        this.buildMostAnsweredQuestions(eventId),
        this.queryPurchasesByLocation(eventId, dateRange, ticketIds),
      ]);
      base = { salesHeatmap, mostAnsweredQuestions, purchaseLocationsRaw };
      await this.cache.setJson(cacheKey, base, CACHE_TTL_SECONDARY);
    }

    // Card de cidades e mapa saem da MESMA agregação → o número do card é
    // exatamente a soma dos bairros daquela cidade no mapa.
    const topCities = buildTopCities(base.purchaseLocationsRaw);

    // Coordenadas SEMPRE frescas: enfileira locais novos (PENDING) e anexa lat/lng
    // do cache global. `geocodingPending` = quantos bairros ainda serão resolvidos
    // pelo worker (NOT_FOUND não conta) → o front faz polling só enquanto > 0.
    const locationsForMap = base.purchaseLocationsRaw.slice(0, MAP_LOCATIONS_LIMIT);
    const geo = await this.geo.resolveMany(locationsForMap);
    const purchaseLocations = locationsForMap.map((l, i) => ({
      ...l,
      ...(geo[i].coord ? { lat: geo[i].coord!.lat, lng: geo[i].coord!.lng } : {}),
    }));
    const geocodingPending = geo.filter((g) => g.pending).length;

    return {
      message: 'Dashboard secondary fetched successfully',
      data: {
        topCities,
        salesHeatmap: base.salesHeatmap,
        mostAnsweredQuestions: base.mostAnsweredQuestions,
        // Mapa de calor geográfico (compras por bairro/cidade/UF do billing + lat/lng).
        purchaseLocations,
        /** Nº de bairros ainda aguardando geocoding no worker (0 = mapa completo). */
        geocodingPending,
      },
    };
  }

  // ============================================================
  // SQL queries (raw — Prisma.sql para safety contra injection)
  // ============================================================

  /**
   * Agregado de orders pagas + confirmadas no período:
   * `order_count` (DISTINCT) e `net_revenue` (Σ `(finalAmount−serviceFee) × (1−feeRate)` por order única).
   */
  private async queryMetricsAggregate(
    eventId: string,
    dateRange: DateRange,
    ticketIds: string[] | null,
    organizerFeeRate: number,
  ): Promise<MetricsAggregateRow> {
    const rows = await this.prisma.getReadClient().$queryRaw<MetricsAggregateRow[]>(Prisma.sql`
      WITH paid_orders AS (
        -- Receita LÍQUIDA por PEDIDO pago — fonte da verdade = financeiro/repasse:
        -- todo pedido PAID conta (sem filtrar status de inscrição), 1x por pedido.
        -- Antes filtrava r.status='CONFIRMED' (excluía COMPLETED → zerava a receita
        -- de eventos já realizados, divergindo das telas de inscrições/lista). O
        -- filtro de ingressos vira EXISTS p/ não duplicar o pedido nem reintroduzir
        -- o filtro de status. Alíquota: snapshot do pedido c/ fallback ao vivo.
        SELECT o.id, o."finalAmount", o."serviceFee", o."organizerFeePercent",
          e."organizerFeePercent" AS "eventFeePercent"
        FROM "Order" o
        INNER JOIN "Event" e ON e.id = o."eventId"
        INNER JOIN "Payment" p ON p."orderId" = o.id
        WHERE o."eventId" = ${eventId}::uuid
          AND p.status = 'PAID'::"PaymentStatus"
          ${this.sqlDateFilter(dateRange, 'o')}
          ${this.sqlTicketIdsExistsFilter(ticketIds, eventId)}
      )
      SELECT
        COUNT(*)::bigint AS order_count,
        COALESCE(
          SUM(ROUND(
            GREATEST("finalAmount" - "serviceFee", 0)::numeric
              * (1 - COALESCE("organizerFeePercent", "eventFeePercent", 0)::numeric / 100)
          ))::bigint,
          0::bigint
        ) AS net_revenue
      FROM paid_orders;
    `);
    return rows[0] ?? { order_count: BigInt(0), net_revenue: BigInt(0) };
  }

  /**
   * Contagens por status (em registrations, não orders):
   * - paid: CONFIRMED + payment PAID
   * - cancelled: CANCELLED (qualquer status de payment)
   * - refunded: payment REFUNDED (qualquer status de registration)
   * Exclui PENDING (placeholder de reserva não paga).
   */
  private async queryRegCounts(
    eventId: string,
    dateRange: DateRange,
    ticketIds: string[] | null,
  ): Promise<RegCountsRow> {
    const rows = await this.prisma.getReadClient().$queryRaw<RegCountsRow[]>(Prisma.sql`
      SELECT
        COUNT(*) FILTER (
          WHERE r.status = 'CONFIRMED'::"RegistrationStatus"
            AND p.status = 'PAID'::"PaymentStatus"
        )::bigint AS paid_regs,
        COUNT(*) FILTER (
          WHERE r.status = 'CANCELLED'::"RegistrationStatus"
        )::bigint AS cancelled_regs,
        COUNT(*) FILTER (
          WHERE p.status = 'REFUNDED'::"PaymentStatus"
        )::bigint AS refunded_regs
      FROM "Registration" r
      INNER JOIN "Order" o ON o.id = r."orderId"
      LEFT JOIN "Payment" p ON p."orderId" = o.id
      WHERE r."eventId" = ${eventId}::uuid
        AND r.status IN ('CONFIRMED'::"RegistrationStatus", 'CANCELLED'::"RegistrationStatus", 'COMPLETED'::"RegistrationStatus")
        -- Inscrição ANULADA (troca de ingresso) não é cancelamento: a substituta já conta.
        AND r."voidedAt" IS NULL
        ${this.sqlDateFilter(dateRange, 'o')}
        ${this.sqlTicketIdsFilter(ticketIds, 'r')};
    `);
    return rows[0] ?? { paid_regs: BigInt(0), cancelled_regs: BigInt(0), refunded_regs: BigInt(0) };
  }

  /**
   * Per-order bucket pra chart (revenue por status). Cada order conta 1× —
   * status bucket é determinístico:
   *   refunded > confirmed-paid > canceled > other
   * Resolve a ambiguidade que existia no buildChartData antigo (dependia da
   * ordem de iteração das registrations).
   */
  private async queryChartOrderBuckets(
    eventId: string,
    period: DashboardPeriod,
    dateRange: DateRange,
    ticketIds: string[] | null,
    organizerFeeRate: number,
  ): Promise<OrderBucketRow[]> {
    // `dateRange` já vem do `effectiveChartRange` (getOverview).
    const bucketExpr = this.chartBucketExpr(period);

    return this.prisma.getReadClient().$queryRaw<OrderBucketRow[]>(Prisma.sql`
      WITH order_status AS (
        SELECT
          o.id,
          ${bucketExpr} AS bucket_key,
          o."finalAmount",
          o."serviceFee",
          o."organizerFeePercent",
          CASE
            WHEN BOOL_OR(p.status = 'REFUNDED'::"PaymentStatus") THEN 'refunded'
            WHEN BOOL_OR(
              r.status = 'CONFIRMED'::"RegistrationStatus"
              AND p.status = 'PAID'::"PaymentStatus"
            ) THEN 'confirmed'
            WHEN BOOL_OR(r.status = 'CANCELLED'::"RegistrationStatus") THEN 'canceled'
            ELSE 'other'
          END AS status_bucket
        FROM "Order" o
        INNER JOIN "Registration" r ON r."orderId" = o.id
        LEFT JOIN "Payment" p ON p."orderId" = o.id
        WHERE r."eventId" = ${eventId}::uuid
          AND r.status IN ('CONFIRMED'::"RegistrationStatus", 'CANCELLED'::"RegistrationStatus", 'COMPLETED'::"RegistrationStatus")
          -- Inscrição ANULADA (troca de ingresso) não é cancelamento: a substituta já conta.
          AND r."voidedAt" IS NULL
          ${this.sqlDateFilter(dateRange, 'o')}
          ${this.sqlTicketIdsFilter(ticketIds, 'r')}
        GROUP BY o.id, bucket_key
      )
      SELECT
        bucket_key,
        status_bucket,
        COUNT(*)::bigint AS order_count,
        COALESCE(
          SUM(GREATEST("finalAmount" - "serviceFee", 0) * (1 - COALESCE("organizerFeePercent"::numeric / 100, ${organizerFeeRate}::numeric)))::bigint,
          0::bigint
        ) AS net_revenue
      FROM order_status
      GROUP BY bucket_key, status_bucket;
    `);
  }

  /**
   * Per-registration count por bucket — confirmed/canceled/refunded.
   * Cada registration conta 1×, sem dedupe (ao contrário do revenue).
   */
  private async queryChartRegBuckets(
    eventId: string,
    period: DashboardPeriod,
    dateRange: DateRange,
    ticketIds: string[] | null,
  ): Promise<RegBucketRow[]> {
    // `dateRange` já vem do `effectiveChartRange` (getOverview).
    const bucketExpr = this.chartBucketExpr(period);

    return this.prisma.getReadClient().$queryRaw<RegBucketRow[]>(Prisma.sql`
      SELECT
        ${bucketExpr} AS bucket_key,
        COUNT(*) FILTER (
          WHERE r.status = 'CONFIRMED'::"RegistrationStatus"
            AND p.status = 'PAID'::"PaymentStatus"
        )::bigint AS confirmed,
        COUNT(*) FILTER (
          WHERE r.status = 'CANCELLED'::"RegistrationStatus"
        )::bigint AS canceled,
        COUNT(*) FILTER (
          WHERE p.status = 'REFUNDED'::"PaymentStatus"
        )::bigint AS refunded
      FROM "Registration" r
      INNER JOIN "Order" o ON o.id = r."orderId"
      LEFT JOIN "Payment" p ON p."orderId" = o.id
      WHERE r."eventId" = ${eventId}::uuid
        AND r.status IN ('CONFIRMED'::"RegistrationStatus", 'CANCELLED'::"RegistrationStatus", 'COMPLETED'::"RegistrationStatus")
        -- Inscrição ANULADA (troca de ingresso) não é cancelamento: a substituta já conta.
        AND r."voidedAt" IS NULL
        ${this.sqlDateFilter(dateRange, 'o')}
        ${this.sqlTicketIdsFilter(ticketIds, 'r')}
      GROUP BY bucket_key;
    `);
  }

  /**
   * Injeta `organizerNet` (centavos, líquido do organizador no período) em cada
   * ingresso do bloco `tickets`, sem mutar o objeto recebido (que pode vir do
   * cache compartilhado do TicketsService). Ingressos sem venda no período → 0.
   *
   * Defensivo contra mudanças de shape do TicketsService.findAll: se a estrutura
   * esperada não existir, retorna o objeto original intacto.
   */
  private injectOrganizerNetIntoTickets(
    tickets: any,
    netByTicketId: Map<string, number>,
    soldValueByBatchId: Map<string, number>,
  ): any {
    const list = tickets?.data?.tickets;
    if (!Array.isArray(list)) return tickets;

    return {
      ...tickets,
      data: {
        ...tickets.data,
        tickets: list.map((t: any) => ({
          ...t,
          organizerNet: netByTicketId.get(t.id) ?? 0,
          batches: t.batches?.map((b: any) => ({ ...b, soldValue: soldValueByBatchId.get(b.id) ?? 0 })),
        })),
      },
    };
  }

  /**
   * Centavos vendidos por lote, a preço de compra: o preço do lote pode mudar depois da
   * venda, então `quantidade × preço atual` distorceria o rateio entre lotes do ingresso.
   * Mesmo predicado do `quantitySold` do TicketsService.findAll.
   */
  private async querySoldValueByBatch(eventId: string): Promise<Map<string, number>> {
    const rows = await this.prisma.getReadClient().$queryRaw<{ batchId: string; total: bigint }[]>(Prisma.sql`
      SELECT
        rt."batchId",
        SUM(COALESCE((rt."ticketSnapshot"->'batch'->>'price')::int, tb.price))::bigint AS total
      FROM "RegistrationTicket" rt
      INNER JOIN "Registration" r ON r.id = rt."registrationId"
      INNER JOIN "TicketBatch" tb ON tb.id = rt."batchId"
      WHERE r."eventId" = ${eventId}::uuid
        AND r.status <> 'CANCELLED'::"RegistrationStatus"
      GROUP BY rt."batchId"
    `);
    return new Map(rows.map((r) => [r.batchId, Number(r.total)]));
  }

  /**
   * Ranking de ingressos vendidos (PAID+CONFIRMED) — quantidade + receita
   * líquida proporcional rateada por item dentro da order (mesma lógica do
   * buildTicketRanking antigo).
   *
   * Total da order é dividido entre seus items (rt + rm) usando UNION ALL
   * em CTE pra obter contagem total de items por order antes do rateio.
   */
  private async queryTicketRanking(
    eventId: string,
    dateRange: DateRange,
    ticketIds: string[] | null,
    organizerFeeRate: number,
  ): Promise<TicketRankingRow[]> {
    return this.prisma.getReadClient().$queryRaw<TicketRankingRow[]>(Prisma.sql`
      WITH paid_orders AS (
        SELECT DISTINCT o.id, o."finalAmount", o."serviceFee", o."organizerFeePercent"
        FROM "Order" o
        INNER JOIN "Registration" r ON r."orderId" = o.id
        INNER JOIN "Payment" p ON p."orderId" = o.id
        WHERE r."eventId" = ${eventId}::uuid
          AND r.status = 'CONFIRMED'::"RegistrationStatus"
          AND p.status = 'PAID'::"PaymentStatus"
          ${this.sqlDateFilter(dateRange, 'o')}
          ${this.sqlTicketIdsFilter(ticketIds, 'r')}
      ),
      ticket_items AS (
        SELECT
          r."orderId",
          t.id AS item_id,
          t.name AS item_name,
          tc.name AS category_name,
          FALSE AS is_modality
        FROM "Registration" r
        INNER JOIN paid_orders po ON po.id = r."orderId"
        INNER JOIN "RegistrationTicket" rt ON rt."registrationId" = r.id
        INNER JOIN "Ticket" t ON t.id = rt."ticketId"
        LEFT JOIN "TicketCategory" tc ON tc.id = t."categoryId"
        WHERE r.status = 'CONFIRMED'::"RegistrationStatus"
      ),
      modality_items AS (
        SELECT
          r."orderId",
          m.id AS item_id,
          m.name AS item_name,
          NULL::text AS category_name,
          TRUE AS is_modality
        FROM "Registration" r
        INNER JOIN paid_orders po ON po.id = r."orderId"
        INNER JOIN "RegistrationModality" rm ON rm."registrationId" = r.id
        INNER JOIN "Modality" m ON m.id = rm."modalityId"
        WHERE r.status = 'CONFIRMED'::"RegistrationStatus"
          AND NOT EXISTS (
            SELECT 1 FROM "RegistrationTicket" rt2 WHERE rt2."registrationId" = r.id
          )
      ),
      all_items AS (
        SELECT * FROM ticket_items
        UNION ALL
        SELECT * FROM modality_items
      ),
      items_per_order AS (
        SELECT "orderId", COUNT(*) AS total_items
        FROM all_items
        GROUP BY "orderId"
      )
      SELECT
        ai.item_id,
        ai.item_name,
        ai.category_name,
        ai.is_modality,
        COUNT(*)::bigint AS quantity,
        ROUND(SUM(
          CASE WHEN ipo.total_items > 0 THEN
            (GREATEST(po."finalAmount" - po."serviceFee", 0) * (1 - COALESCE(po."organizerFeePercent"::numeric / 100, ${organizerFeeRate}::numeric))) / ipo.total_items
          ELSE 0 END
        ))::bigint AS total_net
      FROM all_items ai
      INNER JOIN paid_orders po ON po.id = ai."orderId"
      INNER JOIN items_per_order ipo ON ipo."orderId" = ai."orderId"
      GROUP BY ai.item_id, ai.item_name, ai.category_name, ai.is_modality
      ORDER BY quantity DESC;
    `);
  }

  /**
   * Compras por LOCAL — 1 por PEDIDO pago, agrupado pelo endereço de COBRANÇA
   * (`Order.billingCity` / `Order.billingStateUf`). Fonte da localização da
   * compra: o billing é obrigatório pra pagar (checkout barra pagamento sem
   * cidade/CEP/rua), então todo pedido pago tem `billingCity` e reflete o
   * endereço daquela compra específica — e não o espelho em `User.city` (última
   * compra do usuário, sobrescrevível).
   *
   * Fonte ÚNICA da seção geográfica do dashboard: o mapa de calor plota estes
   * pontos e o card "Cidade com mais vendas" é a soma deles por cidade
   * (`buildTopCities`) — mesma unidade, mesmo endereço, mesmo filtro de status.
   * Agrupa por BAIRRO (mais preciso que só cidade) + cidade + UF; o geocoding
   * roda por bairro. Coalesce caixa/acentos em JS (sem depender da extensão
   * `unaccent` do Postgres). Ordenado por volume desc — quem corta pro mapa é o
   * `MAP_LOCATIONS_LIMIT` em `getSecondary`, já com o total das cidades somado.
   */
  private async queryPurchasesByLocation(
    eventId: string,
    dateRange: DateRange,
    ticketIds: string[] | null,
  ): Promise<{ neighborhood?: string; city: string; state?: string; purchases: number }[]> {
    const rows = await this.prisma.getReadClient().$queryRaw<PurchaseLocationRow[]>(Prisma.sql`
      SELECT
        BTRIM(o."billingNeighborhood") AS neighborhood,
        BTRIM(o."billingCity") AS city,
        BTRIM(o."billingStateUf") AS state,
        COUNT(*)::bigint AS purchases
      FROM "Order" o
      INNER JOIN "Payment" p ON p."orderId" = o.id
      WHERE o."eventId" = ${eventId}::uuid
        AND p.status = 'PAID'::"PaymentStatus"
        AND o."billingCity" IS NOT NULL
        AND BTRIM(o."billingCity") <> ''
        ${this.sqlDateFilter(dateRange, 'o')}
        ${this.sqlTicketIdsExistsFilter(ticketIds, eventId)}
      GROUP BY BTRIM(o."billingNeighborhood"), BTRIM(o."billingCity"), BTRIM(o."billingStateUf");
    `);

    const merged = new Map<
      string,
      { neighborhood?: string; city: string; state?: string; purchases: number }
    >();
    for (const r of rows) {
      const state = r.state || undefined;
      const neighborhood = r.neighborhood?.trim() || undefined;
      const key = `${neighborhood ? normalizeGeoText(neighborhood) : ''}|${normalizeGeoText(r.city)}|${state ? normalizeGeoText(state) : ''}`;
      const existing = merged.get(key);
      if (existing) {
        existing.purchases += Number(r.purchases);
      } else {
        merged.set(key, { neighborhood, city: r.city, state, purchases: Number(r.purchases) });
      }
    }

    return Array.from(merged.values())
      .sort((a, b) => b.purchases - a.purchases)
      .slice(0, MAX_LOCATION_ROWS);
  }

  /**
   * Heatmap de vendas — registrations PAID+CONFIRMED agrupadas por dia da
   * semana (0=Dom...6=Sáb) e hora (0..23) do `Order.createdAt` em horário de Brasília
   * (mesma conversão do `chartBucketExpr`; antes saía em UTC, 3h adiantado).
   */
  private async queryHeatmap(
    eventId: string,
    dateRange: DateRange,
    ticketIds: string[] | null,
  ): Promise<{ day: string; hour: number; sales: number }[]> {
    const rows = await this.prisma.getReadClient().$queryRaw<HeatmapRow[]>(Prisma.sql`
      SELECT
        EXTRACT(DOW FROM o."createdAt" AT TIME ZONE 'UTC' AT TIME ZONE 'America/Sao_Paulo')::int AS dow,
        EXTRACT(HOUR FROM o."createdAt" AT TIME ZONE 'UTC' AT TIME ZONE 'America/Sao_Paulo')::int AS hour,
        COUNT(*)::bigint AS sales
      FROM "Registration" r
      INNER JOIN "Order" o ON o.id = r."orderId"
      INNER JOIN "Payment" p ON p."orderId" = o.id
      WHERE r."eventId" = ${eventId}::uuid
        AND r.status = 'CONFIRMED'::"RegistrationStatus"
        AND p.status = 'PAID'::"PaymentStatus"
        ${this.sqlDateFilter(dateRange, 'o')}
        ${this.sqlTicketIdsFilter(ticketIds, 'r')}
      GROUP BY dow, hour;
    `);

    const dayNames = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sab'];
    return rows.map((r) => ({
      day: dayNames[r.dow] ?? 'Dom',
      hour: r.hour,
      sales: Number(r.sales),
    }));
  }

  // ============================================================
  // Helpers de chart — montagem dos buckets ordenados + zero-fill
  // ============================================================

  /**
   * Para GERAL, o chart cobre os últimos 6 meses calendário —
   * estende o range pra cobrir esses meses na query SQL.
   */
  private effectiveChartRange(period: DashboardPeriod, dateRange: DateRange, now: Date): DateRange {
    if (period !== DashboardPeriod.GERAL) return dateRange;
    const start = new Date(now.getFullYear(), now.getMonth() - 5, 1, 0, 0, 0, 0);
    return { start, end: now };
  }

  /**
   * Expressão SQL do bucket do chart por período, em BRT (America/Sao_Paulo).
   * `createdAt` é timestamp sem tz (UTC): `AT TIME ZONE 'UTC'` → instante real;
   * `AT TIME ZONE 'America/Sao_Paulo'` → wall-clock BRT. Sem isso, vendas após 21h
   * BRT caíam no bucket UTC seguinte e "hoje" (BRT) ficava zerado.
   * - GERAL: mês (`YYYY-MM`). LAST_24H ("Hoje"): HORA (`YYYY-MM-DD HH24:00`) — o
   *   chart cobre o dia inteiro por hora. Demais: dia (`YYYY-MM-DD`).
   */
  private chartBucketExpr(period: DashboardPeriod) {
    if (period === DashboardPeriod.GERAL) {
      return Prisma.sql`to_char(o."createdAt" AT TIME ZONE 'UTC' AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM')`;
    }
    if (period === DashboardPeriod.LAST_24H) {
      return Prisma.sql`to_char(o."createdAt" AT TIME ZONE 'UTC' AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD HH24:00')`;
    }
    return Prisma.sql`to_char(o."createdAt" AT TIME ZONE 'UTC' AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD')`;
  }

  private assembleChartData(
    period: DashboardPeriod,
    dateRange: DateRange,
    orderBuckets: OrderBucketRow[],
    regBuckets: RegBucketRow[],
    now: Date,
  ) {
    const keys =
      period === DashboardPeriod.GERAL
        ? lastSixBrtMonthKeys(now)
        : dateRange.start && dateRange.end
          ? period === DashboardPeriod.LAST_24H
            ? eachBrtHourKeys(dateRange.start, dateRange.end)
            : eachBrtDayKeys(dateRange.start, dateRange.end)
          : [];

    const labels = this.formatLabels(period, keys);

    // Indexa buckets pra lookup O(1)
    const orderByKey = new Map<string, { confirmed: number; canceled: number; refunded: number }>();
    for (const ob of orderBuckets) {
      const entry = orderByKey.get(ob.bucket_key) ?? { confirmed: 0, canceled: 0, refunded: 0 };
      if (ob.status_bucket === 'confirmed') entry.confirmed += Number(ob.net_revenue);
      else if (ob.status_bucket === 'canceled') entry.canceled += Number(ob.net_revenue);
      else if (ob.status_bucket === 'refunded') entry.refunded += Number(ob.net_revenue);
      orderByKey.set(ob.bucket_key, entry);
    }
    const regByKey = new Map<string, RegBucketRow>();
    for (const rb of regBuckets) regByKey.set(rb.bucket_key, rb);

    const dailyData = keys.map((key) => {
      const rev = orderByKey.get(key) ?? { confirmed: 0, canceled: 0, refunded: 0 };
      const cnt = regByKey.get(key);
      return {
        date: key,
        revenue: rev.confirmed,
        confirmed: cnt ? Number(cnt.confirmed) : 0,
        canceled: cnt ? Number(cnt.canceled) : 0,
        refunded: cnt ? Number(cnt.refunded) : 0,
        canceledRevenue: rev.canceled,
        refundedRevenue: rev.refunded,
      };
    });

    const revenue = dailyData.map((d) => d.revenue);
    return { labels, revenue, dailyData };
  }

  private formatLabels(period: DashboardPeriod, keys: string[]): string[] {
    if (period === DashboardPeriod.GERAL) {
      const monthNames = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
      return keys.map((k) => {
        const [year, month] = k.split('-');
        return `${monthNames[parseInt(month, 10) - 1]}/${year.slice(-2)}`;
      });
    }
    // "Hoje" (LAST_24H): chave `YYYY-MM-DD HH:00` → rótulo de hora "HHh".
    if (period === DashboardPeriod.LAST_24H) {
      return keys.map((k) => `${k.slice(11, 13)}h`);
    }
    return keys.map((k) => {
      const [y, m, d] = k.split('-').map(Number);
      return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('pt-BR', {
        month: 'short',
        day: 'numeric',
        timeZone: 'UTC',
      });
    });
  }

  // ============================================================
  // Top product variations (sql + composição no app — produto+variação tem
  // shape complexo, vale fazer 2 queries focadas).
  // ============================================================

  /**
   * Agrega vendas confirmadas por método de pagamento.
   *
   * Considera apenas Payment com status PAID, agrupado por method. Retorna
   * para cada método: quantidade de vendas (count), valor LÍQUIDO recebido
   * pelo organizador em centavos, e o percentual sobre o total (calculado em
   * JS pra evitar divisão por zero no SQL).
   *
   * Líquido = (finalAmount - serviceFee) × (1 - organizerFeeRate), mesma
   * fórmula usada em buildTopProductVariations e queryTicketRanking. Aplica
   * agregação por order (DISTINCT) usando subquery — evita multiplicar valor
   * pelo número de registrations quando há múltiplos atletas no pedido.
   *
   * Métodos: PIX, CREDIT_CARD, DEBIT_CARD, BOLETO, CRYPTO, FREE (ver enum
   * PaymentMethod). Sempre retorna entradas pros métodos presentes — não
   * inclui zeros pra métodos sem vendas, pra UI poder renderizar só barras
   * com dados.
   */
  private async buildSalesByPaymentMethod(
    eventId: string,
    dateRange: DateRange,
    ticketIds: string[] | null,
    organizerFeeRate: number,
  ) {
    const prismaRead = this.prisma.getReadClient();

    const rows = await prismaRead.$queryRaw<
      { method: string; sales_count: bigint; total_amount: bigint }[]
    >(Prisma.sql`
      WITH order_methods AS (
        SELECT DISTINCT
          o.id AS order_id,
          p.method::text AS method,
          o."finalAmount" AS final_amount,
          o."serviceFee" AS service_fee,
          o."organizerFeePercent" AS organizer_fee_percent
        FROM "Order" o
        INNER JOIN "Payment" p ON p."orderId" = o.id
        INNER JOIN "Registration" r ON r."orderId" = o.id
        WHERE r."eventId" = ${eventId}::uuid
          AND p.status = 'PAID'::"PaymentStatus"
          AND o.status = 'PAID'::"OrderStatus"
          ${this.sqlDateFilter(dateRange, 'o')}
          ${this.sqlTicketIdsFilter(ticketIds, 'r')}
      )
      SELECT
        method,
        COUNT(*)::bigint AS sales_count,
        COALESCE(
          SUM(
            GREATEST(final_amount - service_fee, 0) * (1 - COALESCE(organizer_fee_percent::numeric / 100, ${organizerFeeRate}::numeric))
          )::bigint,
          0::bigint
        ) AS total_amount
      FROM order_methods
      GROUP BY method
      ORDER BY total_amount DESC;
    `);

    const items = rows.map((r) => ({
      method: r.method,
      salesCount: Number(r.sales_count),
      totalAmount: Number(r.total_amount),
    }));

    const totalSales = items.reduce((acc, r) => acc + r.salesCount, 0);
    const totalAmount = items.reduce((acc, r) => acc + r.totalAmount, 0);

    return {
      items: items.map((r) => ({
        ...r,
        percentage: totalAmount > 0 ? (r.totalAmount / totalAmount) * 100 : 0,
      })),
      totals: { salesCount: totalSales, totalAmount },
    };
  }

  /**
   * Inscrições pagas por kit: do ingresso inteiro (`productId` null) e de quem levou cada
   * produto. `kitId` null = sem kit. Quem escolheu só "Sem interesse" não levou o item.
   */
  private async queryRegistrationsByKit(eventId: string, dateRange: DateRange, ticketIds: string[]) {
    const rows = await this.prisma.getReadClient().$queryRaw<
      { product_id: string | null; kit_id: string | null; registrations: bigint }[]
    >(Prisma.sql`
      WITH regs AS (
        SELECT DISTINCT r.id
        FROM "Registration" r
        INNER JOIN "Order" o ON o.id = r."orderId"
        INNER JOIN "Payment" p ON p."orderId" = o.id
        WHERE r."eventId" = ${eventId}::uuid
          AND r.status = 'CONFIRMED'::"RegistrationStatus"
          AND p.status = 'PAID'::"PaymentStatus"
          ${this.sqlDateFilter(dateRange, 'o')}
          ${this.sqlTicketIdsFilter(ticketIds, 'r')}
      ),
      items AS (
        SELECT DISTINCT rp."registrationId" AS reg_id, rp."productId" AS product_id, pr."isKit" AS is_kit
        FROM "RegistrationProduct" rp
        INNER JOIN regs ON regs.id = rp."registrationId"
        INNER JOIN "Product" pr ON pr.id = rp."productId"
        LEFT JOIN LATERAL (
          SELECT bool_and(lower(trim(pv.name)) = ${NO_INTEREST_VARIATION_NAME.toLowerCase()}) AS refused
          FROM "ProductVariation" pv
          WHERE pv.id = ANY(CASE WHEN cardinality(rp."variationIds") > 0 THEN rp."variationIds" ELSE ARRAY[rp."variationId"] END)
        ) v ON TRUE
        WHERE v.refused IS NOT TRUE
      )
      SELECT NULL::uuid AS product_id, k.product_id AS kit_id, COUNT(*)::bigint AS registrations
      FROM regs
      LEFT JOIN items k ON k.reg_id = regs.id AND k.is_kit
      GROUP BY k.product_id
      UNION ALL
      SELECT i.product_id, k.product_id, COUNT(*)::bigint
      FROM items i
      LEFT JOIN items k ON k.reg_id = i.reg_id AND k.is_kit
      WHERE NOT i.is_kit
      GROUP BY i.product_id, k.product_id;
    `);
    return rows.map((r) => ({ productId: r.product_id, kitId: r.kit_id, registrations: Number(r.registrations) }));
  }

  private async buildTopProductVariations(
    eventId: string,
    dateRange: DateRange,
    ticketIds: string[] | null,
    organizerFeeRate: number,
  ) {
    const prismaRead = this.prisma.getReadClient();

    const salesRows = await prismaRead.$queryRaw<
      {
        product_id: string;
        variation_id: string | null;
        quantity: bigint;
        units: bigint;
        net_sold: bigint;
      }[]
    >(Prisma.sql`
      SELECT
        rp."productId" AS product_id,
        x.vid::text AS variation_id,
        SUM(rp.quantity)::bigint AS quantity,
        -- Kits vendidos (conta 1x por item, mesmo com várias opções escolhidas).
        SUM(CASE WHEN x.ord = 1 THEN rp.quantity ELSE 0 END)::bigint AS units,
        -- Valor do item rateado entre as opções escolhidas → a soma por produto não duplica.
        ROUND(SUM(
          (rp."totalPrice"::numeric / GREATEST(cardinality(rp."variationIds"), 1)) * (
            CASE WHEN o."finalAmount" > 0
              THEN (GREATEST(o."finalAmount" - o."serviceFee", 0)::numeric / o."finalAmount") * (1 - COALESCE(o."organizerFeePercent"::numeric / 100, ${organizerFeeRate}::numeric))
              ELSE 0
            END
          )
        ))::bigint AS net_sold
      FROM "RegistrationProduct" rp
      -- Kit com várias variações: uma linha por opção escolhida (variationIds; legado = variationId).
      CROSS JOIN LATERAL unnest(
        CASE WHEN cardinality(rp."variationIds") > 0 THEN rp."variationIds" ELSE ARRAY[rp."variationId"] END
      ) WITH ORDINALITY AS x(vid, ord)
      INNER JOIN "Registration" r ON r.id = rp."registrationId"
      INNER JOIN "Order" o ON o.id = r."orderId"
      INNER JOIN "Payment" p ON p."orderId" = o.id
      WHERE r."eventId" = ${eventId}::uuid
        AND r.status = 'CONFIRMED'::"RegistrationStatus"
        AND p.status = 'PAID'::"PaymentStatus"
        ${this.sqlDateFilter(dateRange, 'o')}
        ${this.sqlTicketIdsFilter(ticketIds, 'r')}
      GROUP BY rp."productId", x.vid;
    `);

    if (salesRows.length === 0) return [];

    const productIds = [...new Set(salesRows.map((r) => r.product_id))];
    const products = await prismaRead.product.findMany({
      where: { id: { in: productIds } },
      select: {
        id: true,
        name: true,
        image: true,
        isKit: true,
        variations: {
          select: { id: true, name: true, stock: true, availableStock: true, sortOrder: true, groupId: true },
          orderBy: { name: 'asc' },
        },
        variationGroups: { select: { id: true, name: true, sortOrder: true } },
      },
    });

    const productsById = new Map(products.map((p) => [p.id, p]));

    const grouped = new Map<
      string,
      {
        totalSoldAmount: number;
        totalUnits: number;
        byVariation: Map<string | null, number>;
      }
    >();

    for (const row of salesRows) {
      const entry = grouped.get(row.product_id) ?? {
        totalSoldAmount: 0,
        totalUnits: 0,
        byVariation: new Map<string | null, number>(),
      };
      entry.totalSoldAmount += Number(row.net_sold);
      entry.totalUnits += Number(row.units);
      entry.byVariation.set(
        row.variation_id,
        (entry.byVariation.get(row.variation_id) ?? 0) + Number(row.quantity),
      );
      grouped.set(row.product_id, entry);
    }

    const result = Array.from(grouped.entries())
      .map(([productId, sales]) => {
        const product = productsById.get(productId);
        if (!product) return null;

        // Kits vendidos (não a soma das opções: com várias variações cada kit conta 1x por grupo).
        const totalSold = sales.totalUnits;
        const groupById = new Map(product.variationGroups.map((g) => [g.id, g]));
        const multiGroup = product.variationGroups.length > 1;
        const variations: {
          variationId: string | null;
          variationName: string;
          groupId: string | null;
          groupName: string | null;
          variationLabel: string;
          /** Ordem do organizador: da variação (grupo) e da opção dentro dela. */
          groupSortOrder: number;
          sortOrder: number;
          quantitySold: number;
          percentage: number;
          remainingStock: number | null;
          totalStock: number | null;
        }[] = [];

        for (const v of product.variations) {
          const quantitySold = sales.byVariation.get(v.id) ?? 0;
          const percentage = totalSold > 0 ? Math.round((quantitySold / totalSold) * 10000) / 100 : 0;
          const isUnlimited = v.stock === null || v.stock === 0;
          // `stock` é o LIMITE configurado; o restante é `availableStock` (product-stock.util).
          const remainingStock = isUnlimited ? null : Math.max(v.availableStock, 0);
          const totalStock = isUnlimited ? null : v.stock;
          const group = v.groupId ? groupById.get(v.groupId) : undefined;
          const groupName = group?.name ?? null;
          variations.push({
            variationId: v.id,
            variationName: v.name,
            groupId: v.groupId ?? null,
            groupName,
            // Com 2+ variações, o nome do grupo identifica a opção ("Tamanho do short: M").
            variationLabel: multiGroup && groupName ? `${groupName}: ${v.name}` : v.name,
            groupSortOrder: group?.sortOrder ?? 0,
            sortOrder: v.sortOrder,
            quantitySold,
            percentage,
            remainingStock,
            totalStock,
          });
        }

        const noVariation = sales.byVariation.get(null);
        if (noVariation && noVariation > 0) {
          const percentage = totalSold > 0 ? Math.round((noVariation / totalSold) * 10000) / 100 : 0;
          variations.push({
            variationId: null,
            variationName: 'Sem variação',
            groupId: null,
            groupName: null,
            variationLabel: 'Sem variação',
            groupSortOrder: 0,
            sortOrder: 0,
            quantitySold: noVariation,
            percentage,
            remainingStock: null,
            totalStock: null,
          });
        }

        variations.sort((a, b) => b.quantitySold - a.quantitySold);

        return {
          productId: product.id,
          productName: product.name,
          productImage: product.image ?? null,
          isKit: product.isKit,
          totalQuantitySold: totalSold,
          totalSoldAmount: sales.totalSoldAmount,
          variations,
        };
      })
      .filter((v): v is NonNullable<typeof v> => v !== null);

    return result.sort((a, b) => b.totalQuantitySold - a.totalQuantitySold);
  }

  // ============================================================
  // Lots near depletion — mantém lógica complexa de orphan-allocation;
  // já era SQL puro (groupBy do Prisma) no original.
  // ============================================================

  private async buildLotsNearDepletion(eventId: string) {
    const prismaRead = this.prisma.getReadClient();
    const paidRegistrationWhere = {
      status: 'CONFIRMED' as const,
      eventId,
      order: { payment: { status: 'PAID' as const } },
    };

    const now = new Date();
    const allBatches = await prismaRead.ticketBatch.findMany({
      where: { ticket: { eventId, isActive: true }, quantity: { gt: 0 } },
      include: { ticket: { select: { id: true, name: true, autoSoldOutAt: true, category: { select: { name: true } } } } },
      orderBy: [{ ticketId: 'asc' }, { sortOrder: 'asc' }],
    });

    const activeBatchByTicket = new Map<string, { id: string; number: number; count: number }>();
    const batchesByTicket = new Map<string, typeof allBatches>();
    for (const b of allBatches) {
      const list = batchesByTicket.get(b.ticketId) ?? [];
      list.push(b);
      batchesByTicket.set(b.ticketId, list);
    }
    for (const [ticketId, tBatches] of batchesByTicket) {
      // Mesma regra do checkout (fonte única). Antes era "1º lote com vaga": um lote por
      // data já aberto não aparecia enquanto o anterior tinha vaga. Vendido = capacidade −
      // saldo (o saldo já desconta reservas) — evita mais uma query por lote.
      const { batch: active, batchNumber, status } = resolveActiveBatch(
        tBatches.map((b) => ({ ...b, quantitySold: b.quantity - b.availableQuantity })),
        now,
        tBatches[0].ticket.autoSoldOutAt,
      );
      if (status === 'AVAILABLE') {
        activeBatchByTicket.set(ticketId, {
          id: active.id,
          number: batchNumber,
          count: tBatches.length, // "Lote 3 de 3" no card do dashboard
        });
      }
    }

    // Datas do lote são wall-clock gravado como UTC → instante real em BRT (+3h).
    const batches = allBatches.filter((b) => {
      if (b.startDate && now < eventWindowInstant(b.startDate)) return false;
      if (b.endDate && now > eventWindowInstant(b.endDate)) return false;
      return true;
    });

    if (batches.length === 0) return [];

    const batchIds = batches.map((b) => b.id);
    const [soldByBatch, soldByTicket] = await Promise.all([
      prismaRead.registrationTicket.groupBy({
        by: ['batchId'],
        where: { batchId: { in: batchIds }, registration: paidRegistrationWhere },
        _count: { _all: true },
      }),
      prismaRead.registrationTicket.groupBy({
        by: ['ticketId'],
        where: { ticket: { eventId, isActive: true }, registration: paidRegistrationWhere },
        _count: { _all: true },
      }),
    ]);

    const soldCountByBatchId = new Map<string, number>();
    for (const row of soldByBatch) {
      if (row.batchId) soldCountByBatchId.set(row.batchId, row._count._all);
    }
    const totalSoldByTicketId = new Map<string, number>();
    for (const row of soldByTicket) {
      totalSoldByTicketId.set(row.ticketId, row._count._all);
    }

    const byTicket = new Map<string, typeof batches>();
    for (const b of batches) {
      const list = byTicket.get(b.ticketId) ?? [];
      list.push(b);
      byTicket.set(b.ticketId, list);
    }

    const effectiveSold = new Map<string, number>();
    for (const b of batches) effectiveSold.set(b.id, soldCountByBatchId.get(b.id) ?? 0);

    // Orphan FIFO: vendas com batchId NULL ficam alocadas no lote ativo do ticket.
    for (const [, ticketBatches] of byTicket) {
      const ticketId = ticketBatches[0].ticketId;
      const total = totalSoldByTicketId.get(ticketId) ?? 0;
      const assigned = ticketBatches.reduce((s, bt) => s + (effectiveSold.get(bt.id) ?? 0), 0);
      let orphan = total - assigned;
      if (orphan <= 0) continue;
      for (const bt of ticketBatches) {
        if (orphan <= 0) break;
        const current = effectiveSold.get(bt.id) ?? 0;
        const room = Math.max(0, bt.quantity - current);
        const add = Math.min(orphan, room);
        effectiveSold.set(bt.id, current + add);
        orphan -= add;
      }
    }

    const tickets = new Map<
      string,
      {
        ticketId: string;
        ticketName: string;
        categoryName: string | null;
        batches: Array<{
          id: string;
          name: string;
          total: number;
          sold: number;
          remaining: number;
          percentageSold: number;
          status: string;
        }>;
      }
    >();

    for (const batch of batches) {
      const soldRaw = effectiveSold.get(batch.id) ?? 0;
      const batchSold = Math.min(soldRaw, batch.quantity);
      const batchRemaining = Math.max(0, batch.quantity - batchSold);
      const batchPct = batch.quantity > 0 ? Math.round((batchSold / batch.quantity) * 10000) / 100 : 0;

      const entry = tickets.get(batch.ticketId) ?? {
        ticketId: batch.ticket.id,
        ticketName: batch.ticket.name,
        categoryName: batch.ticket.category?.name ?? null,
        batches: [],
      };
      entry.batches.push({
        id: batch.id,
        name: `Lote ${(batch.sortOrder ?? entry.batches.length) + 1}`,
        total: batch.quantity,
        sold: batchSold,
        remaining: batchRemaining,
        percentageSold: batchPct,
        status: lotDepletionStatus(batchPct, true),
      });
      tickets.set(batch.ticketId, entry);
    }

    return Array.from(tickets.values())
      .map((t) => {
        // Regra do usuário (09/11): o ingresso é medido pela SOMA de todos os lotes (inclusive os fora
        // da janela de datas), não só pelos lotes vigentes. Crítico só no último lote ("3 de 3").
        const total = (batchesByTicket.get(t.ticketId) ?? []).reduce((s, b) => s + b.quantity, 0);
        const sold = Math.min(totalSoldByTicketId.get(t.ticketId) ?? 0, total);
        const remaining = Math.max(0, total - sold);
        const pct = total > 0 ? Math.round((sold / total) * 10000) / 100 : 0;
        const active = activeBatchByTicket.get(t.ticketId) ?? null;
        return {
          ticketId: t.ticketId,
          ticketName: t.ticketName,
          categoryName: t.categoryName,
          status: lotDepletionStatus(pct, !active || active.number === active.count),
          sold,
          total,
          remaining,
          percentageSold: pct,
          activeBatch: active
            ? { id: active.id, number: active.number, count: active.count, label: `Lote ${active.number}` }
            : null,
          batches: t.batches,
        };
      })
      .sort((a, b) => {
        if (a.remaining !== b.remaining) return a.remaining - b.remaining;
        return b.percentageSold - a.percentageSold;
      });
  }

  // ============================================================
  // Most answered questions — agregação de respostas por questionário.
  // ============================================================

  private async buildMostAnsweredQuestions(eventId: string) {
    const prismaRead = this.prisma.getReadClient();
    const answers = await prismaRead.questionAnswer.findMany({
      where: { registration: { eventId } },
      select: {
        answer: true,
        question: {
          select: { id: true, question: true, order: true, type: true, options: true, isRequired: true },
        },
      },
    });
    if (answers.length === 0) return [];

    const byQuestion = new Map<
      string,
      {
        questionId: string;
        question: string;
        order: number;
        type: string;
        options: unknown;
        isRequired: boolean;
        participantCount: number;
        answersByValue: Map<string, number>;
      }
    >();

    for (const a of answers) {
      const q = a.question;
      if (!q) continue;
      const entry = byQuestion.get(q.id) ?? {
        questionId: q.id,
        question: q.question,
        order: q.order,
        type: q.type ?? 'text',
        options: q.options ?? null,
        isRequired: q.isRequired ?? false,
        participantCount: 0,
        answersByValue: new Map<string, number>(),
      };
      entry.participantCount += 1;
      for (const val of this.normalizeAnswer(a.answer, entry.type)) {
        entry.answersByValue.set(val, (entry.answersByValue.get(val) ?? 0) + 1);
      }
      byQuestion.set(q.id, entry);
    }

    return Array.from(byQuestion.values())
      .map((entry) => {
        const total = entry.participantCount;
        const answersRanking = Array.from(entry.answersByValue.entries())
          .map(([answer, count]) => ({
            answer,
            count,
            percentage: total > 0 ? Math.round((count / total) * 10000) / 100 : 0,
          }))
          .sort((x, y) => y.count - x.count);
        return {
          questionId: entry.questionId,
          question: entry.question,
          order: entry.order,
          type: entry.type,
          options: entry.options,
          isRequired: entry.isRequired,
          participantCount: entry.participantCount,
          answersRanking,
        };
      })
      .sort((a, b) => b.participantCount - a.participantCount);
  }

  private normalizeAnswer(raw: unknown, type: string): string[] {
    const str = (raw ?? '').toString().trim();
    if (str === '') return ['(vazio)'];
    if (str.startsWith('[')) {
      try {
        const parsed = JSON.parse(str);
        if (Array.isArray(parsed)) {
          const items = parsed.map((v: unknown) => String(v).trim()).filter(Boolean);
          return items.length > 0 ? items : ['(vazio)'];
        }
      } catch {
        // not JSON — fallthrough
      }
    }
    if (type === 'true_false') {
      if (str === 'true' || str === '1') return ['Verdadeiro'];
      if (str === 'false' || str === '0') return ['Falso'];
    }
    return [str];
  }

  // ============================================================
  // SQL fragment helpers
  // ============================================================

  /** Filtro de data sobre `<alias>."createdAt"`. Sem filtro quando GERAL. */
  private sqlDateFilter(dateRange: DateRange, alias: 'o'): Prisma.Sql {
    const aliasSql = alias === 'o' ? Prisma.sql`o` : Prisma.sql`r`;
    if (dateRange.start && dateRange.end) {
      return Prisma.sql`AND ${aliasSql}."createdAt" >= ${dateRange.start} AND ${aliasSql}."createdAt" <= ${dateRange.end}`;
    }
    if (dateRange.start) {
      return Prisma.sql`AND ${aliasSql}."createdAt" >= ${dateRange.start}`;
    }
    if (dateRange.end) {
      return Prisma.sql`AND ${aliasSql}."createdAt" <= ${dateRange.end}`;
    }
    return Prisma.empty;
  }

  /** Filtro `EXISTS RegistrationTicket WHERE ticketId IN (...)` sobre `<alias>` (registrations). */
  private sqlTicketIdsFilter(ticketIds: string[] | null, alias: 'r'): Prisma.Sql {
    if (!ticketIds || ticketIds.length === 0) return Prisma.empty;
    const aliasSql = Prisma.sql`r`;
    return Prisma.sql`AND EXISTS (
      SELECT 1 FROM "RegistrationTicket" rt_filter
      WHERE rt_filter."registrationId" = ${aliasSql}.id
        AND rt_filter."ticketId" = ANY(${ticketIds}::uuid[])
    )`;
  }

  /**
   * Filtro de ingressos para queries agregadas por PEDIDO (alias `o`): o pedido
   * conta se TIVER ao menos uma inscrição com um dos ingressos selecionados.
   * EXISTS (em vez de JOIN Registration) preserva o agregado por pedido sem
   * duplicar linhas nem reintroduzir filtro de status de inscrição.
   */
  private sqlTicketIdsExistsFilter(
    ticketIds: string[] | null,
    eventId: string,
  ): Prisma.Sql {
    if (!ticketIds || ticketIds.length === 0) return Prisma.empty;
    return Prisma.sql`AND EXISTS (
      SELECT 1 FROM "Registration" r_tk
      INNER JOIN "RegistrationTicket" rt_filter ON rt_filter."registrationId" = r_tk.id
      WHERE r_tk."orderId" = o.id
        AND r_tk."eventId" = ${eventId}::uuid
        AND rt_filter."ticketId" = ANY(${ticketIds}::uuid[])
    )`;
  }

  // ============================================================
  // Misc
  // ============================================================

  private async assertAccess(userId: string, eventId: string) {
    await this.organizerMemberAccess.assertCanAccessEvent(userId, eventId, 'dashboard');
  }

  private statusFromRate(
    rate: number,
    thresholds: { warn: number; critical: number },
  ): 'Normal' | 'Atenção' | 'Crítico' {
    if (rate > thresholds.critical) return 'Crítico';
    if (rate > thresholds.warn) return 'Atenção';
    return 'Normal';
  }

  /**
   * Chave de cache estável: hash sha1 dos params (curto, determinístico).
   * Permission check ocorre ANTES de qualquer hit no cache — o cache só
   * serializa o payload, nunca pula auth.
   */
  private buildCacheKey(slot: string, eventId: string, params: Record<string, unknown>): string {
    const sorted = JSON.stringify(params, Object.keys(params).sort());
    const hash = crypto.createHash('sha1').update(sorted).digest('hex').slice(0, 12);
    return `dash:${slot}:${eventId}:${hash}`;
  }
}
