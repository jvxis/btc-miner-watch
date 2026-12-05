import {
  blocosPorDia,
  entregaMediaDiaria,
  ganhosDaPool,
  primeiroDiaDeBlocos,
  redeDias,
  type JanelaDeBlocos,
} from './db';
import { modoDaPool, poolPrincipal, POOLS } from './pools';
import { classificar } from './pools/modo';
import type { PoolId } from './pools/types';
import { blocosPorThDia, valorJustoPorTh } from './rede';
import type { Settings } from './types';

/**
 * O modo de pagamento atual contra o outro, no mesmo hashrate e nos mesmos dias.
 *
 * A regua e o valor justo da rede (dificuldade e recompensa media por bloco):
 *
 * - PPS+ paga uma fracao fixa dele por share. A fracao sai do proprio
 *   historico da conta em PPS+, que ja embute a taxa e o que a pool faz com as
 *   taxas dos blocos.
 * - PPLNS paga a nossa parte dos blocos que a pool achou. A parte e o nosso
 *   hashrate sobre o da pool, e o da pool e estimado pelos blocos dela nos
 *   ultimos 28 dias, do jeito que o mempool.space faz. Por isso a sorte da
 *   semana aparece: semana com poucos blocos paga menos que a media.
 *
 * Vale nos dois sentidos: em PPLNS, estima o que o PPS+ teria pago; em PPS+,
 * o que o PPLNS teria pago com os blocos que a pool realmente achou.
 */

/** Taxas publicadas, usadas so enquanto o historico da conta nao basta para medir. */
const TAXA_PADRAO: Partial<Record<PoolId, { pps: number; pplns: number }>> = {
  viabtc: { pps: 0.04, pplns: 0.02 },
  // Painel da conta na AntPool: PPLNS 2%, FPPS 4%.
  antpool: { pps: 0.04, pplns: 0.02 },
};

const ROTULO_PPS: Record<PoolId, string> = { viabtc: 'PPS+', antpool: 'FPPS' };

/**
 * Quais blocos cada dia pago contem. A ViaBTC nao paga num dia os blocos
 * achados nele: o dia dela fecha a meia-noite UTC e o bloco entra umas 10
 * horas depois de achado, entao o dia pago leva os blocos de ~11h da vespera
 * a ~11h do dia (horario de Brasilia). Medido contra algumas semanas de
 * PPLNS, testando atraso de 0 a 30 horas: a razao recebido/blocos varia bem
 * menos com esta janela do que contando pelo dia local, e o minimo fica em
 * 10 horas. Pool sem medida fica no dia local, sem atraso.
 */
const JANELA_PAGAMENTO: Partial<Record<PoolId, JanelaDeBlocos>> = {
  viabtc: { atrasoHoras: 10, utc: true },
};

/** Dias de blocos para estimar o hashrate da pool; abaixo do minimo, nao ha estimativa. */
const JANELA_HASH_POOL = 28;
const MIN_DIAS_HASH_POOL = 7;

/** Dias inteiros num modo para a fracao medida substituir a taxa publicada. */
const MIN_DIAS_FATOR = { pps: 14, pplns: 28 } as const;
const MAX_DIAS_FATOR = 60;

/** Fracao do dia vista pelo coletor: para medir a fracao, e para entrar na comparacao. */
const COBERTURA_BASE = 0.9;
const COBERTURA_DIA = 0.5;

type ModoComparavel = 'pps' | 'pplns';

export interface FatorModo {
  /** fracao do valor justo (PPS) ou da nossa parte dos blocos (PPLNS) que chega a conta */
  valor: number;
  /** true quando saiu do historico da conta; false quando e a taxa publicada */
  medido: boolean;
  dias: number;
}

export interface DiaComparado {
  date: string;
  recebidoSats: number;
  alternativaSats: number;
  th: number;
  blocos: number | null;
}

/** Balanco de um periodo inteiro num modo que ja terminou. */
export interface PeriodoModo {
  modo: ModoComparavel;
  rotulo: string;
  rotuloAlternativa: string;
  /** primeiro e ultimo dia que entraram na conta */
  desde: string;
  ate: string;
  dias: number;
  diasSemMedida: number;
  recebidoSats: number;
  alternativaSats: number;
  pplnsSorteMediaSats: number;
  sorte: { blocos: number; esperados: number } | null;
  margemPct: number | null;
}

export interface ComparacaoModo {
  ok: true;
  pool: PoolId;
  modoAtual: ModoComparavel;
  rotuloAtual: string;
  rotuloAlternativa: string;
  /** primeiro e ultimo dia que entraram na conta */
  desde: string;
  ate: string;
  dias: number;
  /** dias do periodo sem hashrate ou rede suficientes, fora dos dois lados */
  diasSemMedida: number;
  recebidoSats: number;
  alternativaSats: number;
  /** o que o PPLNS pagaria com a pool achando os blocos esperados */
  pplnsSorteMediaSats: number;
  /** blocos que a pool achou contra os esperados para o hashrate dela */
  sorte: { blocos: number; esperados: number } | null;
  /** um desvio padrao da sorte no periodo, em % */
  margemPct: number | null;
  fatores: { pps: FatorModo; pplns: FatorModo };
  /** janela de blocos de cada dia pago; nula = dia local, sem atraso */
  janelaBlocos: JanelaDeBlocos | null;
  /** do mais recente para o mais antigo */
  porDia: DiaComparado[];
  /** periodos ja encerrados em outro modo, do mais recente para o mais antigo */
  anteriores: PeriodoModo[];
}

export interface ComparacaoIndisponivel {
  ok: false;
  motivo: string;
  /** mesmo sem o modo atual comparavel (na troca, por exemplo), o que ja fechou */
  anteriores?: PeriodoModo[];
}

const somarDias = (d: string, k: number): string =>
  new Date(Date.parse(`${d}T12:00:00Z`) + k * 86_400_000).toISOString().slice(0, 10);

export function compararModos(settings: Settings): ComparacaoModo | ComparacaoIndisponivel {
  if (settings.pool === 'ambas') {
    return {
      ok: false,
      motivo:
        'Durante a migracao as duas pools dividem a fazenda, e o hashrate gravado por dia nao separa uma da outra.',
    };
  }
  const provedor = poolPrincipal(settings);
  const pool = provedor.id;
  const modo = modoDaPool(pool);
  if (!modo) return { ok: false, motivo: 'A pool ainda nao fechou nenhum dia pago.' };
  const hoje = new Date().toLocaleDateString('sv-SE');
  const ganhos = ganhosDaPool(pool).filter((g) => g.date < hoje);
  if (ganhos.length === 0) return { ok: false, motivo: 'A pool ainda nao fechou nenhum dia pago.' };

  const inicio = ganhos[0].date;
  const entrega = entregaMediaDiaria(inicio);
  // Dia pago tambem por outra pool e o da troca: esta so teve a fazenda parte
  // dele, mas o hashrate gravado e o da fazenda inteira no dia. Contado, ele
  // compara meio dia recebido com um dia inteiro do outro modo.
  const dividido = new Set(
    (Object.keys(POOLS) as PoolId[])
      .filter((p) => p !== pool)
      .flatMap((p) => ganhosDaPool(p).filter((g) => g.total > 0).map((g) => g.date)),
  );
  const rede = redeDias(somarDias(inicio, -JANELA_HASH_POOL));
  const slug = provedor.mempoolSlug;
  const janela = JANELA_PAGAMENTO[pool];
  const primeiroBloco = primeiroDiaDeBlocos(slug, janela);
  // O primeiro dia de blocos gravados comeca no meio: a primeira leitura so
  // traz os ultimos cem.
  const blocosValidosDesde = primeiroBloco ? somarDias(primeiroBloco, 1) : null;
  const blocos = blocosValidosDesde
    ? blocosPorDia(slug, blocosValidosDesde, janela)
    : new Map<string, { n: number; sats: number }>();
  const intervalo = Math.max(30, Number(process.env.POLL_INTERVAL_SECONDS) || 60);
  const leiturasPorDia = 86_400 / intervalo;

  /** Hashrate da pool em TH/s pelos blocos dos 28 dias ate `dia`. */
  const hashDaPool = (dia: string): number | null => {
    if (!blocosValidosDesde) return null;
    let soma = 0;
    let n = 0;
    for (let k = 0; k < JANELA_HASH_POOL; k++) {
      const d = somarDias(dia, -k);
      if (d < blocosValidosDesde) break;
      const r = rede.get(d);
      if (!r) continue;
      soma += (blocos.get(d)?.n ?? 0) / blocosPorThDia(r.dificuldade);
      n++;
    }
    return n >= MIN_DIAS_HASH_POOL ? soma / n : null;
  };

  interface Base {
    date: string;
    modo: ReturnType<typeof classificar>;
    recebidoSats: number;
    th: number | null;
    cobertura: number;
    justo: number | null;
    /** nossa parte dos blocos da pool, antes da taxa */
    pplnsBruto: number | null;
    blocos: number | null;
    esperados: number | null;
  }

  const base: Base[] = ganhos.map((g) => {
    const e = dividido.has(g.date) ? undefined : entrega.get(g.date);
    const r = rede.get(g.date);
    const hp = hashDaPool(g.date);
    const temBlocos = blocosValidosDesde !== null && g.date >= blocosValidosDesde;
    const bl = blocos.get(g.date) ?? { n: 0, sats: 0 };
    const th = e ? e.th : null;
    return {
      date: g.date,
      modo: classificar(g),
      recebidoSats: g.total * 1e8,
      th,
      cobertura: e ? e.amostras / leiturasPorDia : 0,
      justo: r ? valorJustoPorTh(r.dificuldade, r.recompensaMedia) : null,
      pplnsBruto: th !== null && hp && hp > 0 && temBlocos ? (th * bl.sats) / hp : null,
      blocos: temBlocos ? bl.n : null,
      esperados: hp && r && temBlocos ? hp * blocosPorThDia(r.dificuldade) : null,
    };
  });

  // Fracao medida de cada modo, so com dias inteiros nele: o dia da troca e
  // os vizinhos misturam os dois e puxariam a media para longe.
  const medir = (m: ModoComparavel): FatorModo | null => {
    let pago = 0;
    let regua = 0;
    let dias = 0;
    for (let i = base.length - 1; i >= 0 && dias < MAX_DIAS_FATOR; i--) {
      const b = base[i];
      if (b.modo !== m || base[i - 1]?.modo !== m || (base[i + 1] && base[i + 1].modo !== m)) continue;
      if (b.cobertura < COBERTURA_BASE || !b.th || b.th <= 0) continue;
      const r = m === 'pps' ? (b.justo !== null ? b.justo * b.th : null) : b.pplnsBruto;
      if (r === null || r <= 0) continue;
      pago += b.recebidoSats;
      regua += r;
      dias++;
    }
    if (dias >= MIN_DIAS_FATOR[m] && regua > 0) return { valor: pago / regua, medido: true, dias };
    const taxa = TAXA_PADRAO[pool];
    return taxa ? { valor: 1 - taxa[m], medido: false, dias } : null;
  };

  const fPps = medir('pps');
  const fPplns = medir('pplns');
  const rotuloPps = ROTULO_PPS[pool];
  const rotuloDe = (m: ModoComparavel): string => (m === 'pps' ? rotuloPps : 'PPLNS');
  if (!fPps || !fPplns) {
    const outro = modo.modo === 'pps' ? 'PPLNS' : modo.modo === 'pplns' ? rotuloPps : 'outro modo';
    return { ok: false, motivo: `Ainda sem historico para estimar o ${outro} nesta pool.` };
  }

  /** Os dias de `desde` a `ate`, pagos no modo `m`, contra o que o outro modo pagaria. */
  const resumir = (m: ModoComparavel, desde: string, ate: string): { periodo: PeriodoModo; porDia: DiaComparado[] } | null => {
    const alternativa: ModoComparavel = m === 'pps' ? 'pplns' : 'pps';
    let recebido = 0;
    let alt = 0;
    let sorteMedia = 0;
    let blocosAchados = 0;
    let blocosEsperados = 0;
    // Dias sem base antes do primeiro que entrou sao so o periodo anterior aos
    // dados (rede e blocos comecaram a ser gravados depois); nao contam como falha.
    const foraDaConta: string[] = [];
    const porDia: DiaComparado[] = [];

    for (const b of base) {
      if (b.date < desde || b.date > ate) continue;
      // Em PPS o pagamento e por share: pago com hashrate zero e leitura que falhou.
      const leituraFalhou = b.modo === 'pps' && b.recebidoSats > 0 && (b.th ?? 0) < 1;
      if (b.th === null || b.cobertura < COBERTURA_DIA || b.justo === null || leituraFalhou) {
        foraDaConta.push(b.date);
        continue;
      }
      const altDia =
        alternativa === 'pps' ? fPps.valor * b.justo * b.th : b.pplnsBruto !== null ? fPplns.valor * b.pplnsBruto : null;
      if (altDia === null) {
        foraDaConta.push(b.date);
        continue;
      }
      recebido += b.recebidoSats;
      alt += altDia;
      sorteMedia += fPplns.valor * b.justo * b.th;
      if (b.blocos !== null && b.esperados !== null) {
        blocosAchados += b.blocos;
        blocosEsperados += b.esperados;
      }
      porDia.push({ date: b.date, recebidoSats: b.recebidoSats, alternativaSats: altDia, th: b.th, blocos: b.blocos });
    }

    if (porDia.length === 0) return null;
    const primeiroContado = porDia[0].date;
    const semMedida = foraDaConta.filter((d) => d > primeiroContado).length;
    porDia.reverse();
    return {
      periodo: {
        modo: m,
        rotulo: rotuloDe(m),
        rotuloAlternativa: rotuloDe(alternativa),
        desde: porDia[porDia.length - 1].date,
        ate: porDia[0].date,
        dias: porDia.length,
        diasSemMedida: semMedida,
        recebidoSats: recebido,
        alternativaSats: alt,
        pplnsSorteMediaSats: sorteMedia,
        sorte: blocosEsperados > 0 ? { blocos: blocosAchados, esperados: blocosEsperados } : null,
        margemPct: blocosEsperados > 0 ? 100 / Math.sqrt(blocosEsperados) : null,
      },
      porDia,
    };
  };

  // Trechos seguidos num mesmo modo, como o detector de modo os enxerga: dia
  // sem pagamento nao interrompe, dia misturado (a troca) sim.
  const trechos: { modo: NonNullable<Base['modo']>; desde: string; ate: string }[] = [];
  for (const b of base) {
    if (!b.modo) continue;
    const t = trechos[trechos.length - 1];
    if (t && t.modo === b.modo) t.ate = b.date;
    else trechos.push({ modo: b.modo, desde: b.date, ate: b.date });
  }
  const anteriores: PeriodoModo[] = [];
  trechos.forEach((t, i) => {
    if (t.ate >= modo.desde || (t.modo !== 'pps' && t.modo !== 'pplns')) return;
    // A troca acontece no meio de um dia. Quando a pool nao o marca como
    // misturado, ele fecha o trecho antigo com so parte do dia pago no modo
    // antigo (bem abaixo de um dia normal) e sai da conta.
    const prox = trechos[i + 1];
    const ate = prox && (prox.modo === 'pps' || prox.modo === 'pplns') ? somarDias(t.ate, -1) : t.ate;
    const r = ate >= t.desde ? resumir(t.modo, t.desde, ate) : null;
    if (r) anteriores.push(r.periodo);
  });
  anteriores.reverse();

  if (modo.modo === 'misto') {
    return {
      ok: false,
      motivo: 'Modo em troca: a comparacao volta quando a pool fechar o primeiro dia inteiro no modo novo.',
      anteriores,
    };
  }
  if (modo.modo === 'solo') {
    return { ok: false, motivo: 'Em Solo a comparacao com PPS ou PPLNS nao se aplica.', anteriores };
  }

  const atual: ModoComparavel = modo.modo;
  const r = resumir(atual, modo.desde, hoje);
  if (!r) {
    return {
      ok: false,
      motivo:
        `Nenhum dia em ${modo.rotulo} com hashrate e dados da rede suficientes ainda.` +
        ([...dividido].some((d) => d >= modo.desde)
          ? ' O dia da troca de pool fica de fora, porque nele a fazenda fica dividida entre as duas; a conta comeca no primeiro dia inteiro na pool nova.'
          : ''),
      anteriores,
    };
  }
  const p = r.periodo;
  return {
    ok: true,
    pool,
    modoAtual: atual,
    rotuloAtual: atual === 'pps' ? modo.rotulo : 'PPLNS',
    rotuloAlternativa: p.rotuloAlternativa,
    desde: p.desde,
    ate: p.ate,
    dias: p.dias,
    diasSemMedida: p.diasSemMedida,
    recebidoSats: p.recebidoSats,
    alternativaSats: p.alternativaSats,
    pplnsSorteMediaSats: p.pplnsSorteMediaSats,
    sorte: p.sorte,
    margemPct: p.margemPct,
    fatores: { pps: fPps, pplns: fPplns },
    janelaBlocos: janela ?? null,
    porDia: r.porDia,
    anteriores,
  };
}
