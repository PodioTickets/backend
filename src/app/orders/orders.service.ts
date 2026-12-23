/* eslint-disable @typescript-eslint/no-explicit-any */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  DocumentType,
  PaymentMethod,
  PaymentStatus,
  RegistrationStatus,
  UserActivityCategory,
  UserActivitySource,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CieloService } from '../payments/cielo.service';
import { OrderFinalizationService, OrderFinalizationAbortError } from '../payments/order-finalization.service';
import { OrdersRedisService } from './orders-redis.service';
import { ReserveOrderDto } from './dto/reserve-order.dto';
import { PatchParticipantsDto } from './dto/patch-participants.dto';
import { PatchProductsDto } from './dto/patch-products.dto';
import { PatchBillingAddressDto } from './dto/patch-billing-address.dto';
import { PayOrderDto } from './dto/pay-order.dto';
import { PatchCouponDto } from './dto/patch-coupon.dto';
import { CreateCourtesyOrderDto } from './dto/create-courtesy-order.dto';
import { effectivePermissionsForMember } from '../organizations/constants/organizer-permissions';
import { EmailService } from '../../common/services/email.service';
import { TicketPdfService } from '../../common/services/ticket-pdf.service';
import { ReceiptPdfService } from '../../common/services/receipt-pdf.service';
import { buildReceiptPdfData } from '../../common/services/receipt-pdf.builder';
import { UserActivityService } from '../../common/services/user-activity.service';
import { parseAppliesToArray } from '../../helpers/AppliesToHelper';
import {
  cleanDocumentNumber,
  resolveDocument,
} from '../../common/utils/document.util';
import { resolveProductUnitPrice } from '../../common/utils/product-price.util';
import {
  buildVariationChoices,
  buildVariationLabel,
  describeRegistrationProductVariations,
  heldVariationIdsOf,
  normalizeVariationIds,
  pickPricingVariation,
  resolveVariationSelection,
} from '../../common/utils/product-variation.util';
import { PRODUCT_VARIATIONS_INCLUDE, PRODUCT_VARIATION_LABEL_SELECT } from '../products/product.constants';
import { eventWindowInstant } from '../../common/utils/brt-date.util';
import { resolveActiveBatch } from '../tickets/batch-active.util';
import {
  ONE_TICKET_PER_DOCUMENT_ERROR,
  alreadyRegisteredMessage,
  collectParticipantDocuments,
  distinctDocuments,
  findAlreadyRegisteredSlots,
  findRepeatedDocumentSlots,
  repeatedInOrderMessage,
} from '../../common/utils/participant-document-uniqueness.util';
import { formatEventHappensDate, formatEventCardAddress } from '../../common/utils/event-email-format.util';
import {
  holdsStock,
  acquireVariationHold,
  releaseVariationHold,
} from '../../common/utils/product-stock.util';
import {
  computeDocEligibleSlots,
  computeVoucherEligibleSlots,
  computeAgeEligibleSlots,
  computeAgeCouponEligibleSlots,
  computeCouponCoveredUnits,
  restrictSlotsToAppliesTo,
  computeSlotsCouponDiscount,
} from '../../common/utils/coupon-eligibility.util';
import { claimVoucher, releaseVoucherByOrder } from '../../common/utils/voucher-reservation.util';
import { claimCouponUnits, claimExtraAutoCouponUnits, releaseCouponByOrder } from '../../common/utils/coupon-reservation.util';
import { stripOrganizationContact } from '../../common/utils/organization-sanitizer.util';
import { formatPdfAnswer } from '../../common/utils/pdf-answer.util';

// Fallback de expiração da reserva de voucher quando o pedido (excepcionalmente) não tem
// `expiresAt` — mantém a rede de segurança da reserva sem prendê-la para sempre.
const VOUCHER_RESERVATION_FALLBACK_MS = 30 * 60 * 1000; // 30 min

// Re-export dos helpers de elegibilidade (movidos p/ util neutro reusado pelo finalize sem
// criar ciclo de módulo) — mantém os imports/specs que os consomem a partir deste arquivo.
export {
  computeDocEligibleSlots,
  computeVoucherEligibleSlots,
  computeAgeEligibleSlots,
  computeAgeCouponEligibleSlots,
  computeCouponCoveredUnits,
};

/** JSON com chaves ordenadas: compara conteúdo gravado vs. recalculado sem depender da ordem das chaves. */
function canonicalJson(value: any): string {
  const sort = (v: any): any =>
    Array.isArray(v)
      ? v.map(sort)
      : v && typeof v === 'object' && !(v instanceof Date)
        ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])]))
        : v;
  return JSON.stringify(sort(value ?? null));
}

/** O que define o produto escolhido (e o preço) — sem os campos de controle de estoque. */
function productSelectionKey(items: any[] | null | undefined): string {
  return canonicalJson(
    (items ?? []).map((it: any) => ({
      productId: it.productId,
      variationIds: it.variationIds ?? (it.variationId ? [it.variationId] : []),
      quantity: it.quantity ?? 1,
      participantEmail: (it.participantEmail ?? '').toLowerCase(),
      participantIndex: typeof it.participantIndex === 'number' ? it.participantIndex : null,
      unitPrice: it.unitPrice ?? 0,
    })),
  );
}

// ─── typed error helpers ─────────────────────────────────────────────────────

class AppConflictException extends ConflictException {
  constructor(code: string, message: string) {
    super({ code, message });
  }
}

class AppUnprocessableException extends UnprocessableEntityException {
  /**
   * `extra` entra no corpo do erro ao lado de `code`/`message`. Usado pela regra
   * de 1 ingresso por CPF para dizer QUAIS slots violaram — sem isso o checkout
   * só conseguiria mostrar um toast genérico em vez de marcar o card errado.
   */
  constructor(code: string, message: string, extra?: Record<string, unknown>) {
    super({ code, message, ...(extra ?? {}) });
  }
}

// ─── constants ───────────────────────────────────────────────────────────────

const RESERVATION_TTL_MINUTES = Number(process.env.RESERVATION_TTL_MINUTES ?? 30);
const MAX_TICKETS_PER_ORDER = 20;

// Cupom automático avaliado (sem reserva de uso) — ver `evaluateAutoCouponCandidate`.
// `coveredTicketIds` = ingressos em que ele desconta: só compete com quem cobre um deles.
type AutoCouponCandidate = { coupon: any; discount: number; units: number; applicableTickets: any[]; coveredTicketIds: string[]; ageSlots?: number[] };

// ─── shared include ──────────────────────────────────────────────────────────

const ORDER_INCLUDE = {
  reservedTickets: true,
  coupon: { select: { id: true, code: true, couponType: true, type: true, value: true, appliesTo: true, minAge: true, maxAge: true, applyToProducts: true, cpfListStatus: true, documentList: true, cpfList: true, maxUsage: true, usageCount: true } },
  // Cupom automático ACUMULADO com o manual (ver `orderShape`).
  autoCoupon: { select: { id: true, code: true, couponType: true, type: true, value: true, appliesTo: true, allowStacking: true, minAge: true, maxAge: true, applyToProducts: true, cpfListStatus: true, documentList: true, cpfList: true, maxUsage: true, usageCount: true } },
  // Cupons automáticos além do principal (ver `OrderExtraAutoCoupon`).
  extraAutoCoupons: { include: { coupon: { select: { id: true, code: true, couponType: true, type: true, value: true, appliesTo: true, allowStacking: true, minAge: true, maxAge: true, applyToProducts: true, cpfListStatus: true, documentList: true, cpfList: true, maxUsage: true, usageCount: true } } } },
  voucher: { select: { id: true, code: true, name: true, status: true, appliesTo: true, applyToProducts: true, cpfListStatus: true, documentList: true, cpfList: true } },
  payment: { select: { id: true, method: true, status: true, amount: true, transactionId: true, paymentDate: true, createdAt: true, metadata: true } },
  // participantFeePercent é necessário para calcular serviceFee em pedidos PENDING
  // (em que order.serviceFee ainda é 0). organizerFeePercent é congelado como snapshot no
  // pagamento (Order.organizerFeePercent). eventDate é usado como referência para validar
  // cupons AGE — a idade do participante é calculada na data do evento, não na atual.
  // Nada disso é exposto no payload — orderShape retorna apenas eventId.
  // acceptedPaymentMethods é a whitelist configurada na tela financeira do evento,
  // validada no pay() antes de chamar o gateway.
  // allowMultipleTicketsPerCpf governa a regra de 1 ingresso por documento —
  // lida no patchParticipants, junto do pedido, para não custar uma query extra.
  // tickets (id + categoria): o cupom manual tira o automático da categoria inteira (`autoCouponScopeWithManual`).
  event: { select: { name: true, participantFeePercent: true, organizerFeePercent: true, eventDate: true, acceptedPaymentMethods: true, allowMultipleTicketsPerCpf: true, tickets: { select: { id: true, categoryId: true } } } },
} as const;

/**
 * Resolve a data de referência para validação de cupons AGE.
 * Usa eventDate quando disponível (fonte da verdade); fallback para "agora"
 * preserva comportamento em pedidos cujo include não trouxe o evento.
 */
function resolveAgeReferenceDate(order: any): Date {
  const ed = order?.event?.eventDate;
  return ed ? new Date(ed) : new Date();
}

/**
 * Slots elegíveis ao AGE em PENDING: só participante JÁ com data de nascimento conta (regra
 * do usuário de 2026-10-14 — antes o slot vazio contava como elegível e o desconto aparecia
 * em Informações para quem não estava na faixa). A lista de documento segue lenient.
 */
function filledAgeCouponSlots(
  participants: any[],
  coupon: Parameters<typeof computeAgeCouponEligibleSlots>[1],
  refDate: Date,
  totalUnits: number,
): number[] {
  return computeAgeCouponEligibleSlots(participants, coupon, refDate, totalUnits, true)
    .filter((i) => !!participants[i]?.birthDate);
}

/**
 * Taxa de serviço cobrada do participante.
 *
 * Fórmula aplicada: taxa incide sobre `(totalAmount - discount)`, em linha com
 *   ((ingresso - cupom/voucher) + produto adicional) + % taxa de serviço.
 * Como o desconto é construído para abater apenas o ingresso (clampado em
 * `ticketsSubtotal` no checkout), `total - discount` equivale a
 * `(ingresso_pós_desconto + produto)` sem precisar separar os subtotais aqui.
 *
 * - Pós-pagamento: usa o valor congelado em `order.serviceFee` (representa o que foi
 *   efetivamente cobrado, mesmo que a config do evento mude depois).
 * - PENDING (serviceFee = 0): calcula on-the-fly a partir de `event.participantFeePercent`.
 *   Requer que o caller tenha incluído `event` no select.
 */
function computeServiceFee(order: any): number {
  // Pós-pagamento (PAID): confia no snapshot congelado, MESMO quando 0 (pedido grátis /
  // evento sem taxa). O proxy antigo `serviceFee > 0` recomputava em pedido grátis pago.
  if (order?.status === 'PAID' || (order?.serviceFee && order.serviceFee > 0)) {
    return order?.serviceFee ?? 0;
  }
  const percent = order?.event?.participantFeePercent ?? 0;
  const total = order?.totalAmount ?? 0;
  const discount = order?.discount ?? 0;
  if (!total || !percent) return 0;
  const base = Math.max(0, total - discount);
  return Math.round(base * (percent / 100));
}

/**
 * Valor final exibido ao usuário: `(totalAmount - discount) + serviceFee`.
 * - Pós-pagamento (PAID): confia em `order.finalAmount` da DB (valor CONGELADO/cobrado
 *   no pagamento), inclusive 0 em pedido grátis. O proxy antigo `serviceFee > 0` caía no
 *   recálculo em pedido grátis pago (serviceFee=0) e, se o `discount` não cobrisse todo o
 *   `totalAmount`, exibia o total CHEIO num pedido que foi cobrado R$0.
 * - PENDING: recompõe a partir do serviceFee calculado.
 */
function computeFinalAmount(order: any, serviceFee: number): number {
  if (order?.status === 'PAID' || (order?.serviceFee && order.serviceFee > 0)) {
    return order?.finalAmount ?? 0;
  }
  const total = order?.totalAmount ?? 0;
  const discount = order?.discount ?? 0;
  return Math.max(0, total - discount) + serviceFee;
}

// ─── shape helpers ───────────────────────────────────────────────────────────

// `distributeDiscount` / `inferEffectiveUsage` foram extraídos para
// `./order-discount.util` (funções puras reusadas pelo export de inscrições sem
// puxar este módulo inteiro). Importados p/ uso interno (orderShape) e re-exportados
// p/ manter os imports/tests que os pegavam daqui.
import { purchaseQuantityError } from '../tickets/purchase-quantity.util';
import { distributeDiscount, inferEffectiveUsage, computeQuantityCouponDiscount, isQuantityInCouponRange, rankAutoCouponCandidates, selectAutoCoupons, autoCouponScopeWithManual, ticketIdsOfSlots, sumUnitDiscounts, mergeStackedUnits } from './order-discount.util';
export { distributeDiscount, inferEffectiveUsage, computeQuantityCouponDiscount, mergeStackedUnits };

/**
 * Desconto total do cupom (em centavos), considerando os N melhores slots de ingresso
 * cobertos (`effectiveUsage`).
 *
 * `productsBaseExtra` — valor extra que entra na base de cálculo quando o cupom tem
 * `applyToProducts=true`. Deve ser passado pelos callers como o subtotal dos produtos
 * adicionais aplicáveis (ou 0 quando o flag está desligado). Para PERCENTAGE, soma à
 * base do cálculo; para FIXED, amplia o cap do desconto.
 */
export function computePartialCouponDiscount(
  reservedTickets: any[],
  couponValueType: string,
  couponValue: number,
  effectiveUsage: number,
  productsBaseExtra: number = 0,
): number {
  if (effectiveUsage <= 0) return 0;
  const units = reservedTickets
    .flatMap((rt: any) => Array(rt.quantity).fill(rt.unitPrice))
    .sort((a: number, b: number) => b - a)
    .slice(0, effectiveUsage);
  const ticketsBase = units.reduce((s: number, p: number) => s + p, 0);
  const combinedBase = ticketsBase + Math.max(0, productsBaseExtra);
  if (couponValueType === 'PERCENTAGE') {
    return Math.floor(combinedBase * (couponValue / 100));
  }
  // FIXED: valor por uso, com cap no subtotal combinado (ingressos cobertos + produtos
  // aplicáveis quando applyToProducts=true). Sem o flag, productsBaseExtra=0 e o cap
  // reduz para ticketsBase — preserva clamp implícito de antes.
  return Math.min(effectiveUsage * couponValue, combinedBase);
}

/**
 * Subtotal (centavos) dos produtos adicionais no carrinho do pedido (PENDING).
 * Lê `order.pendingProducts` (Json) — formato `{ productId, variationIds?, variationId?, heldVariationIds?, quantity, unitPrice, participantEmail }`.
 */
function computePendingProductsSubtotal(order: any): number {
  return ((order?.pendingProducts as any[] | null) ?? []).reduce(
    (s: number, p: any) => s + (p?.unitPrice ?? 0) * (p?.quantity ?? 1),
    0,
  );
}

/**
 * Mapa `email(lowercase) → ticketId` do participante, pela convenção POSICIONAL de slots:
 * expande `reservedTickets` por `quantity` e o participante do slot `i` recebe aquele `ticketId`.
 * É EXATAMENTE a regra usada no finalize (`OrderFinalizationService`) para materializar qual
 * ingresso cada participante levou — então o escopo de desconto aqui nunca diverge da venda.
 * Slots vazios (participante sem email) são ignorados.
 */
export function buildParticipantTicketMap(reservedTickets: any[], participants: any[]): Map<string, string> {
  const map = new Map<string, string>();
  let slot = 0;
  for (const rt of reservedTickets ?? []) {
    const qty = rt?.quantity ?? 0;
    for (let i = 0; i < qty; i++) {
      const email = (participants?.[slot]?.email ?? '').toString().trim().toLowerCase();
      // FIRST-WINS para e-mail duplicado em 2+ slots (comprador com 2 ingressos pra si):
      // sobrescrever fazia o ÚLTIMO slot vencer e o escopo de applyToProducts ser avaliado
      // contra o ingresso errado. Primeira ocorrência alinha com o consumo first-wins de
      // produtos no finalize (consumedProductIdx) — escopo e entrega nunca divergem.
      if (email && !map.has(email)) map.set(email, rt.ticketId);
      slot++;
    }
  }
  return map;
}

/**
 * Subtotal (centavos) dos produtos cujo PARTICIPANTE escolheu um ingresso APLICÁVEL ao
 * cupom/voucher (definido por `appliesTo`). Cada item de `pendingProducts` traz
 * `participantEmail`; o ingresso vem do mapa posicional. Produto de participante em ingresso
 * NÃO-aplicável (ex.: o ingresso do amigo) fica de fora — é o cerne do escopo por ingresso.
 * Produto sem participante mapeável também não entra.
 */
export function computeApplicableProductsSubtotal(
  pendingProducts: any[],
  participantTicketMap: Map<string, string>,
  applicableTicketIds: Set<string>,
): number {
  return (pendingProducts ?? []).reduce((s: number, pp: any) => {
    const email = (pp?.participantEmail ?? '').toString().trim().toLowerCase();
    const ticketId = email ? participantTicketMap.get(email) : undefined;
    return ticketId && applicableTicketIds.has(ticketId)
      ? s + (pp?.unitPrice ?? 0) * (pp?.quantity ?? 1)
      : s;
  }, 0);
}

/**
 * Conjunto de ticketIds do pedido que o `appliesTo` cobre. `'all'`/null → todos os ingressos
 * reservados; lista → interseção com os reservados. Base para escopar produtos por ingresso.
 */
export function resolveApplicableTicketIds(
  appliesTo: string | null | undefined,
  reservedTickets: any[],
): Set<string> {
  const all = new Set<string>((reservedTickets ?? []).map((rt: any) => rt.ticketId));
  if (!appliesTo || appliesTo === 'all') return all;
  const allowed = new Set(parseAppliesToArray(appliesTo));
  return new Set([...all].filter((id) => allowed.has(id)));
}

/**
 * Subtotal (centavos) dos produtos do PARTICIPANTE de um slot específico — usado pelo VOUCHER,
 * que cobre UM ingresso (a unidade `qualifyingSlot`). O desconto de produto do voucher incide
 * só nos produtos daquele participante (o "ingresso coberto"), nunca nos dos outros.
 * `slot < 0` (nenhuma unidade aplicável) ou participante sem email → 0.
 */
export function computeSlotParticipantProductsSubtotal(
  pendingProducts: any[],
  participants: any[],
  slot: number,
): number {
  if (slot == null || slot < 0) return 0;
  const email = (participants?.[slot]?.email ?? '').toString().trim().toLowerCase();
  if (!email) return 0;
  return (pendingProducts ?? []).reduce(
    (s: number, pp: any) =>
      (pp?.participantEmail ?? '').toString().trim().toLowerCase() === email
        ? s + (pp?.unitPrice ?? 0) * (pp?.quantity ?? 1)
        : s,
    0,
  );
}

/**
 * Resolve o preço unitário de um produto considerando a variação selecionada.
 *
 * Regra:
 * - Sem variação → basePrice.
 * - Variação "Sem interesse" → 0 (opt-out de produto opcional; convenção do projeto).
 * - Variação com `price > 0` → usa o price da variação (sobrescreve basePrice).
 * - Variação com `price === 0` (e nome ≠ "Sem interesse") → fallback para basePrice.
 *   Cobre o caso de organizer cadastrar variações P/M/G sem preencher price,
 *   esperando que o basePrice prevaleça.
 * (Implementação movida para `common/utils/product-price.util.ts` — fonte única
 *  compartilhada com o finalize do PIX/3DS via OrderFinalizationService.)
 */

/**
 * Cobertura de um voucher sobre os ingressos do pedido.
 *
 * Regra do produto: **voucher = UM ingresso grátis**. Cobre exatamente uma
 * unidade — a APLICÁVEL mais cara (respeita `voucher.appliesTo`) — nunca todos
 * os ingressos. Com 3 ingressos iguais, zera só um.
 *
 * @param reservedTickets ingressos reservados (`{ ticketId, unitPrice, quantity }`).
 * @param appliesTo `voucher.appliesTo`: `'all'`/`null` (qualquer ingresso) ou ticketIds.
 * @param excludeTicketIds ticketIds já cobertos por um cupom (desconto combinado);
 *   o voucher só cobre ingressos fora desse conjunto.
 * @returns `discount` em centavos da unidade coberta (0 se nenhuma aplicável);
 *   `qualifyingSlot` = índice da unidade coberta na expansão de `distributeDiscount`
 *   (mesma ordem: itera reservedTickets, `quantity` unidades cada) ou -1;
 *   `hasApplicable` = existe ≥1 ingresso elegível.
 */
export function resolveVoucherCoverage(
  reservedTickets: any[],
  appliesTo: string | null | undefined,
  excludeTicketIds?: Set<string>,
  eligibleSlots?: Set<number>,
): { discount: number; qualifyingSlot: number; hasApplicable: boolean } {
  const restricted = !!appliesTo && appliesTo !== 'all';
  const allowed = restricted ? new Set(parseAppliesToArray(appliesTo)) : null;

  let bestPrice = -1;
  let qualifyingSlot = -1;
  let hasApplicable = false;
  let slot = 0; // índice da próxima unidade na expansão por-unidade

  for (const rt of reservedTickets) {
    const qty = rt.quantity ?? 0;
    const ticketAllowed =
      (!allowed || allowed.has(rt.ticketId)) &&
      (!excludeTicketIds || !excludeTicketIds.has(rt.ticketId));
    if (ticketAllowed && qty > 0) {
      // Quando `eligibleSlots` é informado (voucher com lista de documento), só as
      // unidades de participantes elegíveis contam — itera por-unidade pra checar o
      // slot global. Sem o filtro, mantém o comportamento por-ticket original.
      for (let u = 0; u < qty; u++) {
        const unitSlot = slot + u;
        if (eligibleSlots && !eligibleSlots.has(unitSlot)) continue;
        hasApplicable = true;
        if ((rt.unitPrice ?? 0) > bestPrice) {
          bestPrice = rt.unitPrice ?? 0;
          qualifyingSlot = unitSlot;
        }
      }
    }
    slot += qty;
  }

  return {
    discount: hasApplicable ? Math.max(0, bestPrice) : 0,
    qualifyingSlot,
    hasApplicable,
  };
}

// computeDocEligibleSlots / computeVoucherEligibleSlots / computeAgeEligibleSlots /
// computeCouponCoveredUnits foram movidos para `common/utils/coupon-eligibility.util.ts`
// (util neutro reusado pelo OrderFinalizationService sem criar ciclo de módulo). Re-exportados
// no topo deste arquivo para manter os imports/specs existentes.

/**
 * Capa o nº de unidades cobertas por um cupom auto-aplicado (AGE / lista de documento) pelo
 * uso RESTANTE (`maxUsage − usageCount`). Em PENDING o `usageCount` ainda não conta o pedido
 * atual (só incrementa no finalize), logo é o remaining correto. Sem `maxUsage` → sem cap.
 */
export function capUsageByMax(
  count: number,
  coupon: { maxUsage?: number | null; usageCount?: number | null } | null | undefined,
): number {
  if (coupon?.maxUsage == null) return count;
  const remaining = Math.max(0, coupon.maxUsage - (coupon.usageCount ?? 0));
  return Math.min(count, remaining);
}

/**
 * Campos da posição acumulada (autoCouponId) a gravar no pedido a partir do
 * `evaluateAutoCoupons`: undefined = não mexe; null = remove; id = grava (reserva só no pay).
 */
function stackedAutoData(stackedAutoCouponId: string | null | undefined, stackedAutoDiscount = 0): Record<string, unknown> {
  if (stackedAutoCouponId === undefined) return {};
  return stackedAutoCouponId
    ? { autoCouponId: stackedAutoCouponId, autoDiscount: stackedAutoDiscount, autoCouponReservedUnits: 0 }
    : { autoCouponId: null, autoDiscount: null, autoCouponReservedUnits: 0 };
}

/** Substitui os cupons extras do pedido (reserva zerada: o claim é no pay, como no `stackedAutoData`). */
function extraAutoData(extras: Array<{ couponId: string; discount: number }>): Record<string, unknown> {
  return { extraAutoCoupons: { deleteMany: {}, ...(extras.length > 0 && { create: extras }) } };
}

const sumDiscounts = (items: Array<{ discount: number }> | null | undefined): number =>
  (items ?? []).reduce((s, i) => s + i.discount, 0);

/**
 * Pedido com mais de um cupom: automático acumulado (autoCouponId) sobre o manual (couponId)
 * e/ou automáticos extras (`extraAutoCoupons`) sobre o principal. Monta cada cupom com o
 * `orderShapeSingle` (cada um sobre o preço CHEIO, com as próprias re-derivações de slots),
 * soma por unidade capando no preço (`mergeStackedUnits`) e recompõe taxa/total com o
 * desconto somado. Os args posicionais (effectiveUsage/slots) são ignorados aqui —
 * seriam ambíguos entre os cupons; tudo sai dos valores persistidos.
 * Pedido de cupom único → `orderShapeSingle` intacto.
 */
export function orderShape(order: any, discountOverride?: number, extra?: Record<string, unknown>, effectiveUsage?: number, fixedPerUnit?: number, qualifyingSlots?: number[]): Record<string, any> {
  // Pedido em aberto com manual: o automático é rateado só nos ingressos em que vale (mesmo escopo do
  // cálculo, `autoCouponScopeWithManual`). Pago fica como está: pedido antigo foi gravado com a regra antiga.
  const manualScope = order?.status === 'PENDING' && order?.coupon?.couponType === 'DISCOUNT' ? order.coupon.appliesTo : undefined;
  const orderTicketIds = ((order?.reservedTickets ?? []) as any[]).map((rt) => rt.ticketId);
  const scoped = (coupon: any) =>
    manualScope === undefined ? coupon : autoCouponScopeWithManual(coupon, manualScope, orderTicketIds, order?.event?.tickets) ?? coupon;
  const stackedAutos: Array<{ coupon: any; discount: number }> = order?.voucherId ? [] : [
    ...(order?.autoCouponId && order?.autoCoupon ? [{ coupon: scoped(order.autoCoupon), discount: order.autoDiscount ?? 0 }] : []),
    ...((order?.extraAutoCoupons ?? []) as any[]).map((e) => ({ ...e, coupon: scoped(e.coupon) })),
  ];
  if (stackedAutos.length === 0) {
    return orderShapeSingle(order, discountOverride, extra, effectiveUsage, fixedPerUnit, qualifyingSlots);
  }
  const autoPersisted = sumDiscounts(stackedAutos);
  const totalPersisted = discountOverride ?? order.discount ?? 0;
  const autoShapes = stackedAutos.map((a) => orderShapeSingle({
    ...order, coupon: a.coupon, couponId: a.coupon.id, voucher: null, voucherId: null, discount: a.discount,
  }));
  const manualShape = orderShapeSingle({ ...order, discount: Math.max(0, totalPersisted - autoPersisted) }, undefined, extra);
  // Pendente: o manual persistido é sobre o preço cheio → rebaseia (percentual) sobre o valor
  // já descontado pelo automático. Pago: o pay já gravou o manual rebaseado → só o teto.
  // Sem autoCouponId o `coupon` é o automático principal: não há manual a rebasear.
  const manualPercent = order.autoCouponId && order.status === 'PENDING' && order.coupon?.type === 'PERCENTAGE' ? order.coupon.value : undefined;
  const { units, overflow } = mergeStackedUnits(sumUnitDiscounts(autoShapes.map((a) => a.reservedTickets)), manualShape.reservedTickets, manualPercent);
  const autoDiscount = sumDiscounts(autoShapes as Array<{ discount: number }>);
  const subtotal = order.totalAmount ?? 0;
  const discount = Math.min(subtotal, autoDiscount + Math.max(0, manualShape.discount - overflow));
  const manualDiscount = discount - autoDiscount;
  const shaped = { ...order, discount };
  const serviceFee = computeServiceFee(shaped);
  const finalAmount = (order?.status === 'PAID' || (order.serviceFee && order.serviceFee > 0))
    ? (order.finalAmount ?? 0)
    : Math.max(0, subtotal + serviceFee - discount);
  return {
    ...manualShape,
    discount,
    serviceFee,
    finalAmount,
    // Automático de cada unidade (no máximo 1: só competem os que cobrem o mesmo ingresso) para o
    // resumo mostrar o cupom certo em cada participante. O que sobrar da unidade é do `coupon`.
    reservedTickets: units.map((unit, i) => {
      const k = autoShapes.findIndex((a) => {
        const u = a.reservedTickets[i];
        return (u?.unitDiscount ?? 0) + (u?.productsDiscount ?? 0) > 0;
      });
      if (k < 0) return unit;
      const u = autoShapes[k].reservedTickets[i];
      return {
        ...unit,
        autoCouponId: stackedAutos[k].coupon.id,
        autoCouponDiscount: Math.min(unit.unitPrice, u.unitDiscount ?? 0) + (u.productsDiscount ?? 0),
      };
    }),
    autoCoupon: stackedAutos[0].coupon,
    // Uma linha por cupom no resumo (sem documentList/cpfList do cupom).
    autoCoupons: stackedAutos.map(({ coupon }, i) => ({
      id: coupon.id, code: coupon.code, couponType: coupon.couponType, type: coupon.type, value: coupon.value,
      discount: autoShapes[i].discount,
    })),
    pricing: {
      ...manualShape.pricing,
      couponDiscount: manualDiscount,
      autoCouponDiscount: autoDiscount,
      serviceFee,
      total: finalAmount,
    },
  };
}

function orderShapeSingle(order: any, discountOverride?: number, extra?: Record<string, unknown>, effectiveUsage?: number, fixedPerUnit?: number, qualifyingSlots?: number[]): Record<string, any> {
  const coupon = order.coupon ?? null;
  const resolvedFixedPerUnit = fixedPerUnit ?? (coupon?.type === 'FIXED' ? coupon.value : undefined);

  // For AGE coupons without explicit effectiveUsage: re-derive from pendingParticipants.
  // This guarantees correct display regardless of stale order.discount in the DB.
  let resolvedEffectiveUsage = effectiveUsage;
  let resolvedQualifyingSlots = qualifyingSlots;
  // Só PENDING: pedidos pagos mantêm discount/effectiveUsage congelados (recomputar com
  // `maxUsage - usageCount` subtrairia o PRÓPRIO uso já contabilizado no finalize → erraria).
  if (resolvedEffectiveUsage === undefined && coupon?.couponType === 'AGE' && order.status === 'PENDING' && Array.isArray(order.pendingParticipants) && order.pendingParticipants.length > 0) {
    const participants = order.pendingParticipants as any[];
    const refDate = resolveAgeReferenceDate(order);
    const totalUnits = (order.reservedTickets ?? []).reduce((s: number, rt: any) => s + (rt.quantity ?? 1), 0);
    // PENDING: só participante já com data de nascimento conta (`filledAgeCouponSlots`).
    // AGE respeita a lista exclusiva de documento quando ENABLED (idade E lista).
    // Elegíveis = idade ∩ ingresso no appliesTo (mesma regra do evaluateAutoCouponCandidate).
    const derived = restrictSlotsToAppliesTo(
      filledAgeCouponSlots(participants, coupon, refDate, totalUnits),
      order.reservedTickets ?? [],
      coupon.appliesTo,
    );
    if (derived.length > 0) {
      // Capa pelo uso RESTANTE do cupom (maxUsage − usageCount). Em PENDING o usageCount
      // ainda não conta este pedido (só incrementa no finalize), então é o remaining correto.
      resolvedEffectiveUsage = capUsageByMax(derived.length, coupon);
      resolvedQualifyingSlots = resolvedQualifyingSlots ?? derived.slice(0, resolvedEffectiveUsage);
    }
  }

  // Cupom DISCOUNT com lista de documento: re-deriva os participantes ELEGÍVEIS (doc na
  // lista) p/ exibir o desconto nos slots certos e recomputar o total — mesma garantia do
  // AGE contra order.discount defasado em PENDING. Requer documentList/cpfList no include.
  // Restrição de documento por-participante vale APENAS para cupom DISCOUNT (manual). QUANTITY
  // é all-or-nothing por quantidade de carrinho e AGE tem seu próprio bloco (por idade) — nenhum
  // dos dois é gateado por CPF, então a checagem só roda quando couponType === 'DISCOUNT'.
  if (
    resolvedEffectiveUsage === undefined &&
    coupon?.couponType === 'DISCOUNT' &&
    coupon?.cpfListStatus === 'ENABLED' &&
    order.status === 'PENDING' &&
    Array.isArray(order.pendingParticipants) &&
    order.pendingParticipants.length > 0
  ) {
    const totalUnits = (order.reservedTickets ?? []).reduce((s: number, rt: any) => s + (rt.quantity ?? 1), 0);
    const derived = computeDocEligibleSlots(order.pendingParticipants as any[], coupon.documentList, coupon.cpfList, totalUnits, true);
    // Com participantes presentes, o cupom cpf é SEMPRE por-participante: effectiveUsage =
    // nº de elegíveis (0 quando NINGUÉM elegível → desconto 0). Não cai no inferEffectiveUsage
    // do order.discount provisório (que poderia mostrar o desconto cheio aplicado sem participantes).
    resolvedEffectiveUsage = capUsageByMax(derived.length, coupon);
    resolvedQualifyingSlots = resolvedQualifyingSlots ?? derived;
  }

  // Voucher = um ingresso grátis (a unidade aplicável mais cara). Sem cupom no
  // pedido, derivamos effectiveUsage=1 e o slot coberto a partir de
  // `voucher.appliesTo` — garante exibição por-ingresso correta em QUALQUER
  // leitura (GET details, patchProducts, etc.), não só na aplicação.
  // No caso combinado (cupom + voucher) o total já está correto em order.discount;
  // a distribuição por-unidade segue a lógica do cupom (aproximada para o voucher).
  // Só PENDING: pedidos pagos mantêm o desconto/finalAmount congelados no pay
  // (recomputar criaria divergência com o valor efetivamente cobrado).
  const voucher = order.voucher ?? null;
  let voucherDerivedDiscount: number | undefined;
  if (resolvedEffectiveUsage === undefined && !coupon && voucher && order.voucherId && order.status === 'PENDING') {
    // Voucher com lista de documento: restringe a cobertura aos slots dos participantes
    // elegíveis (senão recomputaria o total no ingresso mais caro, ignorando a lista).
    let voucherEligibleSlots: Set<number> | undefined;
    if (voucher.cpfListStatus === 'ENABLED') {
      const totalUnits = (order.reservedTickets ?? []).reduce((s: number, rt: any) => s + (rt.quantity ?? 1), 0);
      // Voucher = 1 ingresso: preenchido-elegível tem prioridade; vazio é só fallback
      // provisório (nunca concorre com um participante já validado). Ver computeVoucherEligibleSlots.
      voucherEligibleSlots = new Set(
        computeVoucherEligibleSlots(order.pendingParticipants ?? [], voucher.documentList, voucher.cpfList, totalUnits),
      );
    }
    const cov = resolveVoucherCoverage(order.reservedTickets ?? [], voucher.appliesTo, undefined, voucherEligibleSlots);
    if (cov.hasApplicable && cov.qualifyingSlot >= 0) {
      resolvedEffectiveUsage = 1;
      resolvedQualifyingSlots = resolvedQualifyingSlots ?? [cov.qualifyingSlot];
      // applyToProducts: o ingresso grátis cobre os produtos SÓ do participante do ingresso
      // coberto (slot `qualifyingSlot`), não os de todos — espelha o pay/patchCoupon.
      voucherDerivedDiscount =
        cov.discount +
        (voucher.applyToProducts
          ? computeSlotParticipantProductsSubtotal(
              (order.pendingProducts as any[]) ?? [],
              order.pendingParticipants ?? [],
              cov.qualifyingSlot,
            )
          : 0);
    } else {
      // NENHUMA unidade coberta (lista de documento sem participante elegível, ou
      // appliesTo sem ingresso correspondente no pedido): o voucher NÃO cobre nada —
      // espelha o pay (cpfBlocked → desconto 0). Sem este else, o order.discount
      // defasado caía no fallback do inferEffectiveUsage (undefined → cobre TODAS as
      // unidades) e o front exibia o desconto RATEADO entre todos os ingressos.
      resolvedEffectiveUsage = 0;
      voucherDerivedDiscount = 0;
    }
  }

  // When effectiveUsage was re-derived for an AGE coupon, also recompute the discount
  // to avoid showing a stale DB value (e.g. 4470 when only 1 participant now qualifies).
  let discount: number;
  if (discountOverride !== undefined) {
    discount = discountOverride;
  } else if (resolvedEffectiveUsage !== undefined && effectiveUsage === undefined && (coupon?.couponType === 'AGE' || (coupon?.couponType === 'DISCOUNT' && coupon?.cpfListStatus === 'ENABLED'))) {
    // AGE ou cupom com lista de documento: recomputa o total a partir do nº de
    // participantes elegíveis re-derivado (auto-corrige order.discount defasado em PENDING).
    // applyToProducts: só os produtos dos participantes cujo ingresso o cupom cobre (appliesTo).
    const productsExtra = coupon.applyToProducts
      ? computeApplicableProductsSubtotal(
          (order.pendingProducts as any[]) ?? [],
          buildParticipantTicketMap(order.reservedTickets ?? [], order.pendingParticipants ?? []),
          resolveApplicableTicketIds(coupon.appliesTo, order.reservedTickets ?? []),
        )
      : 0;
    // AGE: base = ingresso de cada participante elegível (não os N mais caros do pedido).
    discount = coupon.couponType === 'AGE' && resolvedQualifyingSlots
      ? computeSlotsCouponDiscount(order.reservedTickets ?? [], resolvedQualifyingSlots.slice(0, resolvedEffectiveUsage), coupon.type, coupon.value, productsExtra)
      : computePartialCouponDiscount(order.reservedTickets ?? [], coupon.type, coupon.value, resolvedEffectiveUsage, productsExtra);
  } else if (voucherDerivedDiscount !== undefined) {
    // Voucher sozinho: recomputa o total (1 ingresso) — auto-corrige order.discount
    // legado de pedidos PENDING aplicados antes da regra "voucher = 1 ingresso".
    discount = voucherDerivedDiscount;
  } else {
    discount = order.discount ?? 0;
  }

  if (resolvedEffectiveUsage === undefined) {
    resolvedEffectiveUsage = inferEffectiveUsage(order.reservedTickets ?? [], coupon, discount);
  }

  // Cupom/voucher que cobre produtos: o desconto de cada participante inclui os produtos DELE
  // (`productsDiscount` por unidade), em vez de cair nos ingressos rateado pelo preço.
  const coversProducts = coupon ? coupon.applyToProducts : voucher?.applyToProducts;
  const totalSlots = (order.reservedTickets ?? []).reduce((s: number, rt: any) => s + (rt.quantity ?? 1), 0);
  const slotProducts = coversProducts
    ? Array.from({ length: totalSlots }, (_, slot) =>
        computeSlotParticipantProductsSubtotal((order.pendingProducts as any[]) ?? [], order.pendingParticipants ?? [], slot))
    : undefined;
  const tickets = distributeDiscount(order.reservedTickets ?? [], discount, resolvedEffectiveUsage, resolvedFixedPerUnit, resolvedQualifyingSlots, coupon ? coupon.appliesTo : voucher?.appliesTo, slotProducts);

  const payment = order.payment ?? null;
  const paymentMeta = (payment?.metadata as any) ?? {};
  const shapedPayment = payment
    ? {
        id: payment.id,
        method: payment.method,
        status: payment.status,
        amount: payment.amount,
        transactionId: payment.transactionId ?? null,
        paymentDate: payment.paymentDate ?? null,
        createdAt: payment.createdAt,
        pix:
          paymentMeta.pix?.qrCode || paymentMeta.pix?.pixCode || paymentMeta.qrCode || paymentMeta.pixCode
            ? {
                qrCode: paymentMeta.pix?.qrCode ?? paymentMeta.qrCode ?? null,
                pixCode: paymentMeta.pix?.pixCode ?? paymentMeta.pixCode ?? null,
                expiresAt: paymentMeta.pix?.expiresAt ?? paymentMeta.expiresAt ?? null,
              }
            : null,
        creditCard:
          paymentMeta.creditCard || paymentMeta.authorizationCode
            ? {
                brand: paymentMeta.creditCard?.brand ?? null,
                last4Digits: paymentMeta.creditCard?.last4Digits ?? null,
                holder: paymentMeta.creditCard?.holder ?? null,
                installments: paymentMeta.creditCard?.installments ?? null,
                authorizationCode: paymentMeta.authorizationCode ?? null,
                nsu: paymentMeta.proofOfSale ?? null,
              }
            : null,
      }
    : null;

  const serviceFee = computeServiceFee(order);
  // Em PENDING, o `order.finalAmount` da DB não soma a taxa de serviço — recompomos aqui.
  // Pós-pagamento (PAID), mantemos o valor CONGELADO (cobrado de fato), inclusive 0 em
  // pedido grátis — o proxy `serviceFee > 0` exibia o total cheio nesses casos.
  const finalAmount = (order?.status === 'PAID' || (order.serviceFee && order.serviceFee > 0))
    ? (order.finalAmount ?? 0)
    : Math.max(0, (order.totalAmount ?? 0) + serviceFee - discount);

  // ── Breakdown rotulado de preço (checkout-coupons-server-spec §3.3) ──────────
  // ADITIVO: não altera discount/serviceFee/finalAmount/totalAmount (valores cobrados).
  // Classifica o `discount` (combinado) por ORIGEM, garantindo que a soma das parcelas
  // == discount. O front lê `pricing` e renderiza as linhas sem recalcular nada.
  const ticketsSubtotalCents = (order.reservedTickets ?? []).reduce(
    (s: number, rt: any) => s + (rt.unitPrice ?? 0) * (rt.quantity ?? 0),
    0,
  );
  const subtotalCents = order.totalAmount ?? 0;
  const productsSubtotalCents = Math.max(0, subtotalCents - ticketsSubtotalCents);

  // Porção do voucher: sem cupom → todo o desconto é do voucher; combinado → cobertura
  // do voucher (ingresso aplicável mais caro + produtos quando applyToProducts). O restante
  // vai pro balde do cupom. Cupom e voucher devem ser mutuamente exclusivos (spec); no caso
  // combinado legado a divisão é aproximada, mas a SOMA sempre bate com `discount`.
  let voucherDiscountCents = 0;
  if (voucher && order.voucherId) {
    if (!coupon) {
      voucherDiscountCents = discount;
    } else {
      const cov = resolveVoucherCoverage(order.reservedTickets ?? [], voucher.appliesTo);
      const voucherPortion = cov.hasApplicable
        ? cov.discount +
          (voucher.applyToProducts
            ? computeSlotParticipantProductsSubtotal(
                (order.pendingProducts as any[]) ?? [],
                order.pendingParticipants ?? [],
                cov.qualifyingSlot,
              )
            : 0)
        : 0;
      voucherDiscountCents = Math.min(discount, Math.max(0, voucherPortion));
    }
  }
  // Cupom é cupom: o desconto de QUALQUER tipo (DISCOUNT/AGE/QUANTITY) entra em
  // `couponDiscount`. O tipo específico fica em `coupon.couponType` (objeto `coupon`),
  // se o front quiser rotular. Voucher é entidade à parte → `voucherDiscount`.
  const couponDiscountCents = coupon ? Math.max(0, discount - voucherDiscountCents) : 0;

  const pricing = {
    ticketsSubtotal: ticketsSubtotalCents,
    productsSubtotal: productsSubtotalCents,
    subtotal: subtotalCents,
    couponDiscount: couponDiscountCents,
    voucherDiscount: voucherDiscountCents,
    serviceFee,
    total: finalAmount,
    currency: 'BRL',
  };

  return {
    id: order.id,
    eventId: order.eventId,
    status: order.status,
    totalAmount: order.totalAmount,
    serviceFee,
    discount,
    finalAmount,
    pricing,
    // Default; `...extra` (patchProducts) sobrescreve com true quando um auto-cupom cai.
    couponAutoRemoved: false,
    coupon: order.coupon ?? null,
    voucher: order.voucher ?? null,
    expiresAt: order.expiresAt ?? null,
    reservedAt: order.reservedAt ?? null,
    cancelledAt: order.cancelledAt ?? null,
    cancelledReason: order.cancelledReason ?? null,
    reservedTickets: tickets,
    pendingParticipants: order.pendingParticipants ?? null,
    pendingProducts: order.pendingProducts ?? null,
    billingCountry: order.billingCountry ?? null,
    billingPostalCode: order.billingPostalCode ?? null,
    billingStateUf: order.billingStateUf ?? null,
    billingStreet: order.billingStreet ?? null,
    billingNumber: order.billingNumber ?? null,
    billingComplement: order.billingComplement ?? null,
    billingNeighborhood: order.billingNeighborhood ?? null,
    billingCity: order.billingCity ?? null,
    payment: shapedPayment,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    serverTime: new Date(),
    ...extra,
  };
}

// ─── service ─────────────────────────────────────────────────────────────────

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cieloService: CieloService,
    private readonly redisService: OrdersRedisService,
    private readonly emailService: EmailService,
    private readonly ticketPdfService: TicketPdfService,
    private readonly receiptPdfService: ReceiptPdfService,
    private readonly orderFinalization: OrderFinalizationService,
    private readonly activity: UserActivityService,
  ) {}

  private async isAdminUser(userId: string): Promise<boolean> {
    const user = await this.prisma.getReadClient().user.findUnique({
      where: { id: userId },
      select: { role: true },
    });
    return user?.role === 'PODIOGO_STAFF' || user?.role === 'ADMIN';
  }

  // ── 1. reserve ─────────────────────────────────────────────────────────────

  async reserve(userId: string, dto: ReserveOrderDto): Promise<Record<string, any>> {
    const r: any = this.prisma.getReadClient();
    const w: any = this.prisma.getWriteClient();

    // 1.1 Rate limit
    const allowed = await this.redisService.checkRateLimit(userId, 5, 60);
    if (!allowed) {
      throw new HttpException(
        {
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'Muitas tentativas. Aguarde alguns segundos e tente novamente.',
        },
        429,
      );
    }

    // 1.1c Cortesia (organizador "adicionar inscrito"): reserva mesmo com a janela
    // de inscrição encerrada, o lote esgotado e o evento no teto. Exige autorização
    // de organizador/admin (MESMA gate do finalize) — sem isso um público poderia
    // setar `isCourtesy` e furar as regras. `assertCanManageCourtesy` = admin OU
    // `edit_event` na org do evento.
    const isCourtesy = dto.isCourtesy === true;
    if (isCourtesy) {
      await this.assertCanManageCourtesy(userId, dto.eventId);
    }

    // 1.1b Um checkout ativo por vez. Ao INICIAR uma reserva, cancela os pedidos
    // PENDING do usuário em OUTROS eventos (abandonados) e devolve o estoque/voucher
    // deles. Sem isso: (a) pedidos acumulados de eventos anteriores disparavam
    // TOO_MANY_PENDING_ORDERS ("já possui pedido em aberto") ao tentar comprar em um
    // novo evento; (b) o cupom preso do evento anterior contaminava o novo checkout.
    // O pedido do MESMO evento NÃO é tocado aqui — segue pela idempotência (1.6),
    // que reusa (tickets iguais) ou substitui (tickets diferentes). `dto.eventId`
    // já vem validado como UUID pelo DTO; a existência do evento é checada em 1.5.
    const otherEventPending = await w.order.findMany({
      where: { userId, status: 'PENDING', eventId: { not: dto.eventId } },
      select: { id: true },
    });
    for (const stale of otherEventPending) {
      await this.cancelOrderAndRestoreStock(stale.id, 'SWITCHED_EVENT', w);
    }

    // 1.2 Cap: max 3 PENDING orders per user (ignora pedidos já expirados). Após o
    // 1.1b só restam pendências do PRÓPRIO evento — a trava vira rede anti-abuso.
    const pendingCount = await r.order.count({
      where: {
        userId,
        status: 'PENDING',
        expiresAt: { gt: new Date() },
      },
    });
    if (pendingCount >= 3) {
      throw new AppConflictException(
        'TOO_MANY_PENDING_ORDERS',
        'Você já possui 3 pedidos pendentes. Conclua ou cancele-os antes de reservar um novo.',
      );
    }

    // 1.3 Ticket duplicates — cada ticketId deve aparecer uma única vez no array
    const ticketIdsSeen = new Set<string>();
    for (const t of dto.tickets) {
      if (ticketIdsSeen.has(t.ticketId)) {
        throw new AppUnprocessableException(
          'DUPLICATE_TICKET_ID',
          `ticketId "${t.ticketId}" aparece mais de uma vez. Para reservar múltiplas vagas use quantity.`,
        );
      }
      ticketIdsSeen.add(t.ticketId);
    }

    // 1.4 Ticket limit per order
    const totalTickets = dto.tickets.reduce((sum, t) => sum + t.quantity, 0);
    if (totalTickets > MAX_TICKETS_PER_ORDER) {
      throw new AppUnprocessableException(
        'ORDER_TICKET_LIMIT_EXCEEDED',
        `Limite de ${MAX_TICKETS_PER_ORDER} ingressos por pedido excedido. Total solicitado: ${totalTickets}.`,
      );
    }

    // 1.5 Validate event. `eventDate` é a referência de idade do cupom AGE (idade na data do
    // evento). O auto-cupom AGE no reserve (passo 1.7b) aplica PROVISORIAMENTE em TODOS os
    // ingressos reservados (slots ainda vazios) — a validação por participante acontece no
    // PATCH /participants conforme o comprador preenche.
    const event = await r.event.findUnique({
      where: { id: dto.eventId },
      select: {
        id: true,
        name: true,
        status: true,
        registrationStartDate: true,
        registrationEndDate: true,
        eventDate: true,
        // Teto de vagas do evento (null = ilimitado). Enforcement no passo 1.8.
        maxParticipants: true,
      },
    });
    if (!event) throw new NotFoundException('Evento não encontrado');
    if (event.status !== 'PUBLISHED') {
      throw new AppConflictException(
        'EVENT_NOT_PUBLISHED',
        'Evento não está disponível para compra',
      );
    }
    const now = new Date();
    // Janela é wall-clock (UTC); comparar com o tempo real exige o instante em BRT
    // (+3h via eventWindowInstant), senão abre/fecha 3h cedo no Brasil.
    // Cortesia (organizador) IGNORA a janela — pode inscrever antes de abrir ou
    // depois de encerrar.
    if (!isCourtesy) {
      if (event.registrationStartDate && now < eventWindowInstant(event.registrationStartDate)) {
        throw new AppConflictException(
          'REGISTRATION_NOT_OPEN',
          'Inscrições ainda não abertas para este evento',
        );
      }
      if (event.registrationEndDate && now > eventWindowInstant(event.registrationEndDate)) {
        throw new AppConflictException('REGISTRATION_CLOSED', 'Período de inscrição encerrado');
      }
    }

    // 1.6 Idempotency: return existing PENDING order somente se os tickets/quantidades
    // forem idênticos ao pedido atual. Se forem diferentes, cancela o antigo e cria novo.
    // Lê do PRIMARY (write client): a réplica defasada poderia trazer uma versão antiga do
    // pedido (qtde errada → replace indevido) ou não enxergar um pedido recém-criado (duplicata).
    const existingPending = await w.order.findFirst({
      where: {
        userId,
        eventId: dto.eventId,
        status: 'PENDING',
        expiresAt: { gt: new Date() },
      },
      include: ORDER_INCLUDE,
    });
    if (existingPending) {
      const existingItems = (existingPending.reservedTickets as any[])
        .map((rt) => `${rt.ticketId}:${rt.quantity}`)
        .sort()
        .join(',');
      const requestedItems = dto.tickets
        .map((t) => `${t.ticketId}:${t.quantity}`)
        .sort()
        .join(',');

      if (existingItems === requestedItems) {
        this.logger.log(
          `Reserve idempotent: returning existing order ${existingPending.id} for user ${userId}`,
        );
        return orderShape(existingPending);
      }

      // Pedido existente tem tickets diferentes — cancela e permite criar novo
      this.logger.log(
        `Reserve: cancelling stale pending order ${existingPending.id} (different tickets) for user ${userId}`,
      );
      const w2: any = this.prisma.getWriteClient();
      await this.cancelOrderAndRestoreStock(existingPending.id, 'REPLACED', w2);
    }

    // 1.7 Validate each ticket/batch
    type BatchInfo = {
      batchId: string;
      ticketId: string;
      quantity: number;
      unitPrice: number;
      ticketName: string;
    };
    const batchInfos: BatchInfo[] = [];

    // Unidades por ingresso no pedido (o mesmo ticketId pode vir em mais de um item).
    const unitsByTicket = new Map<string, number>();
    for (const item of dto.tickets) {
      unitsByTicket.set(item.ticketId, (unitsByTicket.get(item.ticketId) ?? 0) + item.quantity);
    }

    for (const item of dto.tickets) {
      const ticket = await r.ticket.findUnique({
        where: { id: item.ticketId },
        select: { id: true, name: true, isActive: true, eventId: true, minPurchaseQuantity: true, maxPurchaseQuantity: true, autoSoldOutAt: true },
      });
      if (!ticket || !ticket.isActive) {
        throw new NotFoundException(`Ingresso ${item.ticketId} não encontrado ou inativo`);
      }
      if (ticket.eventId !== dto.eventId) {
        throw new NotFoundException(`Ingresso ${item.ticketId} não pertence a este evento`);
      }
      // Quantidade mínima/máxima por pedido. Cortesia (organizador) fica de fora, como as
      // demais regras de venda que ela já ignora.
      const quantityError = isCourtesy
        ? null
        : purchaseQuantityError(ticket, unitsByTicket.get(item.ticketId) ?? 0);
      if (quantityError) throw new BadRequestException(quantityError);

      // Busca todos os lotes do ingresso para resolver o lote ativo
      const allBatches = await r.ticketBatch.findMany({
        where: { ticketId: item.ticketId },
        select: {
          id: true,
          ticketId: true,
          price: true,
          quantity: true,
          availableQuantity: true,
          startDate: true,
          endDate: true,
          sortOrder: true,
          triggerType: true,
        },
        orderBy: { sortOrder: 'asc' },
      });

      if (allBatches.length === 0) {
        throw new NotFoundException(
          `Nenhum lote encontrado para o ingresso "${ticket.name}"`,
        );
      }

      // Conta vendas confirmadas por lote para resolução do lote ativo
      const batchIds = allBatches.map((b) => b.id);
      const soldAgg = await r.registrationTicket.groupBy({
        by: ['batchId'],
        where: { batchId: { in: batchIds }, registration: { status: { not: 'CANCELLED' } } },
        _count: { id: true },
      });
      const soldMap = new Map(soldAgg.map((s) => [s.batchId, s._count.id]));
      const batchesWithSold = allBatches.map((b) => ({
        ...b,
        quantitySold: soldMap.get(b.id) ?? 0,
      }));

      // Lote ativo pela regra CANÔNICA (mesma da leitura de ingressos/busca) —
      // inclui fechamento de janela BY_TIME e a volta ao lote anterior quando uma vaga
      // dele é devolvida. Ter a MESMA fonte que o checkout evita o mismatch em que a tela
      // mostra o lote comprável e a reserva o rejeita.
      const { batch: activeBatch, status: activeStatus } = resolveActiveBatch(
        batchesWithSold,
        now,
        ticket.autoSoldOutAt,
      );

      // Se batchId foi enviado, valida que é o lote ativo
      if (item.batchId && item.batchId !== activeBatch.id) {
        throw new AppConflictException(
          'BATCH_NOT_ACTIVE',
          `O lote enviado não é o lote ativo para "${ticket.name}". Use o lote ${activeBatch.id}.`,
        );
      }

      const batch = activeBatch;

      // "Não iniciado" só é legítimo pro 1º lote POR TEMPO cuja janela ainda não
      // abriu — a regra canônica nunca devolve um lote FUTURO como ativo (lote
      // encerrado cai em fallback/esgotado). `eventWindowInstant` (+3h) evita
      // rejeitar 3h cedo no Brasil.
      // Cortesia IGNORA a janela do lote NÃO INICIADO (organizador pode inscrever
      // antes de o lote por tempo abrir) e o teto do evento, mas RESPEITA o lote
      // ESGOTADO (availableQuantity) — mesma validação do comprador (decisão do
      // usuário). O decremento em 1.8 é atômico/guardado inclusive pra cortesia.
      if (!isCourtesy) {
        if (
          batch.triggerType !== 'AFTER_PREVIOUS_SOLD_OUT' &&
          batch.startDate &&
          now < eventWindowInstant(batch.startDate)
        ) {
          throw new AppConflictException(
            'BATCH_NOT_STARTED',
            `Lote ainda não iniciado para o ingresso "${ticket.name}"`,
          );
        }
      }

      // Lote encerrado (janela BY_TIME fechada) e sem fallback elegível → esgotado.
      // Aplica TAMBÉM à cortesia: organizador não fura estoque de lote esgotado.
      if (activeStatus === 'SOLD_OUT') {
        throw new AppConflictException(
          'BATCH_SOLD_OUT',
          `Sem vagas disponíveis para o ingresso "${ticket.name}". Lote esgotado.`,
        );
      }

      // Fix #37: pre-check via write client (não réplica) para evitar leitura defasada
      // que permitiria oversell em janelas de replicação. O UPDATE atômico dentro da
      // transação ainda é a proteção real; este pre-check serve ao UX (falha cedo).
      // Vale tanto pro comprador quanto pra cortesia (ambos respeitam o estoque).
      const batchFromWrite = await w.ticketBatch.findUnique({
        where: { id: batch.id },
        select: { availableQuantity: true },
      });
      if (!batchFromWrite || batchFromWrite.availableQuantity < item.quantity) {
        throw new AppConflictException(
          'BATCH_SOLD_OUT',
          `Sem vagas disponíveis para o ingresso "${ticket.name}". Lote esgotado.`,
        );
      }

      batchInfos.push({
        batchId: batch.id,
        ticketId: item.ticketId,
        quantity: item.quantity,
        unitPrice: batch.price,
        ticketName: ticket.name,
      });
    }

    // 1.7c Pré-check do TETO de vagas do evento (best-effort, UX: falha cedo). A
    // proteção REAL contra oversell é o guard transacional em 1.8 (advisory lock +
    // contagem sob lock). Conta no write client (sem lag de réplica) — mesmo
    // predicado do enforcement: Registration != CANCELLED (inclui reservas ativas).
    // Cortesia IGNORA o teto do evento (organizador pode furar o limite de vagas).
    if (!isCourtesy && event.maxParticipants != null) {
      const requestedUnits = dto.tickets.reduce((sum, t) => sum + t.quantity, 0);
      const currentRegistrations = await w.registration.count({
        where: { eventId: dto.eventId, status: { not: 'CANCELLED' } },
      });
      if (currentRegistrations + requestedUnits > event.maxParticipants) {
        throw new AppConflictException(
          'EVENT_SOLD_OUT',
          'Evento esgotado. Não há vagas suficientes para concluir a reserva.',
        );
      }
    }

    // Sem auto-cupom no reserve: o AGE só é avaliado quando há participante com data de
    // nascimento (PATCH /participants) — regra do usuário de 2026-10-14. Antes ele entrava
    // provisório em todos os ingressos (slot vazio = elegível) e comprador de 22 anos via
    // "Cupom automático (50% OFF)" de um cupom ≤17 em Informações.

    // 1.8 Atomic stock decrement + order creation inside a single transaction
    const order = await w.$transaction(async (tx: any) => {
      // 1.8a TETO DE VAGAS DO EVENTO (só quando setado). Diferente dos lotes, não
      // há uma linha-contador para guardar com UPDATE condicional — a "vaga" do
      // evento é derivada da contagem de Registration != CANCELLED. Para tornar o
      // "conta → decide → insere" atômico sob concorrência, adquirimos um ADVISORY
      // LOCK por evento (auto-liberado no fim da transação): serializa APENAS as
      // reservas deste evento COM teto (eventos sem teto nem entram aqui → zero
      // impacto de performance). Sob o lock, a contagem enxerga todas as reservas
      // já commitadas, então a checagem não pode ser furada por corrida.
      if (!isCourtesy && event.maxParticipants != null) {
        const capLockKey = `event_cap:${dto.eventId}`;
        // pg_advisory_xact_lock retorna void; usar $executeRaw (não desserializa
        // colunas) — $queryRaw quebraria com "Failed to deserialize column of type 'void'".
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${capLockKey}, 0))`;
        const requestedUnits = batchInfos.reduce((sum, info) => sum + info.quantity, 0);
        const capRows: Array<{ count: number }> = await tx.$queryRaw`
          SELECT COUNT(*)::int AS count
          FROM "Registration"
          WHERE "eventId" = ${dto.eventId}::uuid
            AND status != 'CANCELLED'
        `;
        const currentRegistrations = capRows?.[0]?.count ?? 0;
        if (currentRegistrations + requestedUnits > event.maxParticipants) {
          throw new AppConflictException(
            'EVENT_SOLD_OUT',
            'Evento esgotado. Não há vagas suficientes para concluir a reserva.',
          );
        }
      }

      // Decrement availableQuantity atomically; 0 rows → sold out → rollback
      // A condição dupla garante consistência mesmo se availableQuantity estiver
      // fora de sincronia com o banco (ex: após update do lote pelo organizador):
      //   1) availableQuantity >= quantity_solicitada  (counter atômico)
      //   2) quantity - vendas_reais >= quantity_solicitada  (fonte de verdade)
      for (const info of batchInfos) {
        // Decremento atômico GUARDADO — vale TAMBÉM pra cortesia (decisão do
        // usuário: cortesia respeita o estoque do lote, não fura nem fica
        // negativo). 0 linhas afetadas → lote esgotado → rollback. O estorno
        // devolve o estoque via cancelOrderAndRestoreStock, igual ao comprador.
        const rows: any[] = await tx.$queryRaw`
          UPDATE "TicketBatch" tb
          SET "availableQuantity" = tb."availableQuantity" - ${info.quantity}
          WHERE tb.id = ${info.batchId}::uuid
            AND tb."availableQuantity" >= ${info.quantity}
            AND (
              tb."quantity" - (
                SELECT COUNT(*)::int
                FROM "RegistrationTicket" rt
                JOIN "Registration" r ON rt."registrationId" = r.id
                WHERE rt."batchId" = tb.id
                  AND r.status != 'CANCELLED'
              )
            ) >= ${info.quantity}
          RETURNING tb.id
        `;
        if (!rows || rows.length === 0) {
          throw new AppConflictException(
            'BATCH_SOLD_OUT',
            `Sem vagas disponíveis para o ingresso "${info.ticketName}". Lote esgotado.`,
          );
        }
      }

      // 1.7 Calculate totals
      const totalAmount = batchInfos.reduce(
        (sum, info) => sum + info.unitPrice * info.quantity,
        0,
      );

      // 1.8 Create Order
      const createdOrder = await tx.order.create({
        data: {
          userId,
          eventId: dto.eventId,
          totalAmount,
          serviceFee: 0,
          discount: 0,
          finalAmount: totalAmount,
          status: 'PENDING',
          expiresAt: new Date(Date.now() + RESERVATION_TTL_MINUTES * 60 * 1000),
          reservedAt: new Date(),
        },
      });

      // 1.9 Create OrderReservedTicket rows
      for (const info of batchInfos) {
        await tx.orderReservedTicket.create({
          data: {
            orderId: createdOrder.id,
            ticketId: info.ticketId,
            batchId: info.batchId,
            quantity: info.quantity,
            unitPrice: info.unitPrice,
            ticketName: info.ticketName,
          },
        });
      }

      // 1.10 Create placeholder PENDING Registrations (one per ingresso reservado)
      // Permite que o organizador veja as vagas ocupadas mesmo antes do pagamento.
      // Ao pagar: registrations são deletadas e recriadas como CONFIRMED com dados reais.
      // Ao cancelar/expirar: registrations são marcadas como CANCELLED.
      for (const info of batchInfos) {
        for (let i = 0; i < info.quantity; i++) {
          const reg = await tx.registration.create({
            data: {
              eventId: dto.eventId,
              orderId: createdOrder.id,
              userId,
              status: 'PENDING',
              termsAccepted: false,
              rulesAccepted: false,
            },
          });
          await tx.registrationTicket.create({
            data: {
              registrationId: reg.id,
              ticketId: info.ticketId,
              batchId: info.batchId,
            },
          });
        }
      }

      return tx.order.findUnique({
        where: { id: createdOrder.id },
        include: ORDER_INCLUDE,
      });
    });

    this.logger.log(`Reserved order ${order.id} for user ${userId}, event ${dto.eventId}`);
    return orderShape(order);
  }

  // ── 1b. createCourtesyRegistration (organizador) ───────────────────────────

  /**
   * Inscrição de CORTESIA criada pelo organizador na tela de inscrições (sem
   * pagamento). Reaproveita o ciclo do checkout — `reserve` (estoque+vaga) →
   * `patchParticipants` → `patchProducts` — e finaliza o pedido como R$0/PAID,
   * materializando as inscrições pela FONTE ÚNICA (`confirmAndFinalizeOrder`).
   * O e-mail com o ingresso é enviado ao final.
   *
   * Gate: admin OU membro com `edit_event` na organização do evento.
   * O organizador é o "dono" do pedido; cada inscrição recebe `invitedById`.
   */
  async createCourtesyRegistration(
    userId: string,
    dto: CreateCourtesyOrderDto,
  ): Promise<Record<string, any>> {
    await this.assertCanManageCourtesy(userId, dto.eventId);

    const totalUnits = dto.tickets.reduce((sum, t) => sum + (t.quantity ?? 0), 0);
    if (totalUnits < 1) {
      throw new BadRequestException('Selecione ao menos um ingresso.');
    }
    if ((dto.participants?.length ?? 0) !== totalUnits) {
      throw new BadRequestException(
        'Informe os dados de exatamente um participante por ingresso.',
      );
    }

    // 1. Reserva (estoque + vaga + placeholders). `isCourtesy` libera janela
    //    encerrada + lote esgotado + teto do evento (o organizador é o dono do
    //    pedido de cortesia; a autorização é revalidada dentro do reserve).
    const reserved = await this.reserve(userId, {
      eventId: dto.eventId,
      tickets: dto.tickets,
      isCourtesy: true,
    });
    const orderId = reserved.id as string;

    try {
      // 2. Participantes (posicional: 1 por unidade de ingresso).
      await this.patchParticipants(userId, orderId, {
        participants: dto.participants,
      } as PatchParticipantsDto);

      // 3. Produtos/kit (opcional).
      if (dto.products && dto.products.length > 0) {
        await this.patchProducts(userId, orderId, {
          products: dto.products,
        } as PatchProductsDto);
      }

      // 4. Finaliza como cortesia (R$0, PAID) + cria inscrições CONFIRMED.
      await this.finalizeCourtesyOrder(userId, orderId);
    } catch (err) {
      // Falha após a reserva: cancela o pedido e DEVOLVE o estoque/vaga.
      await this.cancelOrderAndRestoreStock(
        orderId,
        'COURTESY_FAILED',
        this.prisma.getWriteClient(),
      ).catch(() => undefined);
      throw err;
    }

    // 5. E-mail com o ingresso (fire-and-forget — não bloqueia a resposta).
    void this.sendOrderConfirmationEmails(orderId);

    return { orderId, message: 'Inscrição de cortesia criada com sucesso.' };
  }

  /**
   * Finaliza como CORTESIA um pedido JÁ reservado pelo organizador (o fluxo do
   * front reaproveita `reserve` → `patchParticipants` → `patchProducts` do
   * checkout e troca o `pay` por esta chamada). Gate: admin OU `edit_event` na
   * org do evento + ser dono do pedido. Zera → PAID → inscrições + e-mail.
   */
  async finalizeCourtesy(
    userId: string,
    orderId: string,
  ): Promise<Record<string, any>> {
    const r: any = this.prisma.getReadClient();
    const order = await r.order.findUnique({
      where: { id: orderId },
      select: { id: true, userId: true, eventId: true, status: true },
    });
    if (!order) throw new NotFoundException('Pedido não encontrado');
    await this.assertCanManageCourtesy(userId, order.eventId);
    if (order.userId !== userId && !(await this.isAdminUser(userId))) {
      throw new ForbiddenException('Você não é o dono deste pedido.');
    }
    if (order.status !== 'PENDING') {
      throw new ConflictException('Este pedido não está mais pendente.');
    }
    await this.finalizeCourtesyOrder(userId, orderId);
    void this.sendOrderConfirmationEmails(orderId);
    return { orderId, message: 'Inscrição de cortesia criada com sucesso.' };
  }

  /** Zera o pedido (R$0), grava Payment simbólico e finaliza (PENDING→PAID). */
  private async finalizeCourtesyOrder(
    userId: string,
    orderId: string,
  ): Promise<void> {
    const w: any = this.prisma.getWriteClient();
    await w.$transaction(async (tx: any) => {
      // Cortesia = R$0 real: zera financeiro e limpa cupom/voucher (evita que o
      // finalize consuma uso de cupom). Snapshots de ingresso/produto mantêm o
      // valor de catálogo (informativo); o financeiro/repasse lê o pedido → 0.
      await tx.order.update({
        where: { id: orderId },
        data: {
          totalAmount: 0,
          serviceFee: 0,
          discount: 0,
          finalAmount: 0,
          couponId: null,
          couponReservedUnits: null,
          voucherId: null,
          participantFeePercent: 0,
          organizerFeePercent: 0,
          isCourtesy: true,
        },
      });

      // Pagamento simbólico R$0/PAID — método PIX + metadata de cortesia (mesmo
      // shape do caminho de pedido grátis do checkout).
      await tx.payment.create({
        data: {
          orderId,
          userId,
          method: PaymentMethod.PIX,
          status: PaymentStatus.PAID,
          amount: 0,
          paymentDate: new Date(),
          metadata: { courtesy: true, createdByOrganizerId: userId },
        },
      });

      // PENDING→PAID + inscrições CONFIRMED (fonte única do checkout).
      const result = await this.orderFinalization.confirmAndFinalizeOrder(
        tx,
        orderId,
      );
      if (!result.finalized) {
        throw new ConflictException(
          'Não foi possível finalizar a inscrição de cortesia (pedido não estava pendente).',
        );
      }
    });
  }

  /** Gate de permissão da cortesia: admin OU `edit_event` na org do evento. */
  private async assertCanManageCourtesy(
    userId: string,
    eventId: string,
  ): Promise<void> {
    if (await this.isAdminUser(userId)) return;
    const r: any = this.prisma.getReadClient();
    const event = await r.event.findUnique({
      where: { id: eventId },
      select: { organizationId: true },
    });
    if (!event) throw new NotFoundException('Evento não encontrado');
    const member = await r.organizationMember.findFirst({
      where: { userId, organizationId: event.organizationId },
      select: { role: true, permissions: true },
    });
    if (!member) {
      throw new ForbiddenException('Você não tem acesso a este evento.');
    }
    const perms = effectivePermissionsForMember({
      role: member.role,
      permissionsJson: member.permissions,
    });
    if (!perms.edit_event) {
      throw new ForbiddenException('Missing permission: edit_event');
    }
  }

  /**
   * Envia o e-mail de confirmação (ingresso PDF/QR por participante + recibo ao
   * comprador) a partir de um pedido JÁ finalizado (PAID). Autossuficiente:
   * recarrega o pedido e deriva os dados do evento de `order.event`. Usado pela
   * inscrição de CORTESIA; espelha o bloco fire-and-forget do `pay()` (candidato
   * a dedup — manter os dois em sincronia).
   */
  private async sendOrderConfirmationEmails(orderId: string): Promise<void> {
    const r2: any = this.prisma.getReadClient();
    try {
      const order: any = await r2.order.findUnique({
        where: { id: orderId },
        include: {
          user: true,
          reservedTickets: true,
          event: { include: { organization: true } },
          payment: true,
          coupon: true,
          autoCoupon: true,
          extraAutoCoupons: { include: { coupon: true } },
          voucher: true,
          registrations: {
            include: {
              user: true,
              tickets: { include: { ticket: { include: { category: true } }, batch: true } },
              products: { include: { product: { include: PRODUCT_VARIATION_LABEL_SELECT }, variation: true } },
              questionAnswers: { include: { question: true } },
            },
          },
        },
      });
      if (!order) return;
      const event = order.event;
      if (!event) return;
      const org = event?.organization ?? {};
      const orgName = org.tradeName || org.name || '';
      const regs: any[] = order.registrations ?? [];
      const location = formatEventCardAddress(event) || '—';

      const issuedAt = new Date();
      const orderNumber = orderId.slice(0, 8).toUpperCase();

      const ticketPdfData = {
        orderId,
        orderNumber,
        issuedAt,
        event: {
          name: event.name ?? '',
          date: event.eventDate ?? new Date(),
          organization: orgName,
          location,
          participantCount: regs.length,
        },
        registrations: regs.map((reg: any, idx: number) => {
          const user = reg.user ?? {};
          const ticket = reg.tickets?.[0]?.ticket;
          const catName = ticket?.category?.name ?? '';
          const ticketName = ticket?.name ?? '';
          return {
            index: idx + 1,
            registrationId: reg.id,
            qrCode: reg.qrCode ?? reg.id,
            participantName: (reg.participantName ?? `${(reg.user ?? {}).firstName ?? ''} ${(reg.user ?? {}).lastName ?? ''}`.trim()) || 'Participante',
            ticketCategory: catName || 'Ingresso avulso',
            ticketName: ticketName || '—',
            modality: [ticket?.modality, ticket?.distance ? `${ticket.distance}${ticket?.distanceUnit ? ` ${ticket.distanceUnit}` : ''}` : null].filter(Boolean).join(' ') || null,
            email: reg.participantEmail ?? user.email,
            cpf: reg.participantCpf ?? user.documentNumber,
            country:
              (reg.receiptSnapshot as any)?.participant?.country
              ?? order.billingCountry
              ?? reg.user?.country
              ?? null,
            documentType:
              (reg.receiptSnapshot as any)?.participant?.documentType
              ?? reg.user?.documentType
              ?? null,
            dateOfBirth: reg.participantDateOfBirth ?? user.dateOfBirth,
            phone: reg.participantPhone ?? user.phone,
            gender: reg.participantGender ?? user.gender,
            questionAnswers: (reg.questionAnswers ?? []).map((qa: any) => ({
              question: qa.question?.question ?? '',
              answer: formatPdfAnswer(qa.answer),
            })),
            products: (reg.products ?? []).map((rp: any) => ({
              name: rp.product?.name ?? '',
              price: rp.unitPrice ?? 0,
              // Rótulo único (kit com várias variações: "Variação: opção · …").
              variationName: describeRegistrationProductVariations(rp).variationLabel || rp.variation?.name,
              imageUrl: rp.product?.images?.[rp.product?.primaryImageIndex ?? 0],
              isIncluded: rp.product?.isIncludedInTicket ?? false,
            }))
            .filter((p: any) => p.variationName !== 'Sem interesse'),
          };
        }),
      };

      const eventName = event.name ?? '';
      const eventDate = formatEventHappensDate(event.eventDate);
      const eventBannerUrl = (event as any).bannerUrl || '';

      let emailBuyer = regs.find((r: any) => r.user?.id === order.userId)?.user;
      if (!emailBuyer && order.userId) {
        emailBuyer = await r2.user.findUnique({
          where: { id: order.userId },
          select: { id: true, email: true, firstName: true, lastName: true },
        });
      }
      const buyerEmail: string | undefined = emailBuyer?.email;

      // `isGift` = inscrição para OUTRA pessoa (presente). Fonte da verdade =
      // `invitedById` gravado no finalize (null quando é o próprio comprador com
      // outro e-mail). NÃO derivar de "e-mail diferente" — mesmo CPF do comprador
      // com outro e-mail NÃO é presente.
      const individualPdfs: Array<{ pdf: Buffer | undefined; participantEmail: string | undefined; participantName: string; isGift: boolean }> = [];
      for (const [idx, reg] of regs.entries()) {
        const participantEmail: string | undefined = reg.participantEmail ?? reg.user?.email;
        const participantName: string = (reg.participantName
          ?? `${reg.user?.firstName ?? ''} ${reg.user?.lastName ?? ''}`.trim())
          || 'Participante';
        const isGift = reg.invitedById != null;
        const regEntry = ticketPdfData.registrations[idx];
        if (!regEntry) { individualPdfs.push({ pdf: undefined, participantEmail, participantName, isGift }); continue; }
        const singlePdfData = {
          ...ticketPdfData,
          event: { ...ticketPdfData.event, participantCount: 1 },
          registrations: [{ ...regEntry, index: 1 }],
        };
        const pdf = await this.ticketPdfService.generateTicketPdf(singlePdfData)
          .catch((e: any) => { this.logger.warn(`PDF individual falhou para ${participantName}:`, e?.message); return undefined; });
        individualPdfs.push({ pdf, participantEmail, participantName, isGift });
      }

      const receiptPdf = await this.receiptPdfService
        .generateReceiptPdf(buildReceiptPdfData(order))
        .catch((e: any) => { this.logger.warn(`Recibo PDF falhou para pedido ${orderId}:`, e?.message); return undefined; });

      if (buyerEmail) {
        const buyerPdfs = individualPdfs
          .filter(p => p.pdf)
          .map(p => ({ buffer: p.pdf as Buffer, participantName: p.participantName }));
        await this.emailService.sendRegistrationConfirmed({
          email: buyerEmail,
          firstName: emailBuyer?.firstName || 'Participante',
          eventName,
          eventLocation: location,
          eventDate,
          eventAddress: location,
          eventBannerUrl,
          ticketPdfs: buyerPdfs,
          receiptPdf,
        }).catch((err: any) => this.logger.warn('Email comprador falhou:', err));
      }

      const invitedByFullName = `${emailBuyer?.firstName ?? ''} ${emailBuyer?.lastName ?? ''}`.trim();
      for (const p of individualPdfs) {
        // Comparação NORMALIZADA (trim + lowercase). Desde 2026-09-07 o snapshot também
        // é gravado na compra PRA SI MESMO, com o e-mail exatamente como foi digitado.
        // Um `===` cru deixaria passar "Joao@X.com" vs "joao@x.com" e o comprador
        // receberia o e-mail de participante DUPLICADO. O envio segue com a caixa
        // original (RFC 5321: local-part é case-sensitive) — só a COMPARAÇÃO normaliza.
        const pEmail = p.participantEmail?.trim().toLowerCase();
        if (!pEmail || pEmail === buyerEmail?.trim().toLowerCase()) continue;
        await this.emailService.sendRegistrationConfirmed({
          email: p.participantEmail,
          firstName: p.participantName.split(' ')[0] || 'Participante',
          eventName,
          eventLocation: location,
          eventDate,
          eventAddress: location,
          eventBannerUrl,
          // Badge "Inscrição feita por" SÓ quando é presente de fato (isGift) —
          // mesmo CPF do comprador com outro e-mail NÃO é presente.
          invitedByName: p.isGift ? (invitedByFullName || undefined) : undefined,
          ticketPdfs: p.pdf ? [{ buffer: p.pdf, participantName: p.participantName }] : [],
        }).catch((err: any) => this.logger.warn(`Email participante ${p.participantEmail} falhou:`, err));
      }
    } catch (err: any) {
      this.logger.warn('Failed to send registration confirmation email (courtesy):', err?.message);
    }
  }

  // ── 2. findOrder ───────────────────────────────────────────────────────────

  async findOrder(userId: string, orderId: string): Promise<Record<string, any>> {
    const r: any = this.prisma.getReadClient();
    const order = await r.order.findUnique({
      where: { id: orderId },
      include: ORDER_INCLUDE,
    });
    if (!order) throw new NotFoundException('Pedido não encontrado');
    if (order.userId !== userId && !await this.isAdminUser(userId)) {
      throw new NotFoundException('Pedido não encontrado');
    }
    return orderShape(order);
  }

  // ── 2b. getOrderDetails ────────────────────────────────────────────────────

  async getOrderDetails(userId: string, orderId: string): Promise<Record<string, any>> {
    const r: any = this.prisma.getReadClient();

    const [order, currentUser] = await Promise.all([
      r.order.findUnique({
        where: { id: orderId },
        include: {
          reservedTickets: true,
          payment: true,
          coupon: {
            select: { id: true, code: true, type: true, value: true, couponType: true },
          },
          autoCoupon: {
            select: { id: true, code: true, type: true, value: true, couponType: true },
          },
          extraAutoCoupons: { select: { discount: true } },
          voucher: {
            select: { id: true, code: true, name: true, status: true },
          },
          event: {
            select: {
              id: true,
              name: true,
              slug: true,
              eventDate: true,
              bannerUrl: true,
              location: true,
              locationName: true,
              city: true,
              state: true,
              participantFeePercent: true,
              organization: {
                // Contato (email/phone) fora do contrato de rota de usuário.
                select: { id: true, name: true, logoUrl: true },
              },
            },
          },
          registrations: {
            // voidedAt: inscrição trocada (histórico) — o usuário só vê a nova.
            where: { status: { not: RegistrationStatus.PENDING }, voidedAt: null },
            include: {
              user: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  email: true,
                  documentType: true,
                  documentNumber: true,
                  documentNumberClean: true,
                  country: true,
                  state: true,
                  city: true,
                  phone: true,
                  dateOfBirth: true,
                  gender: true,
                  avatarUrl: true,
                },
              },
              tickets: {
                include: {
                  ticket: {
                    include: {
                      category: { select: { id: true, name: true } },
                      products: {
                        orderBy: { sortOrder: 'asc' },
                        include: {
                          product: {
                            include: PRODUCT_VARIATIONS_INCLUDE,
                          },
                        },
                      },
                    },
                  },
                },
              },
              modalities: {
                include: {
                  modality: {
                    select: { id: true, name: true, group: { select: { id: true, name: true } } },
                  },
                },
              },
              questionAnswers: {
                include: {
                  question: { select: { id: true, question: true, type: true } },
                },
              },
              products: {
                include: {
                  product: {
                    select: {
                      id: true,
                      name: true,
                      image: true,
                      basePrice: true,
                      variationType: true,
                      isIncludedInTicket: true,
                      buyerVariationEditAllowed: true,
                      variationEditDeadlineDays: true,
                      // Opções vivas pra montar o seletor de variação no recibo (ordenadas).
                      variations: { select: { id: true, name: true, price: true, stock: true, availableStock: true, soldCount: true, sortOrder: true, groupId: true }, orderBy: { sortOrder: 'asc' } },
                      variationGroups: {
                        select: {
                          id: true,
                          name: true,
                          sortOrder: true,
                          variations: { select: { id: true, name: true, price: true, stock: true, availableStock: true, soldCount: true, sortOrder: true, groupId: true }, orderBy: { sortOrder: 'asc' } },
                        },
                        orderBy: { sortOrder: 'asc' },
                      },
                    },
                  },
                  variation: true,
                },
              },
            },
          },
        },
      }),
      r.user.findUnique({
        where: { id: userId },
        select: { documentNumber: true, documentNumberClean: true },
      }),
    ]);

    // Checa null ANTES de desreferenciar — orderId inexistente derrubava a rota
    // com TypeError (500 + stack trace) em vez do 404 documentado.
    if (!order) {
      throw new NotFoundException('Pedido não encontrado');
    }

    const isOwner = order.userId === userId;
    const userCpfClean = currentUser?.documentNumberClean ?? null;
    const isParticipant = (order.registrations as any[]).some(
      (reg: any) =>
        (userCpfClean && reg.participantCpfClean === userCpfClean) ||
        (userCpfClean && reg.user?.documentNumberClean === userCpfClean),
    );

    if (!isOwner && !isParticipant) {
      throw new NotFoundException('Pedido não encontrado');
    }

    if (!isOwner && userCpfClean) {
      order.registrations = (order.registrations as any[]).filter(
        (reg: any) =>
          reg.participantCpfClean === userCpfClean ||
          reg.user?.documentNumberClean === userCpfClean,
      );
    }

    // Batch-fetch variations that are no longer reachable via the FK relation
    // (happens when organizer deletes+recreates variations — old IDs become orphans)
    const orphanVariationIds = new Set<string>();
    for (const reg of order.registrations as any[]) {
      for (const rp of reg.products ?? []) {
        if (!rp.variation && rp.variationId) orphanVariationIds.add(rp.variationId);
        // Kit com várias variações: opções escolhidas que não vieram na lista viva do produto.
        const liveIds = new Set((rp.product?.variations ?? []).map((v: any) => v.id));
        for (const id of normalizeVariationIds(rp)) {
          if (!liveIds.has(id) && id !== rp.variation?.id) orphanVariationIds.add(id);
        }
      }
    }
    const orphanVariationMap = new Map<string, any>();
    if (orphanVariationIds.size > 0) {
      const found = await r.productVariation.findMany({
        where: { id: { in: [...orphanVariationIds] } },
      });
      for (const v of found) orphanVariationMap.set(v.id, v);
    }

    const payment = order.payment as any;
    const metadata = (payment?.metadata as any) ?? {};

    // Primeira registration com receiptSnapshot — quando existe, vira a fonte
    // de verdade pra event/coupon/voucher/billing. Pedidos PENDING (sem pay)
    // não têm snapshot e caem no caminho live.
    const primaryReceipt = ((order.registrations as any[]).find((reg: any) => reg.receiptSnapshot)?.receiptSnapshot ?? null) as any | null;
    const snapBilling = primaryReceipt?.billing ?? null;

    // Billing address: snapshot > order.* > payment metadata
    const billingAddress = snapBilling
      ? {
          country: snapBilling.country ?? null,
          postalCode: snapBilling.postalCode ?? null,
          stateUf: snapBilling.state ?? null,
          street: snapBilling.street ?? null,
          number: snapBilling.number ?? null,
          complement: snapBilling.complement ?? null,
          neighborhood: snapBilling.neighborhood ?? null,
          city: snapBilling.city ?? null,
        }
      : order.billingPostalCode
        ? {
            country: order.billingCountry ?? null,
            postalCode: order.billingPostalCode ?? null,
            stateUf: order.billingStateUf ?? null,
            street: order.billingStreet ?? null,
            number: order.billingNumber ?? null,
            complement: order.billingComplement ?? null,
            neighborhood: order.billingNeighborhood ?? null,
            city: order.billingCity ?? null,
          }
        : (metadata.billingAddress ?? null);

    // Build a map of productId → { variationIds, quantity } from the order's pending products
    const pendingProductsMap = new Map<string, { variationId?: string; variationIds: string[]; quantity: number }>();
    for (const pp of (order.pendingProducts as any[] | null) ?? []) {
      pendingProductsMap.set(pp.productId, {
        variationId: pp.variationId,
        variationIds: normalizeVariationIds(pp),
        quantity: pp.quantity,
      });
    }

    const eventDate = new Date((order as any).event?.eventDate ?? 0);
    const now = new Date();

    // Preço do INGRESSO por (ticketId,batchId) — base do `ticket.unitPrice` por registration
    // (fallback quando o snapshot não tem batch.price). Garante o invariante
    // Σ(registrations[].ticket.unitPrice) == pricing.ticketsSubtotal.
    const reservedPriceByKey = new Map<string, number>();
    const reservedPriceByTicket = new Map<string, number>();
    for (const rt of ((order.reservedTickets as any[]) ?? [])) {
      reservedPriceByKey.set(`${rt.ticketId}:${rt.batchId}`, rt.unitPrice ?? 0);
      if (!reservedPriceByTicket.has(rt.ticketId)) reservedPriceByTicket.set(rt.ticketId, rt.unitPrice ?? 0);
    }

    return {
      message: 'Order details fetched successfully',
      data: {
        order: {
          id: order.id,
          status: order.status,
          createdAt: order.createdAt,
          expiresAt: order.expiresAt ?? null,
          reservedAt: order.reservedAt ?? null,
          cancelledAt: order.cancelledAt ?? null,
          cancelledReason: order.cancelledReason ?? null,
          pricing: (() => {
            const serviceFee = computeServiceFee(order);
            // ticketsSubtotal vem dos reservedTickets; productsSubtotal é derivado
            // de (totalAmount − ticketsSubtotal) — invariante garantido pelo checkout
            // (vale tanto em PENDING quanto após o pagamento).
            const ticketsSubtotal = ((order.reservedTickets as any[]) ?? []).reduce(
              (s: number, rt: any) => s + (rt.unitPrice ?? 0) * (rt.quantity ?? 0),
              0,
            );
            const productsSubtotal = Math.max(0, (order.totalAmount ?? 0) - ticketsSubtotal);
            const discount = order.discount ?? 0;
            // Split do desconto por origem (checkout-coupons-server-spec §2): cupom e voucher
            // são mutuamente exclusivos no caso comum. Voucher só conta quando NÃO há cupom;
            // o restante vai pro cupom → couponDiscount + voucherDiscount == discount sempre.
            const hasCoupon = !!(primaryReceipt?.pricing?.coupon ?? order.coupon);
            const hasVoucher = !!(primaryReceipt?.pricing?.voucher ?? order.voucher);
            const voucherDiscount = hasVoucher && !hasCoupon ? discount : 0;
            // Acúmulo: a parte do cupom automático sai do balde do cupom manual.
            const autoCouponDiscount = (order.autoCouponId ? (order.autoDiscount ?? 0) : 0) + sumDiscounts(order.extraAutoCoupons);
            const couponDiscount = discount - voucherDiscount - autoCouponDiscount;
            return {
              ticketsSubtotal,
              productsSubtotal,
              subtotal: order.totalAmount,
              couponDiscount,
              autoCouponDiscount,
              voucherDiscount,
              discount,
              serviceFee,
              total: computeFinalAmount(order, serviceFee),
              currency: 'BRL',
            };
          })(),
          billingAddress,
          coupon: primaryReceipt?.pricing?.coupon
            ? {
                id: primaryReceipt.pricing.coupon.id,
                code: primaryReceipt.pricing.coupon.code,
                type: primaryReceipt.pricing.coupon.type,
                value: primaryReceipt.pricing.coupon.value,
                // Prioridade da verdade histórica: snapshot do recibo →
                // metadata do pagamento (congelado no pay, cobre PIX que não tem
                // receiptSnapshot) → flag atual do cupom (fallback p/ recibos
                // legados pré-feature). `??` preserva `false` legítimo.
                applyToProducts:
                  primaryReceipt.pricing.coupon.applyToProducts
                  ?? metadata.coupon?.applyToProducts
                  ?? order.coupon?.applyToProducts
                  ?? false,
              }
            : order.coupon
              ? {
                  id: order.coupon.id,
                  code: order.coupon.code,
                  type: order.coupon.type,
                  value: order.coupon.value,
                  applyToProducts:
                    metadata.coupon?.applyToProducts
                    ?? order.coupon.applyToProducts
                    ?? false,
                }
              : null,
          // Cupom automático acumulado: snapshot do recibo → cupom vivo.
          autoCoupon: primaryReceipt?.pricing?.autoCoupon ?? (order.autoCoupon
            ? { id: order.autoCoupon.id, code: order.autoCoupon.code, couponType: order.autoCoupon.couponType, type: order.autoCoupon.type, value: order.autoCoupon.value }
            : null),
          voucher: primaryReceipt?.pricing?.voucher
            ? {
                id: primaryReceipt.pricing.voucher.id,
                code: primaryReceipt.pricing.voucher.code,
                name: primaryReceipt.pricing.voucher.name,
                // Recibo grava apenas vouchers usados — status implícito é USED.
                status: 'USED',
                // Verdade histórica: snapshot → metadata do pagamento (cobre PIX
                // sem receiptSnapshot) → flag live. `??` preserva `false`.
                applyToProducts:
                  primaryReceipt.pricing.voucher.applyToProducts
                  ?? metadata.voucher?.applyToProducts
                  ?? order.voucher?.applyToProducts
                  ?? false,
              }
            : order.voucher
              ? {
                  id: order.voucher.id,
                  code: order.voucher.code,
                  name: order.voucher.name,
                  status: order.voucher.status,
                  applyToProducts:
                    metadata.voucher?.applyToProducts
                    ?? order.voucher.applyToProducts
                    ?? false,
                }
              : null,
        },
        event: primaryReceipt?.event
          ? {
              id: primaryReceipt.event.id,
              name: primaryReceipt.event.name,
              slug: primaryReceipt.event.slug,
              description: primaryReceipt.event.description ?? null,
              eventDate: primaryReceipt.event.eventDate,
              registrationStartDate: primaryReceipt.event.registrationStartDate ?? null,
              registrationEndDate: primaryReceipt.event.registrationEndDate ?? null,
              bannerUrl: primaryReceipt.event.bannerUrl ?? null,
              location: primaryReceipt.event.location?.name ?? null,
              // Nome do local = MESMO campo do card da home: o `locationName` do
              // evento AO VIVO (POI escolhido no mapa). O snapshot do recibo guarda
              // o endereço formatado em `location.name`, que NÃO é o nome do local —
              // por isso priorizamos o evento ao vivo (fallback pro snapshot).
              locationName:
                order.event?.locationName ??
                primaryReceipt.event.location?.name ??
                null,
              city: primaryReceipt.event.location?.city ?? null,
              state: primaryReceipt.event.location?.state ?? null,
              country: primaryReceipt.event.location?.country ?? null,
              zipCode: primaryReceipt.event.location?.zipCode ?? null,
              neighborhood: primaryReceipt.event.location?.neighborhood ?? null,
              googleMapsLink: primaryReceipt.event.location?.googleMapsLink ?? null,
              // Snapshots antigos congelaram email/phone da org — strip no read.
              organization: stripOrganizationContact(primaryReceipt.event.organization),
            }
          : order.event
            ? (({ participantFeePercent: _fee, ...rest }) => rest)(order.event as any)
            : null,
        payment: payment
          ? {
              id: payment.id,
              method: payment.method,
              status: payment.status,
              amount: payment.amount,
              transactionId: payment.transactionId ?? null,
              paymentDate: payment.paymentDate ?? null,
              createdAt: payment.createdAt,
              pix:
                payment.method === 'PIX'
                  ? {
                      qrCode: metadata.pix?.qrCode ?? metadata.qrCode ?? null,
                      qrCodeBase64: metadata.pix?.qrCode ?? metadata.qrCode ?? null,
                      pixCode: metadata.pix?.pixCode ?? metadata.pixCode ?? null,
                      expiresAt: metadata.pix?.expiresAt ?? metadata.expiresAt ?? null,
                    }
                  : null,
              creditCard:
                metadata.creditCard || metadata.authorizationCode
                  ? {
                      brand: metadata.creditCard?.brand ?? null,
                      last4Digits: metadata.creditCard?.last4Digits ?? null,
                      holder: metadata.creditCard?.holder ?? null,
                      installments: metadata.creditCard?.installments ?? null,
                      authorizationCode: metadata.authorizationCode ?? null,
                      nsu: metadata.proofOfSale ?? null,
                    }
                  : null,
            }
          : null,
        registrations: (order.registrations as any[]).map((reg: any) => {
          const receipt = reg.receiptSnapshot as any;

          // Participant: snapshot tem prioridade sobre dados em tempo real
          const snapP = receipt?.participant;
          const participant = snapP
            ? {
                // Snapshot é fonte de verdade pros dados do recibo (nome,
                // doc, contato). Pra nacionalidade/avatar — que não eram
                // snapshotados originalmente — caímos pro live user quando
                // disponível. Não é "violação" do snapshot: country/state/
                // city/avatar mudam raramente e não são parte do recibo
                // fiscal — recompor live mantém a UI atualizada e cobre
                // pedidos antigos sem backfill.
                id: reg.userId,
                fullName: snapP.name ?? null,
                firstName: snapP.name?.split(' ')[0] ?? null,
                lastName: snapP.name?.split(' ').slice(1).join(' ') ?? null,
                email: snapP.email ?? null,
                documentType: snapP.documentType ?? reg.user?.documentType ?? null,
                documentNumber: snapP.documentNumber ?? snapP.cpf ?? reg.user?.documentNumber ?? null,
                phone: snapP.phone ?? reg.user?.phone ?? null,
                dateOfBirth: snapP.birthDate ?? reg.user?.dateOfBirth ?? null,
                gender: snapP.gender ?? reg.user?.gender ?? null,
                country: snapP.country ?? reg.user?.country ?? null,
                state: snapP.state ?? reg.user?.state ?? null,
                city: snapP.city ?? reg.user?.city ?? null,
                avatarUrl: reg.user?.avatarUrl ?? null,
              }
            : reg.user
            ? {
                id: reg.user.id,
                fullName: `${reg.user.firstName} ${reg.user.lastName}`,
                firstName: reg.user.firstName,
                lastName: reg.user.lastName,
                email: reg.user.email,
                documentType: reg.user.documentType ?? null,
                documentNumber: reg.user.documentNumber ?? null,
                phone: reg.user.phone ?? null,
                dateOfBirth: reg.user.dateOfBirth ?? null,
                gender: reg.user.gender ?? null,
                country: reg.user.country ?? null,
                state: reg.user.state ?? null,
                city: reg.user.city ?? null,
                avatarUrl: reg.user.avatarUrl ?? null,
              }
            : {
                // Guest sem User: Registration não snapshota nacionalidade
                // (fora do escopo do snapshot de convidado). Front trata como
                // ausente.
                id: null,
                fullName: reg.participantName ?? null,
                firstName: (reg.participantName ?? '').split(' ')[0] || null,
                lastName: (reg.participantName ?? '').split(' ').slice(1).join(' ') || null,
                email: reg.participantEmail ?? null,
                documentType: reg.participantDocumentType ?? null,
                documentNumber: reg.participantDocumentNumber ?? reg.participantCpf ?? null,
                phone: reg.participantPhone ?? null,
                dateOfBirth: reg.participantDateOfBirth ?? null,
                gender: reg.participantGender ?? null,
                country: null,
                state: null,
                city: null,
                avatarUrl: null,
              };

          // Ticket: nome/categoria do snapshot; includedProducts em tempo real (lógica de edição)
          const regTicket = reg.tickets?.[0];
          const ticketSnap = (regTicket?.ticketSnapshot ?? receipt?.ticket) as any;
          const liveTicket = regTicket?.ticket;

          const ticket = regTicket
            ? {
                id: ticketSnap?.id ?? liveTicket?.id,
                name: ticketSnap?.name ?? liveTicket?.name,
                category: ticketSnap?.category ?? liveTicket?.category ?? null,
                // ⭐ Preço SÓ do ingresso (sem produtos), centavos. Snapshot (batch.price congelado
                // no pay) tem prioridade; fallback nos reservedTickets do pedido. É o campo que
                // elimina a diluição do subtotal no front. Invariante: Σ == pricing.ticketsSubtotal.
                unitPrice:
                  ticketSnap?.batch?.price
                  ?? reservedPriceByKey.get(`${regTicket.ticketId}:${regTicket.batchId}`)
                  ?? reservedPriceByTicket.get(regTicket.ticketId)
                  ?? 0,
                distance: ticketSnap?.distance ?? liveTicket?.distance ?? null,
                distanceUnit: ticketSnap?.distanceUnit ?? liveTicket?.distanceUnit ?? null,
                includedProducts: (liveTicket?.products ?? []).map((tp: any) => {
                  const regProduct = (reg.products ?? []).find((rp: any) => rp.productId === tp.product.id);
                  const variationEdited = regProduct?.variationEdited ?? false;

                  const resolvedVariationIds = regProduct
                    ? normalizeVariationIds(regProduct)
                    : (pendingProductsMap.get(tp.product.id)?.variationIds ?? []);
                  const resolvedVariationId = resolvedVariationIds[0] ?? null;
                  // Todas as opções escolhidas (ordem dos grupos) + rótulo único.
                  const selectedVariations = buildVariationChoices(
                    resolvedVariationIds,
                    [...(tp.product.variations ?? []), ...orphanVariationMap.values()],
                    tp.product.variationGroups ?? [],
                    regProduct?.variation ?? null,
                  );

                  const selectedVariation: any =
                    regProduct?.variation
                    ?? (resolvedVariationId ? orphanVariationMap.get(resolvedVariationId) ?? null : null)
                    ?? (resolvedVariationId
                      ? (tp.product.variations ?? []).find((v: any) => v.id === resolvedVariationId) ?? null
                      : null);

                  const deadlineDays = tp.product.variationEditDeadlineDays ?? 0;
                  const deadlineMs = deadlineDays * 24 * 60 * 60 * 1000;
                  const variationEditDeadline = deadlineDays > 0
                    ? new Date(eventDate.getTime() - deadlineMs)
                    : null;
                  const editWindowOpen = variationEditDeadline ? now < variationEditDeadline : false;
                  const canEditVariation =
                    (tp.product.buyerVariationEditAllowed ?? false) &&
                    !variationEdited &&
                    editWindowOpen;

                  return {
                    id: tp.product.id,
                    name: tp.product.name,
                    image: tp.product.image ?? null,
                    basePrice: tp.product.basePrice,
                    isIncludedInTicket: tp.product.isIncludedInTicket ?? false,
                    isRequired: tp.product.isRequired ?? false,
                    variationType: tp.product.variationGroups?.[0]?.name ?? tp.product.variationType ?? null,
                    buyerVariationEditAllowed: tp.product.buyerVariationEditAllowed ?? false,
                    variationEditDeadline,
                    variationEdited,
                    canEditVariation,
                    selectedVariation: selectedVariation
                      ? { id: selectedVariation.id, name: selectedVariation.name, price: selectedVariation.price }
                      : null,
                    selectedVariations,
                    variationLabel: buildVariationLabel(selectedVariations),
                    variations: (tp.product.variations ?? []).map((v: any) => ({
                      id: v.id,
                      name: v.name,
                      price: v.price,
                      stock: v.stock,
                      availableStock: v.availableStock,
                      soldCount: v.soldCount,
                      sortOrder: v.sortOrder,
                      groupId: v.groupId ?? null,
                    })),
                    variationGroups: tp.product.variationGroups ?? [],
                  };
                }),
              }
            : null;

          // Question answers: questionSnapshot tem prioridade
          const questionAnswers = (reg.questionAnswers ?? []).map((qa: any) => {
            const qSnap = (qa.questionSnapshot ?? null) as any;
            return {
              question: qSnap?.question ?? qa.question?.question ?? null,
              type: qSnap?.type ?? qa.question?.type ?? null,
              answer: qa.answer,
            };
          });

          // Products: dados do recibo (productSnapshot tem prioridade) + metadados de edição
          // de variação em TEMPO REAL (mesma regra do ticket.includedProducts) — assim o front
          // mostra o recibo E habilita a troca de variação no mesmo item, sem cruzar listas.
          const products = (reg.products ?? []).map((rp: any) => {
            const pSnap = (rp.productSnapshot ?? null) as any;
            const liveP = rp.product as any;
            const variationEdited = rp.variationEdited ?? false;

            // Variação exibida: quando o comprador EDITOU a variação após a compra, o snapshot
            // (congelado no pay e NÃO reescrito pela edição) ficaria defasado → usamos a variação
            // ATUAL do RegistrationProduct (fallback p/ variação órfã quando o organizador recriou
            // as opções). Sem edição, mantém o snapshot (verdade do recibo). Espelha a mesma regra
            // de ticket.includedProducts pra não divergir.
            const orphanVar = rp.variationId ? orphanVariationMap.get(rp.variationId) ?? null : null;
            const liveVar = rp.variation
              ? { id: rp.variation.id, name: rp.variation.name, price: rp.variation.price }
              : (orphanVar ? { id: orphanVar.id, name: orphanVar.name, price: orphanVar.price } : null);
            const selectedVar = variationEdited
              ? liveVar
              : (pSnap?.selectedVariation ?? liveVar);
            // `price` exibido = valor EFETIVAMENTE cobrado por unidade (rp.unitPrice,
            // centavos), não o catálogo cru da variação — cobre o fallback p/ basePrice
            // (variação com price 0). Incluso/editado → unitPrice 0 (grátis), coerente.
            // (Opção B — ver sessão 2026-06-15.)
            const selectedVarPriced = selectedVar
              ? { ...selectedVar, price: rp.unitPrice }
              : null;
            // Opções escolhidas: vivas + órfãs (opção apagada) → snapshot como último recurso.
            const chosen = describeRegistrationProductVariations({
              ...rp,
              product: {
                ...liveP,
                variations: [...(liveP?.variations ?? []), ...orphanVariationMap.values()],
              },
            });

            // Janela de edição = config VIVA do produto (snapshot não serve: flags/prazo
            // podem ter mudado e as opções de variação precisam ser as atuais). Espelha
            // exatamente o cálculo de ticket.includedProducts pra não divergir do que o
            // PATCH de variação aceita.
            const deadlineDays = liveP?.variationEditDeadlineDays ?? 0;
            const deadlineMs = deadlineDays * 24 * 60 * 60 * 1000;
            const variationEditDeadline = deadlineDays > 0
              ? new Date(eventDate.getTime() - deadlineMs)
              : null;
            const editWindowOpen = variationEditDeadline ? now < variationEditDeadline : false;
            const canEditVariation =
              (liveP?.buyerVariationEditAllowed ?? false) &&
              !variationEdited &&
              editWindowOpen;

            return {
              id: rp.id,
              product: {
                id: rp.productId ?? pSnap?.id ?? liveP?.id,
                name: pSnap?.name ?? liveP?.name ?? null,
                image: pSnap
                  ? (pSnap.images?.[pSnap.primaryImageIndex ?? 0] ?? pSnap.image ?? null)
                  : (liveP?.image ?? null),
                basePrice: pSnap?.basePrice ?? liveP?.basePrice ?? rp.unitPrice,
                variationType: pSnap?.variationType ?? liveP?.variationType ?? null,
                isIncludedInTicket: liveP?.isIncludedInTicket ?? false,
              },
              variation: selectedVarPriced,
              variationName: selectedVar?.name ?? null,
              // Kit com várias variações: opções escolhidas (ordem dos grupos) + rótulo único.
              variations: chosen.variations,
              variationLabel: chosen.variationLabel || (selectedVar?.name ?? ''),
              quantity: rp.quantity,
              unitPrice: rp.unitPrice,
              totalPrice: rp.totalPrice,
              // ── Edição de variação ──
              buyerVariationEditAllowed: liveP?.buyerVariationEditAllowed ?? false,
              variationEditDeadline,
              variationEdited,
              canEditVariation,
              // Opções vivas pro seletor (vazio quando o produto não tem variações), ordenadas.
              // (`variations` agora são as ESCOLHIDAS — contrato kit com várias variações.)
              variationOptions: (liveP?.variations ?? []).map((v: any) => ({
                id: v.id,
                name: v.name,
                price: v.price,
                stock: v.stock,
                sortOrder: v.sortOrder,
                groupId: v.groupId ?? null,
              })),
              variationGroups: liveP?.variationGroups ?? [],
            };
          })
          // "Sem interesse" = opt-out de produto opcional → NÃO exibir nem somar (spec §6.1).
          .filter((p: any) => p.variationName !== 'Sem interesse');

          return {
            id: reg.id,
            status: reg.status,
            qrCode: reg.qrCode ?? null,
            createdAt: reg.createdAt,
            emergencyContact:
              reg.emergencyContactName || reg.emergencyContactPhone
                ? { name: reg.emergencyContactName ?? null, phone: reg.emergencyContactPhone ?? null }
                : null,
            participant,
            ticket,
            modality:
              reg.modalities?.length > 0
                ? {
                    id: reg.modalities[0].modality.id,
                    name: reg.modalities[0].modality.name,
                    group: reg.modalities[0].modality.group ?? null,
                  }
                : null,
            questionAnswers,
            products,
          };
        }),
        serverTime: new Date(),
      },
    };
  }

  // ── 3. patchParticipants ──────────────────────────────────────────────────

  /**
   * Avalia UM cupom automático (AGE/QUANTITY) SEM reservar uso: elegibilidade + desconto.
   * Fonte única do display (`evaluateAutoCoupons`: lenient + limite pelo contador) e do pay
   * (estrito; o limite vem da reserva atômica), pra que o "mais vantajoso" seja o mesmo
   * nos dois. Devolve null quando o cupom não se aplica.
   *  - appliesTo restringe os ingressos (faixa, base e desconto contam só eles);
   *  - minCartValue compara com o subtotal de ingressos;
   *  - QUANTITY: faixa min/max; all-or-nothing (1 uso por pedido);
   *  - AGE: participantes na faixa de idade (e na lista de documento, se ENABLED).
   * `units` = usos desejados (AGE: participantes qualificados × ingressos cobertos).
   */
  private evaluateAutoCouponCandidate(
    coupon: any,
    ctx: {
      order: any;
      participants: any[];
      reservedTickets: any[];
      ticketsSubtotal: number;
      productsSubtotal: number;
      productsExtraFor: (appliesTo: string | null | undefined) => number;
      lenient: boolean;
      capByUsageCount: boolean;
    },
  ): AutoCouponCandidate | null {
    let applicableTickets = ctx.reservedTickets;
    if (coupon.appliesTo && coupon.appliesTo !== 'all') {
      const allowedIds = parseAppliesToArray(coupon.appliesTo);
      applicableTickets = ctx.reservedTickets.filter((rt: any) => allowedIds.includes(rt.ticketId));
    }
    if (applicableTickets.length === 0) return null;
    if (coupon.minCartValue && ctx.ticketsSubtotal < coupon.minCartValue) return null;
    const applicableQty = applicableTickets.reduce((s: number, rt: any) => s + rt.quantity, 0);

    if (coupon.couponType === 'QUANTITY') {
      if (!isQuantityInCouponRange(applicableQty, coupon)) return null;
      if (ctx.capByUsageCount && coupon.maxUsage != null && coupon.usageCount >= coupon.maxUsage) return null;
      const productsContribution = coupon.applyToProducts ? ctx.productsSubtotal : 0;
      const discount = computeQuantityCouponDiscount(
        applicableTickets, ctx.ticketsSubtotal, productsContribution, coupon,
      );
      return { coupon, discount, units: 1, applicableTickets, coveredTicketIds: applicableTickets.map((rt: any) => rt.ticketId) };
    }

    if (coupon.couponType === 'AGE') {
      const totalUnits = ctx.reservedTickets.reduce((s: number, rt: any) => s + (rt.quantity ?? 0), 0);
      // Elegíveis = idade (e lista) ∩ ingresso no appliesTo. O desconto incide no ingresso
      // DE CADA elegível — não nos N mais caros do pedido.
      const eligibleSlots = restrictSlotsToAppliesTo(
        ctx.lenient
          ? filledAgeCouponSlots(ctx.participants, coupon, resolveAgeReferenceDate(ctx.order), totalUnits)
          : computeAgeCouponEligibleSlots(ctx.participants, coupon, resolveAgeReferenceDate(ctx.order), totalUnits, false),
        ctx.reservedTickets,
        coupon.appliesTo,
      );
      let units = eligibleSlots.length;
      if (ctx.capByUsageCount && coupon.maxUsage != null) {
        units = Math.min(units, Math.max(0, coupon.maxUsage - coupon.usageCount));
      }
      if (units <= 0) return null;
      const ageSlots = eligibleSlots.slice(0, units);
      const productsExtra = coupon.applyToProducts ? ctx.productsExtraFor(coupon.appliesTo) : 0;
      const discount = computeSlotsCouponDiscount(ctx.reservedTickets, ageSlots, coupon.type, coupon.value, productsExtra);
      return { coupon, discount, units, applicableTickets, ageSlots, coveredTicketIds: ticketIdsOfSlots(ctx.reservedTickets, ageSlots) };
    }
    return null;
  }

  /**
   * Avalia e (re)aplica cupons AUTOMÁTICOS (AGE/QUANTITY) a partir dos participantes e
   * ingressos ATUAIS — FONTE ÚNICA usada por `PATCH /participants` e `PATCH /products`.
   * NÃO persiste nada: devolve os valores que o caller grava no `order.update` + os que o
   * `orderShape` precisa pra exibir o desconto por unidade.
   *
   * Regras (espelham a aplicação no `pay`, via `evaluateAutoCouponCandidate`):
   *  - sem voucher/cupom manual: entre os auto-cupons elegíveis (incluindo o já aplicado,
   *    re-avaliado) vale o que MAIS desconta; empate → o já aplicado, senão o 1º criado;
   *  - nenhum elegível → remove o auto-cupom atual (shouldRemoveAge/QuantityCoupon).
   * Cupom MANUAL (DISCOUNT PERCENTAGE) e voucher isolado são RECALCULADOS sobre a nova base
   * (sem trocar de cupom), mantendo o total coerente quando carrinho/participantes mudam.
   */
  private async evaluateAutoCoupons(
    order: any,
    participants: any[],
    reservedTickets: any[],
    ticketsSubtotal: number,
    productsSubtotal: number,
    opts: { pendingProducts?: any[] } = {},
  ): Promise<{
    autoCouponId?: string;
    autoEffectiveUsage?: number;
    shouldRemoveAgeCoupon: boolean;
    shouldRemoveQuantityCoupon: boolean;
    ageQualifyingSlots?: number[];
    newDiscount: number;
    /** Acúmulo (cupom atual é manual): melhor auto → autoCouponId; null = remover; undefined = não mexe. */
    stackedAutoCouponId?: string | null;
    stackedAutoDiscount?: number;
    /** Automáticos sem ingresso em comum com o principal: valem junto dele. */
    extraAutoCoupons: Array<{ couponId: string; discount: number }>;
  }> {
    const r: any = this.prisma.getReadClient();
    const w: any = this.prisma.getWriteClient();
    const totalAmount = ticketsSubtotal + productsSubtotal;

    // Lista AUTORITATIVA de produtos (com participantEmail) p/ escopar applyToProducts por
    // ingresso. Em patchProducts é a lista NOVA (enrichedProducts), não o order.pendingProducts
    // ainda-stale; por isso vem via opts. Mapa email→ingresso = mesma convenção posicional.
    const pendingProductsList = opts.pendingProducts ?? [];
    const participantTicketMap = buildParticipantTicketMap(reservedTickets, participants);
    // Produtos cobertos por um cupom que aplica aos ingressos `appliesTo` (escopo por ingresso).
    const scopedCouponProducts = (appliesTo: string | null | undefined): number =>
      computeApplicableProductsSubtotal(
        pendingProductsList,
        participantTicketMap,
        resolveApplicableTicketIds(appliesTo, reservedTickets),
      );

    let autoCouponId: string | undefined;
    let autoDiscount = 0;
    let autoEffectiveUsage: number | undefined;
    let shouldRemoveAgeCoupon = false;
    let shouldRemoveQuantityCoupon = false;
    let ageQualifyingSlots: number[] | undefined;

    // Cupons AUTOMÁTICOS (AGE/QUANTITY) — regra de 2026-09-30: entre os elegíveis vale o que
    // MAIS desconta; empate → o já aplicado no pedido, senão o 1º criado. O cupom atual entra
    // como candidato (re-avaliado com os participantes/ingressos atuais) e é TROCADO se outro
    // descontar mais, ou removido se deixou de ser elegível. Voucher e cupom manual (DISCOUNT)
    // são escolha do usuário: com eles nada aqui roda (seguem no recálculo abaixo).
    const currentCoupon = order.couponId
      ? await r.coupon.findUnique({ where: { id: order.couponId }, select: { id: true, couponType: true, appliesTo: true } })
      : null;
    const currentIsAuto = currentCoupon?.couponType === 'AGE' || currentCoupon?.couponType === 'QUANTITY';
    // Acúmulo (regra 2026-10-02): com cupom MANUAL (DISCOUNT) o auto também é avaliado, mas
    // vai para a posição acumulada (autoCouponId) — o manual em couponId não é trocado.
    const currentIsManual = currentCoupon?.couponType === 'DISCOUNT';
    let stackedAutoCouponId: string | null | undefined;
    let stackedAutoDiscount = 0;
    let extraAutoCoupons: Array<{ couponId: string; discount: number }> = [];
    if (!order.voucherId && (!order.couponId || currentIsAuto || currentIsManual)) {
      const autoCoupons = await w.coupon.findMany({
        where: {
          eventId: order.eventId,
          status: 'ACTIVE',
          deletedAt: null,
          couponType: { in: ['QUANTITY', 'AGE'] },
          OR: [{ expiryDate: null }, { expiryDate: { gt: new Date() } }],
        },
        // createdAt asc = desempate "1º criado" — a mesma ordem do preview do /ingressos.
        orderBy: { createdAt: 'asc' },
      });

      // Categorias dos ingressos: vêm no ORDER_INCLUDE; pedido carregado sem elas → 1 query, só com manual.
      const ticketCategories = currentIsManual
        ? order.event?.tickets ?? await r.ticket.findMany({ where: { eventId: order.eventId }, select: { id: true, categoryId: true } })
        : [];
      // Lenient (PENDING): AGE só conta participante JÁ com data de nascimento (`filledAgeCouponSlots`).
      // Limite de uso pelo contador (maxUsage − usageCount); a reserva atômica fica no pay.
      const candidates: AutoCouponCandidate[] = autoCoupons
        // Com manual, o automático sem "Acumular descontos" perde as categorias dele (`autoCouponScopeWithManual`).
        .map((coupon: any) => (currentIsManual ? autoCouponScopeWithManual(coupon, currentCoupon?.appliesTo, reservedTickets.map((rt: any) => rt.ticketId), ticketCategories) : coupon))
        .filter((coupon: any) => coupon != null)
        .map((coupon: any) =>
          this.evaluateAutoCouponCandidate(coupon, {
            order, participants, reservedTickets, ticketsSubtotal, productsSubtotal,
            productsExtraFor: scopedCouponProducts, lenient: true, capByUsageCount: true,
          }),
        )
        .filter((c: AutoCouponCandidate | null): c is AutoCouponCandidate => c != null);
      // Só competem cupons que cobrem o mesmo ingresso; o 1º é o principal, os demais valem junto.
      const [best, ...others] = selectAutoCoupons(candidates, currentIsManual ? order.autoCouponId : order.couponId);
      extraAutoCoupons = others.map((c) => ({ couponId: c.coupon.id, discount: c.discount }));

      if (currentIsManual) {
        stackedAutoCouponId = best ? best.coupon.id : null;
        stackedAutoDiscount = best?.discount ?? 0;
      } else if (best) {
        autoCouponId = best.coupon.id;
        autoDiscount = best.discount;
        if (best.coupon.couponType === 'AGE') {
          autoEffectiveUsage = best.units;
          ageQualifyingSlots = best.ageSlots;
        }
      } else if (currentCoupon?.couponType === 'AGE') {
        shouldRemoveAgeCoupon = true;
      } else if (currentCoupon?.couponType === 'QUANTITY') {
        shouldRemoveQuantityCoupon = true;
      }
    }

    // Discount final — prioridade: auto-aplicado > remoção > recálculo do cupom/voucher
    // existente > valor persistido. Os recálculos abaixo precisam respeitar a LISTA DE
    // DOCUMENTO por-participante (cpfListStatus) — sem isso, editar participantes para CPFs
    // fora da lista mantinha/recriava o desconto no banco e no display, divergindo do pay
    // (que bloqueia). Mesma família do bug do voucher rateado de 2026-06-04.
    let newDiscount: number;
    if (autoCouponId) {
      newDiscount = autoDiscount;
    } else if (shouldRemoveQuantityCoupon || shouldRemoveAgeCoupon) {
      newDiscount = 0;
    } else {
      // Acumulado: o persistido inclui o auto — a base do recálculo do manual é só a parte dele.
      newDiscount = Math.max(0, ((order as any).discount ?? 0) - ((order as any).autoDiscount ?? 0) - sumDiscounts((order as any).extraAutoCoupons));
      const activeCoupon = (order as any).coupon;
      if (
        activeCoupon &&
        activeCoupon.couponType === 'DISCOUNT' &&
        activeCoupon.cpfListStatus === 'ENABLED' &&
        !(order as any).voucherId
      ) {
        // Cupom DISCOUNT com lista de documento: re-deriva os participantes ELEGÍVEIS
        // (lenient: slot vazio mantém provisório) e recalcula POR SLOT — PERCENTAGE e
        // FIXED. Espelha patchCoupon/pay; nenhum elegível → desconto 0 (pay bloquearia).
        const totalUnits = reservedTickets.reduce((s: number, rt: any) => s + (rt.quantity ?? 0), 0);
        const eligibleSlots = computeDocEligibleSlots(
          participants, activeCoupon.documentList, activeCoupon.cpfList, totalUnits, true,
        );
        let applicableTickets = reservedTickets;
        if (activeCoupon.appliesTo && activeCoupon.appliesTo !== 'all') {
          const allowed = parseAppliesToArray(activeCoupon.appliesTo);
          applicableTickets = reservedTickets.filter((rt: any) => allowed.includes(rt.ticketId));
        }
        const applicableQty = applicableTickets.reduce((s: number, rt: any) => s + (rt.quantity ?? 0), 0);
        const usage = Math.min(capUsageByMax(eligibleSlots.length, activeCoupon), applicableQty);
        if (usage <= 0) {
          newDiscount = 0;
        } else {
          const productsExtra = activeCoupon.applyToProducts ? scopedCouponProducts(activeCoupon.appliesTo) : 0;
          newDiscount = computePartialCouponDiscount(applicableTickets, activeCoupon.type, activeCoupon.value, usage, productsExtra);
        }
      } else if (
        activeCoupon &&
        activeCoupon.type === 'PERCENTAGE' &&
        activeCoupon.couponType !== 'AGE' &&
        !(order as any).voucherId
      ) {
        let applicableTickets = reservedTickets;
        if (activeCoupon.appliesTo && activeCoupon.appliesTo !== 'all') {
          const allowed = parseAppliesToArray(activeCoupon.appliesTo);
          applicableTickets = reservedTickets.filter((rt: any) => allowed.includes(rt.ticketId));
        }
        // applyToProducts escopado: só os produtos dos participantes com ingresso no appliesTo.
        const productsContribution = activeCoupon.applyToProducts ? scopedCouponProducts(activeCoupon.appliesTo) : 0;
        if (activeCoupon.couponType === 'DISCOUNT') {
          // DISCOUNT (cupom do link): 1 uso por UNIDADE coberta. O desconto DEVE ser capado
          // pelo limite restante (maxUsage − usageCount), espelhando patchCoupon/pay e a
          // branch da lista de documento acima. Sem isso, adicionar participantes recalculava
          // o desconto sobre TODAS as unidades elegíveis e inflava o valor persistido/exibido
          // além do que o pay realmente cobra (over-aplicação do cupom do link). As unidades
          // mais caras são cobertas primeiro (computePartialCouponDiscount); o excedente paga cheio.
          const applicableQty = applicableTickets.reduce((s: number, rt: any) => s + (rt.quantity ?? 0), 0);
          const remaining = activeCoupon.maxUsage != null
            ? Math.max(0, activeCoupon.maxUsage - activeCoupon.usageCount)
            : applicableQty;
          const effectiveUsage = Math.min(remaining, applicableQty);
          newDiscount = computePartialCouponDiscount(
            applicableTickets, activeCoupon.type, activeCoupon.value, effectiveUsage, productsContribution,
          );
        } else {
          // QUANTITY (all-or-nothing): desconto sobre a base inteira; o limite de uso é por
          // PEDIDO (1 incremento no finalize), não por unidade — não capa por unidade.
          const applicableSubtotal = applicableTickets.reduce(
            (s: number, rt: any) => s + rt.unitPrice * rt.quantity,
            0,
          );
          const applicableRatio = ticketsSubtotal > 0 ? applicableSubtotal / ticketsSubtotal : 1;
          const applicableBase = applicableSubtotal + Math.round(productsContribution * applicableRatio);
          newDiscount = Math.floor(applicableBase * (activeCoupon.value / 100));
          newDiscount = Math.min(newDiscount, applicableBase);
        }
      } else if ((order as any).voucherId && !(order as any).couponId && (order as any).voucher) {
        const v = (order as any).voucher;
        // Voucher com lista de documento: a cobertura fica restrita aos slots dos
        // participantes elegíveis — antes ignorava a lista e mantinha o ingresso mais
        // caro grátis no banco/display mesmo sem nenhum elegível (pay bloquearia).
        let voucherEligibleSlots: Set<number> | undefined;
        if (v.cpfListStatus === 'ENABLED') {
          const totalUnits = reservedTickets.reduce((s: number, rt: any) => s + (rt.quantity ?? 0), 0);
          voucherEligibleSlots = new Set(
            computeVoucherEligibleSlots(participants, v.documentList, v.cpfList, totalUnits),
          );
        }
        const cov = resolveVoucherCoverage(reservedTickets, v.appliesTo, undefined, voucherEligibleSlots);
        if (!cov.hasApplicable) {
          newDiscount = 0; // nenhum slot coberto — espelha o pay (cpfBlocked) e o orderShape
        } else {
          // Voucher cobre os produtos SÓ do participante do ingresso coberto (slot).
          const vProductsExtra = v.applyToProducts
            ? computeSlotParticipantProductsSubtotal(pendingProductsList, participants, cov.qualifyingSlot)
            : 0;
          newDiscount = Math.min(cov.discount + vProductsExtra, totalAmount);
        }
      }
    }

    // Acúmulo: manual (recalculado acima) + auto, cada um sobre o preço cheio. O teto POR
    // INGRESSO (nunca negativo) é aplicado no orderShape/pay; aqui só o teto do pedido.
    if (stackedAutoCouponId) newDiscount = Math.min(totalAmount, newDiscount + stackedAutoDiscount);
    newDiscount = Math.min(totalAmount, newDiscount + sumDiscounts(extraAutoCoupons));

    return {
      autoCouponId,
      autoEffectiveUsage,
      shouldRemoveAgeCoupon,
      shouldRemoveQuantityCoupon,
      ageQualifyingSlots,
      newDiscount,
      stackedAutoCouponId,
      stackedAutoDiscount,
      extraAutoCoupons,
    };
  }

  async patchParticipants(
    userId: string,
    orderId: string,
    dto: PatchParticipantsDto,
  ): Promise<Record<string, any>> {
    const order = await this.findOrderForWrite(userId, orderId);
    this.assertPending(order);

    const w: any = this.prisma.getWriteClient();

    // Normaliza documento de cada participante ANTES de persistir no JSONB
    // `pendingParticipants`. Garante que a versão visual ("123.456.789-00")
    // nunca chega ao banco — só letras/números. Mesma regra aplicada no
    // User (register/patch) pra evitar drift entre fontes.
    //
    // `resolveDocument` lida com os 3 formatos legados: `documentType`+
    // `documentNumber`, `cpf` puro, ou apenas `documentNumber`. Quando há
    // documento, sobrescreve as 3 chaves do payload em paralelo:
    //   - documentNumber  → limpo (era cru)
    //   - documentType    → inferido se não veio
    //   - cpf (alias)     → mesmo valor quando type=CPF; null caso contrário
    // Participantes sem documento (slot vazio pré-checkout) passam intactos.
    const participants = (dto.participants as any[]).map((p) => {
      const doc = resolveDocument(p);
      if (!doc.clean) return p;
      return {
        ...p,
        documentType: doc.type,
        documentNumber: doc.clean,
        cpf: doc.type === DocumentType.CPF ? doc.clean : null,
      };
    });

    // Cupons automáticos (QUANTITY/AGE) SÃO reavaliados aqui também (fonte única
    // evaluateAutoCoupons, mesma do PATCH /products) — atribuir/editar participante
    // reflete na hora no desconto. O subtotal de produtos vem de pendingProducts
    // (já gravado pelo /products anterior) p/ cupons com applyToProducts=true.

    // ── Reserva FIXA: a quantidade reservada NÃO muda no /participants ──────────────
    // O que foi reservado no `reserve` permanece intacto (OrderReservedTicket / estoque /
    // registrations placeholder). Aqui só PREENCHEMOS os participantes nos slots existentes.
    // Slots não enviados ficam VAZIOS ({}) — completamos `pendingParticipants` até o total
    // reservado para que o cupom/AGE continue aplicado neles (modo lenient) até o comprador
    // preencher. Mais participantes que ingressos → erro. Reduzir a quantidade = nova reserva.
    const reservedTickets = (order.reservedTickets ?? []) as any[];
    const totalReserved = reservedTickets.reduce((sum: number, rt: any) => sum + (rt.quantity ?? 0), 0);

    if (participants.length > totalReserved) {
      throw new AppUnprocessableException(
        'PARTICIPANTS_EXCEED_TICKETS',
        `Número de participantes (${participants.length}) excede os ingressos reservados (${totalReserved}).`,
      );
    }

    // 1 ingresso por CPF (quando o evento não permite mais de um). Roda ANTES do
    // update: o pedido só grava `pendingParticipants` se a regra passar, senão o
    // comprador avançaria e só esbarraria na finalização, depois de pagar.
    await this.assertOneTicketPerDocument(order, participants);

    // Completa com slots VAZIOS até o total reservado (mantém os N slots; vazios = provisórios).
    const filledParticipants = [...participants];
    while (filledParticipants.length < totalReserved) filledParticipants.push({});
    if (
      this.unchangedWhilePaymentPending(
        order,
        canonicalJson(filledParticipants) !== canonicalJson(order.pendingParticipants),
      )
    ) {
      return orderShape(order);
    }

    const ticketsSubtotalNew = reservedTickets.reduce(
      (sum: number, rt: any) => sum + (rt.unitPrice ?? 0) * (rt.quantity ?? 0),
      0,
    );
    const productsSubtotal = ((order.pendingProducts as any[] | null) ?? []).reduce(
      (sum: number, p: any) => sum + (p.unitPrice ?? 0) * (p.quantity ?? 1),
      0,
    );
    const newTotalAmount = ticketsSubtotalNew + productsSubtotal;

    // Reavalia auto-cupom (AGE/QUANTITY) com os participantes (incl. slots vazios) sobre a
    // reserva FIXA. Fonte única compartilhada com PATCH /products.
    const {
      autoCouponId,
      autoEffectiveUsage,
      shouldRemoveAgeCoupon,
      shouldRemoveQuantityCoupon,
      ageQualifyingSlots,
      newDiscount,
      stackedAutoCouponId,
      stackedAutoDiscount,
      extraAutoCoupons,
    } = await this.evaluateAutoCoupons(
      order,
      filledParticipants,
      reservedTickets,
      ticketsSubtotalNew,
      productsSubtotal,
      { pendingProducts: (order.pendingProducts as any[]) ?? [] },
    );
    const priced = this.priceAfterPatch(order, Math.max(0, newTotalAmount - newDiscount));

    // Só atualiza os dados do pedido — NÃO toca em reserva/estoque/placeholders (fixos).
    const updated = await w.order.update({
      where: { id: orderId },
      data: {
        pendingParticipants: filledParticipants, // versão normalizada + slots vazios
        totalAmount: newTotalAmount,
        discount: newDiscount,
        ...priced,
        ...(autoCouponId && { couponId: autoCouponId }),
        ...((shouldRemoveQuantityCoupon || shouldRemoveAgeCoupon) && { couponId: null }),
        ...stackedAutoData(stackedAutoCouponId, stackedAutoDiscount),
        ...extraAutoData(extraAutoCoupons),
        updatedAt: new Date(),
      },
      include: ORDER_INCLUDE,
    });
    return orderShape(
      updated,
      newDiscount > 0 ? newDiscount : undefined,
      { couponAutoRemoved: shouldRemoveQuantityCoupon || shouldRemoveAgeCoupon },
      autoEffectiveUsage,
      undefined,
      ageQualifyingSlots,
    );
  }

  // ── 3a. removeReservedSlot ─────────────────────────────────────────────────

  /**
   * Remove UM ingresso/slot do pedido (reduz a quantidade reservada em 1) sem recriar o pedido.
   * `slotIndex` = índice (0-based) do participante/unidade reservada (mesma ordem do orderShape).
   * Ações atômicas: libera 1 vaga de estoque, cancela 1 placeholder PENDING daquele ingresso,
   * decrementa o `OrderReservedTicket` (deleta a linha se zerar), apara o participante do slot e
   * recalcula totais + cupom. Mantém o invariante reservedTickets == estoque retido == placeholders.
   */
  async removeReservedSlot(userId: string, orderId: string, slotIndex: number): Promise<Record<string, any>> {
    const order = await this.findOrderForWrite(userId, orderId);
    this.assertPending(order);
    this.unchangedWhilePaymentPending(order, true);

    const w: any = this.prisma.getWriteClient();
    const reservedTickets = (order.reservedTickets ?? []) as any[];

    // Expande os ingressos reservados em unidades (1 por slot), na MESMA ordem das linhas.
    const units: { ortId: string; ticketId: string; batchId: string }[] = [];
    for (const rt of reservedTickets) {
      for (let i = 0; i < (rt.quantity ?? 0); i++) {
        units.push({ ortId: rt.id, ticketId: rt.ticketId, batchId: rt.batchId });
      }
    }

    if (slotIndex < 0 || slotIndex >= units.length) {
      throw new AppUnprocessableException('INVALID_SLOT', `Slot ${slotIndex} inválido (pedido tem ${units.length} ingressos).`);
    }

    // Remover o ÚLTIMO ingresso = ZERAR o pedido (recomeçar). Mesma regra do cancelExpiredOrders:
    //   - JÁ preencheu endereço de cobrança (chegou ao billing) → mantém histórico como CANCELLED.
    //   - NÃO preencheu nada (só reservou) → DELETA o pedido (cascade remove registrations/
    //     reservedTickets); restaura estoque. Cupom/voucher PENDING não foram consumidos.
    if (units.length <= 1) {
      const reachedBilling = !!order.billingPostalCode;
      if (reachedBilling) {
        await this.cancelOrderAndRestoreStock(orderId, 'EMPTIED_BY_USER', w);
        const cancelled = await this.prisma.getReadClient().order.findUnique({
          where: { id: orderId },
          include: ORDER_INCLUDE,
        });
        return orderShape(cancelled, undefined, { orderCancelled: true });
      }
      // Sem endereço → deleta (restaura estoque + delete em transação).
      await w.$transaction(async (tx: any) => {
        for (const rt of reservedTickets) {
          await tx.$executeRaw`
            UPDATE "TicketBatch"
            SET "availableQuantity" = LEAST("availableQuantity" + ${rt.quantity}, "quantity")
            WHERE id = ${rt.batchId}::uuid
          `;
        }
        // `reservedByOrderId` e holds de produto não têm cascade → liberar ANTES de deletar,
        // senão availableStock/voucher ficariam presos a um pedido inexistente.
        // Espelha o caminho gêmeo do cron de expiração.
        await this.releaseProductHolds(tx, order.pendingProducts as any[] | null);
        await releaseVoucherByOrder(tx, orderId);
        await tx.order.delete({ where: { id: orderId } });
      });
      return { id: orderId, status: 'DELETED', orderDeleted: true };
    }

    const target = units[slotIndex];

    // Quantidade mínima: remover só pode zerar o ingresso ou mantê-lo no mínimo.
    const remainingOfTicket = units.filter((u) => u.ticketId === target.ticketId).length - 1;
    if (remainingOfTicket > 0) {
      const targetTicket = await this.prisma.getReadClient().ticket.findUnique({
        where: { id: target.ticketId },
        select: { name: true, minPurchaseQuantity: true },
      });
      const minQty = targetTicket?.minPurchaseQuantity ?? 0;
      if (minQty > 1 && remainingOfTicket < minQty) {
        throw new AppUnprocessableException(
          'MIN_PURCHASE_QUANTITY',
          `O ingresso "${targetTicket?.name}" exige no mínimo ${minQty} participantes.`,
        );
      }
    }

    // Nova reserva = decrementa a quantidade do ticket-alvo em 1 (remove a linha se zerar).
    const newReservedTickets = reservedTickets
      .map((rt: any) => (rt.id === target.ortId ? { ...rt, quantity: (rt.quantity ?? 0) - 1 } : rt))
      .filter((rt: any) => (rt.quantity ?? 0) > 0);

    // Participantes: remove EXATAMENTE o slot pedido; depois completa com vazios até o novo total.
    const existingParticipants = ((order.pendingParticipants as any[] | null) ?? []).filter((_: any, i: number) => i !== slotIndex);
    const newTotalReserved = newReservedTickets.reduce((s: number, rt: any) => s + (rt.quantity ?? 0), 0);
    const filledParticipants = existingParticipants.slice(0, newTotalReserved);
    while (filledParticipants.length < newTotalReserved) filledParticipants.push({});

    const ticketsSubtotal = newReservedTickets.reduce((s: number, rt: any) => s + (rt.unitPrice ?? 0) * (rt.quantity ?? 0), 0);
    const productsSubtotal = ((order.pendingProducts as any[] | null) ?? []).reduce(
      (s: number, p: any) => s + (p.unitPrice ?? 0) * (p.quantity ?? 1),
      0,
    );
    const newTotalAmount = ticketsSubtotal + productsSubtotal;

    const {
      autoCouponId,
      autoEffectiveUsage,
      shouldRemoveAgeCoupon,
      shouldRemoveQuantityCoupon,
      ageQualifyingSlots,
      newDiscount,
      stackedAutoCouponId,
      stackedAutoDiscount,
      extraAutoCoupons,
    } = await this.evaluateAutoCoupons(order, filledParticipants, newReservedTickets, ticketsSubtotal, productsSubtotal, { pendingProducts: (order.pendingProducts as any[]) ?? [] });
    const priced = this.priceAfterPatch(order, Math.max(0, newTotalAmount - newDiscount));

    const updated = await w.$transaction(async (tx: any) => {
      // 1) libera 1 vaga do lote do slot removido (LEAST evita ultrapassar quantity).
      await tx.$executeRaw`
        UPDATE "TicketBatch" SET "availableQuantity" = LEAST("availableQuantity" + 1, "quantity")
        WHERE id = ${target.batchId}::uuid
      `;

      // 2) DELETA 1 placeholder PENDING desse ingresso (sai da contagem de vendas → vaga livre).
      // Deletar (não cancelar): o placeholder é só um slot de reserva pré-pagamento, nunca foi
      // uma inscrição real. Cancelar (status=CANCELLED) deixava uma Registration fantasma que o
      // getOrderDetails (filtro `status != PENDING`) e o finalize (deleta só PENDING) não removiam
      // → o pedido aparecia com 1 ingresso a mais no /details (bug: reservou 2, removeu 1, mostrava 2).
      // O cascade remove o RegistrationTicket junto.
      const placeholder = await tx.registration.findFirst({
        where: { orderId, status: 'PENDING', tickets: { some: { ticketId: target.ticketId, batchId: target.batchId } } },
        select: { id: true },
        orderBy: { createdAt: 'desc' },
      });
      if (placeholder) {
        await tx.registration.delete({ where: { id: placeholder.id } });
      }

      // 3) decrementa (ou remove) a linha de OrderReservedTicket.
      const stillExists = newReservedTickets.some((rt: any) => rt.id === target.ortId);
      if (stillExists) {
        await tx.orderReservedTicket.update({ where: { id: target.ortId }, data: { quantity: { decrement: 1 } } });
      } else {
        await tx.orderReservedTicket.delete({ where: { id: target.ortId } });
      }

      return tx.order.update({
        where: { id: orderId },
        data: {
          pendingParticipants: filledParticipants,
          totalAmount: newTotalAmount,
          discount: newDiscount,
          ...priced,
            ...(autoCouponId && { couponId: autoCouponId }),
          ...((shouldRemoveQuantityCoupon || shouldRemoveAgeCoupon) && { couponId: null }),
          ...stackedAutoData(stackedAutoCouponId, stackedAutoDiscount),
          ...extraAutoData(extraAutoCoupons),
          updatedAt: new Date(),
        },
        include: ORDER_INCLUDE,
      });
    });

    return orderShape(
      updated,
      newDiscount > 0 ? newDiscount : undefined,
      { couponAutoRemoved: shouldRemoveQuantityCoupon || shouldRemoveAgeCoupon },
      autoEffectiveUsage,
      undefined,
      ageQualifyingSlots,
    );
  }

  // ── 3b. patchCoupon ───────────────────────────────────────────────────────

  async patchCoupon(
    userId: string,
    orderId: string,
    dto: PatchCouponDto,
  ): Promise<Record<string, any>> {
    const order = await this.findOrderForWrite(userId, orderId);
    this.assertPending(order);

    if (dto.couponCode && dto.voucherCode) {
      throw new AppUnprocessableException(
        'DISCOUNT_CONFLICT',
        'Não é possível usar cupom e voucher ao mesmo tempo',
      );
    }

    const sameCode = (requested: string | undefined, current: string | null | undefined) =>
      (requested ?? '').trim().toUpperCase() === (current ?? '').trim().toUpperCase();
    if (
      this.unchangedWhilePaymentPending(
        order,
        !sameCode(dto.couponCode, order.coupon?.code) || !sameCode(dto.voucherCode, order.voucher?.code),
      )
    ) {
      return orderShape(order);
    }

    // #3 (checkout-coupons-server-spec §3.5): cupom/voucher inválido/expirado/abaixo do
    // mínimo NÃO quebra o checkout — vira rejeição SUAVE (`couponRejected`), mantendo o
    // pedido como está. Só o conflito cupom-vs-voucher (acima, uso indevido do cliente)
    // segue como erro. O bloco fica indentado um nível por estar dentro do try.
    try {
    const w: any = this.prisma.getWriteClient();
    const r: any = this.prisma.getReadClient();
    const reservedTickets = (order.reservedTickets ?? []) as any[];
    const ticketsSubtotal = reservedTickets.reduce((sum: number, rt: any) => sum + rt.unitPrice * rt.quantity, 0);
    const productsSubtotal = Math.max(0, (order.totalAmount as number) - ticketsSubtotal);
    // Participantes atuais + total de unidades — base da validação POR PARTICIPANTE da
    // lista de documento (cupom/voucher com cpfListStatus=ENABLED). O documento do
    // COMPRADOR deixou de gatear: cada participante elegível libera o desconto no seu
    // próprio ingresso (espelha o cupom AGE).
    const participants = (order.pendingParticipants as any[] | null) ?? [];
    const totalUnits = reservedTickets.reduce((sum: number, rt: any) => sum + (rt.quantity ?? 0), 0);

    let couponId: string | null = null;
    let voucherId: string | null = null;
    let discount = 0;
    let couponEffectiveUsage: number | undefined;
    let couponFixedPerUnit: number | undefined;
    let couponQualifyingSlots: number[] | undefined;
    // Unidades de cupom reservadas por este pedido após a aplicação. 0 = sem cupom (libera a
    // reserva no order.update final). Cupom manual reserva ATOMICAMENTE já aqui (decisão
    // 2026-06-26): o 1º a aplicar segura a unidade; o 2º vê "esgotado".
    let couponReservedUnits = 0;
    // Posição acumulada (autoCouponId): default LIMPA (voucher / sem auto elegível).
    let autoSlot: Record<string, unknown> = { ...stackedAutoData(null), ...extraAutoData([]) };

    if (dto.couponCode) {
      const normalizedCode = dto.couponCode.toUpperCase().trim();

      // Voucher takes priority over coupon when both share the same code
      const voucherByCode = await r.voucher.findUnique({ where: { code: normalizedCode } });
      if (voucherByCode && voucherByCode.eventId === order.eventId && voucherByCode.status === 'ACTIVE') {
        if (!voucherByCode.expiryDate || new Date(voucherByCode.expiryDate) > new Date()) {
          // Lista de documento por-participante. SEM participantes (voucher do link no início
          // do checkout) → aplica provisoriamente (sem gate); validação real no /participants e pay.
          let voucherEligibleSlots: Set<number> | undefined;
          if (voucherByCode.cpfListStatus === 'ENABLED' && participants.length > 0) {
            // 1 ingresso só: preenchido-elegível tem prioridade, vazio é fallback provisório.
            const slots = computeVoucherEligibleSlots(participants, voucherByCode.documentList, voucherByCode.cpfList, totalUnits);
            if (slots.length === 0) {
              throw new AppUnprocessableException('VOUCHER_CPF_RESTRICTED', 'Voucher não aplicável: nenhum participante elegível');
            }
            voucherEligibleSlots = new Set(slots);
          }
          // Voucher = 1 ingresso grátis: cobre só a unidade aplicável mais cara
          // (respeita appliesTo + slots elegíveis), nunca todos os ingressos.
          const cov = resolveVoucherCoverage(reservedTickets, voucherByCode.appliesTo, undefined, voucherEligibleSlots);
          if (!cov.hasApplicable) {
            throw new AppUnprocessableException(
              'VOUCHER_NOT_APPLICABLE',
              'Voucher não aplicável aos ingressos do pedido',
            );
          }
          // applyToProducts: o ingresso grátis cobre também os produtos adicionais — mas SÓ os
          // do participante do ingresso coberto (slot `qualifyingSlot`), não os dos outros.
          const voucherProductsExtra = voucherByCode.applyToProducts
            ? computeSlotParticipantProductsSubtotal(order.pendingProducts as any[], participants, cov.qualifyingSlot)
            : 0;
          discount = cov.discount + voucherProductsExtra;
          voucherId = voucherByCode.id;
          // Reserva de uso único: claim atômico antes de persistir. Indisponível (já reservado
          // por outro pedido ativo) → rejeição SUAVE (cai no catch → couponRejected).
          if (!(await this.reserveVoucherForOrder(w, order, voucherId))) {
            throw new AppUnprocessableException(
              'VOUCHER_UNAVAILABLE',
              'Este voucher já está sendo usado em outro pedido.',
            );
          }
          const pricedV = this.priceAfterPatch(order, Math.max(0, order.totalAmount - discount));
          const updatedV = await w.order.update({
            where: { id: orderId },
            // couponId: null → libera também a reserva de cupom anterior (couponReservedUnits: 0).
            data: {
              couponId: null,
              couponReservedUnits: 0,
              ...extraAutoData([]),
              voucherId,
              discount,
              ...pricedV,
              updatedAt: new Date(),
            },
            include: ORDER_INCLUDE,
          });
          return {
            ...orderShape(updatedV, discount),
            appliedDiscount: { type: 'voucher', discount },
          };
        }
      }

      const coupon = await r.coupon.findFirst({
        where: {
          eventId: order.eventId,
          code: normalizedCode,
          status: 'ACTIVE',
          couponType: 'DISCOUNT',
          deletedAt: null,
        },
      });

      if (!coupon) {
        throw new AppUnprocessableException('COUPON_NOT_FOUND', 'Cupom não encontrado ou inválido');
      }
      if (coupon.expiryDate && new Date(coupon.expiryDate) < new Date()) throw new AppUnprocessableException('COUPON_EXPIRED', 'Cupom expirado');
      if (coupon.minCartValue && order.totalAmount < coupon.minCartValue) {
        throw new AppUnprocessableException('COUPON_MIN_VALUE', `Valor mínimo do pedido para este cupom: R$ ${(coupon.minCartValue / 100).toFixed(2)}`);
      }

      // Lista de documento (CPF + estrangeiros) validada POR PARTICIPANTE (não mais pelo
      // comprador): só os ingressos dos participantes cujo documento está na lista recebem
      // o desconto — espelha o cupom AGE. Nenhum elegível → cupom rejeitado (soft).
      //
      // SEM participantes ainda (cupom do link aplicado no início do checkout, antes de
      // /participants) → aplica PROVISORIAMENTE (sem gate de CPF): o desconto aparece no resumo.
      // A validação por-participante real acontece no PATCH /participants e no pay (que exige
      // participantes). Por isso o gate só roda quando já há participantes.
      let docEligibleSlots: number[] | undefined;
      if (coupon.cpfListStatus === 'ENABLED' && participants.length > 0) {
        docEligibleSlots = computeDocEligibleSlots(participants, coupon.documentList, coupon.cpfList, totalUnits, true);
        if (docEligibleSlots.length === 0) {
          throw new AppUnprocessableException('COUPON_CPF_RESTRICTED', 'Cupom não aplicável: nenhum participante elegível');
        }
      }

      // Filtrar apenas os tickets aos quais o cupom se aplica
      let applicableTickets = reservedTickets;
      if (coupon.appliesTo && coupon.appliesTo !== 'all') {
        const allowedIds = parseAppliesToArray(coupon.appliesTo);
        applicableTickets = reservedTickets.filter((rt: any) => allowedIds.includes(rt.ticketId));
      }

      const applicableQuantity = applicableTickets.reduce((sum: number, rt: any) => sum + rt.quantity, 0);
      // RESERVA ATÔMICA do uso já na aplicação manual (decisão 2026-06-26): o claim segura as
      // unidades para ESTE pedido sob row-lock do cupom, descontando reservas de outros pedidos
      // ativos. `granted` = min(desejado, disponível). 0 → esgotado → rejeição SUAVE (catch →
      // couponRejected). Com lista de documento, o desejado é capado pelos participantes
      // ELEGÍVEIS (qualifyingSlots); sem lista, por todos os ingressos aplicáveis.
      const desiredUnits = docEligibleSlots
        ? Math.min(applicableQuantity, docEligibleSlots.length)
        : applicableQuantity;
      const granted = await claimCouponUnits(w, coupon.id, orderId, desiredUnits);
      if (granted <= 0) throw new AppUnprocessableException('COUPON_EXHAUSTED', 'Cupom esgotado');
      couponEffectiveUsage = granted;
      couponReservedUnits = granted;
      couponQualifyingSlots = docEligibleSlots;
      // applyToProducts incide SÓ nos produtos dos participantes cujo ingresso é coberto pelo
      // cupom (appliesTo), não em todos os produtos do pedido. Ex.: cupom no meu ingresso não
      // desconta os produtos do amigo (ingresso fora do appliesTo). Mapa email→ingresso posicional.
      const couponApplicableTicketIdSet = new Set<string>(applicableTickets.map((rt: any) => rt.ticketId));
      const participantTicketMap = buildParticipantTicketMap(reservedTickets, participants);
      const couponProductsExtra = coupon.applyToProducts
        ? computeApplicableProductsSubtotal(order.pendingProducts as any[], participantTicketMap, couponApplicableTicketIdSet)
        : 0;
      discount = computePartialCouponDiscount(applicableTickets, coupon.type, coupon.value, couponEffectiveUsage, couponProductsExtra);
      couponId = coupon.id;
      if (coupon.type === 'FIXED') couponFixedPerUnit = coupon.value;

      // Se o cupom não cobre todos os ingressos e já existe um voucher ativo no pedido,
      // manter o voucher nos ingressos que o cupom não alcança (desconto combinado)
      const applicableTicketIds = new Set(applicableTickets.map((rt: any) => rt.ticketId));
      const nonApplicableTickets = reservedTickets.filter((rt: any) => !applicableTicketIds.has(rt.ticketId));
      if (nonApplicableTickets.length > 0 && order.voucherId) {
        const existingVoucher = await r.voucher.findUnique({
          where: { id: order.voucherId },
          select: { id: true, status: true, expiryDate: true, eventId: true, appliesTo: true, applyToProducts: true },
        });
        if (
          existingVoucher &&
          existingVoucher.eventId === order.eventId &&
          existingVoucher.status === 'ACTIVE' &&
          (!existingVoucher.expiryDate || new Date(existingVoucher.expiryDate) > new Date())
        ) {
          // Voucher = 1 ingresso grátis, restrito aos ingressos NÃO cobertos pelo
          // cupom (combinado). Não erra aqui se nada sobrar — o cupom já cobre tudo.
          const cov = resolveVoucherCoverage(reservedTickets, existingVoucher.appliesTo, applicableTicketIds);
          if (cov.hasApplicable) {
            // Produtos entram no desconto NO MÁXIMO uma vez: se o cupom já os incluiu
            // (applyToProducts), o voucher cobre só o ingresso — evita double-count. Quando o
            // voucher cobre produtos, são SÓ os do participante do ingresso coberto (qualifyingSlot).
            const voucherProductsExtra =
              existingVoucher.applyToProducts && !coupon.applyToProducts
                ? computeSlotParticipantProductsSubtotal(order.pendingProducts as any[], participants, cov.qualifyingSlot)
                : 0;
            discount += cov.discount + voucherProductsExtra;
            voucherId = order.voucherId;
          }
        }
      }

      // Acúmulo: sem voucher, o melhor cupom AUTOMÁTICO continua valendo junto do manual.
      // O persistido aqui é a soma CHEIA (manual sobre o preço cheio); o rebase do manual
      // sobre o valor já descontado (regra 2026-10-05) acontece no orderShape/pay. Reusa a avaliação dos PATCH com o
      // manual já como cupom atual (vai para a posição acumulada); o auto que estava em
      // couponId entra como desempate.
      if (!voucherId) {
        const { stackedAutoCouponId, stackedAutoDiscount, extraAutoCoupons } = await this.evaluateAutoCoupons(
          {
            ...order, couponId: coupon.id, coupon, discount, autoDiscount: 0, extraAutoCoupons: [],
            autoCouponId: order.autoCouponId ?? order.couponId,
          },
          participants, reservedTickets, ticketsSubtotal, productsSubtotal,
          { pendingProducts: (order.pendingProducts as any[]) ?? [] },
        );
        autoSlot = { ...stackedAutoData(stackedAutoCouponId, stackedAutoDiscount), ...extraAutoData(extraAutoCoupons) };
        if (stackedAutoCouponId) discount += (stackedAutoDiscount ?? 0) + sumDiscounts(extraAutoCoupons);
      }

      discount = Math.min(discount, order.totalAmount as number);

    } else if (dto.voucherCode) {
      const voucher = await r.voucher.findUnique({
        where: { code: dto.voucherCode.toUpperCase().trim() },
      });

      if (!voucher || voucher.eventId !== order.eventId) {
        throw new AppUnprocessableException('VOUCHER_NOT_FOUND', 'Voucher não encontrado ou inválido');
      }
      // USED tem mensagem própria — "não encontrado" confunde quem recebeu o link
      // e já usou (ou teve o voucher usado por outro pedido). Espelha o
      // `assertVoucherUsable` do products.service.
      if (voucher.status === 'USED') {
        throw new AppUnprocessableException('VOUCHER_ALREADY_USED', 'Este voucher já foi utilizado');
      }
      if (
        voucher.status === 'EXPIRED' ||
        (voucher.expiryDate && new Date(voucher.expiryDate) < new Date())
      ) {
        throw new AppUnprocessableException('VOUCHER_EXPIRED', 'Voucher expirado');
      }
      if (voucher.status !== 'ACTIVE') {
        // INACTIVE (ou estados futuros) — inválido sem vazar detalhe interno.
        throw new AppUnprocessableException('VOUCHER_NOT_FOUND', 'Voucher não encontrado ou inválido');
      }

      // Lista de documento por-participante. SEM participantes (voucher do link no início do
      // checkout) → aplica provisoriamente (sem gate); validação real no /participants e pay.
      let voucherEligibleSlots: Set<number> | undefined;
      if (voucher.cpfListStatus === 'ENABLED' && participants.length > 0) {
        // 1 ingresso só: preenchido-elegível tem prioridade, vazio é fallback provisório.
        const slots = computeVoucherEligibleSlots(participants, voucher.documentList, voucher.cpfList, totalUnits);
        if (slots.length === 0) {
          throw new AppUnprocessableException('VOUCHER_CPF_RESTRICTED', 'Voucher não aplicável: nenhum participante elegível');
        }
        voucherEligibleSlots = new Set(slots);
      }

      // Voucher = 1 ingresso grátis: cobre só a unidade aplicável mais cara
      // (respeita appliesTo + slots elegíveis), nunca todos os ingressos.
      const cov = resolveVoucherCoverage(reservedTickets, voucher.appliesTo, undefined, voucherEligibleSlots);
      if (!cov.hasApplicable) {
        throw new AppUnprocessableException(
          'VOUCHER_NOT_APPLICABLE',
          'Voucher não aplicável aos ingressos do pedido',
        );
      }
      // applyToProducts: o ingresso grátis cobre também os produtos — SÓ os do participante do
      // ingresso coberto (slot `qualifyingSlot`), nunca os dos demais participantes.
      const voucherProductsExtra = voucher.applyToProducts
        ? computeSlotParticipantProductsSubtotal(order.pendingProducts as any[], participants, cov.qualifyingSlot)
        : 0;
      discount = cov.discount + voucherProductsExtra;
      voucherId = voucher.id;

    } else if (order.coupon?.couponType === 'DISCOUNT') {
      // Remover o manual: os automáticos voltam — inclusive os que ele tirava (QUANTITY sem
      // "Acumular descontos"), por isso reavalia em vez de só promover o acumulado. O acumulado
      // entra como desempate e, se continuar o principal, leva a reserva da posição 'auto'.
      const auto = await this.evaluateAutoCoupons(
        {
          ...order, couponId: order.autoCouponId ?? null, coupon: null, voucherId: null,
          discount: 0, autoDiscount: 0, extraAutoCoupons: [],
        },
        participants, reservedTickets, ticketsSubtotal, productsSubtotal,
        { pendingProducts: (order.pendingProducts as any[]) ?? [] },
      );
      couponId = auto.autoCouponId ?? null;
      couponReservedUnits = couponId && couponId === order.autoCouponId ? order.autoCouponReservedUnits ?? 0 : 0;
      couponEffectiveUsage = auto.autoEffectiveUsage;
      couponQualifyingSlots = auto.ageQualifyingSlots;
      voucherId = null;
      discount = auto.newDiscount;
      autoSlot = { ...stackedAutoData(null), ...extraAutoData(auto.extraAutoCoupons) };
    } else {
      // Sem código — remover cupom/voucher existente
      couponId = null;
      voucherId = null;
      discount = 0;
    }

    // Reserva de uso único do voucher: claim do novo (se houver) + liberação do anterior em
    // troca/remoção/aplicação de cupom. `voucherId` null aqui já libera a reserva deste pedido.
    // Indisponível → rejeição SUAVE (cai no catch → couponRejected).
    if (!(await this.reserveVoucherForOrder(w, order, voucherId))) {
      throw new AppUnprocessableException(
        'VOUCHER_UNAVAILABLE',
        'Este voucher já está sendo usado em outro pedido.',
      );
    }

    const priced = this.priceAfterPatch(order, Math.max(0, order.totalAmount - discount));

    const updated = await w.order.update({
      where: { id: orderId },
      data: {
        couponId,
        // Reserva de uso do cupom: `granted` no caminho manual (já gravado pelo claim, reescrito
        // aqui por consistência) ou 0 ao remover/trocar (voucher/sem código) — libera a reserva.
        couponReservedUnits,
        ...autoSlot,
        voucherId,
        discount,
        ...priced,
        updatedAt: new Date(),
      },
      include: ORDER_INCLUDE,
    });

    const shaped = orderShape(updated, discount, undefined, couponEffectiveUsage, couponFixedPerUnit, couponQualifyingSlots);
    return {
      ...shaped,
      appliedDiscount: {
        type: couponId ? 'coupon' : voucherId ? 'voucher' : null,
        // Acumulado: o orderShape já aplica o teto por ingresso (nunca negativo).
        discount: shaped.discount,
      },
    };
    } catch (e) {
      // Falha de validação de cupom/voucher → não quebra o fluxo: devolve o pedido
      // INALTERADO + o motivo, pro front exibir o aviso e seguir o checkout.
      if (e instanceof AppUnprocessableException) {
        const resp = e.getResponse() as { code?: string; message?: string };
        return {
          ...orderShape(order),
          couponRejected: {
            code: resp?.code ?? 'COUPON_REJECTED',
            reason: resp?.message ?? 'Cupom não pôde ser aplicado',
          },
        };
      }
      throw e;
    }
  }

  // ── 4. patchProducts ──────────────────────────────────────────────────────

  async patchProducts(
    userId: string,
    orderId: string,
    dto: PatchProductsDto,
  ): Promise<Record<string, any>> {
    const order = await this.findOrderForWrite(userId, orderId);
    this.assertPending(order);

    const w: any = this.prisma.getWriteClient();
    const r: any = this.prisma.getReadClient();

    const participants = (order.pendingParticipants as any[] | null) ?? [];
    const validEmails = new Set(participants.map((p: any) => p.email?.toLowerCase()));
    const reservedTickets = (order.reservedTickets as any[]) ?? [];

    // Produto precisa estar vinculado ao INGRESSO do participante (não só ao evento): sem isso
    // dava para pôr no pedido um kit incluso (grátis) de outro ingresso, ou manter um kit
    // desvinculado no meio da compra. Slot posicional = mesma regra do finalize.
    const slotTicketIds: string[] = reservedTickets.flatMap((rt: any) =>
      Array(rt?.quantity ?? 0).fill(rt.ticketId),
    );
    const ticketByEmail = buildParticipantTicketMap(reservedTickets, participants);
    const ticketLinks: { ticketId: string; productId: string }[] = dto.products.length
      ? await w.ticketProduct.findMany({
          where: { ticketId: { in: [...new Set(slotTicketIds)] } },
          select: { ticketId: true, productId: true },
        })
      : [];
    const linkedToTicket = new Set(ticketLinks.map((l) => `${l.ticketId}:${l.productId}`));

    // Recalculate product subtotal validando produtos e participantes.
    // Enriquecemos cada item com `unitPrice` calculado para gravar no JSON
    // pendingProducts — é o snapshot do preço usado por patchParticipants e por
    // helpers como computePendingProductsSubtotal (que leem p.unitPrice direto).
    // Sem isso, qualquer recálculo de totalAmount posterior zera os produtos.
    let productsSubtotal = 0;
    const enrichedProducts: any[] = [];
    // Rótulo amigável por variação (p/ mensagem de "esgotado" no hold).
    const variationLabels = new Map<string, string>();
    for (const item of dto.products) {
      if (!validEmails.has(item.participantEmail.toLowerCase())) {
        throw new UnprocessableEntityException(
          `E-mail "${item.participantEmail}" não pertence a nenhum participante deste pedido.`,
        );
      }

      const product = await w.product.findUnique({
        where: { id: item.productId },
        include: { variations: true, variationGroups: true },
      });
      if (!product) throw new NotFoundException(`Produto ${item.productId} não encontrado`);
      // Escopo por evento: sem esta checagem dava pra injetar produto de OUTRO
      // evento no pedido (entrava no subtotal, na base de desconto, virava
      // RegistrationProduct e segurava estoque do evento alheio).
      if (product.eventId !== order.eventId) {
        throw new UnprocessableEntityException(
          `Produto "${product.name}" não pertence ao evento deste pedido.`,
        );
      }
      const participantTicketId =
        typeof item.participantIndex === 'number'
          ? slotTicketIds[item.participantIndex]
          : ticketByEmail.get(item.participantEmail.toLowerCase());
      if (!participantTicketId || !linkedToTicket.has(`${participantTicketId}:${product.id}`)) {
        throw new UnprocessableEntityException(
          `Produto "${product.name}" não está disponível para o ingresso deste participante.`,
        );
      }

      // Kit com várias variações: `variationIds` (1 opção por variação); `variationId` = legado.
      const selection = resolveVariationSelection(product, normalizeVariationIds(item));
      if (selection.error !== undefined) {
        throw new UnprocessableEntityException(selection.error);
      }
      const chosen: any[] = selection.variations;
      const unitPrice = resolveProductUnitPrice(product, pickPricingVariation(chosen));
      productsSubtotal += unitPrice * item.quantity;
      // Segura estoque de CADA opção escolhida com estoque LIMITADO (stock > 0).
      // TODO produto segura agora (inclusive incluso+obrigatório — holdsStock=true);
      // ilimitado (stock=0) nunca segura. A marca persiste no JSON p/ release no
      // cancel/expire e é congelada no productSnapshot (estorno/chargeback).
      const heldVariationIds = holdsStock(product)
        ? chosen.filter((v) => (v.stock ?? 0) > 0).map((v) => v.id as string)
        : [];
      for (const v of chosen) {
        if (heldVariationIds.includes(v.id)) variationLabels.set(v.id, `${product.name} — ${v.name}`);
      }
      const variationIds = chosen.map((v) => v.id as string);
      const stockHeld = heldVariationIds.length > 0;
      enrichedProducts.push({
        productId: item.productId,
        variationIds,
        // Legado (pedidos/leitores antigos) = 1ª opção.
        variationId: variationIds[0] ?? null,
        heldVariationIds,
        quantity: item.quantity,
        participantEmail: item.participantEmail,
        // Índice do slot (participante↔ingresso). Persistido p/ o finalize vincular o
        // produto à inscrição certa mesmo com e-mail duplicado (mesma pessoa em 2 slots).
        // null quando o cliente não envia (payload legado) → finalize usa o e-mail.
        participantIndex:
          typeof item.participantIndex === 'number' ? item.participantIndex : null,
        unitPrice,
        stockHeld,
      });
    }

    if (
      this.unchangedWhilePaymentPending(
        order,
        productSelectionKey(enrichedProducts) !== productSelectionKey(order.pendingProducts as any[]),
      )
    ) {
      return orderShape(order);
    }

    const ticketsSubtotal = reservedTickets.reduce(
      (sum: number, rt: any) => sum + rt.unitPrice * rt.quantity,
      0,
    );
    const totalAmount = ticketsSubtotal + productsSubtotal;

    // ── Cupons automáticos (QUANTITY/AGE) ──────────────────────────────────
    // FONTE ÚNICA (evaluateAutoCoupons), compartilhada com PATCH /participants.
    const {
      autoCouponId,
      autoEffectiveUsage,
      shouldRemoveAgeCoupon,
      shouldRemoveQuantityCoupon,
      ageQualifyingSlots,
      newDiscount,
      stackedAutoCouponId,
      stackedAutoDiscount,
      extraAutoCoupons,
    } = await this.evaluateAutoCoupons(order, participants, reservedTickets, ticketsSubtotal, productsSubtotal, { pendingProducts: enrichedProducts });

    const priced = this.priceAfterPatch(order, Math.max(0, totalAmount - newDiscount));

    // Hold de estoque das variações (opcional/não-incluso, limitado). Atômico: libera os holds
    // do estado ANTERIOR (pode ser re-chamada da rota) e readquire os novos; se alguma variação
    // estiver esgotada, a transação inteira faz rollback e nada é cobrado/reservado.
    const sumHeldByVariation = (items: any[]): Map<string, number> => {
      const m = new Map<string, number>();
      for (const it of items ?? []) {
        // heldVariationIds (pedido novo) ou stockHeld + variationId (pedido antigo).
        for (const id of heldVariationIdsOf(it)) {
          m.set(id, (m.get(id) ?? 0) + (it.quantity ?? 1));
        }
      }
      return m;
    };
    const oldHeld = sumHeldByVariation((order.pendingProducts as any[] | null) ?? []);
    const newHeld = sumHeldByVariation(enrichedProducts);

    const updated = await w.$transaction(async (tx: any) => {
      // 1. Libera holds anteriores (LEAST garante que não ultrapasse o limite).
      for (const [variationId, qty] of oldHeld) {
        await releaseVariationHold(tx, variationId, qty);
      }
      // 2. Adquire os novos holds; 0 linhas = esgotado → rollback.
      for (const [variationId, qty] of newHeld) {
        const affected = await acquireVariationHold(tx, variationId, qty);
        if (affected === 0) {
          const label = variationLabels.get(variationId) ?? 'produto selecionado';
          throw new UnprocessableEntityException(
            `Estoque insuficiente para "${label}". Reduza a quantidade ou escolha outra opção.`,
          );
        }
      }
      // 3. Persiste o pedido (stockHeld já vai no JSON pra release futuro no cancel/expire).
      return tx.order.update({
        where: { id: orderId },
        data: {
          pendingProducts: enrichedProducts,
          totalAmount,
          discount: newDiscount,
          ...priced,
            ...(autoCouponId && { couponId: autoCouponId }),
          ...((shouldRemoveQuantityCoupon || shouldRemoveAgeCoupon) && { couponId: null }),
          ...stackedAutoData(stackedAutoCouponId, stackedAutoDiscount),
          ...extraAutoData(extraAutoCoupons),
          updatedAt: new Date(),
        },
        include: ORDER_INCLUDE,
      });
    });
    return orderShape(
      updated,
      newDiscount > 0 ? newDiscount : undefined,
      { couponAutoRemoved: shouldRemoveQuantityCoupon || shouldRemoveAgeCoupon },
      autoEffectiveUsage,
      undefined,
      ageQualifyingSlots,
    );
  }

  // ── 5. patchBillingAddress ────────────────────────────────────────────────

  async patchBillingAddress(
    userId: string,
    orderId: string,
    dto: PatchBillingAddressDto,
  ): Promise<Record<string, any>> {
    const order = await this.findOrderForWrite(userId, orderId);
    this.assertPending(order);

    const b = dto.billingAddress;
    const w: any = this.prisma.getWriteClient();
    const updated = await w.order.update({
      where: { id: orderId },
      data: {
        billingCountry: b.country ?? null,
        billingPostalCode: b.postalCode,
        billingStateUf: b.stateUf,
        billingStreet: b.street,
        billingNumber: b.number,
        billingComplement: b.complement ?? null,
        billingNeighborhood: b.neighborhood ?? null,
        billingCity: b.city,
        updatedAt: new Date(),
      },
      include: ORDER_INCLUDE,
    });

    // Espelha o endereço de cobrança no perfil do DONO do pedido
    // (`updated.userId`, não o caller — admin pode editar em nome de terceiro
    // via `findOrderForWrite`). O `billingStateUf` mapeia para `user.state`;
    // os demais campos têm correspondência 1:1 com as colunas do perfil.
    //
    // IMPORTANTE: NUNCA sincronizar `country` do billing pro User. country no
    // User representa NACIONALIDADE (escolhida no cadastro/checkout), nao pais
    // do endereço de cobrança. Um argentino comprando no BR (endereço de cobrança
    // brasileiro) nao pode ter conta convertida pra Brasil — quebra formatação
    // de telefone, label de documento (CPF vs Documento), etc.
    //
    // Best-effort: persistir o billing é o caminho crítico do checkout; uma
    // falha aqui (improvável — colunas sem constraints) não deve abortar o
    // pedido. Só incluímos campos com valor não-vazio para nunca apagar dado
    // já existente no perfil (complement/neighborhood são opcionais).
    const profileAddress: Record<string, string> = {};
    if (b.stateUf?.trim()) profileAddress.state = b.stateUf.trim();
    if (b.city?.trim()) profileAddress.city = b.city.trim();
    if (b.postalCode?.trim()) profileAddress.postalCode = b.postalCode.trim();
    if (b.street?.trim()) profileAddress.street = b.street.trim();
    if (b.number?.trim()) profileAddress.number = b.number.trim();
    if (b.complement?.trim()) profileAddress.complement = b.complement.trim();
    if (b.neighborhood?.trim())
      profileAddress.neighborhood = b.neighborhood.trim();

    if (Object.keys(profileAddress).length > 0) {
      try {
        await w.user.update({
          where: { id: updated.userId },
          data: profileAddress,
        });
      } catch (err) {
        this.logger.warn(
          `Falha ao sincronizar endereço no perfil (user=${updated.userId}, order=${orderId}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    return orderShape(updated);
  }

  // ── 6. pay ────────────────────────────────────────────────────────────────

  /**
   * Wrapper de idempotência do pagamento. O check de cache + gravação do resultado não são
   * atômicos — sem o LOCK (SET NX), dois `pay` simultâneos com a MESMA Idempotency-Key
   * passavam ambos pelo check vazio e chamavam a Cielo DUAS vezes (dupla autorização no
   * cartão; QR PIX órfão). O lock garante exatamente UMA execução por chave por vez; o
   * concorrente recebe 409 e o front re-tenta/aguarda (o resultado cacheado atende o retry).
   */
  async pay(
    userId: string,
    orderId: string,
    idempotencyKey: string | undefined,
    dto: PayOrderDto,
  ): Promise<Record<string, any>> {
    // Escopa a chave por usuário+pedido. A chave crua vinha direto do cliente e era
    // GLOBAL no Redis: colisão entre usuários devolvia o body cacheado de OUTRO
    // pedido (QR PIX/transactionId alheios) sem cobrar, e a mesma chave reusada em
    // dois pedidos do mesmo usuário pulava a cobrança do segundo silenciosamente.
    if (idempotencyKey) {
      idempotencyKey = `${userId}:${orderId}:${idempotencyKey}`;
    }
    // 6.1 Idempotency check (resposta cacheada de uma execução anterior)
    if (idempotencyKey) {
      const cached = await this.redisService.getIdempotencyResult(idempotencyKey);
      if (cached) {
        this.logger.log(`Idempotent pay: returning cached response for key ${idempotencyKey}`);
        return cached.body;
      }
      // 6.1b Lock atômico por chave — fail-open se Redis indisponível.
      const locked = await this.redisService.acquireIdempotencyLock(idempotencyKey);
      if (!locked) {
        throw new AppConflictException(
          'PAYMENT_IN_PROGRESS',
          'Já existe um pagamento em processamento para esta chave — aguarde a resposta.',
        );
      }
    }

    try {
      return await this.executePay(userId, orderId, idempotencyKey, dto);
    } finally {
      // Libera SEMPRE (sucesso ou falha). No sucesso o resultado já está cacheado, então
      // um retry posterior nem chega ao lock; na falha o usuário pode tentar de novo.
      if (idempotencyKey) {
        await this.redisService.releaseIdempotencyLock(idempotencyKey);
      }
    }
  }

  private async executePay(
    userId: string,
    orderId: string,
    idempotencyKey: string | undefined,
    dto: PayOrderDto,
  ): Promise<Record<string, any>> {
    const r: any = this.prisma.getReadClient();
    const w: any = this.prisma.getWriteClient();

    // 6.2 Ownership check
    // PRIMARY (write client): o pay COBRA com base no que lê aqui (ticketsSubtotal/finalTotal
    // recalculados de order.reservedTickets). Ler da RÉPLICA defasada cobrava a quantidade
    // ANTIGA (ex.: 3 ingressos) mesmo após o cliente ter removido um slot (primary = 2) — o
    // finalize roda em tx no primary e criava só 2 inscrições → cobrança divergente das inscrições.
    const order = await w.order.findUnique({
      where: { id: orderId },
      include: ORDER_INCLUDE,
    });
    if (!order) throw new NotFoundException('Pedido não encontrado');
    if (order.userId !== userId && !await this.isAdminUser(userId)) {
      throw new NotFoundException('Pedido não encontrado');
    }

    // 6.3 Status + expiry check
    if (
      order.status !== 'PENDING' ||
      (order.expiresAt && new Date() > new Date(order.expiresAt))
    ) {
      throw new AppConflictException(
        'ORDER_NOT_PENDING',
        'Pedido não está mais pendente ou expirou',
      );
    }

    // 6.4 Billing address required
    if (!order.billingPostalCode || !order.billingStreet || !order.billingCity) {
      throw new AppUnprocessableException(
        'BILLING_ADDRESS_REQUIRED',
        'Endereço de cobrança é obrigatório',
      );
    }

    // 6.5 Participants required
    if (!order.pendingParticipants || (order.pendingParticipants as any[]).length === 0) {
      throw new AppUnprocessableException(
        'PARTICIPANTS_REQUIRED',
        'Dados dos participantes são obrigatórios',
      );
    }

    const reservedTickets = order.reservedTickets as any[];
    const participants = order.pendingParticipants as any[];

    // 6.5b Todos os slots preenchidos. No modelo de reserva FIXA, slots não preenchidos ficam
    // como objetos vazios ({}) em pendingParticipants — pagar assim criaria inscrição "em branco".
    // Um slot está preenchido se tem qualquer dado identificador (nome/email/documento).
    const reservedUnits = reservedTickets.reduce((sum: number, rt: any) => sum + (rt.quantity ?? 0), 0);
    const filledCount = participants.filter(
      (p: any) => !!(p && (p.email || p.name || p.documentNumber || p.cpf)),
    ).length;
    if (filledCount < reservedUnits) {
      throw new AppUnprocessableException(
        'INCOMPLETE_PARTICIPANTS',
        `Preencha os dados de todos os ${reservedUnits} participante(s) antes de pagar (${filledCount} preenchido(s)).`,
      );
    }

    // 6.6 Calculate final total
    const ticketsSubtotal = reservedTickets.reduce(
      (sum: number, rt: any) => sum + rt.unitPrice * rt.quantity,
      0,
    );
    let productsSubtotal = 0;
    const pendingProducts = order.pendingProducts as any[] | null;
    // Itens com preço LIVE recalculado + participantEmail preservado — base do escopo de
    // produtos por ingresso (applyToProducts). Usa o MESMO preço que entra no preDiscountTotal.
    const pricedPendingProducts: any[] = [];
    if (pendingProducts?.length) {
      for (const item of pendingProducts) {
        const product = await r.product.findUnique({
          where: { id: item.productId },
          include: { variations: true },
        });
        if (product) {
          const ids = normalizeVariationIds(item);
          const chosen = product.variations.filter((v: any) => ids.includes(v.id));
          const unitPrice = resolveProductUnitPrice(product, pickPricingVariation(chosen));
          productsSubtotal += unitPrice * item.quantity;
          pricedPendingProducts.push({ ...item, unitPrice });
        }
      }
    }
    // Mapa email→ingresso (posicional) reutilizado pelos escopos de produto do cupom/voucher.
    const participantTicketMap = buildParticipantTicketMap(reservedTickets, participants);

    const preDiscountTotal = ticketsSubtotal + productsSubtotal;

    // 6.7 Apply coupon/voucher (mutually exclusive)
    if (dto.couponCode && dto.voucherCode) {
      throw new AppUnprocessableException(
        'DISCOUNT_CONFLICT',
        'Não é possível usar cupom e voucher ao mesmo tempo',
      );
    }

    // Fall back to coupon/voucher already applied via PATCH /coupon, so the frontend
    // doesn't need to re-send the code on every pay attempt.
    // Quando ambos coexistem (desconto combinado: cupom em alguns ingressos + voucher nos restantes),
    // carrega os dois códigos independentemente.
    const effectiveCouponCode: string | undefined = dto.couponCode ?? (
      order.couponId && (order.coupon as any)?.couponType === 'DISCOUNT'
        ? (order.coupon as any)?.code
        : undefined
    );
    const effectiveVoucherCode: string | undefined = dto.voucherCode ?? (
      order.voucherId
        ? (order.voucher as any)?.code
        : undefined
    );

    let couponDiscount = 0;
    let couponId: string | undefined;
    // Flag do cupom efetivamente aplicado neste pagamento: indica se o desconto
    // incidiu também sobre os produtos adicionais (kits/extras). Capturada aqui
    // (do objeto cupom já carregado, sem query extra) para congelar a intenção
    // histórica no snapshot e no metadata do pagamento — o organizador pode
    // alterar `applyToProducts` do cupom após a venda, e o recibo deve refletir
    // o que valeu no momento da compra.
    let couponAppliedToProducts = false;
    let voucherDiscount = 0;
    let voucherId: string | undefined;
    // Mesma semântica de couponAppliedToProducts, para o voucher: o ingresso grátis
    // cobriu também os produtos adicionais. Congelada no snapshot/metadata do pagamento.
    let voucherAppliedToProducts = false;
    // IDs dos tickets cobertos pelo cupom — usado pelo bloco do voucher para cobrir o restante
    let couponApplicableTicketIds: Set<string> | undefined;
    // Acúmulo (regra 2026-10-02): manual aplicado + cupom automático na posição acumulada.
    let manualCoupon: any;
    let manualUsage = 0;
    let autoCoupon: any;
    let autoDiscountPay = 0;
    // Automáticos além do principal (sem ingresso em comum com ele): valem junto.
    const extraAutoPay: Array<{ coupon: any; discount: number }> = [];
    // Pedido sem extra nenhum não gasta query na sincronização do fim do bloco de cupons.
    let syncExtraAutoCoupons = (order.extraAutoCoupons?.length ?? 0) > 0;

    if (effectiveCouponCode) {
      // Cupom com código (DISCOUNT type)
      const coupon = await r.coupon.findFirst({
        where: {
          eventId: order.eventId,
          code: effectiveCouponCode.toUpperCase().trim(),
          status: 'ACTIVE',
          deletedAt: null,
        },
      });
      if (coupon && (!coupon.expiryDate || new Date(coupon.expiryDate) > new Date())) {
        let applicableTicketsPay = reservedTickets;
        if (coupon.appliesTo && coupon.appliesTo !== 'all') {
          const allowedIds = parseAppliesToArray(coupon.appliesTo);
          applicableTicketsPay = reservedTickets.filter((rt: any) => allowedIds.includes(rt.ticketId));
        }
        couponApplicableTicketIds = new Set(applicableTicketsPay.map((rt: any) => rt.ticketId));

        // Lista de documento POR PARTICIPANTE (mesma regra do patchCoupon): só os
        // participantes elegíveis recebem o desconto; nenhum elegível → cupom NÃO aplica.
        // Recalculado aqui (momento decisivo do dinheiro) — não confia só no patchCoupon.
        // SÓ DISCOUNT é gateado por CPF (QUANTITY/AGE não usam lista de documento).
        let docEligibleCount: number | undefined;
        if (coupon.cpfListStatus === 'ENABLED' && coupon.couponType === 'DISCOUNT') {
          const totalUnitsPay = reservedTickets.reduce((s: number, rt: any) => s + (rt.quantity ?? 0), 0);
          docEligibleCount = computeDocEligibleSlots(participants, coupon.documentList, coupon.cpfList, totalUnitsPay).length;
          if (docEligibleCount === 0) {
            // Sem participante elegível → não aplica o cupom (couponId/desconto ficam vazios).
            applicableTicketsPay = [];
          }
        }

        if (applicableTicketsPay.length > 0) {
          const applicableQty = applicableTicketsPay.reduce((s: number, rt: any) => s + rt.quantity, 0);
          // Unidades que o cupom cobriria ignorando o limite (cap natural por
          // ingressos aplicáveis e participantes elegíveis pela lista de documento).
          const desiredUnits = docEligibleCount != null
            ? Math.min(applicableQty, docEligibleCount)
            : applicableQty;
          // Momento decisivo do dinheiro: RESERVA atômica das unidades sob row-lock do cupom.
          // `granted` = min(desejado, disponível) já descontando reservas de outros pedidos
          // ativos — impede ultrapassar o `maxUsage` sob concorrência (PIX/cartão simultâneos).
          // 0 → cupom esgotado: não aplica (couponId/desconto ficam vazios).
          const effectiveUsage = await claimCouponUnits(w, coupon.id, orderId, desiredUnits);
          if (effectiveUsage > 0) {
            // applyToProducts SÓ nos produtos dos participantes cujo ingresso o cupom cobre
            // (couponApplicableTicketIds), via mapa email→ingresso — não em todos os produtos.
            const productsExtraPay = coupon.applyToProducts
              ? computeApplicableProductsSubtotal(pricedPendingProducts, participantTicketMap, couponApplicableTicketIds)
              : 0;
            couponDiscount = computePartialCouponDiscount(applicableTicketsPay, coupon.type, coupon.value, effectiveUsage, productsExtraPay);
            couponId = coupon.id;
            couponAppliedToProducts = coupon.applyToProducts;
            manualCoupon = coupon;
            manualUsage = effectiveUsage;
          }
        }
      }
    }

    // Cupons automáticos (QUANTITY / AGE) — sem código. Regra de 2026-09-30: vale o que MAIS
    // desconta (empate → o já aplicado no pedido, senão o 1º criado), avaliado com a MESMA
    // função do display (`evaluateAutoCouponCandidate`), mas ESTRITO: slot sem birthDate NÃO
    // recebe AGE no commit. O limite de uso vem da RESERVA atômica (row-lock), não do contador:
    // percorre o ranking e fica com o 1º que conseguir reservar (esgotado → próximo).
    // Com cupom MANUAL aplicado o auto também roda (acúmulo), mas reserva na posição 'auto'
    // e fica em variáveis próprias — não troca o couponId/couponDiscount do manual.
    const stacking = !!manualCoupon;
    if ((!couponId || stacking) && !effectiveVoucherCode) {
      const autoCoupons = await w.coupon.findMany({
        where: {
          eventId: order.eventId,
          status: 'ACTIVE',
          deletedAt: null,
          couponType: { in: ['QUANTITY', 'AGE'] },
          OR: [{ expiryDate: null }, { expiryDate: { gt: new Date() } }],
        },
        orderBy: { createdAt: 'asc' }, // desempate "1º criado", igual ao display
      });

      // applyToProducts SÓ nos produtos dos participantes cujo ingresso o cupom cobre.
      const productsExtraPay = (appliesTo: string | null | undefined) =>
        computeApplicableProductsSubtotal(
          pricedPendingProducts,
          participantTicketMap,
          resolveApplicableTicketIds(appliesTo, reservedTickets),
        );
      const candidates: AutoCouponCandidate[] = autoCoupons
        // Mesma regra do display: com manual, o automático perde as categorias dele (ORDER_INCLUDE traz os ingressos).
        .map((coupon: any) => (stacking ? autoCouponScopeWithManual(coupon, manualCoupon?.appliesTo, reservedTickets.map((rt: any) => rt.ticketId), order.event?.tickets) : coupon))
        .filter((coupon: any) => coupon != null)
        .map((coupon: any) =>
          this.evaluateAutoCouponCandidate(coupon, {
            order, participants, reservedTickets, ticketsSubtotal, productsSubtotal,
            productsExtraFor: productsExtraPay, lenient: false, capByUsageCount: false,
          }),
        )
        .filter((c: AutoCouponCandidate | null): c is AutoCouponCandidate => c != null);

      // Só competem cupons que cobrem o mesmo ingresso: o ranking é percorrido reservando; o 1º
      // reservado é o principal e os seguintes, sem ingresso em comum, viram extras. Mesma regra
      // do `selectAutoCoupons`, mas um cupom esgotado não ocupa os ingressos dele.
      const takenTicketIds = new Set<string>();
      const autoUnits: any[][] = [];
      let primaryAutoClaimed = false;
      for (const cand of rankAutoCouponCandidates(candidates, stacking ? order.autoCouponId : order.couponId)) {
        if (cand.coveredTicketIds.some((id) => takenTicketIds.has(id))) continue;
        // QUANTITY: all-or-nothing (1 uso/pedido). AGE: N unidades; reserva parcial
        // (limite quase esgotado) desconta só as unidades concedidas.
        syncExtraAutoCoupons ||= primaryAutoClaimed;
        const granted = primaryAutoClaimed
          ? await claimExtraAutoCouponUnits(w, cand.coupon.id, orderId, cand.units)
          : await claimCouponUnits(w, cand.coupon.id, orderId, cand.units, stacking ? 'auto' : 'primary');
        if (granted <= 0) continue;
        cand.coveredTicketIds.forEach((id) => takenTicketIds.add(id));
        const grantedSlots = (cand.ageSlots ?? []).slice(0, granted);
        const candDiscount = cand.coupon.couponType === 'AGE' && granted < cand.units
          ? computeSlotsCouponDiscount(
            reservedTickets, grantedSlots, cand.coupon.type, cand.coupon.value,
            cand.coupon.applyToProducts ? productsExtraPay(cand.coupon.appliesTo) : 0,
          )
          : cand.discount;
        const isAge = cand.coupon.couponType === 'AGE';
        autoUnits.push(distributeDiscount(reservedTickets, candDiscount, isAge ? granted : undefined,
          cand.coupon.type === 'FIXED' ? cand.coupon.value : undefined, isAge ? grantedSlots : undefined, cand.coupon.appliesTo));
        if (primaryAutoClaimed) {
          extraAutoPay.push({ coupon: cand.coupon, discount: candDiscount });
        } else if (stacking) {
          autoCoupon = cand.coupon;
          autoDiscountPay = candDiscount;
        } else {
          couponDiscount = candDiscount;
          couponId = cand.coupon.id;
          couponAppliedToProducts = cand.coupon.applyToProducts;
        }
        primaryAutoClaimed = true;
      }
      if (stacking && autoCoupon) {
        // Soma por ingresso capada no preço (nunca negativo): o que passar sai do manual.
        const { overflow } = mergeStackedUnits(
          sumUnitDiscounts(autoUnits),
          distributeDiscount(reservedTickets, couponDiscount, manualUsage,
            manualCoupon.type === 'FIXED' ? manualCoupon.value : undefined, undefined, manualCoupon.appliesTo),
          // Manual sobre o valor já descontado pelo automático (regra 2026-10-05).
          manualCoupon.type === 'PERCENTAGE' ? manualCoupon.value : undefined,
        );
        couponDiscount = Math.max(0, couponDiscount - overflow);
      }
      // Acumulado sem auto concedido (nenhum elegível/esgotado): libera a posição.
      if (stacking && !autoCoupon && order.autoCouponReservedUnits) await releaseCouponByOrder(w, orderId, 'auto');
    }
    // Sincroniza os extras com o que foi reservado agora (retentativa de pagamento, voucher,
    // cupom esgotado): linha fora da lista sai e libera a própria reserva.
    if (syncExtraAutoCoupons) {
      await w.orderExtraAutoCoupon.deleteMany({
        where: { orderId, couponId: { notIn: extraAutoPay.map((e) => e.coupon.id) } },
      });
      for (const e of extraAutoPay) {
        await w.orderExtraAutoCoupon.update({
          where: { orderId_couponId: { orderId, couponId: e.coupon.id } },
          data: { discount: e.discount },
        });
      }
    }
    const extraAutoDiscountPay = sumDiscounts(extraAutoPay);
    // Campos da posição acumulada a gravar nas atualizações do pagamento (só no acúmulo).
    const stackedPayData = stacking
      ? { autoCouponId: autoCoupon?.id ?? null, autoDiscount: autoCoupon ? autoDiscountPay : null }
      : {};

    if (effectiveVoucherCode) {
      const voucher = await r.voucher.findUnique({
        where: { code: effectiveVoucherCode.toUpperCase().trim() },
      });
      if (
        voucher &&
        voucher.eventId === order.eventId &&
        voucher.status === 'ACTIVE' &&
        (!voucher.expiryDate || new Date(voucher.expiryDate) > new Date())
      ) {
        // Lista de documento POR PARTICIPANTE (mesma regra do patchCoupon): o ingresso
        // grátis só cai na unidade de um participante elegível. Nenhum elegível → voucher
        // NÃO aplica. Recalculado aqui (momento decisivo do dinheiro).
        let voucherEligibleSlots: Set<number> | undefined;
        let cpfBlocked = false;
        if (voucher.cpfListStatus === 'ENABLED') {
          const totalUnitsPay = reservedTickets.reduce((s: number, rt: any) => s + (rt.quantity ?? 0), 0);
          const slots = computeDocEligibleSlots(participants, voucher.documentList, voucher.cpfList, totalUnitsPay);
          if (slots.length === 0) cpfBlocked = true;
          else voucherEligibleSlots = new Set(slots);
        }
        if (!cpfBlocked) {
          // Voucher = 1 ingresso grátis (a unidade aplicável mais cara), nunca todos.
          // Resolve a cobertura PRIMEIRO — o slot coberto (`qualifyingSlot`) define de qual
          // participante vêm os produtos no escopo de applyToProducts.
          const cov = couponApplicableTicketIds && couponApplicableTicketIds.size > 0
            // Combinado: voucher cobre 1 ingresso entre os NÃO cobertos pelo cupom
            // (0 se nenhum sobrar — o cupom já cobre tudo; não erra no pay).
            ? resolveVoucherCoverage(reservedTickets, voucher.appliesTo, couponApplicableTicketIds, voucherEligibleSlots)
            : resolveVoucherCoverage(reservedTickets, voucher.appliesTo, undefined, voucherEligibleSlots);
          if (!(couponApplicableTicketIds && couponApplicableTicketIds.size > 0) && !cov.hasApplicable) {
            throw new AppUnprocessableException(
              'VOUCHER_NOT_APPLICABLE',
              'Voucher não aplicável aos ingressos do pedido',
            );
          }
          // applyToProducts: cobre também os produtos — SÓ os do participante do ingresso coberto
          // (slot `qualifyingSlot`). Entra NO MÁXIMO uma vez: se o cupom já incluiu os produtos
          // (combinado), o voucher não soma de novo (evita double-count). Espelha o cupom.
          const voucherProductsExtra =
            voucher.applyToProducts && !couponAppliedToProducts
              ? computeSlotParticipantProductsSubtotal(pricedPendingProducts, participants, cov.qualifyingSlot)
              : 0;
          voucherDiscount = cov.discount + voucherProductsExtra;
          // Reserva de uso único: claim ATÔMICO ANTES de cobrar (o bloco do voucher roda antes
          // da chamada à Cielo). Se o voucher já está reservado por outro pedido ativo, NÃO
          // aplicamos o desconto — espelha o recheck de status logo acima e evita cobrar/finalizar
          // com um voucher indisponível (o consumo no finalize abortaria a tx pós-captura).
          const voucherReservedUntil =
            (order.expiresAt as Date | null) ?? new Date(Date.now() + VOUCHER_RESERVATION_FALLBACK_MS);
          if (await claimVoucher(w, voucher.id, orderId, voucherReservedUntil)) {
            voucherId = voucher.id;
            voucherAppliedToProducts = voucher.applyToProducts;
          } else {
            voucherDiscount = 0;
          }
        }
      }
    }

    // Snapshot da taxa de serviço (participantFeePercent congelado no instante do pay):
    // se o admin alterar a config do evento depois, este pedido mantém o que foi cobrado.
    // Base de cálculo: (preDiscountTotal − descontos), em linha com a fórmula acordada
    //   ((ingresso − cupom/voucher) + produto) + % taxa de serviço
    // (ver computeServiceFee, computeFinalAmount e sessão 2026-05-11).
    const participantFeePercent: number =
      (order as any).event?.participantFeePercent ?? 0;
    // Snapshot da taxa do organizador (Podio↔organizador) no MESMO instante — congela a
    // alíquota usada no repasse/financeiro pra este pedido, mesmo que o evento mude depois.
    const organizerFeePercent: number =
      (order as any).event?.organizerFeePercent ?? 0;
    // Fix #12: cap do total de descontos para não ultrapassar o valor pré-desconto,
    // evitando feeBase negativo (e finalTotal negativo) quando cupom+voucher excedem o total.
    const totalDiscount = Math.min(couponDiscount + autoDiscountPay + extraAutoDiscountPay + voucherDiscount, preDiscountTotal);
    const feeBase = Math.max(0, preDiscountTotal - totalDiscount);
    const serviceFee = Math.round(feeBase * (participantFeePercent / 100));

    // finalTotal = (preDiscountTotal − descontos) + serviceFee. A taxa entra na cobrança
    // (Cielo recebe o valor completo) e é gravada em order.serviceFee como snapshot.
    const discountedTotal = feeBase + serviceFee;
    const pixDiscount = 0;
    const finalTotal = discountedTotal;
    // Fix #12: pedido grátis apenas quando feeBase=0 e os descontos não ultrapassam o total
    // (totalDiscount já é capado acima, então a condição é consistente).

    // Fragmento de auditoria de desconto para o metadata do pagamento. Persistido em
    // TODOS os métodos (PIX/cartão/débito), inclusive nas confirmações via webhook —
    // o webhook faz spread do metadata existente, então o campo sobrevive ao PAID.
    // Cada chave só aparece quando há o respectivo desconto (ausência = não aplicado);
    // evita gravar lixo e o strip de null do ResponseCompressionInterceptor não interfere.
    const discountMeta: Record<string, any> = {};
    if (couponId) discountMeta.coupon = { id: couponId, applyToProducts: couponAppliedToProducts, ...((autoCoupon || extraAutoPay.length > 0) && { discount: couponDiscount }) };
    if (autoCoupon) discountMeta.autoCoupon = { id: autoCoupon.id, discount: autoDiscountPay, applyToProducts: autoCoupon.applyToProducts };
    if (extraAutoPay.length > 0) {
      discountMeta.extraAutoCoupons = extraAutoPay.map((e) => ({ id: e.coupon.id, discount: e.discount, applyToProducts: e.coupon.applyToProducts }));
    }
    if (voucherId) discountMeta.voucher = { id: voucherId, applyToProducts: voucherAppliedToProducts };

    // Pedido grátis (voucher 100% ou cupom integral): não chama gateway, finaliza direto.
    // Cielo rejeita amount=0, então qualquer cobrança aqui falharia. Pulamos o gateway,
    // mantemos o método solicitado apenas para fins de relatório (amount=0).
    const isFreeOrder = finalTotal <= 0;

    // Whitelist de métodos por evento (tela financeira). Só vale quando HÁ cobrança:
    // pedido grátis pula o gateway, então o `method` é apenas nominal (relatório) e NÃO
    // deve ser barrado — antes, finalizar R$0 com PIX num evento que não aceita PIX dava
    // PAYMENT_METHOD_NOT_ACCEPTED indevidamente. Array vazio/ausente = aceita todos
    // (registro pré-migration / include sem event), igual aos eventos legados backfillados.
    const acceptedMethods: string[] = (order as any).event?.acceptedPaymentMethods ?? [];
    if (!isFreeOrder && acceptedMethods.length > 0 && !acceptedMethods.includes(dto.method)) {
      throw new AppUnprocessableException(
        'PAYMENT_METHOD_NOT_ACCEPTED',
        'Este evento não aceita esta forma de pagamento',
      );
    }

    // 6.8 Prepare payment data
    const user = await r.user.findUnique({
      where: { id: userId },
      select: { firstName: true, lastName: true, email: true },
    });

    // Identidade enviada ao Cielo (antifraude). Aceita CPF formatado/legacy
    // e o novo documentNumber+documentType. Se for passaporte ou ausente,
    // não setamos identity (Cielo aceita ausência).
    const firstParticipantDoc = resolveDocument(participants[0] ?? {});
    const firstCpf =
      firstParticipantDoc.type === DocumentType.CPF && firstParticipantDoc.clean
        ? firstParticipantDoc.clean
        : undefined;
    // Cielo limit: 50 chars. "order-" (6) + 8-char id slice (8) + "-" (1) + timestamp (13) = 28
    const merchantOrderId = `order-${orderId.replace(/-/g, '').slice(0, 8)}-${Date.now()}`;

    let cardData:
      | { number: string; holder: string; expiry: string; cvv: string; installments: number }
      | undefined;
    let cardTokenData:
      | { token: string; brand: string; holder?: string; securityCode?: string; installments: number }
      | undefined;
    let threedsData:
      | { cavv: string; eci: string; xid?: string; version?: string; referenceId?: string }
      | undefined;

    // Pedidos grátis pulam a validação de cartão — não há cobrança
    if (!isFreeOrder && dto.method === PaymentMethod.CREDIT_CARD) {
      if (dto.cardToken) {
        cardTokenData = {
          token: dto.cardToken.token,
          brand: dto.cardToken.brand,
          holder: dto.cardToken.holder,
          securityCode: dto.cardToken.securityCode,
          installments: dto.cardToken.installments ?? 1,
        };
      } else if (dto.card) {
        cardData = {
          number: dto.card.number,
          holder: dto.card.name,
          expiry: dto.card.expiry,
          cvv: dto.card.cvv,
          installments: dto.card.installments ?? 1,
        };
      } else {
        throw new AppUnprocessableException('CARD_REQUIRED', 'Card data or card token is required');
      }
    }

    if (!isFreeOrder && dto.method === PaymentMethod.DEBIT_CARD) {
      if (!dto.card) {
        throw new AppUnprocessableException('CARD_REQUIRED', 'Card data is required for debit card payments');
      }
      cardData = {
        number: dto.card.number,
        holder: dto.card.name,
        expiry: dto.card.expiry,
        cvv: dto.card.cvv,
        installments: 1,
      };
      if (dto.threeDs) {
        threedsData = {
          cavv: dto.threeDs.cavv,
          eci: dto.threeDs.eci,
          xid: dto.threeDs.xid,
          version: dto.threeDs.version ?? '2',
          referenceId: dto.threeDs.referenceId,
        };
      }
    }

    // 6.9 Call gateway (skipped para pedidos grátis — gateways rejeitam amount=0)
    let cieloResult: any;
    let paymentFailed = false;
    if (isFreeOrder) {
      cieloResult = {
        success: true,
        paymentId: null,
        cieloStatus: 'PaymentConfirmed',
        authorizationCode: null,
        proofOfSale: null,
        cardBrand: null,
      };
    } else {
    try {
      // ReturnUrl é montado para TODO débito (com 3DS via MPI ou sem). A Cielo exige
      // ReturnUrl nas transações de débito mesmo quando enviamos ExternalAuthentication
      // (o suporte Cielo apontou "ReturnUrl não enviado" no fluxo MPI). Por isso
      // SERVER_URL passa a ser obrigatório para qualquer débito.
      let debitReturnUrl: string | undefined;
      if (dto.method === PaymentMethod.DEBIT_CARD) {
        const serverUrl = (process.env.SERVER_URL ?? '').replace(/\/$/, '');
        if (!serverUrl || !serverUrl.startsWith('http')) {
          throw new AppUnprocessableException(
            'SERVER_URL_REQUIRED',
            'SERVER_URL environment variable must be set to a valid HTTP(S) URL for debit card (Cielo requires ReturnUrl)',
          );
        }
        debitReturnUrl = `${serverUrl}/api/v1/payments/3ds-callback?orderId=${orderId}`;
      }

      // Customer.Name é OBRIGATÓRIO no Cielo (erro 105 "Customer Name is required",
      // inclusive em PIX). O comprador pode estar sem firstName/lastName preenchidos
      // (ex.: conta criada por fluxo que não exige nome) — então caímos no nome do
      // 1º participante e, em último caso, num rótulo genérico, para nunca enviar vazio.
      const customerName =
        `${user?.firstName ?? ''} ${user?.lastName ?? ''}`.trim()
        || (participants[0]?.name ?? '').toString().trim()
        || 'Cliente';

      cieloResult = await this.cieloService.createPayment(
        finalTotal,
        'BRL',
        dto.method,
        merchantOrderId,
        {
          name: customerName,
          email: user?.email,
          identity: firstCpf,
          identityType: firstCpf ? 'CPF' : undefined,
        },
        cardData,
        cardTokenData,
        threedsData,
        debitReturnUrl,
      );
      if (!cieloResult.success) {
        paymentFailed = true;
      }
    } catch (err: any) {
      this.logger.warn(`Payment failed for order ${orderId}: ${err.message}`);
      paymentFailed = true;
      cieloResult = { success: false, error: err.message };
    }
    } // fim do else (não-free)

    // 6.10 Payment failed → retornar erro sem cancelar o pedido (usuário pode tentar novamente)
    if (paymentFailed) {
      const errBody = {
        error: true,
        code: 'PAYMENT_REFUSED',
        message: cieloResult.error || 'Pagamento recusado. Verifique os dados e tente novamente.',
      };
      throw new HttpException(errBody, 402);
    }

    // 6.11 PIX: extend expiry, create PENDING payment, return QR code
    // Para pedidos grátis pulamos o QR — vai direto pro finalize.
    if (dto.method === PaymentMethod.PIX && !isFreeOrder) {
      const newExpiresAt = new Date(Date.now() + RESERVATION_TTL_MINUTES * 60 * 1000);

      // Retry de PIX: o upsert abaixo SOBRESCREVE o transactionId com o novo
      // PaymentId, mas o QR antigo continuava pagável na Cielo. Se o cliente
      // pagasse o QR antigo (pixCode copiado antes do retry), o webhook não
      // casava nenhuma linha local (count=0, descartado como "idempotente") —
      // dinheiro capturado sem ingresso e sem estorno. Void best-effort do QR
      // anterior ANTES de registrar o novo fecha a janela.
      const prevPayment = await w.payment.findUnique({
        where: { orderId },
        select: { method: true, metadata: true },
      });
      const prevPixId = (prevPayment?.metadata as any)?.cieloPaymentId as string | undefined;
      if (
        prevPayment?.method === PaymentMethod.PIX &&
        prevPixId &&
        prevPixId !== cieloResult.paymentId
      ) {
        await this.cieloService.cancelPayment(prevPixId).catch((voidErr: any) => {
          this.logger.warn(
            `[PIX-RETRY] void do QR anterior ${prevPixId} falhou (order ${orderId}): ${voidErr?.message ?? voidErr} — QR antigo pode seguir pagável até expirar`,
          );
        });
      }

      await w.$transaction(async (tx: any) => {
        await tx.order.update({
          where: { id: orderId },
          data: {
            expiresAt: newExpiresAt,
            discount: couponDiscount + autoDiscountPay + extraAutoDiscountPay + voucherDiscount,
            serviceFee,
            participantFeePercent,
            organizerFeePercent,
            finalAmount: finalTotal,
            totalAmount: preDiscountTotal,
            ...(couponId && { couponId }),
            ...stackedPayData,
            ...(voucherId && { voucherId }),
            updatedAt: new Date(),
          },
        });

        await tx.payment.upsert({
          where: { orderId },
          create: {
            orderId,
            userId,
            method: dto.method,
            status: PaymentStatus.PENDING,
            amount: finalTotal,
            transactionId: cieloResult.paymentId ?? null,
            metadata: {
              cieloPaymentId: cieloResult.paymentId,
              qrCode: cieloResult.qrCode,
              pixCode: cieloResult.pixCode,
              expiresAt: cieloResult.expiresAt?.toISOString() ?? null,
              ...discountMeta,
            },
          },
          update: {
            status: PaymentStatus.PENDING,
            amount: finalTotal,
            transactionId: cieloResult.paymentId ?? null,
            metadata: {
              cieloPaymentId: cieloResult.paymentId,
              qrCode: cieloResult.qrCode,
              pixCode: cieloResult.pixCode,
              expiresAt: cieloResult.expiresAt?.toISOString() ?? null,
              ...discountMeta,
            },
          },
        });
      });

      const body: Record<string, any> = {
        orderId,
        // Vínculo com o evento — consumido pela telemetria de funil (interceptor).
        eventId: order.eventId,
        status: 'PENDING',
        payment: {
          method: dto.method,
          status: 'PENDING',
          transactionId: cieloResult.paymentId ?? null,
          pix: {
            qrCode: cieloResult.qrCode ?? null,
            qrCodeBase64: cieloResult.qrCode ?? null,
            pixCode: cieloResult.pixCode ?? null,
            expiresAt: cieloResult.expiresAt ?? newExpiresAt,
          },
        },
        expiresAt: newExpiresAt,
        serverTime: new Date(),
      };

      if (idempotencyKey) {
        await this.redisService.setIdempotencyResult(idempotencyKey, 202, body);
      }
      return body;
    }

    // 6.11.5 DEBIT_CARD: bank requested 3DS authentication — store pending payment, return redirectUrl
    // Pedidos grátis nunca passam por aqui (cieloResult.authenticationUrl é undefined no stub).
    if (dto.method === PaymentMethod.DEBIT_CARD && cieloResult.authenticationUrl && !isFreeOrder) {
      const newExpiresAt = new Date(Date.now() + RESERVATION_TTL_MINUTES * 60 * 1000);

      await w.$transaction(async (tx: any) => {
        await tx.order.update({
          where: { id: orderId },
          data: {
            expiresAt: newExpiresAt,
            discount: couponDiscount + autoDiscountPay + extraAutoDiscountPay + voucherDiscount,
            serviceFee,
            participantFeePercent,
            organizerFeePercent,
            finalAmount: finalTotal,
            totalAmount: preDiscountTotal,
            ...(couponId && { couponId }),
            ...stackedPayData,
            ...(voucherId && { voucherId }),
            updatedAt: new Date(),
          },
        });
        await tx.payment.upsert({
          where: { orderId },
          create: {
            orderId,
            userId,
            method: PaymentMethod.DEBIT_CARD,
            status: PaymentStatus.PENDING,
            amount: finalTotal,
            transactionId: cieloResult.paymentId ?? null,
            metadata: {
              cieloPaymentId: cieloResult.paymentId,
              debitCard: {
                brand: cieloResult.cardBrand ?? null,
                last4Digits: dto.card!.number.replace(/\s/g, '').slice(-4),
                holder: dto.card!.name,
              },
              ...discountMeta,
            },
          },
          update: {
            status: PaymentStatus.PENDING,
            amount: finalTotal,
            transactionId: cieloResult.paymentId ?? null,
            metadata: {
              cieloPaymentId: cieloResult.paymentId,
              debitCard: {
                brand: cieloResult.cardBrand ?? null,
                last4Digits: dto.card!.number.replace(/\s/g, '').slice(-4),
                holder: dto.card!.name,
              },
              ...discountMeta,
            },
          },
        });
      });

      const body = {
        orderId,
        // Vínculo com o evento — consumido pela telemetria de funil (interceptor).
        eventId: order.eventId,
        status: 'PENDING',
        payment: {
          method: PaymentMethod.DEBIT_CARD,
          status: 'pending',
          redirectUrl: cieloResult.authenticationUrl,
        },
        expiresAt: newExpiresAt,
        serverTime: new Date(),
      };

      if (idempotencyKey) {
        await this.redisService.setIdempotencyResult(idempotencyKey, 202, body);
      }
      return body;
    }

    // 6.11.6 CARTÃO com análise assíncrona (Cielo Status 12 = Pending, ex.: antifraude).
    // NÃO é recusa: a Cielo confirma/nega depois via webhook. Persistimos o Payment
    // PENDING com transactionId — sem isso o webhook não casa com nenhuma linha
    // (updateMany count=0) e o pedido vira "fantasma": o cliente vê recusa, mas o
    // dinheiro pode ser capturado depois sem nunca finalizar.
    if (
      !isFreeOrder &&
      (dto.method === PaymentMethod.CREDIT_CARD || dto.method === PaymentMethod.DEBIT_CARD) &&
      cieloResult.cieloStatus === 'Pending'
    ) {
      const newExpiresAt = new Date(Date.now() + RESERVATION_TTL_MINUTES * 60 * 1000);

      // Metadata espelha o shape do finalize (recibo/painel leem brand/last4 daqui).
      const pendingMeta = {
        cieloPaymentId: cieloResult.paymentId,
        cieloStatus: cieloResult.cieloStatus,
        ...discountMeta,
        ...(dto.card && dto.method === PaymentMethod.CREDIT_CARD && {
          creditCard: {
            brand: cieloResult.cardBrand ?? null,
            last4Digits: dto.card.number.replace(/\s/g, '').slice(-4),
            holder: dto.card.name,
            installments: dto.card.installments ?? 1,
          },
        }),
        ...(dto.card && dto.method === PaymentMethod.DEBIT_CARD && {
          debitCard: {
            brand: cieloResult.cardBrand ?? null,
            last4Digits: dto.card.number.replace(/\s/g, '').slice(-4),
            holder: dto.card.name,
          },
        }),
      };

      await w.$transaction(async (tx: any) => {
        await tx.order.update({
          where: { id: orderId },
          data: {
            expiresAt: newExpiresAt,
            discount: couponDiscount + autoDiscountPay + extraAutoDiscountPay + voucherDiscount,
            serviceFee,
            participantFeePercent,
            organizerFeePercent,
            finalAmount: finalTotal,
            totalAmount: preDiscountTotal,
            ...(couponId && { couponId }),
            ...stackedPayData,
            ...(voucherId && { voucherId }),
            updatedAt: new Date(),
          },
        });
        await tx.payment.upsert({
          where: { orderId },
          create: {
            orderId,
            userId,
            method: dto.method,
            status: PaymentStatus.PENDING,
            amount: finalTotal,
            transactionId: cieloResult.paymentId ?? null,
            metadata: pendingMeta,
          },
          update: {
            method: dto.method,
            status: PaymentStatus.PENDING,
            amount: finalTotal,
            transactionId: cieloResult.paymentId ?? null,
            metadata: pendingMeta,
          },
        });
      });

      const body = {
        orderId,
        // Vínculo com o evento — consumido pela telemetria de funil (interceptor).
        eventId: order.eventId,
        status: 'PENDING',
        payment: {
          method: dto.method,
          status: 'PENDING',
          transactionId: cieloResult.paymentId ?? null,
          // Sinaliza ao front: não é recusa — aguardar confirmação (webhook).
          processing: true,
        },
        expiresAt: newExpiresAt,
        serverTime: new Date(),
      };

      if (idempotencyKey) {
        await this.redisService.setIdempotencyResult(idempotencyKey, 202, body);
      }
      return body;
    }

    // 6.12 CREDIT_CARD / DEBIT_CARD: verify approval
    // Com Capture=true o esperado para crédito é Status 2 (PaymentConfirmed).
    // 'Authorized' (Status 1 = autorizado SEM captura) só é aceito após captura
    // defensiva — nunca finalizar pedido com dinheiro apenas autorizado (a
    // autorização expira sem liquidar e o webhook rebaixaria o estado).
    let effectiveCieloStatus = cieloResult.cieloStatus;
    if (
      !isFreeOrder &&
      dto.method === PaymentMethod.CREDIT_CARD &&
      effectiveCieloStatus === 'Authorized' &&
      cieloResult.paymentId
    ) {
      const capture = await this.cieloService.capturePayment(cieloResult.paymentId);
      if (capture.success) {
        effectiveCieloStatus = 'PaymentConfirmed';
        cieloResult.cieloStatus = 'PaymentConfirmed';
      } else {
        // Captura falhou: desfaz a autorização (void) pra não deixar transação
        // órfã na Cielo nem risco de dupla cobrança no retry do usuário.
        this.logger.error(
          `Captura falhou para order ${orderId} (payment ${cieloResult.paymentId}): ${capture.error}`,
        );
        try {
          await this.cieloService.cancelPayment(cieloResult.paymentId);
        } catch (voidErr: any) {
          this.logger.error(
            `Void pós-falha de captura também falhou para ${cieloResult.paymentId}: ${voidErr?.message ?? voidErr}`,
          );
        }
        const errBody = { error: true, code: 'PAYMENT_REFUSED', message: 'Não foi possível confirmar o pagamento. Nenhum valor foi cobrado — tente novamente.' };
        throw new HttpException(errBody, 402);
      }
    }

    // Débito: 'Authorized' continua aceito (3DS pré-autenticado liquida na Cielo
    // sem etapa de captura manual) — comportamento inalterado.
    const isApproved =
      effectiveCieloStatus === 'PaymentConfirmed' ||
      (dto.method === PaymentMethod.DEBIT_CARD && effectiveCieloStatus === 'Authorized');

    if (!isApproved) {
      const errBody = { error: true, code: 'PAYMENT_REFUSED', message: 'Pagamento não autorizado. Verifique os dados do cartão e tente novamente.' };
      throw new HttpException(errBody, 402);
    }

    // 6.13 Pré-carregar o evento para o e-mail de confirmação (fora da tx p/ não
    // bloquear locks). Os snapshots de ingresso/produto/recibo são montados dentro
    // do finalize compartilhado (OrderFinalizationService), que carrega o que precisa.
    const snapshotEvent = await r.event.findUnique({
      where: { id: order.eventId },
      select: {
        id: true, name: true, slug: true, description: true,
        eventDate: true, registrationStartDate: true, registrationEndDate: true,
        location: true, city: true, state: true, country: true, zipCode: true, neighborhood: true,
        googleMapsLink: true, bannerUrl: true,
        // Só o necessário pro e-mail de confirmação (nome/logo) — sem contato.
        organization: { select: { id: true, name: true, logoUrl: true } },
      },
    });

    // 6.14 Finalize: mark PAID, create Payment, create Registrations
    let registrations: any[];
    try {
      registrations = await w.$transaction(async (tx: any) => {
      // Atomic guard — only proceed if order is still PENDING
      const guardRows: any[] = await tx.$queryRaw`
        UPDATE "Order"
        SET "status" = 'PAID'::"OrderStatus",
            "updatedAt" = NOW()
        WHERE id = ${orderId}::uuid
          AND "status" = 'PENDING'::"OrderStatus"
        RETURNING id
      `;
      if (!guardRows || guardRows.length === 0) {
        throw new AppConflictException('ORDER_NOT_PENDING', 'Pedido não está mais pendente');
      }

      // Update financial fields
      await tx.order.update({
        where: { id: orderId },
        data: {
          discount: couponDiscount + autoDiscountPay + extraAutoDiscountPay + voucherDiscount,
          serviceFee,
          participantFeePercent,
          organizerFeePercent,
          finalAmount: finalTotal,
          totalAmount: preDiscountTotal,
          ...(couponId && { couponId }),
          ...stackedPayData,
          ...(voucherId && { voucherId }),
          updatedAt: new Date(),
        },
      });

      // Upsert Payment record — a PENDING payment may already exist (e.g. prior PIX attempt).
      const paymentData = {
        orderId,
        userId,
        method: dto.method,
        status: PaymentStatus.PAID,
        amount: finalTotal,
        transactionId: cieloResult.paymentId ?? null,
        paymentDate: new Date(),
        metadata: {
          cieloPaymentId: cieloResult.paymentId,
          authorizationCode: cieloResult.authorizationCode,
          proofOfSale: cieloResult.proofOfSale,
          cieloStatus: cieloResult.cieloStatus,
          ...discountMeta,
          ...(dto.card && dto.method === PaymentMethod.CREDIT_CARD && {
            creditCard: {
              brand: cieloResult.cardBrand ?? null,
              last4Digits: dto.card.number.replace(/\s/g, '').slice(-4),
              holder: dto.card.name,
              installments: dto.card.installments ?? 1,
            },
          }),
          ...(dto.card && dto.method === PaymentMethod.DEBIT_CARD && {
            debitCard: {
              brand: cieloResult.cardBrand ?? null,
              last4Digits: dto.card.number.replace(/\s/g, '').slice(-4),
              holder: dto.card.name,
            },
          }),
        },
      };
      await tx.payment.upsert({
        where: { orderId },
        create: paymentData,
        update: {
          method: paymentData.method,
          status: paymentData.status,
          amount: paymentData.amount,
          transactionId: paymentData.transactionId,
          paymentDate: paymentData.paymentDate,
          metadata: paymentData.metadata,
        },
      });

      return await this.orderFinalization.finalizePaidOrder(tx, orderId);
      }, { timeout: 30000, maxWait: 10000 });
    } catch (e: unknown) {
      // Finalize abortado PÓS-CAPTURA (ex.: voucher consumido por outro pedido na janela
      // entre a autorização e o finalize): a tx deu rollback (pedido volta a PENDING, sem
      // Payment), mas o dinheiro JÁ foi capturado na Cielo → VOID imediato + 422 amigável.
      // Sem o void, o cliente ficava cobrado sem ingresso e sem estorno.
      if (e instanceof OrderFinalizationAbortError) {
        if (cieloResult.paymentId) {
          await this.cieloService.cancelPayment(cieloResult.paymentId).catch((voidErr: any) => {
            this.logger.error(
              `[PAY-ABORT] VOID falhou para payment ${cieloResult.paymentId} (order ${orderId}, ${e.code}): ${voidErr?.message ?? voidErr} — estornar manualmente`,
            );
          });
        }
        throw new AppUnprocessableException(e.code, e.friendlyMessage);
      }
      // ORDER_NOT_PENDING pós-captura: perdedor de uma corrida (duas abas pagando o
      // mesmo pedido, ou cron de expiração cancelou na janela). A tx deu rollback —
      // o Payment do perdedor NÃO existe no banco, mas a captura JÁ liquidou na
      // Cielo. Sem este void a 2ª cobrança ficava órfã: invisível ao webhook (não
      // casa transactionId), à compensação (busca por orderId) e ao suporte.
      // Cliente cobrado 2x sem estorno automático.
      if (e instanceof AppConflictException && cieloResult?.paymentId) {
        const resp = (e.getResponse?.() ?? {}) as any;
        if (resp?.code === 'ORDER_NOT_PENDING') {
          await this.cieloService.cancelPayment(cieloResult.paymentId).catch((voidErr: any) => {
            this.logger.error(
              `[PAY-RACE] VOID falhou para captura órfã ${cieloResult.paymentId} (order ${orderId}, ORDER_NOT_PENDING): ${voidErr?.message ?? voidErr} — estornar manualmente no gateway`,
            );
          });
        }
      }
      throw e;
    }

    const body: Record<string, any> = {
      orderId,
      // Vínculo com o evento — consumido pela telemetria de funil (interceptor)
      // e disponível pro front sem lookup extra.
      eventId: order.eventId,
      status: 'PAID',
      registrations: registrations.map((reg) => ({
        id: reg.id,
        status: reg.status,
        qrCode: reg.qrCode,
      })),
      payment: {
        method: dto.method,
        status: 'PAID',
        transactionId: cieloResult.paymentId ?? null,
        ...(dto.method === PaymentMethod.CREDIT_CARD && cardData && {
          creditCard: (() => {
            // Fix #63: distribui o centavo residual na primeira parcela para que a soma
            // exata de todas as parcelas seja sempre igual ao totalizado.
            const baseInstallment = Math.floor(finalTotal / cardData.installments);
            const firstInstallmentValue = finalTotal - baseInstallment * (cardData.installments - 1);
            return {
              installments: cardData.installments,
              installmentValue: baseInstallment,
              firstInstallmentValue,
            };
          })(),
        }),
        ...(dto.method === PaymentMethod.DEBIT_CARD && cardData && {
          debitCard: {
            brand: cieloResult.cardBrand ?? null,
            last4Digits: cardData.number.replace(/\s/g, '').slice(-4),
          },
        }),
      },
      pricing: {
        ticketsSubtotal,
        productsSubtotal,
        discount: couponDiscount + autoDiscountPay + extraAutoDiscountPay + voucherDiscount,
        pixDiscount,
        finalTotal,
      },
      serverTime: new Date(),
    };

    if (idempotencyKey) {
      await this.redisService.setIdempotencyResult(idempotencyKey, 201, body);
    }

    this.logger.log(`Order ${orderId} paid successfully for user ${userId}`);

    // Envio de email de confirmação com PDF do ingresso — fire-and-forget
    if (snapshotEvent) {
      const r2: any = this.prisma.getReadClient();
      r2.order.findUnique({
        where: { id: orderId },
        include: {
          // Comprador + reservedTickets: insumos do comprovante (recibo) do pedido.
          user: true,
          reservedTickets: true,
          event: { include: { organization: true } },
          payment: true,
          coupon: true,
          autoCoupon: true,
          extraAutoCoupons: { include: { coupon: true } },
          voucher: true,
          registrations: {
            include: {
              user: true,
              tickets: { include: { ticket: { include: { category: true } }, batch: true } },
              products: { include: { product: { include: PRODUCT_VARIATION_LABEL_SELECT }, variation: true } },
              questionAnswers: { include: { question: true } },
            },
          },
        },
      }).then(async (order: any) => {
        if (!order) return;
        const event = order.event ?? snapshotEvent;
        const org = event?.organization ?? {};
        const orgName = org.tradeName || org.name || '';
        const regs: any[] = order.registrations ?? [];
        const location = formatEventCardAddress(event) || '—';

        const issuedAt = new Date();
        const orderNumber = orderId.slice(0, 8).toUpperCase();

        // Comprador = DONO do pedido (order.userId). NUNCA usar
        // `regs.find(r => r.user?.email)` — isso pega a primeira inscrição com
        // conta, que pode ser o terceiro quando o comprador compra pra outra
        // pessoa, invertendo quem recebe os PDFs e o badge "inscrição feita por".
        const buyerUserIdForPdf = order.userId as string | undefined;

        const ticketPdfData = {
          orderId,
          orderNumber,
          issuedAt,
          event: {
            name: snapshotEvent.name ?? '',
            date: snapshotEvent.eventDate ?? new Date(),
            organization: orgName,
            location,
            participantCount: regs.length,
          },
          registrations: regs.map((reg: any, idx: number) => {
            // Sempre usa reg.user como fallback dos dados do participante.
            // Convidado COM conta tem participantEmail/Cpf null mas os dados
            // ficam em reg.user — zerar o user (gate isBuyerReg antigo) escondia
            // a secao "Informacoes do participante" no PDF do terceiro.
            const user = reg.user ?? {};
            const ticket = reg.tickets?.[0]?.ticket;
            const catName = ticket?.category?.name ?? '';
            const ticketName = ticket?.name ?? '';
            return {
              index: idx + 1,
              registrationId: reg.id,
              qrCode: reg.qrCode ?? reg.id,
              participantName: (reg.participantName ?? `${(reg.user ?? {}).firstName ?? ''} ${(reg.user ?? {}).lastName ?? ''}`.trim()) || 'Participante',
              // Cabeçalho do PDF: categoria (ou "Ingresso avulso") em destaque + nome abaixo.
              ticketCategory: catName || 'Ingresso avulso',
              ticketName: ticketName || '—',
              modality: [ticket?.modality, ticket?.distance ? `${ticket.distance}${ticket?.distanceUnit ? ` ${ticket.distanceUnit}` : ''}` : null].filter(Boolean).join(' ') || null,
              email: reg.participantEmail ?? user.email,
              cpf: reg.participantCpf ?? user.documentNumber,
              /* Nacionalidade pra decidir label (CPF/Documento) e formatacao
               * do telefone. Prioridade:
               *   1. snapshot.participant.country — escolha por-participante
               *      no checkout (futuro: front mandar no patchParticipants).
               *   2. order.billingCountry — nacionalidade do checkout (pais
               *      escolhido no step de endereco/billing).
               *   3. reg.user.country — perfil base (fallback, NAO billing).
               *
               * billingCountry tem prioridade sobre user.country porque o user
               * pode estar com country desatualizado/default, enquanto a
               * escolha do checkout reflete intencao da compra. */
              country:
                (reg.receiptSnapshot as any)?.participant?.country
                ?? order.billingCountry
                ?? reg.user?.country
                ?? null,
              documentType:
                (reg.receiptSnapshot as any)?.participant?.documentType
                ?? reg.user?.documentType
                ?? null,
              dateOfBirth: reg.participantDateOfBirth ?? user.dateOfBirth,
              phone: reg.participantPhone ?? user.phone,
              gender: reg.participantGender ?? user.gender,
              questionAnswers: (reg.questionAnswers ?? []).map((qa: any) => ({
                question: qa.question?.question ?? '',
                answer: formatPdfAnswer(qa.answer),
              })),
              products: (reg.products ?? []).map((rp: any) => ({
                name: rp.product?.name ?? '',
                price: rp.unitPrice ?? 0,
                // Rótulo único (kit com várias variações: "Variação: opção · …").
                variationName: describeRegistrationProductVariations(rp).variationLabel || rp.variation?.name,
                imageUrl: rp.product?.images?.[rp.product?.primaryImageIndex ?? 0],
                isIncluded: rp.product?.isIncludedInTicket ?? false,
              }))
              // "Sem interesse" = opt-out de produto opcional → não exibir no PDF.
              .filter((p: any) => p.variationName !== 'Sem interesse'),
            };
          }),
        };

        const eventName = snapshotEvent.name;
        const eventDate = formatEventHappensDate(snapshotEvent.eventDate ?? (event as any).eventDate);
        const eventBannerUrl = (snapshotEvent as any).bannerUrl || '';

        // Comprador = dono do pedido. Pode nao ser participante (comprou so pra
        // terceiros) — nesse caso busca o user direto, ja que nao ha inscricao
        // com esse userId.
        let emailBuyer = regs.find((r: any) => r.user?.id === order.userId)?.user;
        if (!emailBuyer && order.userId) {
          emailBuyer = await r2.user.findUnique({
            where: { id: order.userId },
            select: { id: true, email: true, firstName: true, lastName: true },
          });
        }
        const buyerEmail: string | undefined = emailBuyer?.email;

        // Gerar PDF individual por participante (sequencial — yoga-layout)
        // `isGift` = presente (inscrição p/ outra pessoa) pela FONTE DA VERDADE
        // `reg.invitedById` (null = próprio comprador), não por "e-mail diferente".
        const individualPdfs: Array<{ pdf: Buffer | undefined; participantEmail: string | undefined; participantName: string; isGift: boolean }> = [];
        for (const [idx, reg] of regs.entries()) {
          const participantEmail: string | undefined = reg.participantEmail ?? reg.user?.email;
          const participantName: string = (reg.participantName
            ?? `${reg.user?.firstName ?? ''} ${reg.user?.lastName ?? ''}`.trim())
            || 'Participante';
          const isGift = reg.invitedById != null;
          const regEntry = ticketPdfData.registrations[idx];
          if (!regEntry) { individualPdfs.push({ pdf: undefined, participantEmail, participantName, isGift }); continue; }
          const singlePdfData = {
            ...ticketPdfData,
            event: { ...ticketPdfData.event, participantCount: 1 },
            registrations: [{ ...regEntry, index: 1 }],
          };
          const pdf = await this.ticketPdfService.generateTicketPdf(singlePdfData)
            .catch((e: any) => { this.logger.warn(`PDF individual falhou para ${participantName}:`, e?.message); return undefined; });
          individualPdfs.push({ pdf, participantEmail, participantName, isGift });
        }

        // Comprovante (recibo) do PEDIDO — anexado SÓ ao comprador. Mesmo builder
        // do download (`buildReceiptPdfData`) → documento idêntico.
        const receiptPdf = await this.receiptPdfService
          .generateReceiptPdf(buildReceiptPdfData(order))
          .catch((e: any) => { this.logger.warn(`Recibo PDF falhou para pedido ${orderId}:`, e?.message); return undefined; });

        // Comprador recebe todos os PDFs individuais como anexos separados
        if (buyerEmail) {
          const buyerPdfs = individualPdfs
            .filter(p => p.pdf)
            .map(p => ({ buffer: p.pdf as Buffer, participantName: p.participantName }));
          await this.emailService.sendRegistrationConfirmed({
            email: buyerEmail,
            firstName: emailBuyer?.firstName || 'Participante',
            eventName,
            eventLocation: location,
            eventDate,
            eventAddress: location,
            eventBannerUrl,
            ticketPdfs: buyerPdfs,
            receiptPdf,
          }).catch((err: any) => this.logger.warn('Email comprador falhou:', err));
        }

        // Participantes não-compradores recebem apenas seu próprio ingresso
        const invitedByFullName = `${emailBuyer?.firstName ?? ''} ${emailBuyer?.lastName ?? ''}`.trim();
        for (const p of individualPdfs) {
          // Comparação NORMALIZADA (trim + lowercase). Desde 2026-09-07 o snapshot também
          // é gravado na compra PRA SI MESMO, com o e-mail exatamente como foi digitado.
          // Um `===` cru deixaria passar "Joao@X.com" vs "joao@x.com" e o comprador
          // receberia o e-mail de participante DUPLICADO. O envio segue com a caixa
          // original (RFC 5321: local-part é case-sensitive) — só a COMPARAÇÃO normaliza.
          const pEmail = p.participantEmail?.trim().toLowerCase();
          if (!pEmail || pEmail === buyerEmail?.trim().toLowerCase()) continue;
          await this.emailService.sendRegistrationConfirmed({
            email: p.participantEmail,
            firstName: p.participantName.split(' ')[0] || 'Participante',
            eventName,
            eventLocation: location,
            eventDate,
            eventAddress: location,
            eventBannerUrl,
            // Badge "Inscrição feita por" SÓ quando é presente de fato (isGift) —
            // mesmo CPF do comprador com outro e-mail NÃO é presente.
            invitedByName: p.isGift ? (invitedByFullName || undefined) : undefined,
            ticketPdfs: p.pdf ? [{ buffer: p.pdf, participantName: p.participantName }] : [],
          }).catch((err: any) => this.logger.warn(`Email participante ${p.participantEmail} falhou:`, err));
        }
      }).catch((err: any) => this.logger.warn('Failed to send registration confirmation email:', err));
    }

    return body;
  }

  // ── 7. getPaymentStatus ───────────────────────────────────────────────────

  async getPaymentStatus(userId: string, orderId: string): Promise<Record<string, any>> {
    const r: any = this.prisma.getReadClient();
    const order = await r.order.findUnique({
      where: { id: orderId },
      include: { payment: true },
    });
    if (!order) throw new NotFoundException('Pedido não encontrado');
    if (order.userId !== userId && !await this.isAdminUser(userId)) {
      throw new NotFoundException('Pedido não encontrado');
    }

    return {
      orderId,
      orderStatus: order.status,
      expiresAt: order.expiresAt ?? null,
      payment: order.payment
        ? {
            id: order.payment.id,
            method: order.payment.method,
            status: order.payment.status,
            amount: order.payment.amount,
            transactionId: order.payment.transactionId ?? null,
            paymentDate: order.payment.paymentDate ?? null,
          }
        : null,
      serverTime: new Date(),
    };
  }

  // ── 8. cancelExpiredOrders (cron) ─────────────────────────────────────────

  /**
   * @param isPixPaid consulta a Cielo antes de cancelar um pedido com PIX pendente
   *   (true = pago e confirmado → não cancelar). Injetado pelo cron para não acoplar
   *   OrdersService ao PaymentsService.
   */
  async cancelExpiredOrders(
    isPixPaid?: (orderId: string, userId: string) => Promise<boolean>,
  ): Promise<number> {
    const w: any = this.prisma.getWriteClient();

    // Janela de GRAÇA pra pedido com PAGAMENTO EM ANDAMENTO (Payment PENDING = PIX/3DS
    // aguardando confirmação assíncrona): cancelar cedo demais abria a corrida "webhook
    // tardio em pedido CANCELLED" — estoque devolvido (e revendível) com o cliente cobrado.
    // Pedido com Payment PAID NUNCA é cancelado pelo cron (finalize em voo na mesma tx).
    // Confirmações que chegarem DEPOIS da graça caem na compensação automática
    // (PaymentCompensationService → estorno) — a graça só reduz a frequência disso.
    // PIX: regra de negócio (2026-09-30) — pago até 15 min após expirar = ingresso entregue.
    // O QR da Cielo segue pagável depois do nosso prazo; sem webhook, só o polling do modal
    // (que fecha ao zerar) confirmava. Por isso o cron consulta a Cielo antes de cancelar.
    const now = new Date();
    const PAYMENT_IN_FLIGHT_GRACE_MS = 2 * 60 * 60 * 1000; // 2h (3DS/outros)
    const PIX_LATE_PAYMENT_GRACE_MS = 15 * 60 * 1000; // 15 min
    const paymentGraceCutoff = new Date(now.getTime() - PAYMENT_IN_FLIGHT_GRACE_MS);
    const pixGraceCutoff = new Date(now.getTime() - PIX_LATE_PAYMENT_GRACE_MS);

    const expired = await w.order.findMany({
      where: {
        status: 'PENDING',
        OR: [
          // Nunca tentou pagar → expira no prazo normal.
          { expiresAt: { lte: now }, payment: null },
          // Tentativa falhou/estornada → expira no prazo normal.
          { expiresAt: { lte: now }, payment: { is: { status: { in: ['FAILED', 'REFUNDED'] } } } },
          // Pagamento EM VOO → só expira após a janela de graça (PIX 15 min, demais 2h).
          { expiresAt: { lte: pixGraceCutoff }, payment: { is: { status: 'PENDING', method: 'PIX' } } },
          { expiresAt: { lte: paymentGraceCutoff }, payment: { is: { status: 'PENDING', method: { not: 'PIX' } } } },
        ],
      },
      select: {
        id: true,
        userId: true,
        eventId: true,
        finalAmount: true,
        billingPostalCode: true,
        pendingProducts: true,
        reservedTickets: { select: { batchId: true, quantity: true } },
        payment: { select: { status: true, method: true } },
      },
    });

    if (!expired.length) return 0;

    // Telemetria de funil: pedido expirado = carrinho ABANDONADO (a métrica de drop-off
    // mais valiosa). `reachedBilling` distingue quem parou antes vs depois do endereço.
    // Push em buffer, fail-open — nunca quebra o cron.
    const trackExpired = (order: { id: string; userId: string; eventId: string; finalAmount: number | null }, reachedBilling: boolean) => {
      try {
        this.activity.record({
          userId: order.userId,
          source: UserActivitySource.BACKEND,
          category: UserActivityCategory.CHECKOUT,
          action: 'order.expired',
          metadata: {
            orderId: order.id,
            eventId: order.eventId,
            finalAmount: order.finalAmount ?? 0,
            reachedBilling,
          },
        });
      } catch {
        // Telemetria nunca quebra o cron de expiração.
      }
    };

    let cancelled = 0;
    for (const order of expired) {
      // PIX pago dentro da tolerância e sem webhook → o polling confirma e entrega; não cancelar.
      if (
        isPixPaid &&
        order.payment?.method === 'PIX' &&
        order.payment.status === 'PENDING' &&
        (await isPixPaid(order.id, order.userId))
      ) {
        continue;
      }

      const reachedBilling = !!order.billingPostalCode;

      if (reachedBilling) {
        // Chegou na etapa de endereço/pagamento → mantém registro como CANCELLED
        const rows: any[] = await w.$queryRaw`
          UPDATE "Order"
          SET "status" = 'CANCELLED'::"OrderStatus",
              "cancelledAt" = NOW(),
              "cancelledReason" = 'EXPIRED',
              "updatedAt" = NOW()
          WHERE id = ${order.id}::uuid
            AND "status" = 'PENDING'::"OrderStatus"
          RETURNING id
        `;

        if (rows?.length > 0) {
          await w.$transaction(async (tx: any) => {
            for (const rt of order.reservedTickets as any[]) {
              await tx.$executeRaw`
                UPDATE "TicketBatch"
                SET "availableQuantity" = LEAST("availableQuantity" + ${rt.quantity}, "quantity")
                WHERE id = ${rt.batchId}::uuid
              `;
            }
            await this.releaseProductHolds(tx, order.pendingProducts as any[] | null);
            await tx.registration.updateMany({
              where: { orderId: order.id, status: 'PENDING' },
              data: { status: 'CANCELLED' },
            });
            // Libera a reserva de voucher (carrinho abandonado): volta o voucher pra disponível.
            await releaseVoucherByOrder(tx, order.id);
          });
          cancelled++;
          trackExpired(order, reachedBilling);
          this.logger.debug(`Cancelled expired order ${order.id}`);
        }
      } else {
        // Nunca chegou na etapa de endereço → deleta o pedido (sem histórico necessário)
        // Restaura estoque e deleta em transação; cascade remove registrations e reservedTickets
        await w.$transaction(async (tx: any) => {
          for (const rt of order.reservedTickets as any[]) {
            await tx.$executeRaw`
              UPDATE "TicketBatch"
              SET "availableQuantity" = LEAST("availableQuantity" + ${rt.quantity}, "quantity")
              WHERE id = ${rt.batchId}::uuid
            `;
          }
          // Holds de produto e reserva de voucher não têm cascade → liberar ANTES do delete,
          // senão availableStock/voucher ficariam presos a um pedido inexistente.
          await this.releaseProductHolds(tx, order.pendingProducts as any[] | null);
          await releaseVoucherByOrder(tx, order.id);
          await tx.order.delete({ where: { id: order.id } });
        });
        cancelled++;
        trackExpired(order, reachedBilling);
        this.logger.debug(`Deleted incomplete expired order ${order.id}`);
      }
    }

    return cancelled;
  }

  // ── dev helpers (non-production only) ────────────────────────────────────

  async forceExpire(userId: string, orderId: string): Promise<{ message: string }> {
    const w: any = this.prisma.getWriteClient();
    const order = await w.order.findUnique({ where: { id: orderId } });
    if (!order) throw new NotFoundException('Pedido não encontrado');
    if (order.userId !== userId && !await this.isAdminUser(userId)) {
      throw new NotFoundException('Pedido não encontrado');
    }
    if (order.status !== 'PENDING') {
      throw new AppConflictException('ORDER_NOT_PENDING', 'Pedido não está mais pendente');
    }
    await w.order.update({
      where: { id: orderId },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    return { message: 'expiresAt set to past — cron will process it within 30s' };
  }

  // ── private helpers ───────────────────────────────────────────────────────

  private async findOrderForWrite(userId: string, orderId: string): Promise<any> {
    // PRIMARY (write client) de propósito: todo caller é read-modify-write (patchParticipants,
    // removeReservedSlot, patchCoupon, patchProducts, patchBilling). Ler da RÉPLICA aqui causa
    // decisão sobre dado defasado — ex.: após DELETE de slot (primary = 2 ingressos), o
    // PATCH /participants lia 3 da réplica e re-preenchia pendingParticipants/totalAmount errado.
    // A réplica não é sincronizada em dev e pode ter lag em prod.
    const w: any = this.prisma.getWriteClient();
    const order = await w.order.findUnique({
      where: { id: orderId },
      include: ORDER_INCLUDE,
    });
    if (!order) throw new NotFoundException('Pedido não encontrado');
    if (order.userId !== userId && !await this.isAdminUser(userId)) {
      throw new NotFoundException('Pedido não encontrado');
    }
    return order;
  }

  private assertPending(order: any): void {
    if (order.status !== 'PENDING') {
      throw new AppConflictException(
        'ORDER_NOT_PENDING',
        'Pedido não está mais pendente e não pode ser alterado',
      );
    }
  }

  /**
   * Total de um pedido PENDING recalculado por um PATCH. Antes do /pay o pedido não tem taxa
   * gravada e o finalAmount é só a base; o /pay congela a taxa (serviceFee +
   * participantFeePercent) e grava o finalAmount COM ela — é o valor do QR. Recalcular só a
   * base depois do /pay deixava o finalAmount sem a taxa: o pedido era confirmado assim e o
   * repasse (finalAmount − serviceFee) descontava a taxa do organizador.
   */
  private priceAfterPatch(order: any, base: number): { finalAmount: number; serviceFee?: number } {
    if (!((order.serviceFee ?? 0) > 0)) return { finalAmount: base };
    const percent = order.participantFeePercent ?? order.event?.participantFeePercent ?? 0;
    const serviceFee = Math.round(base * (percent / 100));
    return { finalAmount: base + serviceFee, serviceFee };
  }

  /**
   * Com um pagamento PENDING (PIX aguardando, cartão em análise, débito no 3DS), o valor
   * cobrado é o que o /pay calculou. O checkout reenvia participantes e produtos sozinho:
   * reenvio idêntico não grava nada (devolve `true` e o caller retorna o pedido como está).
   * Mudança de verdade é recusada, porque o pagamento em aberto confirmaria o pedido com um
   * valor diferente do cobrado — e recalcular aqui nem sempre reproduz o /pay (ex.: cupom
   * manual acumulado com automático).
   */
  private unchangedWhilePaymentPending(order: any, changed: boolean): boolean {
    if (order.payment?.status !== PaymentStatus.PENDING) return false;
    if (!changed) return true;
    throw new AppConflictException(
      'PAYMENT_IN_PROGRESS',
      'Este pedido já tem um pagamento gerado e não pode mais ser alterado. Conclua o pagamento ou cancele o pedido para começar de novo.',
    );
  }

  /**
   * Regra "1 ingresso por CPF" — vale quando `Event.allowMultipleTicketsPerCpf`
   * está DESLIGADO (default). Duas violações, mesmo código de erro:
   *
   *  1. o documento repete dentro do PRÓPRIO pedido, inclusive entre ingressos
   *     de tipos diferentes (o checkout só barrava ingressos IGUAIS até agora);
   *  2. o documento já tem inscrição no evento, vinda de um pedido anterior.
   *
   * A consulta exclui o próprio pedido: o `reserve` cria registrations
   * placeholder para os slots, e sem esse filtro o pedido colidiria consigo
   * mesmo assim que o comprador reenviasse os participantes.
   *
   * `status: { not: CANCELLED }` segue a mesma convenção de `maxParticipants`.
   * Na prática só pega inscrição FINALIZADA: o documento do participante só é
   * gravado na Registration na finalização — até lá ele vive no
   * `pendingParticipants` do pedido. Ou seja, carrinho abandonado de outra
   * pessoa não trava o CPF.
   *
   * `participantCpfClean` entra no OR por causa das inscrições antigas, criadas
   * antes de `participantDocumentNumberClean` virar fonte de verdade.
   *
   * Isto é o gate AMIGÁVEL (erro cedo, com os slots). O gate autoritativo é o da
   * finalização, dentro da transação — só ele fecha a corrida entre dois pedidos
   * pagos ao mesmo tempo.
   */
  private async assertOneTicketPerDocument(
    order: any,
    participants: any[],
  ): Promise<void> {
    if (order.event?.allowMultipleTicketsPerCpf) return;

    const docs = collectParticipantDocuments(participants);
    if (docs.length === 0) return;

    const repeated = findRepeatedDocumentSlots(docs);
    if (repeated.length > 0) {
      throw new AppUnprocessableException(
        ONE_TICKET_PER_DOCUMENT_ERROR,
        repeatedInOrderMessage(),
        { slots: repeated.map((r) => r.slot) },
      );
    }

    const clean = distinctDocuments(docs);
    const w: any = this.prisma.getWriteClient();
    const existing = await w.registration.findMany({
      where: {
        eventId: order.eventId,
        orderId: { not: order.id },
        status: { not: RegistrationStatus.CANCELLED },
        OR: [
          { participantDocumentNumberClean: { in: clean } },
          { participantCpfClean: { in: clean } },
        ],
      },
      select: { participantDocumentNumberClean: true, participantCpfClean: true },
    });
    if (existing.length === 0) return;

    const taken = existing.flatMap((reg: any) => [
      reg.participantDocumentNumberClean,
      reg.participantCpfClean,
    ]);
    const blocked = findAlreadyRegisteredSlots(docs, taken);
    if (blocked.length === 0) return;

    throw new AppUnprocessableException(
      ONE_TICKET_PER_DOCUMENT_ERROR,
      alreadyRegisteredMessage(),
      { slots: blocked.map((b) => b.slot) },
    );
  }

  /**
   * Reserva (claim ATÔMICO) o voucher `newVoucherId` para o pedido, liberando antes qualquer
   * reserva anterior que ESTE pedido mantivesse num voucher DIFERENTE (troca/remoção). Garante
   * uso único: enquanto um pedido ativo detém a reserva, o mesmo voucher não pode ser aplicado a
   * outro pedido. Retorna `false` quando o voucher já está reservado por outro pedido ativo —
   * o caller decide a rejeição (suave no patchCoupon; "não aplica" no pay).
   *
   * `newVoucherId` null = sem voucher (só assegura a liberação da reserva anterior → retorna true).
   * `reservedUntil` = `order.expiresAt` (rede de segurança: reserva vencida é tratada como livre).
   */
  private async reserveVoucherForOrder(
    client: any,
    order: any,
    newVoucherId: string | null,
  ): Promise<boolean> {
    const oldVoucherId = (order.voucherId as string | null) ?? null;
    if (oldVoucherId && oldVoucherId !== newVoucherId) {
      await releaseVoucherByOrder(client, order.id);
    }
    if (!newVoucherId) return true;
    const reservedUntil =
      (order.expiresAt as Date | null) ?? new Date(Date.now() + VOUCHER_RESERVATION_FALLBACK_MS);
    return claimVoucher(client, newVoucherId, order.id, reservedUntil);
  }

  /**
   * Libera o hold de estoque das variações de um pedido PENDING (itens `stockHeld` do
   * `pendingProducts`), devolvendo `availableStock`. Usado em todo caminho que restaura estoque
   * de ingresso (cancel manual, expiração com/sem histórico). Não mexe em `soldCount` — pedido
   * PENDING nunca o incrementou.
   */
  private async releaseProductHolds(tx: any, pendingProducts: any[] | null): Promise<void> {
    const heldByVariation = new Map<string, number>();
    for (const it of pendingProducts ?? []) {
      // heldVariationIds (pedido novo) ou stockHeld + variationId (pedido antigo).
      for (const id of heldVariationIdsOf(it)) {
        heldByVariation.set(id, (heldByVariation.get(id) ?? 0) + (it.quantity ?? 1));
      }
    }
    for (const [variationId, qty] of heldByVariation) {
      await releaseVariationHold(tx, variationId, qty);
    }
  }

  private async cancelOrderAndRestoreStock(
    orderId: string,
    reason: string,
    w: any,
  ): Promise<void> {
    const order = await w.order.findUnique({
      where: { id: orderId },
      include: ORDER_INCLUDE,
    });
    if (!order) return;

    const rows: any[] = await w.$queryRaw`
      UPDATE "Order"
      SET "status" = 'CANCELLED'::"OrderStatus",
          "cancelledAt" = NOW(),
          "cancelledReason" = ${reason},
          "updatedAt" = NOW()
      WHERE id = ${orderId}::uuid
        AND "status" = 'PENDING'::"OrderStatus"
      RETURNING id
    `;

    if (rows?.length > 0) {
      // Restore stock + cancel registrations atomicamente
      await w.$transaction(async (tx: any) => {
        for (const rt of order.reservedTickets as any[]) {
          // LEAST garante que availableQuantity nunca ultrapasse quantity (evita over-restore)
          await tx.$executeRaw`
            UPDATE "TicketBatch"
            SET "availableQuantity" = LEAST("availableQuantity" + ${rt.quantity}, "quantity")
            WHERE id = ${rt.batchId}::uuid
          `;
        }
        // Libera o hold de estoque das variações (itens stockHeld do pendingProducts).
        await this.releaseProductHolds(tx, order.pendingProducts as any[] | null);
        await tx.registration.updateMany({
          where: { orderId, status: 'PENDING' },
          data: { status: 'CANCELLED' },
        });
        // Libera a reserva de voucher do pedido cancelado → volta disponível pra outro pedido.
        await releaseVoucherByOrder(tx, orderId);
      });
    }
  }

  async get3dsToken(userId: string, orderId: string): Promise<{ accessToken: string }> {
    const order = await this.prisma.getReadClient().order.findUnique({
      where: { id: orderId },
      select: { id: true, userId: true, status: true },
    });

    if (!order) throw new NotFoundException('Order not found');
    if (order.userId !== userId) throw new NotFoundException('Order not found');
    if (order.status !== 'PENDING') {
      throw new BadRequestException('3DS token só pode ser obtido para pedidos PENDING');
    }

    try {
      const accessToken = await this.cieloService.get3dsAccessToken();
      return { accessToken };
    } catch (err: any) {
      this.logger.error(`Falha ao obter 3DS token para order ${orderId}: ${err.message}`);
      throw new BadRequestException('Não foi possível obter o token 3DS. Verifique as credenciais CIELO_3DS_CLIENT_ID e CIELO_3DS_CLIENT_SECRET.');
    }
  }
}
