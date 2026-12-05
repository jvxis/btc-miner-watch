import { compararPools, type ComparacaoPools, type ComparacaoPoolsIndisponivel } from './comparacaoPools';
import { modoDaPool, poolPrincipal } from './pools';
import type { PoolId } from './pools/types';
import type { Settings } from './types';

/**
 * Quanto 1 TH/s rende por dia agora, na pool e no modo atuais.
 *
 * A media do que a pool pagou nos ultimos dias olha para tras: depois de uma
 * troca de pool ou de modo ela arrasta o periodo anterior por semanas, e uma
 * mudanca de dificuldade so aparece diluida. Aqui a conta e o valor justo da
 * rede de hoje (dificuldade e recompensa media por bloco) vezes a fracao dele
 * que a pool e o modo atuais entregam — a mesma regua da aba POOLS.
 *
 * A fracao sai do periodo atual medido quando ele ja tem dias bastantes; antes
 * disso, da taxa publicada pela pool.
 */

type ModoBase = 'pps' | 'pplns' | 'solo';

/** Dias seguidos na pool e no modo atuais para a fracao medida valer. */
const MIN_DIAS: Record<ModoBase, number> = { pps: 7, pplns: 14, solo: 60 };

/**
 * Taxas publicadas, usadas so ate o periodo atual ter dias medidos. As da
 * AntPool sao as do painel da conta (PPLNS 2%, FPPS 4%); os comparadores de
 * pools na internet trazem valores antigos.
 */
const PUBLICADA: Record<PoolId, Partial<Record<ModoBase, number>>> = {
  viabtc: { pps: 0.04, pplns: 0.02 },
  antpool: { pps: 0.04, pplns: 0.02 },
};

export interface Rendimento {
  satsPorThDia: number;
  /** fracao do valor justo da rede que chega a conta */
  fracao: number;
  /** 'medida' = do periodo atual; 'publicada' = da taxa da pool */
  fonte: 'medida' | 'publicada';
  justoPorTh: number;
  pool: PoolId;
  rotulo: string;
  /** dias medidos no periodo atual, e quantos faltam para a medida valer */
  dias: number;
  minDias: number;
}

/** O comparativo le o banco inteiro e o mempool.space: recalcula a cada 10 minutos. */
let memo: { at: number; valor: ComparacaoPools | ComparacaoPoolsIndisponivel } | null = null;
const MEMO_MS = 10 * 60_000;

async function comparativo(settings: Settings): Promise<ComparacaoPools | ComparacaoPoolsIndisponivel> {
  if (memo && Date.now() - memo.at < MEMO_MS) return memo.valor;
  const valor = await compararPools(settings);
  memo = { at: Date.now(), valor };
  return valor;
}

const somarDias = (d: string, k: number): string =>
  new Date(Date.parse(`${d}T12:00:00Z`) + k * 86_400_000).toISOString().slice(0, 10);

export async function rendimentoAtual(settings: Settings): Promise<Rendimento | null> {
  const cmp = await comparativo(settings);
  if (!cmp.ok || cmp.justoHojePorTh === null) return null;

  const pool = poolPrincipal(settings).id;
  const modo = modoDaPool(pool);
  if (!modo || modo.modo === 'misto') return null;
  const base = modo.modo as ModoBase;
  const minDias = MIN_DIAS[base];

  // Periodo atual: o mais recente desta pool, no mesmo modo, fechado ha pouco.
  const hoje = new Date().toLocaleDateString('sv-SE');
  const periodo = cmp.periodos.find((p) => p.pool === pool);
  const atual = periodo && periodo.modo === base && periodo.ate >= somarDias(hoje, -4) ? periodo : null;
  const dias = atual?.dias ?? 0;

  let fracao: number;
  let fonte: Rendimento['fonte'];
  if (atual && dias >= minDias && atual.pct > 0) {
    fracao = atual.pct / 100;
    fonte = 'medida';
  } else {
    const taxa = PUBLICADA[pool]?.[base];
    if (taxa === undefined) return null;
    fracao = 1 - taxa;
    fonte = 'publicada';
  }

  return {
    satsPorThDia: cmp.justoHojePorTh * fracao,
    fracao,
    fonte,
    justoPorTh: cmp.justoHojePorTh,
    pool,
    rotulo: modo.rotulo,
    dias,
    minDias,
  };
}
