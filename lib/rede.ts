import { gravarRedeDias } from './db';

/**
 * Dificuldade e recompensa media por bloco de cada dia, do mempool.space.
 *
 * Com as duas, sai o valor justo de 1 TH/s num dia: o que a rede pagou em
 * media por aquele hashrate, antes de qualquer taxa de pool. E a regua comum
 * que permite comparar o que um modo de pagamento pagou com o que o outro
 * teria pago no mesmo dia (ver comparacaoModo.ts).
 */

const BASE = 'https://mempool.space/api/v1/mining';

async function json<T>(url: string): Promise<T | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { accept: 'application/json' } });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

interface HashrateBruto {
  difficulty?: { time: number; difficulty: number }[];
}

interface RecompensaBruta {
  timestamp: number;
  avgRewards: number;
}

/**
 * Busca os ultimos tres meses e grava dia a dia. A dificuldade vem como lista
 * de ajustes, e cada dia leva a que estava valendo ao meio-dia.
 */
export async function sincronizarRede(): Promise<number> {
  const [hr, rw] = await Promise.all([
    json<HashrateBruto>(`${BASE}/hashrate/3m`),
    json<RecompensaBruta[]>(`${BASE}/blocks/rewards/3m`),
  ]);
  const ajustes = (hr?.difficulty ?? []).slice().sort((a, b) => a.time - b.time);
  if (ajustes.length === 0 || !rw || rw.length === 0) return 0;

  const dificuldadeEm = (t: number): number | null => {
    let d: number | null = null;
    for (const a of ajustes) {
      if (a.time <= t) d = a.difficulty;
      else break;
    }
    return d;
  };

  // A fonte devolve varios pontos por dia (cada um a media de um grupo de
  // blocos); o dia fica com a media deles.
  const porDia = new Map<string, { soma: number; n: number }>();
  for (const r of rw) {
    if (!(r.avgRewards > 0)) continue;
    const date = new Date(r.timestamp * 1000).toISOString().slice(0, 10);
    const acc = porDia.get(date) ?? { soma: 0, n: 0 };
    acc.soma += r.avgRewards;
    acc.n++;
    porDia.set(date, acc);
  }

  const dias: { date: string; dificuldade: number; recompensaMedia: number }[] = [];
  for (const [date, acc] of porDia) {
    const dificuldade = dificuldadeEm(Date.parse(`${date}T12:00:00Z`) / 1000);
    if (dificuldade === null) continue;
    dias.push({ date, dificuldade, recompensaMedia: acc.soma / acc.n });
  }
  // O dia de hoje ainda esta em formacao na fonte; ele e regravado depois.
  if (dias.length) gravarRedeDias(dias);
  return dias.length;
}

/** Sats que 1 TH/s rende num dia inteiro, sem taxa de pool, na media da rede. */
export function valorJustoPorTh(dificuldade: number, recompensaMediaSats: number): number {
  return ((86_400 * 1e12) / (dificuldade * 2 ** 32)) * recompensaMediaSats;
}

/** Blocos que 1 TH/s acharia num dia, em media. */
export function blocosPorThDia(dificuldade: number): number {
  return (86_400 * 1e12) / (dificuldade * 2 ** 32);
}
