import type { FleetTotals } from './types';

/**
 * Conta do modelo de participacao no ritmo de hoje, sem banco: roda tambem no
 * navegador. A simulacao do historico fica em participacao.ts.
 *
 * Pagando a energia, sobra o minerado menos a conta. Na participacao, sobra o
 * minerado vezes (1 - parte do host). A conta e fixa em dolar e a producao nao
 * muda com o preco, entao a escolha depende do BTC:
 *
 *   virada = conta diaria em dolar / (parte do host x BTC minerado por dia)
 *
 * Abaixo da virada a participacao rende mais; acima, pagar a energia.
 */

export interface ParticipacaoHoje {
  sobraEnergiaDia: number;
  sobraParticipacaoDia: number;
  /** participacao menos energia, sats/dia */
  diferencaDia: number;
  viradaUsd: number;
  viradaBrl: number;
  participacaoRendeMais: boolean;
}

export const fracaoHost = (pct: number): number => Math.min(0.99, Math.max(0.01, pct / 100));

export function participacaoHoje(
  t: Pick<FleetTotals, 'revenueDaySats' | 'revenueDayBtc' | 'costDaySats' | 'costDayUsd'>,
  usdBrl: number,
  pctHost: number,
): ParticipacaoHoje | null {
  if (t.revenueDayBtc <= 0 || t.costDayUsd <= 0) return null;
  const host = fracaoHost(pctHost);
  const sobraEnergiaDia = t.revenueDaySats - t.costDaySats;
  const sobraParticipacaoDia = t.revenueDaySats * (1 - host);
  const viradaUsd = t.costDayUsd / (host * t.revenueDayBtc);
  return {
    sobraEnergiaDia,
    sobraParticipacaoDia,
    diferencaDia: sobraParticipacaoDia - sobraEnergiaDia,
    viradaUsd,
    viradaBrl: viradaUsd * usdBrl,
    participacaoRendeMais: sobraParticipacaoDia > sobraEnergiaDia,
  };
}
