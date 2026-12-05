import { estatisticasDaPool } from './blocks';
import { entregaMediaDiaria, ganhosDaPool, hashDiarioPorPool, redeDias } from './db';
import { POOLS } from './pools';
import { classificar, type Modo } from './pools/modo';
import { POOL_LABEL, type PoolId } from './pools/types';
import { valorJustoPorTh } from './rede';
import type { Settings } from './types';

/**
 * Quanto cada pool pagou pelo hashrate que recebeu, dia a dia.
 *
 * A regua e o valor justo da rede: o que 1 TH/s rendeu em media naquele dia,
 * pela dificuldade e pela recompensa media dos blocos (subsidio + taxas),
 * antes de qualquer taxa de pool. Dividir o recebido por ele tira da conta a
 * dificuldade, as taxas da rede e o hashrate de cada dia — sobra o que e da
 * pool: a taxa dela e, em PPLNS, a sorte dela com os blocos. Por isso da para
 * por lado a lado periodos diferentes, em pools e modos diferentes.
 */

/**
 * Dias que a data do ganho anda a frente do dia minerado. As duas gravam no
 * dia minerado: um dia com ganho na pool nova, quando no anterior ainda nao
 * havia maquina nenhuma la, mostra isso.
 */
const ATRASO_DIAS: Record<PoolId, number> = { viabtc: 0, antpool: 0 };
const ATRASO_MEDIDO: Record<PoolId, boolean> = { viabtc: true, antpool: true };

/** Fracao do dia vista pelo coletor para o hashrate do dia valer. */
const COBERTURA_DIA = 0.5;

export interface DiaPool {
  date: string;
  pool: PoolId;
  modo: Modo | null;
  rotulo: string;
  recebidoSats: number;
  th: number | null;
  justoSats: number | null;
  /** recebido sobre o valor justo do hashrate entregue, em % */
  pct: number | null;
  /** por que o dia ficou fora da conta; nulo quando entrou */
  fora: string | null;
}

export interface PeriodoPool {
  pool: PoolId;
  label: string;
  modo: 'pps' | 'pplns' | 'solo';
  rotulo: string;
  desde: string;
  ate: string;
  dias: number;
  /** dias pagos dentro do periodo que nao entraram na conta */
  diasFora: number;
  thMedio: number;
  recebidoSats: number;
  justoSats: number;
  pct: number;
  /** um desvio padrao so de sorte, em %, quando o pagamento depende de bloco */
  margemPct: number | null;
  /** o que este periodo pagaria hoje, com a rede de hoje e a fazenda no nominal */
  satsDiaNominal: number | null;
}

export interface ComparacaoPools {
  ok: true;
  /** do mais recente para o mais antigo */
  periodos: PeriodoPool[];
  /** do mais recente para o mais antigo */
  porDia: DiaPool[];
  nominalTh: number;
  /** valor justo de 1 TH/s no dia mais recente com dados da rede */
  justoHojePorTh: number | null;
  redeDia: string | null;
  /** pools cuja data de ganho ainda nao foi conferida contra o dia minerado */
  atrasoAConfirmar: PoolId[];
}

export interface ComparacaoPoolsIndisponivel {
  ok: false;
  motivo: string;
}

const somarDias = (d: string, k: number): string =>
  new Date(Date.parse(`${d}T12:00:00Z`) + k * 86_400_000).toISOString().slice(0, 10);

function rotuloDe(pool: PoolId, modo: Modo | null, pplns: number): string {
  if (modo === 'pplns') return 'PPLNS';
  if (modo === 'solo') return 'Solo';
  if (modo === 'misto') return 'Em transicao';
  if (modo === 'pps') return pool === 'antpool' ? 'FPPS' : pplns > 0 ? 'PPS+' : 'PPS';
  return '—';
}

export async function compararPools(settings: Settings): Promise<ComparacaoPools | ComparacaoPoolsIndisponivel> {
  const hoje = new Date().toLocaleDateString('sv-SE');
  const ids = Object.keys(POOLS) as PoolId[];
  const ganhos = ids.flatMap((pool) =>
    ganhosDaPool(pool)
      .filter((g) => g.total > 0)
      // A data do ganho volta para o dia em que o hashrate foi entregue.
      .map((g) => ({ ...g, pool, dia: somarDias(g.date, -ATRASO_DIAS[pool]) }))
      .filter((g) => g.dia < hoje),
  );
  if (ganhos.length === 0) return { ok: false, motivo: 'Nenhuma pool fechou um dia pago ainda.' };

  const inicio = ganhos.reduce((m, g) => (g.dia < m ? g.dia : m), ganhos[0].dia);
  const rede = redeDias(inicio);
  const entrega = entregaMediaDiaria(inicio);
  const porPool = hashDiarioPorPool(inicio);
  const intervalo = Math.max(30, Number(process.env.POLL_INTERVAL_SECONDS) || 60);
  const leiturasPorDia = 86_400 / intervalo;

  // Quais pools receberam pagamento por cada dia minerado.
  const poolsDoDia = new Map<string, Set<PoolId>>();
  for (const g of ganhos) {
    const s = poolsDoDia.get(g.dia) ?? new Set<PoolId>();
    s.add(g.pool);
    poolsDoDia.set(g.dia, s);
  }

  const porDia: DiaPool[] = ganhos.map((g) => {
    const modo = classificar(g);
    const base = {
      date: g.dia,
      pool: g.pool,
      modo,
      rotulo: rotuloDe(g.pool, modo, g.pplns),
      recebidoSats: g.total * 1e8,
    };
    const semConta = (fora: string): DiaPool => ({ ...base, th: null, justoSats: null, pct: null, fora });

    // Dia pago por duas pools e o da troca: cada uma teve a fazenda so parte
    // dele, e o dia da pool (em UTC) nao bate com o dia local do hashrate
    // gravado. Nenhuma media diaria representa isso.
    if ((poolsDoDia.get(g.dia)?.size ?? 0) > 1) return semConta('fazenda dividida entre as pools');
    // Hashrate do dia: o gravado por pool, quando o coletor viu o bastante;
    // senao, o da fazenda inteira, ja que a pool foi a unica a pagar o dia.
    let th: number | null = null;
    const proprio = porPool.get(g.pool)?.get(g.dia);
    if (proprio && proprio.amostras / leiturasPorDia >= COBERTURA_DIA) th = proprio.th;
    else {
      const e = entrega.get(g.dia);
      if (!e || e.amostras / leiturasPorDia < COBERTURA_DIA) return semConta('coletor parado boa parte do dia');
      th = e.th;
    }
    // Em pagamento por share, pago com hashrate zero e resto de outro dia.
    if (th < 1) return semConta('pagamento sem hashrate no dia');
    const r = rede.get(g.dia);
    if (!r) return semConta('sem dados da rede');
    const justo = valorJustoPorTh(r.dificuldade, r.recompensaMedia) * th;
    if (modo === 'misto') return { ...base, th, justoSats: justo, pct: (base.recebidoSats / justo) * 100, fora: 'troca de modo no dia' };
    return { ...base, th, justoSats: justo, pct: (base.recebidoSats / justo) * 100, fora: null };
  });
  porDia.sort((a, b) => (a.date === b.date ? a.pool.localeCompare(b.pool) : a.date < b.date ? -1 : 1));

  // Valor justo de hoje: o dia mais recente com dados da rede.
  const diasRede = [...rede.keys()].sort();
  const redeDia = diasRede[diasRede.length - 1] ?? null;
  const rHoje = redeDia ? rede.get(redeDia)! : null;
  const justoHojePorTh = rHoje ? valorJustoPorTh(rHoje.dificuldade, rHoje.recompensaMedia) : null;
  const nominalTh = settings.miners.filter((m) => m.enabled).reduce((s, m) => s + (m.nominalTh || 0), 0);

  // Trechos seguidos de cada pool num mesmo modo. Dia fora da conta nao
  // interrompe; dia de troca de modo, sim.
  type Trecho = { pool: PoolId; modo: 'pps' | 'pplns' | 'solo'; rotulo: string; dias: DiaPool[]; fora: number };
  const trechos: Trecho[] = [];
  for (const pool of ids) {
    let atual: Trecho | null = null;
    for (const d of porDia.filter((x) => x.pool === pool)) {
      if (d.modo === 'misto' || d.modo === null) {
        atual = null;
        continue;
      }
      if (!atual || atual.modo !== d.modo || atual.rotulo !== d.rotulo) {
        atual = { pool, modo: d.modo, rotulo: d.rotulo, dias: [], fora: 0 };
        trechos.push(atual);
      }
      // Antes do primeiro dia medido e so o periodo anterior aos dados (rede e
      // coletor comecaram depois); nao conta como dia perdido.
      if (d.fora === null) atual.dias.push(d);
      else if (atual.dias.length > 0) atual.fora++;
    }
  }

  // Blocos por dia de cada pool, para o tamanho da sorte em PPLNS.
  const precisaSorte = [...new Set(trechos.filter((t) => t.modo !== 'pps').map((t) => t.pool))];
  const blocosDia = new Map<PoolId, number>();
  await Promise.all(
    precisaSorte.map(async (pool) => {
      const s = await estatisticasDaPool(POOLS[pool].mempoolSlug).catch(() => null);
      if (s?.blocks7d) blocosDia.set(pool, s.blocks7d / 7);
    }),
  );

  const periodos: PeriodoPool[] = trechos
    .filter((t) => t.dias.length > 0)
    .map((t) => {
      const recebido = t.dias.reduce((s, d) => s + d.recebidoSats, 0);
      const justo = t.dias.reduce((s, d) => s + (d.justoSats ?? 0), 0);
      const pct = justo > 0 ? (recebido / justo) * 100 : 0;
      const bd = t.modo !== 'pps' ? blocosDia.get(t.pool) : undefined;
      return {
        pool: t.pool,
        label: POOL_LABEL[t.pool],
        modo: t.modo,
        rotulo: t.rotulo,
        desde: t.dias[0].date,
        ate: t.dias[t.dias.length - 1].date,
        dias: t.dias.length,
        diasFora: t.fora,
        thMedio: t.dias.reduce((s, d) => s + (d.th ?? 0), 0) / t.dias.length,
        recebidoSats: recebido,
        justoSats: justo,
        pct,
        margemPct: bd ? 100 / Math.sqrt(bd * t.dias.length) : null,
        satsDiaNominal: justoHojePorTh !== null && nominalTh > 0 ? (pct / 100) * justoHojePorTh * nominalTh : null,
      };
    })
    .sort((a, b) => (a.ate < b.ate ? 1 : a.ate > b.ate ? -1 : 0));

  return {
    ok: true,
    periodos,
    porDia: porDia.reverse(),
    nominalTh,
    justoHojePorTh,
    redeDia,
    atrasoAConfirmar: ids.filter((p) => !ATRASO_MEDIDO[p] && ganhos.some((g) => g.pool === p)),
  };
}
