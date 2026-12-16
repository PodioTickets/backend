/**
 * Regra CANÔNICA de "lote ativo" de um ingresso — fonte ÚNICA usada na leitura de
 * ingressos (checkout/cards), na busca pública (filtro de preço) E na reserva
 * (`orders.reserve`). Ter um só resolvedor evita que a tela mostre um lote como
 * comprável e a reserva o rejeite (ou vice-versa).
 *
 * O lote ativo depende do `triggerType`:
 * - BY_TIME: abre NA DATA, mesmo que lotes anteriores ainda tenham vaga ou não
 *   tenham aberto (regra do usuário 2026-11-23). Só fica disponível DURANTE sua janela
 *   [startDate, endDate]; ao fim da janela é ENCERRADO, mesmo com vagas sobrando.
 * - AFTER_PREVIOUS_SOLD_OUT: abre quando o lote imediatamente anterior JÁ ABRIU e
 *   VENDEU tudo (pagamento confirmado; reservas pendentes não contam).
 *
 * LOTE NOVO ATIVOU → O ANTERIOR ESTÁ ESGOTADO (regra do usuário 2026-12-15, substitui o
 * fallback de 2026-07-07), inclusive com vaga sobrando. Vaga devolvida (cancelamento/estorno):
 * - lote atual POR DATA: o anterior NÃO volta à venda;
 * - lote atual POR ESGOTAMENTO: o anterior volta a ser o ativo até revender a vaga.
 *
 * Sempre use isto para saber o preço "a partir de" comprável — NUNCA considere um
 * lote isolado por `startDate <= now`, pois lotes já superados por um posterior
 * continuariam casando (bug do filtro de preço da busca).
 *
 * ⚠️ FUSO: `startDate`/`endDate` são WALL-CLOCK gravados como UTC (ex.: "09:30Z" =
 * 09:30 BRT pretendido). Para comparar com o tempo real (`now`), o boundary passa por
 * `eventWindowInstant` (+3h). Sem isso o lote abriria/fecharia 3h CEDO no Brasil — a
 * mesma regra da janela de inscrição (orders.reserve/registrations).
 */
import { eventWindowInstant } from '../../common/utils/brt-date.util';
export type BatchWithSold = {
  id: string;
  quantity: number;
  availableQuantity: number;
  price: number;
  startDate: Date | null;
  endDate: Date | null;
  sortOrder: number;
  triggerType: string;
  quantitySold: number;
};

const EXHAUST = 'AFTER_PREVIOUS_SOLD_OUT';

/** Lote POR TEMPO cuja janela JÁ FECHOU (now > endDate, em BRT). Esgotamento nunca "encerra" por data. */
function isTimeWindowEnded(b: BatchWithSold, now: Date): boolean {
  return b.triggerType !== EXHAUST && b.endDate != null && now > eventWindowInstant(b.endDate);
}

/** Lote POR TEMPO cuja janela já ABRIU (sem startDate = sempre aberto). */
function isStartReached(b: BatchWithSold, now: Date): boolean {
  return !b.startDate || now >= eventWindowInstant(b.startDate);
}

/**
 * Índice do lote POR TEMPO que abriu por último (maior início já atingido, não a posição: os
 * períodos podem estar fora de ordem). Nenhum aberto → 0, a base (antes da data ela é "não
 * iniciada" na reserva).
 */
function latestOpenedByTime(sorted: BatchWithSold[], now: Date): number {
  let idx = 0;
  let latestStart = -Infinity;
  sorted.forEach((b, i) => {
    if (b.triggerType === EXHAUST || !isStartReached(b, now)) return;
    const start = b.startDate?.getTime() ?? -Infinity;
    if (start >= latestStart) {
      idx = i;
      latestStart = start;
    }
  });
  return idx;
}

/**
 * Lotes ENCERRADOS porque um lote por data mais novo ativou (regra do usuário 2026-12-15): a sobra
 * deles não vende mais e a edição do ingresso mostra 0 vagas. Só leitura — `quantity` e
 * `availableQuantity` ficam como estão no banco (o dashboard calcula vendido = total − saldo).
 */
export function getClosedBatchIds(batches: BatchWithSold[], now: Date): Set<string> {
  const sorted = [...batches].sort((a, b) => a.sortOrder - b.sortOrder);
  const current = latestOpenedByTime(sorted, now);
  const closed = new Set<string>();
  sorted.forEach((b, i) => {
    if (i === current) return;
    // "Ao esgotar o anterior" acompanha o lote de que depende.
    const isClosed = i > 0 && b.triggerType === EXHAUST ? closed.has(sorted[i - 1].id) : isStartReached(b, now);
    if (isClosed) closed.add(b.id);
  });
  return closed;
}

/**
 * `autoSoldOutAt` = esgotamento automático do INGRESSO (`Ticket.autoSoldOutAt`, wall-clock
 * como UTC): passado o instante (BRT), o ingresso fica ESGOTADO mesmo com vaga e sem
 * fallback. Mora aqui para valer igual na leitura, na reserva e na troca.
 */
export function resolveActiveBatch(
  batches: BatchWithSold[],
  now: Date,
  autoSoldOutAt?: Date | null,
): { batch: BatchWithSold; batchNumber: number; status: 'AVAILABLE' | 'SOLD_OUT' } {
  const sorted = [...batches].sort((a, b) => a.sortOrder - b.sortOrder);

  // 1) Lote POR TEMPO que abriu por último.
  let activeIdx = latestOpenedByTime(sorted, now);
  // 2) Dali em diante, cada lote por esgotamento abre quando o anterior VENDEU tudo. Um
  //    cancelamento baixa `quantitySold` e devolve a vez ao lote que recebeu a vaga.
  while (
    sorted[activeIdx + 1]?.triggerType === EXHAUST &&
    sorted[activeIdx].quantitySold >= sorted[activeIdx].quantity
  ) {
    activeIdx++;
  }

  const active = sorted[activeIdx];

  if (autoSoldOutAt && now > eventWindowInstant(autoSoldOutAt)) {
    return { batch: active, batchNumber: activeIdx + 1, status: 'SOLD_OUT' };
  }

  // 3) Vendável = com vaga e dentro da janela. Exceção: o seguinte é por esgotamento e já
  //    vendeu → este tinha esgotado e a vaga veio de cancelamento; vende mesmo com a janela
  //    encerrada, senão uma vaga devolvida pararia a venda do ingresso inteiro.
  const next = sorted[activeIdx + 1];
  const seatReturned = next?.triggerType === EXHAUST && next.quantitySold > 0;
  if (active.availableQuantity > 0 && (seatReturned || !isTimeWindowEnded(active, now))) {
    return { batch: active, batchNumber: activeIdx + 1, status: 'AVAILABLE' };
  }

  return { batch: active, batchNumber: activeIdx + 1, status: 'SOLD_OUT' };
}

/**
 * Valida os períodos dos lotes de um ingresso (regra do usuário 2026-12-15). Os POR DATA
 * exigem início E término; o lote 1 não tem datas (2026-12-16, vende até o próximo abrir); períodos não podem se cruzar (amplia a regra de 24/11,
 * que só barrava períodos idênticos). "Ao esgotar o anterior" não tem período próprio.
 * Encostar pode (um termina 12:00, o outro começa 12:00): o front manda o término com
 * `:59.999`, por isso a comparação é por minuto.
 * @returns mensagem de erro, ou null se estiver tudo certo.
 */
export function getBatchPeriodError(
  batches: Array<{ startDate?: string | Date | null; endDate?: string | Date | null; triggerType?: string | null }>,
): string | null {
  const minute = (d: string | Date) => Math.floor(new Date(d).getTime() / 60_000);
  const periods: Array<{ n: number; start: number; end: number }> = [];
  for (const [i, b] of batches.entries()) {
    if (i === 0 || b.triggerType === EXHAUST) continue;
    const n = i + 1;
    if (!b.startDate || !b.endDate) return `Informe a data de início e a data de término do lote ${n}.`;
    const start = minute(b.startDate);
    const end = minute(b.endDate);
    if (end < start) return `No lote ${n}, a data de término não pode ser anterior à data de início.`;
    const other = periods.find((p) => p.start === start || (p.start < end && start < p.end));
    if (other) return `Os períodos dos lotes ${other.n} e ${n} se cruzam. Altere as datas de um deles.`;
    periods.push({ n, start, end });
  }
  return null;
}

/**
 * Os períodos enviados são os que já estão no banco? Então não são revalidados: um ingresso
 * antigo com data incorreta ainda pode mudar vagas/preço (regra do usuário 2026-12-16). Lote
 * novo ou data alterada → valida tudo. Compara por minuto (o front completa os segundos).
 */
export function areBatchPeriodsUnchanged(
  batches: Array<{ id?: string; startDate?: string | null; endDate?: string | null; triggerType?: string | null }>,
  saved: Array<{ id: string; startDate: Date | null; endDate: Date | null; triggerType: string }>,
): boolean {
  const minute = (d?: string | Date | null) => (d ? Math.floor(new Date(d).getTime() / 60_000) : null);
  return batches.slice(1).every((b) => {
    const old = saved.find((s) => s.id === b.id);
    if (!old || old.triggerType !== (b.triggerType ?? 'BY_TIME')) return false;
    if (old.triggerType === EXHAUST) return true;
    return minute(b.startDate) === minute(old.startDate) && minute(b.endDate) === minute(old.endDate);
  });
}
