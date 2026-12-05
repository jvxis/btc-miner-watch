'use client';

import useSWR from 'swr';
import { Panel, Stat } from '@/components/ui';
import { fetcher } from '@/lib/client';
import { fmtMoney, fmtNum } from '@/lib/format';
import type { SimulacaoParticipacao } from '@/lib/participacao';
import { participacaoHoje } from '@/lib/participacaoConta';
import type { FleetTotals, MarketData } from '@/lib/types';

const MESES = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
/** '2026-11' vira 'nov/26'. */
const mesCurto = (m: string): string => `${MESES[Number(m.slice(5, 7)) - 1]}/${m.slice(2, 4)}`;
const sinal = (v: number): string => `${v >= 0 ? '+' : '−'}${fmtNum(Math.abs(Math.round(v)))}`;

/**
 * E se, em vez de pagar a energia, o host ficasse com parte da producao.
 * O ritmo de hoje vem do painel; o historico, das competencias da Carteira.
 */
export function Participacao({
  t,
  market,
  pctHost,
  cur,
}: {
  t: FleetTotals;
  market: MarketData;
  pctHost: number;
  cur: 'BRL' | 'USD';
}) {
  const { data } = useSWR<SimulacaoParticipacao>('/api/participacao', fetcher, {
    refreshInterval: 600_000,
    keepPreviousData: true,
  });
  const hoje = participacaoHoje(t, market.usdBrl, pctHost);
  const preco = cur === 'BRL' ? market.btcBrl : market.btcUsd;
  const emDinheiro = (sats: number) => (preco > 0 ? fmtMoney((sats / 1e8) * preco, cur, true) : '—');
  const fica = 100 - pctHost;

  return (
    <Panel title="Modelo de participacao" right={`${pctHost}% da producao para o host, sem conta de energia`}>
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)]">
        {/* ---------------------------------------------- ritmo de hoje */}
        <div>
          <div className="panel-title">No ritmo de hoje</div>
          {hoje ? (
            <>
              <div className="mt-2 grid grid-cols-2 gap-3">
                <Stat
                  label="Pagando a energia"
                  value={fmtNum(Math.round(hoje.sobraEnergiaDia))}
                  sub={`sats/dia · ${emDinheiro(hoje.sobraEnergiaDia)}`}
                  tone={hoje.sobraEnergiaDia < 0 ? 'crit' : 'normal'}
                />
                <Stat
                  label={`Ficando com ${fica}%`}
                  value={fmtNum(Math.round(hoje.sobraParticipacaoDia))}
                  sub={`sats/dia · ${emDinheiro(hoje.sobraParticipacaoDia)}`}
                />
              </div>
              <p
                className={`mt-3 border px-2 py-1 text-[0.72rem] ${
                  hoje.participacaoRendeMais ? 'border-warn/60 text-warn' : 'border-phos/30 hot'
                }`}
              >
                {hoje.participacaoRendeMais
                  ? `A participacao renderia mais hoje: ${sinal(hoje.diferencaDia)} sats/dia (${emDinheiro(hoje.diferencaDia)}).`
                  : `Pagar a energia rende mais hoje: ${sinal(-hoje.diferencaDia)} sats/dia (${emDinheiro(-hoje.diferencaDia)}).`}
              </p>
              <p className="mt-2 text-[0.68rem]">
                Preco de virada:{' '}
                <span className="hot">
                  {fmtMoney(hoje.viradaUsd, 'USD', true)} · {fmtMoney(hoje.viradaBrl, 'BRL', true)}
                </span>
                <span className="dim"> — com o BTC abaixo disso, a participacao rende mais.</span>
              </p>
            </>
          ) : (
            <p className="mt-2 text-[0.68rem] dim">Sem receita ou custo projetados para comparar.</p>
          )}
          <p className="mt-3 text-[0.6rem] dimmer">
            A conta de energia e fixa em dolar e a producao em sats nao muda com o preco: quanto mais baixo o BTC, mais
            sats a energia consome, enquanto a parte do host continua sendo {pctHost}%. O app avisa no Telegram quando a
            participacao passa a render mais, e de novo quando deixa de render.
          </p>
        </div>

        {/* ---------------------------------------------- historico */}
        <div>
          <div className="flex items-baseline justify-between gap-2">
            <span className="panel-title">E se fosse assim desde o inicio</span>
            {data?.desde && <span className="text-[0.62rem] dimmer">desde {mesCurto(data.desde)}</span>}
          </div>
          {!data ? (
            <p className="mt-2 text-[0.68rem] dim caret">CALCULANDO</p>
          ) : data.meses.length === 0 ? (
            <p className="mt-2 text-[0.68rem] dim">Nenhum mes com producao registrada ainda.</p>
          ) : (
            <>
              <p className="mt-2 text-[0.72rem]">
                Pagando a energia sobraram <span className="hot">{fmtNum(Math.round(data.total.sobraEnergia))} sats</span>;
                na participacao teriam sobrado{' '}
                <span className="hot">{fmtNum(Math.round(data.total.sobraParticipacao))} sats</span>. Diferenca:{' '}
                <span className={data.total.diferenca > 0 ? 'text-warn' : 'hot'}>
                  {sinal(data.total.diferenca)} sats ({emDinheiro(data.total.diferenca)} hoje)
                </span>{' '}
                {data.total.diferenca > 0 ? 'a favor da participacao.' : 'a favor de pagar a energia.'}
              </p>
              <div className="mt-2 max-h-[260px] overflow-auto">
                <table className="term">
                  <thead className="sticky top-0 bg-[rgb(var(--bg))]">
                    <tr>
                      <th>Mes</th>
                      <th>Minerado</th>
                      <th>Energia</th>
                      <th>Sobra pagando energia</th>
                      <th>Sobra com {fica}%</th>
                      <th>Participacao − energia</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.meses.map((m) => (
                      <tr key={m.month}>
                        <td>
                          {mesCurto(m.month)}
                          {m.partial && <span className="dimmer"> (ate hoje)</span>}
                        </td>
                        <td className="dim">{fmtNum(Math.round(m.mineradoSats))}</td>
                        <td className="dim" title={`custo ${m.fonteCusto}`}>
                          {fmtNum(Math.round(m.energiaSats))}
                          {m.fonteCusto !== 'pago' && <span className="dimmer"> *</span>}
                        </td>
                        <td className={m.sobraEnergia < 0 ? 'text-crit' : 'hot'}>{fmtNum(Math.round(m.sobraEnergia))}</td>
                        <td className="hot">{fmtNum(Math.round(m.sobraParticipacao))}</td>
                        <td className={m.diferenca > 0 ? 'text-warn' : 'hot'}>{sinal(m.diferenca)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="mt-2 text-[0.6rem] dimmer">
                Valores em sats, pelas competencias da Carteira. Energia paga entra pelo que saiu na data do pagamento; *
                faturada ou estimada, na cotacao de hoje. O mes em curso vai ate hoje. Meses de cortesia entram como foram,
                sem conta de energia.
              </p>
            </>
          )}
        </div>
      </div>
    </Panel>
  );
}
