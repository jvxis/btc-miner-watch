import { payload } from './energyReport';
import { fracaoHost } from './participacaoConta';
import type { Settings } from './types';

/**
 * Modelo de participacao: em vez de pagar a energia, o host fica com uma parte
 * da producao. A conta no ritmo de hoje esta em participacaoConta.ts; aqui, o
 * historico.
 */

export interface MesParticipacao {
  month: string;
  /** mes em curso: minerado e energia ate hoje */
  partial: boolean;
  mineradoSats: number;
  /** custo da competencia em sats (pago na data do pagamento, ou estimado) */
  energiaSats: number;
  fonteCusto: string;
  sobraEnergia: number;
  sobraParticipacao: number;
  /** participacao menos energia: positivo = a participacao teria rendido mais */
  diferenca: number;
}

export interface SimulacaoParticipacao {
  pctHost: number;
  desde: string | null;
  meses: MesParticipacao[];
  total: { mineradoSats: number; energiaSats: number; sobraEnergia: number; sobraParticipacao: number; diferenca: number };
}

/** O relatorio de energia le meses de historico: 10 minutos de memoria. */
let memo: { at: number; pct: number; valor: SimulacaoParticipacao } | null = null;
const MEMO_MS = 10 * 60_000;

/**
 * E se a operacao inteira tivesse sido no modelo de participacao.
 *
 * Mes a mes, pelas mesmas competencias da Carteira: o minerado no mes contra o
 * custo da competencia em sats — pago, na cotacao do dia do pagamento; senao,
 * o faturado ou o contrato na cotacao de hoje. O mes em curso entra pelo
 * trecho ja decorrido. Parada nao muda a comparacao: na participacao, o host
 * recebe menos junto; pagando a energia, o credito de parada ja esta na conta.
 */
export async function simularParticipacao(settings: Settings): Promise<SimulacaoParticipacao> {
  const pctHost = settings.hostParticipacaoPct;
  if (memo && memo.pct === pctHost && Date.now() - memo.at < MEMO_MS) return memo.valor;

  const host = fracaoHost(pctHost);
  const { bills } = await payload();
  const meses: MesParticipacao[] = bills
    .filter((b) => b.minedSats > 0)
    .map((b) => {
      const energiaSats = b.costAccruedSats;
      const sobraEnergia = b.minedSats - energiaSats;
      const sobraParticipacao = b.minedSats * (1 - host);
      return {
        month: b.month,
        partial: b.partial,
        mineradoSats: b.minedSats,
        energiaSats,
        fonteCusto: b.costSource,
        sobraEnergia,
        sobraParticipacao,
        diferenca: sobraParticipacao - sobraEnergia,
      };
    })
    .sort((a, b) => (a.month < b.month ? 1 : -1));

  const soma = (k: keyof Pick<MesParticipacao, 'mineradoSats' | 'energiaSats' | 'sobraEnergia' | 'sobraParticipacao' | 'diferenca'>) =>
    meses.reduce((s, m) => s + m[k], 0);
  const valor: SimulacaoParticipacao = {
    pctHost,
    desde: meses.length > 0 ? meses[meses.length - 1].month : null,
    meses,
    total: {
      mineradoSats: soma('mineradoSats'),
      energiaSats: soma('energiaSats'),
      sobraEnergia: soma('sobraEnergia'),
      sobraParticipacao: soma('sobraParticipacao'),
      diferenca: soma('diferenca'),
    },
  };
  memo = { at: Date.now(), pct: pctHost, valor };
  return valor;
}
