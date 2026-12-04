/**
 * Montagem do relatorio de energia de cada competencia.
 *
 * Vive fora da rota porque tem mais de um consumidor: a API em JSON, que
 * alimenta a tela, e a planilha que vai para o host. Os dois precisam sair
 * dos mesmos numeros — foi reescrevendo a mesma conta em dois lugares que
 * extrato e previa divergiram antes.
 */
import {
  fazendaBaixaDoMes,
  chartOutages,
  contaNoPeriodo,
  entregaDiaria,
  firstSnapshotSince,
  energyBills,
  profitDays,
  type OutagePeriod,
  minedByMonth,
  minerOutageEvents,
  outageEvents,
  paidByMonth,
  persistedDowntime,
  persistedOutage,
  mediaLigadaDoMes,
  contaHoraria,
} from '@/lib/db';
import { fetchMarket } from '@/lib/market';
import {
  contractedUsdForMonth,
  courtesyEndsAt,
  effectiveCostMode,
  getSettings,
  minerMonthlyUsd,
} from '@/lib/settings';
import type { Settings } from '@/lib/types';
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** De onde saiu o valor minerado do mes, em ordem de confiabilidade. */
export type MinedSource = 'diario' | 'pagamentos' | 'manual' | 'nenhum';

/** Custo de energia acumulado no mes em curso, rateado pelos dias decorridos. */
export interface CostEstimate {
  usd: number;
  brl: number;
  /** convertido pelo preco do BTC de agora */
  sats: number;
  elapsedDays: number;
  daysInMonth: number;
  /** o mes fechado, se o contrato nao mudar */
  fullMonthUsd: number;
  fullMonthSats: number;
}

export interface BillView {
  month: string;
  satsPaid: number;
  paidAt: number | null;
  note: string;
  minedSats: number;
  minedSource: MinedSource;
  /** dias com registro no historico diario da pool */
  daysWithData: number;
  /** pagamentos recebidos no mes, quando essa e a fonte */
  paymentsCount: number;
  minedManual: number | null;
  /** valor faturado pelo cobrador em dolar, quando informado */
  invoiceUsd: number | null;
  /** a fatura convertida pela cotacao de agora; flutua ate o pagamento */
  invoiceSats: number | null;
  /** de onde saiu o custo desta competencia, em ordem de firmeza */
  costSource: 'pago' | 'faturado' | 'estimado' | 'nenhum';
  /** custo DA COMPETENCIA: fatura bruta menos o credito gerado neste mes */
  costSats: number;
  /** a parcela do custo correspondente ao trecho ja decorrido do mes.
   *  Igual a costSats num mes fechado; e o que da para comparar com a receita
   *  parcial enquanto o mes corre. */
  costAccruedSats: number;
  /** CAIXA: o que saiu (ou vai sair) nesta data, ja liquido do que foi abatido */
  cashSats: number;
  /** abatimento recebido nesta fatura e de qual competencia veio */
  creditAppliedUsd: number | null;
  creditAppliedMonth: string | null;
  creditAppliedSats: number;
  /** o que MEDIMOS de parada nesta competencia — referencia, nao entra na conta */
  creditEarnedSats: number;
  /** o que o cobrador REALMENTE concedeu por esta competencia, visto nas faturas */
  creditGrantedUsd: number;
  creditGrantedSats: number;
  /** true quando alguma fatura ja abateu credito desta competencia */
  creditSettled: boolean;
  /** existe lancamento gravado para esta competencia — pode ser apagado */
  hasRecord: boolean;
  /** custo da energia em dolar: a fatura quando existe, senao o convertido */
  costUsd: number;
  /** consumo estimado do mes pelos watts configurados */
  kwhMonth: number;
  /** preco efetivo da energia — o que interessa para comparar com o mercado */
  usdPerKwh: number | null;
  brlPerKwh: number | null;
  netSats: number;
  burnPct: number | null;
  partial: boolean;
  /** custo estimado pelo contrato: rateado no mes em curso, cheio se encerrado */
  estimate: CostEstimate | null;
  /** indisponibilidade apurada nesta competencia */
  downtime: DowntimeReport | null;
  /** energia de maquina que entrou no mes e ficou fora da fatura adiantada dele */
  naoCobrada: EnergiaNaoCobrada | null;
}

function currentMonth(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function monthBounds(month: string): { start: number; end: number } {
  const [y, m] = month.split('-').map(Number);
  return { start: new Date(y, m - 1, 1).getTime(), end: new Date(y, m, 1).getTime() };
}

/**
 * Custo estimado da competencia pelo contrato configurado.
 * No mes corrente e o rateio pelos dias ja decorridos; num mes ja encerrado e
 * o contrato cheio. Serve enquanto a fatura nao for lancada — assim que ela
 * entra, o valor real toma o lugar.
 */
function estimateForMonth(
  month: string,
  contractedUsdMonth: number,
  btcUsd: number,
  usdBrl: number,
): CostEstimate | null {
  const { start, end } = monthBounds(month);
  const now = Date.now();
  // Mes ainda no futuro nao tem o que estimar.
  if (now < start || contractedUsdMonth <= 0) return null;

  const daysInMonth = (end - start) / 86_400_000;
  const elapsedDays = now >= end ? daysInMonth : (now - start) / 86_400_000;
  const usd = contractedUsdMonth * (elapsedDays / daysInMonth);

  return {
    usd,
    brl: usd * usdBrl,
    sats: btcUsd > 0 ? Math.round((usd / btcUsd) * 1e8) : 0,
    elapsedDays,
    daysInMonth,
    fullMonthUsd: contractedUsdMonth,
    fullMonthSats: btcUsd > 0 ? Math.round((contractedUsdMonth / btcUsd) * 1e8) : 0,
  };
}

export async function payload() {
  const daily = minedByMonth();
  const paid = paidByMonth();
  const bills = energyBills();
  const market = await fetchMarket();
  const settings = getSettings();
  const now = currentMonth();

  // Contrato do mes corrente, ja descontada a cortesia de quem estiver nela.
  const mesAtual = monthBounds(now);
  const contractedUsdMonth = contractedUsdForMonth(settings, mesAtual.start, mesAtual.end);

  // O credito por parada usa o contrato do proprio mes: maquina em cortesia
  // nao gera credito, porque nao ha custo a devolver.
  /**
   * Contrato de cada maquina numa competencia.
   *
   * Precisa ser refeito por mes: a cortesia comeca e termina no meio, entao o
   * valor de um mes nao e o do seguinte. Um mapa unico, montado com o mes
   * corrente, cobrava de um mes passado o rateio do atual e fazia maquina em
   * cortesia aparecer com credito de parada.
   */
  const contratosDoMes = (mes: string) => {
    const { start, end } = monthBounds(mes);
    return new Map(
      settings.miners
        .filter((x) => x.enabled)
        .filter((x) => effectiveCostMode(settings, x) === 'fixedUsd')
        .map((x) => [
          x.worker,
          {
            label: x.label || x.worker,
            monthlyUsd: minerMonthlyUsd(settings, x, start, end),
          },
        ]),
    );
  };

  // Contrato cheio de cada maquina cobravel: base dos descontos por entrega,
  // que valoram a hora pelo mes inteiro mesmo quando a maquina entrou no meio.
  const precoCheio = new Map(
    settings.miners
      .filter((x) => x.enabled && effectiveCostMode(settings, x) === 'fixedUsd')
      .map((x) => [x.worker, x.fixedMonthlyUsd ?? settings.fixedMonthlyUsdPerMiner]),
  );

  // Quanto o cobrador concedeu por cada competencia, lido dos abatimentos que
  // ele aplicou nas faturas. E este numero, e nao o que medimos, que altera o
  // custo — a nossa medicao serve para conferir se o abatimento veio certo.
  const grantedByMonth = new Map<string, { usd: number; sats: number }>();
  for (const b of bills) {
    if (!b.credit_applied_usd || !b.credit_applied_month) continue;
    const taxa =
      b.sats > 0 && b.invoice_usd && b.invoice_usd > 0
        ? b.sats / b.invoice_usd
        : market.btcUsd > 0
          ? 1e8 / market.btcUsd
          : 0;
    const atual = grantedByMonth.get(b.credit_applied_month) ?? { usd: 0, sats: 0 };
    atual.usd += b.credit_applied_usd;
    atual.sats += Math.round(b.credit_applied_usd * taxa);
    grantedByMonth.set(b.credit_applied_month, atual);
  }

  // Potencia instalada, base do consumo estimado. Depende do watts configurado
  // em cada maquina — se ele estiver errado, o preco por kWh sai errado junto.
  const wattsInstalados = settings.miners.filter((m) => m.enabled).reduce((a, m) => a + m.watts, 0);

  const months = [...new Set([...bills.map((b) => b.month), ...daily.keys(), ...paid.keys()])]
    .sort()
    .reverse();

  const rows: BillView[] = months.map((month) => {
    const bill = bills.find((b) => b.month === month);
    const d = daily.get(month);
    const p = paid.get(month);

    // Precedencia: valor informado a mao > historico diario > pagamentos.
    let minedSats = 0;
    let minedSource: MinedSource = 'nenhum';
    if (bill?.mined_manual != null && bill.mined_manual > 0) {
      minedSats = bill.mined_manual;
      minedSource = 'manual';
    } else if (d && d.btc > 0) {
      minedSats = Math.round(d.btc * 1e8);
      minedSource = 'diario';
    } else if (p && p.btc > 0) {
      minedSats = Math.round(p.btc * 1e8);
      minedSource = 'pagamentos';
    }

    const satsPaid = bill?.sats ?? 0;
    const invoiceUsd = bill?.invoice_usd ?? null;
    // A fatura chega em dolar; ate o pagamento, o valor em sats acompanha o
    // preco do bitcoin. Depois de pago, o que vale e o sats efetivamente pago.
    const invoiceSats =
      invoiceUsd !== null && market.btcUsd > 0 ? Math.round((invoiceUsd / market.btcUsd) * 1e8) : null;
    // Cada competencia tem o seu proprio contrato: cortesia e entrada de
    // maquina fazem o valor variar de mes para mes.
    const bounds = monthBounds(month);
    const contratoDoMes = contractedUsdForMonth(settings, bounds.start, bounds.end);
    const est = estimateForMonth(month, contratoDoMes, market.btcUsd, market.usdBrl);

    const costSource: 'pago' | 'faturado' | 'estimado' | 'nenhum' =
      satsPaid > 0 ? 'pago' : invoiceSats !== null ? 'faturado' : est ? 'estimado' : 'nenhum';

    // CAIXA: o valor que efetivamente sai neste mes, ja liquido do abatimento
    // que o cobrador aplicou — e exatamente o que a fatura pede.
    const cashSats = satsPaid > 0 ? satsPaid : (invoiceSats ?? est?.sats ?? 0);

    // O abatimento veio em dolar. Quando o mes ja foi pago, a taxa implicita do
    // proprio pagamento e a conversao mais fiel; senao usamos a cotacao de agora.
    const creditAppliedUsd = bill?.credit_applied_usd ?? null;
    const satsPorDolar =
      satsPaid > 0 && invoiceUsd && invoiceUsd > 0
        ? satsPaid / invoiceUsd
        : market.btcUsd > 0
          ? 1e8 / market.btcUsd
          : 0;
    const creditAppliedSats = creditAppliedUsd ? Math.round(creditAppliedUsd * satsPorDolar) : 0;

    // A nossa medicao de parada e apenas referencia para conferir a fatura.
    const dtMes = downtimeReport(
      month,
      contratosDoMes(month),
      market.btcUsd,
      market.usdBrl,
      settings.alertFleetPct,
      settings.miners
        .filter((m) => m.enabled && m.nominalTh > 0)
        .map((m) => ({
          worker: m.worker,
          desde: m.startedAt ?? m.firstHashAt ?? m.addedAt ?? settings.miningStartedAt ?? 0,
          th: m.nominalTh,
        })),
      settings.performanceSplitPct,
      precoCheio,
    );
    const creditEarnedSats = dtMes?.combinedCreditSats ?? 0;

    // COMPETENCIA: devolve o abatimento que pertence a outro mes e desconta o
    // que o cobrador de fato concedeu por este — nunca o que nos medimos.
    const granted = grantedByMonth.get(month) ?? { usd: 0, sats: 0 };
    const costSats = Math.max(0, cashSats + creditAppliedSats - granted.sats);
    const creditSettled = granted.sats > 0;

    // Preco efetivo da energia. O consumo e estimado pela potencia instalada no
    // trecho ja decorrido da competencia; no mes corrente, custo e consumo
    // crescem juntos, entao a razao entre eles se mantem valida.
    const { start: mStart, end: mEnd } = monthBounds(month);
    const horasDecorridas = Math.max(0, (Math.min(Date.now(), mEnd) - mStart) / 3_600_000);
    const kwhMonth = (wattsInstalados / 1000) * horasDecorridas;

    // No mes corrente a fatura ja e do mes inteiro, mas so uma fracao dele
    // aconteceu. Confrontar as duas coisas daria prejuizo onde nao ha.
    const decorrido = Math.min(1, horasDecorridas / ((mEnd - mStart) / 3_600_000));
    const costAccruedSats = Math.round(costSats * decorrido);
    const costUsd = invoiceUsd ?? (market.btcUsd > 0 ? (costSats / 1e8) * market.btcUsd : 0);
    const usdPerKwh = kwhMonth > 0 && costUsd > 0 ? costUsd / kwhMonth : null;

    return {
      month,
      satsPaid,
      paidAt: bill?.paid_at ?? null,
      note: bill?.note ?? '',
      minedSats,
      minedSource,
      daysWithData: d?.days ?? 0,
      paymentsCount: p?.count ?? 0,
      minedManual: bill?.mined_manual ?? null,
      invoiceUsd,
      invoiceSats,
      costSource,
      costSats,
      costAccruedSats,
      cashSats,
      creditAppliedUsd,
      creditAppliedMonth: bill?.credit_applied_month ?? null,
      creditAppliedSats,
      creditEarnedSats,
      creditGrantedUsd: granted.usd,
      creditGrantedSats: granted.sats,
      creditSettled,
      hasRecord: bill !== undefined,
      costUsd,
      kwhMonth,
      usdPerKwh,
      brlPerKwh: usdPerKwh !== null && market.usdBrl > 0 ? usdPerKwh * market.usdBrl : null,
      netSats: minedSats - satsPaid,
      burnPct: minedSats > 0 ? (satsPaid / minedSats) * 100 : null,
      partial: month === now,
      estimate: est,
      downtime: dtMes,
      naoCobrada: energiaNaoCobrada(settings, month, invoiceUsd, contratoDoMes),
    };
  });

  return {
    bills: rows,
    market,
    // Mantido para o bloco em destaque do mes corrente.
    downtime: rows.find((r) => r.partial)?.downtime ?? null,
    previa: previaProximoMes(settings, rows.find((r) => r.partial)?.downtime ?? null, market),
    contractedUsdMonth,
    /** fatia acordada do desempenho, para os documentos montados no cliente */
    performanceSplitPct: settings.performanceSplitPct,
    contractedSatsAtCurrentPrice:
      market.btcUsd > 0 ? Math.round((contractedUsdMonth / market.btcUsd) * 1e8) : 0,
  };
}

export interface DowntimeMiner {
  worker: string;
  label: string;
  downHours: number;
  /** fatia da janela observada em que ficou parada, % */
  downPct: number;
  monthlyUsd: number;
  creditUsd: number;
  creditBrl: number;
  creditSats: number;
}

export interface DowntimeReport {
  /** inicio do mes de competencia — o periodo que o desconto deveria cobrir */
  since: number;
  /** primeira coleta que temos dentro do mes; antes disso nao ha observacao */
  observedFrom: number | null;
  until: number;
  coverageHours: number;
  hoursInMonth: number;
  /** fracao do mes que conseguimos observar, % */
  coveragePct: number;
  miners: DowntimeMiner[];
  /** soma das horas paradas de todas as maquinas (horas-maquina) */
  totalDownHours: number;
  /** maior parada individual, em horas de relogio */
  worstDownHours: number;
  /** media por maquina afetada, em horas de relogio */
  avgDownHours: number;
  /** quantas maquinas tiveram alguma parada */
  affected: number;
  totalCreditUsd: number;
  totalCreditBrl: number;
  totalCreditSats: number;
  /** tempo em que TODAS as maquinas estavam paradas ao mesmo tempo, medido aqui */
  fullOutageHours: number;
  /** cada queda total da fazenda medida pelo coletor, com inicio e fim */
  measuredPeriods: OutagePeriod[];
  /** paradas de maquina que nao sao explicadas pela queda geral */
  individualPeriods: { worker: string; label: string; from: number; to: number; ms: number; soloMs: number }[];
  /** quedas totais vistas no historico da pool antes do inicio da nossa coleta */
  importedOutageHours: number;
  importedPeriods: OutagePeriod[];
  /** ate onde o historico importado consegue enxergar */
  importedFrom: number | null;
  /** medido + importado, e o credito correspondente */
  combinedOutageHours: number;
  combinedCreditUsd: number;
  combinedCreditSats: number;
  /** desempenho: tempo e valor da fazenda produzindo abaixo da faixa aceita */
  lowFleet: LowFleetReport;
  /** satoshis que deixaram de ser minerados por parada e desempenho */
  producaoPerdida: ProducaoPerdida | null;
  /** opcao 1 de desconto: tempo abaixo do nominal, sem limite, na fatia acordada */
  abaixoNominal: AbaixoNominalReport | null;
  /** opcao 2 de desconto: maquinas equivalentes que faltaram para o nominal */
  gapNominal: GapNominalReport | null;
}

/**
 * Producao que nao aconteceu, em satoshis.
 *
 * O desconto de energia devolve custo; isto mede receita. O que a conta deixou
 * de receber frente ao nominal da fazenda, vezes o rendimento que a pool de
 * fato pagou por TH no mes. A parte das paradas sai das horas-maquina paradas;
 * o resto e desempenho abaixo do nominal.
 */
export interface ProducaoPerdida {
  /** o que faltou para o nominal, em TH/s x hora */
  faltouThh: number;
  /** rendimento realizado: sats pagos pela pool por TH/s x hora entregue */
  satsPorThh: number;
  /** dias fechados que sustentam o rendimento */
  diasRendimento: number;
  totalSats: number;
  paradasSats: number;
  desempenhoSats: number;
  /** o que o abatimento (credito + rateio) devolve, em sats */
  abatimentoSats: number;
}

/**
 * Fazenda inteira produzindo abaixo da faixa aceita.
 *
 * Nao e credito de energia: a maquina degradada consumiu a potencia quase
 * toda. E uma perda de entrega, medida em hora e em dinheiro, para a conversa
 * com o host sair da percepcao e ir para o dado.
 */
export interface LowFleetReport {
  /** limite vigente, % do nominal somado */
  thresholdPct: number;
  /** tempo total abaixo do limite, em horas */
  hours: number;
  /** producao perdida convertida em horas-equivalentes de maquina parada */
  lostEquivHours: number;
  suggestedUsd: number;
  suggestedBrl: number;
  suggestedSats: number;
  events: { from: number; to: number; belowMs: number; minPct: number }[];
  /** por maquina, so as que deixaram de entregar algo */
  byWorker: { worker: string; label: string; lostEquivHours: number; usd: number }[];
}

/**
 * Opcao 1 de desconto: tempo abaixo do nominal, maquina a maquina.
 *
 * Sem limite: o 90% da fazenda serve ao alerta, nao a cobranca. Cada maquina
 * vale a media dela so com leituras ligadas — o tempo parado ja e credito —
 * contra o proprio nominal, vezes as horas em que ficou ligada. Maquina acima
 * do nominal nao compensa outra abaixo. Entra a fatia acordada.
 */
export interface AbaixoNominalReport {
  maquinas: {
    worker: string;
    label: string;
    nominalTh: number;
    mediaTh: number;
    horasLigada: number;
    /** horas-maquina equivalentes nao entregues: (1 - media/nominal) x horas ligada */
    horasMaquina: number;
    /** contrato cheio da maquina, US$/mes; 0 em cortesia */
    contratoUsd: number;
    usd: number;
  }[];
  horasMaquina: number;
  usd: number;
  fatiaPct: number;
  parteUsd: number;
  /** dias fechados com media gravada, menor que o mes quando o historico nao alcanca */
  dias: number;
}

/**
 * Opcao 2 de desconto: maquinas que faltaram para o nominal contratado.
 *
 * Pela media do mes no hashrate da conta, que e o que a pool de fato recebeu:
 * aqui a maquina acima do nominal compensa a de baixo. O que falta, dividido
 * pelo nominal de uma maquina, e quantas maquinas o mes rodou a menos; cada
 * uma vale o contrato mensal cheio. As paradas ja sao parte dessa falta, entao
 * o credito delas sai do total e so o restante vira linha nova.
 */
export interface GapNominalReport {
  nominalMedioTh: number;
  entregueMedioTh: number;
  gapTh: number;
  nominalPorMaquinaTh: number;
  maquinasEquivalentes: number;
  contratoPorMaquinaUsd: number;
  totalUsd: number;
  /** credito de parada do mesmo mes, que ja cobre parte da falta */
  paradasUsd: number;
  adicionalUsd: number;
  horas: number;
  porDia: { date: string; nominalTh: number; entregueTh: number; horas: number }[];
}

/** Energia do mes que a fatura adiantada nao incluiu: maquina que entrou depois de ela sair. */
export interface EnergiaNaoCobrada {
  usd: number;
  maquinas: { worker: string; label: string; desde: number; dias: number; usd: number }[];
}

/**
 * Desconto proporcional ao tempo parado.
 *
 * Maquina parada nao consome energia, entao as horas de queda viram credito
 * sobre o contrato mensal. Vale so para parada de verdade: maquina degradada
 * continua puxando quase toda a potencia e nao gera desconto.
 */
function downtimeReport(
  month: string,
  contractedByWorker: Map<string, { label: string; monthlyUsd: number }>,
  btcUsd: number,
  usdBrl: number,
  fleetPct: number,
  /** nominal de cada maquina ativa e desde quando ela existe — inclui as em cortesia */
  entradas: { worker: string; desde: number; th: number }[],
  splitPct: number,
  /** contrato mensal cheio de cada maquina cobravel, sem rateio de entrada */
  precoCheio: Map<string, number>,
): DowntimeReport | null {
  const { start: startOfMonth, end: endOfMonth } = monthBounds(month);
  const hoursInMonth = (endOfMonth - startOfMonth) / 3_600_000;
  // Num mes encerrado a janela termina no fim do mes, nao agora.
  const until = Math.min(Date.now(), endOfMonth);
  if (until <= startOfMonth) return null;

  // Tudo aqui vem do consolidado que o coletor grava: ele ja percorreu o mes
  // e chegou a este numero. Refazer a conta por requisicao custava treze
  // segundos de SQLite travado — e como o SQLite e sincrono, era o app inteiro
  // parado, inclusive para quem so queria ver o painel.
  const gravado = persistedDowntime(month);
  const rows = [...gravado.keys()].sort().map((worker) => {
    const b = gravado.get(worker)!;
    return { worker, downMs: b.downMs, coverageMs: b.coverageMs, activeMs: 0 };
  });
  if (rows.length === 0) return null;
  // Cobertura = tempo efetivamente observado dentro do mes de competencia.
  const coverageHours = Math.max(...rows.map((r) => r.coverageMs)) / 3_600_000;

  const miners: DowntimeMiner[] = rows.map((r) => {
    const cfg = contractedByWorker.get(r.worker);
    const monthlyUsd = cfg?.monthlyUsd ?? 0;
    const downHours = r.downMs / 3_600_000;
    const creditUsd = (monthlyUsd / hoursInMonth) * downHours;
    return {
      worker: r.worker,
      label: cfg?.label ?? r.worker,
      downHours,
      downPct: r.coverageMs > 0 ? (r.downMs / r.coverageMs) * 100 : 0,
      monthlyUsd,
      creditUsd,
      creditBrl: creditUsd * usdBrl,
      creditSats: btcUsd > 0 ? Math.round((creditUsd / btcUsd) * 1e8) : 0,
    };
  });

  const totalCreditUsd = miners.reduce((a, m) => a + m.creditUsd, 0);
  const gravadoOutage = persistedOutage(month);
  const outage = { downMs: gravadoOutage?.downMs ?? 0 };
  const measuredPeriods = outageEvents(month).sort((a, b) => a.from - b.from);

  // Quanto de cada parada de maquina NAO coincide com a queda geral. E esse
  // excedente que revela a maquina que ficou fora sozinha.
  const soloMs = (p: { from: number; to: number }) => {
    const coberto = measuredPeriods.reduce(
      (a, f) => a + Math.max(0, Math.min(p.to, f.to) - Math.max(p.from, f.from)),
      0,
    );
    return Math.max(0, p.to - p.from - coberto);
  };

  const individualPeriods = minerOutageEvents(month)
    .map((p) => ({
      worker: p.worker,
      label: contractedByWorker.get(p.worker)?.label ?? p.worker,
      from: p.from,
      to: p.to,
      ms: p.ms,
      soloMs: soloMs(p),
    }))
    // Alguns minutos de defasagem entre as deteccoes sao ruido, nao parada solo.
    .filter((p) => p.soloMs > 10 * 60_000)
    .sort((a, b) => b.soloMs - a.soloMs);
  const comParada = miners.filter((m) => m.downHours > 0.01);

  // Quedas do historico da pool, restritas ao trecho anterior ao inicio da
  // nossa coleta — o que veio depois ja esta medido e contaria duas vezes.
  // A poda apaga os snapshots com mais de 45 dias, entao o primeiro que ainda
  // existe nao e o inicio da observacao — o gravado e. Preferir o vivo faz o
  // inicio de um mes fechado "andar" para a frente assim que ele completa 45
  // dias, e o trecho descartado volta a ser importado da serie da pool por
  // cima do que ja tinha sido medido: horas contadas duas vezes e credito
  // inflado num mes ja acertado. Vale o mais antigo dos dois.
  const vivoDesde = firstSnapshotSince(startOfMonth, until);
  const gravadoDesde = gravadoOutage?.observedFrom ?? null;
  const observedFrom =
    vivoDesde !== null && gravadoDesde !== null ? Math.min(vivoDesde, gravadoDesde) : (vivoDesde ?? gravadoDesde);
  const limite = observedFrom ?? until;
  const dezMin = chartOutages('min', startOfMonth, limite);
  const horaria = chartOutages('hour', startOfMonth, limite);
  // A serie de 10 minutos e mais precisa; a horaria so cobre o que ela nao alcanca.
  const importado =
    dezMin.covered && horaria.covered && horaria.covered.from < dezMin.covered.from
      ? {
          periods: [
            ...horaria.periods.filter((p) => p.to <= dezMin.covered!.from),
            ...dezMin.periods,
          ],
          from: horaria.covered.from,
        }
      : dezMin.covered
        ? { periods: dezMin.periods, from: dezMin.covered.from }
        : horaria.covered
          ? { periods: horaria.periods, from: horaria.covered.from }
          : { periods: [], from: null };

  const importedMs = importado.periods.reduce((a, p) => a + p.ms, 0);
  const importedHours = importedMs / 3_600_000;

  // Desempenho abaixo da faixa: acumulado pelo coletor, valorado aqui com o
  // contrato vigente — o mesmo custo por hora que vale para as paradas.
  const baixa = fazendaBaixaDoMes(month);
  const lowByWorker = [...baixa.perdaPorWorker.entries()]
    .map(([worker, lostMs]) => {
      const cfg = contractedByWorker.get(worker);
      const lostEquivHours = lostMs / 3_600_000;
      return {
        worker,
        label: cfg?.label ?? worker,
        lostEquivHours,
        usd: ((cfg?.monthlyUsd ?? 0) / hoursInMonth) * lostEquivHours,
      };
    })
    .filter((x) => x.lostEquivHours > 0.01)
    .sort((a, b) => b.lostEquivHours - a.lostEquivHours);
  const lowUsd = lowByWorker.reduce((a, x) => a + x.usd, 0);
  const lowFleet: LowFleetReport = {
    thresholdPct: fleetPct,
    hours: baixa.belowMs / 3_600_000,
    lostEquivHours: lowByWorker.reduce((a, x) => a + x.lostEquivHours, 0),
    suggestedUsd: lowUsd,
    suggestedBrl: lowUsd * usdBrl,
    suggestedSats: btcUsd > 0 ? Math.round((lowUsd / btcUsd) * 1e8) : 0,
    events: baixa.eventos,
    byWorker: lowByWorker,
  };

  // Queda total derruba a fazenda inteira: o credito e o contrato cheio.
  const contratoTotalUsd = [...contractedByWorker.values()].reduce((a, x) => a + x.monthlyUsd, 0);
  const creditoHora = contratoTotalUsd / hoursInMonth;
  const combinedOutageHours = outage.downMs / 3_600_000 + importedHours;
  const combinedCreditUsd = totalCreditUsd + importedHours * creditoHora;
  const combinedCreditSats = btcUsd > 0 ? Math.round((combinedCreditUsd / btcUsd) * 1e8) : 0;

  // So a competencia em curso: e onde o cartao aparece, e o unico mes que os
  // snapshots da conta ainda cobrem inteiro.
  const producaoPerdida =
    Date.now() < endOfMonth
      ? calcularProducaoPerdida({
          month,
          since: startOfMonth,
          until,
          entradas,
          paradaMs: new Map(rows.map((r) => [r.worker, r.downMs])),
          importedHours,
          abatimentoSats: combinedCreditSats + Math.round((lowFleet.suggestedSats * splitPct) / 100),
        })
      : null;

  const abaixoNominal = calcularAbaixoNominal({
    month,
    hoursInMonth,
    gravado,
    entradas,
    contractedByWorker,
    precoCheio,
    splitPct,
  });
  const gapNominal = calcularGapNominal({
    since: startOfMonth,
    until,
    entradas,
    precoCheio,
    paradasUsd: combinedCreditUsd,
  });

  return {
    producaoPerdida,
    abaixoNominal,
    gapNominal,
    since: startOfMonth,
    measuredPeriods,
    individualPeriods,
    importedOutageHours: importedHours,
    importedPeriods: importado.periods,
    importedFrom: importado.from,
    combinedOutageHours,
    combinedCreditUsd,
    combinedCreditSats,
    lowFleet,
    worstDownHours: comParada.length ? Math.max(...comParada.map((m) => m.downHours)) : 0,
    avgDownHours: comParada.length
      ? comParada.reduce((a, m) => a + m.downHours, 0) / comParada.length
      : 0,
    affected: comParada.length,
    observedFrom,
    until,
    coverageHours,
    hoursInMonth,
    coveragePct: (coverageHours / hoursInMonth) * 100,
    miners: miners.sort((a, b) => b.downHours - a.downHours),
    totalDownHours: miners.reduce((a, m) => a + m.downHours, 0),
    totalCreditUsd,
    totalCreditBrl: totalCreditUsd * usdBrl,
    totalCreditSats: btcUsd > 0 ? Math.round((totalCreditUsd / btcUsd) * 1e8) : 0,
    fullOutageHours: outage.downMs / 3_600_000,
  };
}

function calcularProducaoPerdida(p: {
  month: string;
  since: number;
  until: number;
  /** nominal de cada maquina e desde quando ela existe */
  entradas: { worker: string; desde: number; th: number }[];
  paradaMs: Map<string, number>;
  importedHours: number;
  abatimentoSats: number;
}): ProducaoPerdida | null {
  // O que nao entrou na conta, e nao o que faltou maquina a maquina: uma
  // maquina acima do nominal rende satoshi de verdade e compensa outra abaixo.
  // Quando a conta recebe hashrate a mais sob um nome so (uma maquina com o
  // worker de outra, por exemplo), contar maquina a maquina dobra a perda por
  // desempenho.
  const conta = contaNoPeriodo(p.since, p.until);
  if (conta.length < 2) return null;
  const nominalEm = (t: number) => p.entradas.reduce((a, m) => a + (m.desde <= t ? m.th : 0), 0);
  const nominalTotal = p.entradas.reduce((a, m) => a + m.th, 0);

  let faltouThh = p.importedHours * nominalTotal;
  for (let i = 1; i < conta.length; i++) {
    const passo = conta[i].ts - conta[i - 1].ts;
    // Lacuna do coletor nao e perda medida.
    if (passo <= 0 || passo > 10 * 60_000) continue;
    faltouThh += Math.max(0, nominalEm(conta[i].ts) - conta[i].h) * (passo / 3_600_000);
  }
  let paradasThh = p.importedHours * nominalTotal;
  for (const m of p.entradas) paradasThh += ((p.paradaMs.get(m.worker) ?? 0) / 3_600_000) * m.th;

  // Rendimento realizado nos dias fechados do mes: o que a pool pagou sobre o
  // que a fazenda entregou nesses mesmos dias. Dia sem producao nao entra —
  // dividiria zero por zero.
  const hoje = new Date().toLocaleDateString('sv-SE');
  const entregue = entregaDiaria(`${p.month}-01`, `${p.month}-31`);
  let thh = 0;
  let sats = 0;
  let dias = 0;
  for (const d of profitDays(62)) {
    if (!d.date.startsWith(p.month) || d.date >= hoje || d.total <= 0) continue;
    const e = entregue.get(d.date);
    if (!e || e <= 0) continue;
    thh += e;
    sats += d.total * 1e8;
    dias++;
  }
  if (dias === 0 || thh <= 0) return null;
  const satsPorThh = sats / thh;

  const totalSats = Math.round(faltouThh * satsPorThh);
  // As horas paradas ja estao dentro do que faltou; o limite so evita que um
  // arredondamento deixe o desempenho negativo.
  const paradasSats = Math.min(totalSats, Math.round(paradasThh * satsPorThh));
  return {
    faltouThh,
    satsPorThh,
    diasRendimento: dias,
    totalSats,
    paradasSats,
    desempenhoSats: totalSats - paradasSats,
    abatimentoSats: p.abatimentoSats,
  };
}

function calcularAbaixoNominal(p: {
  month: string;
  hoursInMonth: number;
  gravado: Map<string, { downMs: number; coverageMs: number }>;
  entradas: { worker: string; desde: number; th: number }[];
  contractedByWorker: Map<string, { label: string; monthlyUsd: number }>;
  precoCheio: Map<string, number>;
  splitPct: number;
}): AbaixoNominalReport | null {
  const medias = mediaLigadaDoMes(p.month);
  if (medias.size === 0) return null;
  const maquinas: AbaixoNominalReport['maquinas'] = [];
  let dias = 0;
  for (const e of p.entradas) {
    const m = medias.get(e.worker);
    const g = p.gravado.get(e.worker);
    if (!m || !g || e.th <= 0) continue;
    dias = Math.max(dias, m.dias);
    // As horas ligadas vem da mesma medicao do credito: observado menos parado.
    const horasLigada = Math.max(0, (g.coverageMs - g.downMs) / 3_600_000);
    const horasMaquina = Math.max(0, 1 - m.media / e.th) * horasLigada;
    // Maquina em cortesia no mes nao tem contrato, entao nao tem o que abater.
    const cfg = p.contractedByWorker.get(e.worker);
    const contratoUsd = cfg && cfg.monthlyUsd > 0 ? (p.precoCheio.get(e.worker) ?? 0) : 0;
    maquinas.push({
      worker: e.worker,
      label: cfg?.label ?? e.worker,
      nominalTh: e.th,
      mediaTh: m.media,
      horasLigada,
      horasMaquina,
      contratoUsd,
      usd: (contratoUsd / p.hoursInMonth) * horasMaquina,
    });
  }
  if (maquinas.length === 0) return null;
  const usd = maquinas.reduce((a, x) => a + x.usd, 0);
  const fatiaPct = Math.min(100, Math.max(0, p.splitPct));
  return {
    maquinas: maquinas.sort((a, b) => a.label.localeCompare(b.label)),
    horasMaquina: maquinas.reduce((a, x) => a + x.horasMaquina, 0),
    usd,
    fatiaPct,
    parteUsd: (usd * fatiaPct) / 100,
    dias,
  };
}

function calcularGapNominal(p: {
  since: number;
  until: number;
  entradas: { worker: string; desde: number; th: number }[];
  precoCheio: Map<string, number>;
  paradasUsd: number;
}): GapNominalReport | null {
  const pontos = contaHoraria(p.since, p.until);
  // Menos de um dia de serie nao sustenta uma media de mes.
  if (pontos.length < 24 || p.entradas.length === 0) return null;
  const nominalEm = (t: number) => p.entradas.reduce((a, m) => a + (m.desde <= t ? m.th : 0), 0);

  let somaNominal = 0;
  let somaEntregue = 0;
  const dias = new Map<string, { n: number; e: number; h: number }>();
  for (const x of pontos) {
    const n = nominalEm(x.ts);
    somaNominal += n;
    somaEntregue += x.h;
    const d = new Date(x.ts).toLocaleDateString('sv-SE');
    const acc = dias.get(d) ?? { n: 0, e: 0, h: 0 };
    acc.n += n;
    acc.e += x.h;
    acc.h += 1;
    dias.set(d, acc);
  }
  const nominalMedioTh = somaNominal / pontos.length;
  const entregueMedioTh = somaEntregue / pontos.length;
  const gapTh = Math.max(0, nominalMedioTh - entregueMedioTh);

  const nominalPorMaquinaTh = p.entradas.reduce((a, m) => a + m.th, 0) / p.entradas.length;
  const precos = [...p.precoCheio.values()].filter((v) => v > 0);
  const contratoPorMaquinaUsd = precos.length ? precos.reduce((a, v) => a + v, 0) / precos.length : 0;
  const maquinasEquivalentes = nominalPorMaquinaTh > 0 ? gapTh / nominalPorMaquinaTh : 0;
  const totalUsd = maquinasEquivalentes * contratoPorMaquinaUsd;

  return {
    nominalMedioTh,
    entregueMedioTh,
    gapTh,
    nominalPorMaquinaTh,
    maquinasEquivalentes,
    contratoPorMaquinaUsd,
    totalUsd,
    paradasUsd: p.paradasUsd,
    adicionalUsd: Math.max(0, totalUsd - p.paradasUsd),
    horas: pontos.length,
    porDia: [...dias.entries()].map(([date, v]) => ({
      date,
      nominalTh: v.n / v.h,
      entregueTh: v.e / v.h,
      horas: v.h,
    })),
  };
}

/**
 * Energia de maquina que entrou no meio do mes.
 *
 * A fatura sai adiantada, antes de o mes comecar, entao quem entrou depois
 * ficou de fora dela e e cobrado na seguinte. Se a fatura registrada do mes ja
 * cobre o contrato inteiro, o host incluiu, e nao ha o que somar.
 */
function energiaNaoCobrada(
  settings: Settings,
  month: string,
  invoiceUsd: number | null,
  contratoDoMes: number,
): EnergiaNaoCobrada | null {
  if (invoiceUsd !== null && invoiceUsd >= contratoDoMes - 0.5) return null;
  const { start, end } = monthBounds(month);
  const maquinas: EnergiaNaoCobrada['maquinas'] = [];
  for (const m of settings.miners) {
    if (!m.enabled || effectiveCostMode(settings, m) !== 'fixedUsd') continue;
    const desde = m.startedAt ?? m.firstHashAt ?? m.addedAt ?? null;
    // Uma hora de folga: maquina que ja rodava na virada estava na fatura.
    if (desde === null || desde <= start + 3_600_000 || desde >= end) continue;
    const usd = minerMonthlyUsd(settings, m, start, end);
    if (usd <= 0.005) continue;
    maquinas.push({ worker: m.worker, label: m.label || m.worker, desde, dias: (end - desde) / 86_400_000, usd });
  }
  if (maquinas.length === 0) return null;
  return { usd: maquinas.reduce((a, x) => a + x.usd, 0), maquinas };
}

/** Uma faixa de maquinas com o mesmo valor na competencia, para o documento. */
export interface PreviaFaixa {
  quantidade: number;
  cheioUsd: number;
  totalUsd: number;
  /** null quando cobra o mes inteiro */
  cobravelDesde: number | null;
  courtesyDays: number;
}

export interface PreviaProximoMes {
  month: string;
  contractUsd: number;
  faixas: PreviaFaixa[];
  /** competencia de onde vem o credito a abater */
  creditFrom: string;
  creditUsd: number;
  creditSats: number;
  outageHours: number;
  /** a competencia de origem do credito ainda esta correndo */
  creditPartial: boolean;
  netUsd: number;
  netSats: number;
  /**
   * Abatimento por desempenho, na fatia acordada com o host.
   *
   * Continua em linha propria e fora do `netUsd`: as duas teses sao
   * diferentes — o credito de parada e aritmetica de consumo que nao houve, e
   * este e servico contratado que nao foi entregue. Apresentar junto faria uma
   * discordancia sobre o segundo contaminar o primeiro, que nao se discute.
   */
  lowFleetHours: number;
  lowFleetPct: number;
  lowFleetUsd: number;
  /** fatia da perda que entra na fatura, em %, conforme acordado com o host */
  lowFleetSharePct: number;
  /** valor da fatia acordada, ja aplicado ao total */
  lowFleetShareUsd: number;
  lowFleetSats: number;
  /** o que sobraria se o host aceitasse tambem o abatimento por desempenho */
  netComDesempenhoUsd: number;
  netComDesempenhoSats: number;
}

/**
 * Previa da cobranca do mes seguinte.
 *
 * Com cobranca adiantada, o host emite a fatura antes de o mes comecar. Mandar
 * esta previa antes evita que ela venha sem o credito das paradas — que, pela
 * regra combinada, so e abatido na competencia seguinte.
 */
function previaProximoMes(
  settings: Settings,
  atual: DowntimeReport | null,
  market: { btcUsd: number },
): PreviaProximoMes | null {
  const d = new Date();
  const inicio = new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime();
  const fim = new Date(d.getFullYear(), d.getMonth() + 2, 1).getTime();
  const month = `${new Date(inicio).getFullYear()}-${String(new Date(inicio).getMonth() + 1).padStart(2, '0')}`;

  const elegiveis = settings.miners
    .filter((m) => m.enabled)
    .filter((m) => effectiveCostMode(settings, m) === 'fixedUsd');
  if (elegiveis.length === 0) return null;

  // Agrupa por valor e por data em que passa a ser cobravel: sem isso o
  // documento viraria uma lista de linhas iguais, uma por maquina.
  const grupos = new Map<string, PreviaFaixa>();
  for (const m of elegiveis) {
    const cheio = m.fixedMonthlyUsd ?? settings.fixedMonthlyUsdPerMiner;
    const cortesiaFim = courtesyEndsAt(m);
    const cobravelDesde = cortesiaFim !== null && cortesiaFim > inicio ? cortesiaFim : null;
    const valor = minerMonthlyUsd(settings, m, inicio, fim);
    const chave = `${cheio}|${cobravelDesde ?? 0}`;
    const g = grupos.get(chave) ?? {
      quantidade: 0,
      cheioUsd: cheio,
      totalUsd: 0,
      cobravelDesde,
      courtesyDays: m.courtesyDays,
    };
    g.quantidade += 1;
    g.totalUsd += valor;
    grupos.set(chave, g);
  }

  const faixas = [...grupos.values()].sort((a, b) => (a.cobravelDesde ?? 0) - (b.cobravelDesde ?? 0));
  const contractUsd = faixas.reduce((a, f) => a + f.totalUsd, 0);
  const creditUsd = atual?.combinedCreditUsd ?? 0;
  const netUsd = Math.max(0, contractUsd - creditUsd);

  const lowUsd = atual?.lowFleet.suggestedUsd ?? 0;
  // A fatia e acordo, nao medicao: a maquina degradada consumiu a energia e
  // entregou menos, e a causa pode estar dos dois lados.
  const fatia = Math.min(100, Math.max(0, settings.performanceSplitPct)) / 100;
  const lowShare = lowUsd * fatia;
  const netComDesempenho = Math.max(0, netUsd - lowShare);

  return {
    month,
    contractUsd,
    faixas,
    creditFrom: currentMonth(),
    creditUsd,
    creditSats: atual?.combinedCreditSats ?? 0,
    outageHours: atual?.combinedOutageHours ?? 0,
    creditPartial: true,
    netUsd,
    netSats: market.btcUsd > 0 ? Math.round((netUsd / market.btcUsd) * 1e8) : 0,
    lowFleetHours: atual?.lowFleet.hours ?? 0,
    lowFleetPct: atual?.lowFleet.thresholdPct ?? 0,
    lowFleetUsd: lowUsd,
    lowFleetSharePct: settings.performanceSplitPct,
    lowFleetShareUsd: lowShare,
    lowFleetSats: atual?.lowFleet.suggestedSats ?? 0,
    netComDesempenhoUsd: netComDesempenho,
    netComDesempenhoSats: market.btcUsd > 0 ? Math.round((netComDesempenho / market.btcUsd) * 1e8) : 0,
  };
}
