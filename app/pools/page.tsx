'use client';

import useSWR from 'swr';
import { KeyValue, Panel, Stat } from '@/components/ui';
import { fetcher, useOverview } from '@/lib/client';
import type { ComparacaoPools, ComparacaoPoolsIndisponivel, PeriodoPool } from '@/lib/comparacaoPools';
import { fmtHash, fmtMoney, fmtNum, fmtPct } from '@/lib/format';
import { POOL_LABEL } from '@/lib/pools/types';

/** '2026-11-07' vira '07/11'. */
const diaCurto = (dia: string): string => dia.slice(8, 10) + '/' + dia.slice(5, 7);
const sats = (v: number): string => `${fmtNum(Math.round(v))} sats`;

function CartaoPeriodo({
  p,
  nominalTh,
  dinheiro,
  atual,
}: {
  p: PeriodoPool;
  nominalTh: number;
  dinheiro: (s: number) => string;
  atual: boolean;
}) {
  const pouco = p.margemPct !== null && p.margemPct > 5;
  return (
    <div className={`border p-3 ${atual ? 'border-phos/60' : 'border-phos/20'}`}>
      <div className="flex items-baseline justify-between gap-2">
        <span className="panel-title">
          {p.label} · {p.rotulo}
        </span>
        <span className="text-[0.62rem] dimmer">{atual ? 'ATUAL' : 'encerrado'}</span>
      </div>
      <p className="mt-1 text-[0.65rem] dim">
        {diaCurto(p.desde)} a {diaCurto(p.ate)} · {p.dias} dia(s)
        {p.diasFora > 0 && <span className="dimmer"> (+{p.diasFora} fora da conta)</span>}
      </p>
      <div className="mt-3 grid grid-cols-2 gap-3">
        <Stat
          label="Do valor justo"
          value={fmtPct(p.pct, 1)}
          sub={p.margemPct !== null ? `±${fmtPct(p.margemPct, 1)} so de sorte` : 'por share, sem sorte'}
          tone={pouco ? 'warn' : 'normal'}
          hint="Recebido sobre o que a rede pagou em media pelo mesmo hashrate nos mesmos dias, antes da taxa da pool."
        />
        <Stat
          label={`A ${fmtHash(nominalTh, 1)} hoje`}
          value={p.satsDiaNominal !== null ? fmtNum(Math.round(p.satsDiaNominal)) : '—'}
          sub={p.satsDiaNominal !== null ? `sats/dia · ${dinheiro(p.satsDiaNominal)}` : 'sem dados da rede'}
          hint="O que esta pool, neste modo, pagaria por dia com a rede de hoje e a fazenda inteira no nominal."
        />
      </div>
      <div className="mt-3 space-y-[2px]">
        <KeyValue k="Hashrate medio entregue" v={fmtHash(p.thMedio, 2)} />
        <KeyValue k="Recebido no periodo" v={sats(p.recebidoSats)} />
        <KeyValue k="Valor justo do periodo" v={sats(p.justoSats)} />
      </div>
    </div>
  );
}

export default function PoolsPage() {
  const { data, error } = useSWR<ComparacaoPools | ComparacaoPoolsIndisponivel>('/api/pools', fetcher, {
    refreshInterval: 300_000,
    keepPreviousData: true,
  });
  const { data: ov } = useOverview();

  if (error) return <Panel title="Erro"><p className="text-crit text-sm">{String(error.message)}</p></Panel>;
  if (!data) return <p className="dim caret py-8">CARREGANDO COMPARATIVO DAS POOLS</p>;
  if (!data.ok) {
    return (
      <Panel title="Comparativo das pools">
        <p className="text-[0.7rem] dim">{data.motivo}</p>
      </Panel>
    );
  }

  const cur = ov?.settings.primaryCurrency ?? 'BRL';
  const price = ov ? (cur === 'BRL' ? ov.market.btcBrl : ov.market.btcUsd) : 0;
  const dinheiro = (s: number) => (price > 0 ? fmtMoney((s / 1e8) * price, cur, true) : '—');

  // O periodo mais recente de cada pool fica em destaque; o resto vai para a tabela.
  const atuais = new Map<string, PeriodoPool>();
  for (const p of data.periodos) if (!atuais.has(p.pool)) atuais.set(p.pool, p);
  const destaque = [...atuais.values()];
  const [a, b] = destaque;
  const diferenca =
    a && b && a.satsDiaNominal !== null && b.satsDiaNominal !== null ? a.satsDiaNominal - b.satsDiaNominal : null;

  return (
    <div className="space-y-4">
      <Panel title="Comparativo das pools" right={`${data.periodos.length} periodo(s)`}>
        <p className="text-[0.7rem] dim">
          A regua e o <span className="hot">valor justo da rede</span>: o que 1 TH/s rendeu em media em cada dia, pela
          dificuldade e pela recompensa dos blocos (subsidio + taxas), antes da taxa de qualquer pool. Dividir o que a
          pool pagou por ele tira da conta a dificuldade, as taxas da rede e o hashrate de cada dia. O que sobra e da
          pool: a taxa dela e, em PPLNS, a sorte dela com os blocos. Por isso periodos diferentes, em pools e modos
          diferentes, ficam comparaveis.
        </p>

        <div className="mt-4 grid gap-3 md:grid-cols-2">
          {destaque.map((p) => (
            <CartaoPeriodo key={`${p.pool}-${p.desde}`} p={p} nominalTh={data.nominalTh} dinheiro={dinheiro} atual />
          ))}
        </div>

        {diferenca !== null && a && b && (
          <p className="mt-3 text-[0.7rem]">
            Pelo ritmo de cada periodo, a {a.label} ({a.rotulo}) paga{' '}
            <span className={diferenca >= 0 ? 'hot' : 'text-crit'}>
              {diferenca >= 0 ? '+' : '−'}
              {sats(Math.abs(diferenca))}/dia
            </span>{' '}
            ({dinheiro(Math.abs(diferenca))}) em relacao a {b.label} ({b.rotulo}), ou{' '}
            {diferenca >= 0 ? '+' : '−'}
            {sats(Math.abs(diferenca) * 30)} em 30 dias.
            {(a.margemPct ?? 0) > 3 || (b.margemPct ?? 0) > 3 ? (
              <span className="dim"> Ainda dentro da margem de sorte: precisa de mais dias para afirmar.</span>
            ) : null}
          </p>
        )}

        {(Object.keys(POOL_LABEL) as (keyof typeof POOL_LABEL)[])
          .filter((id) => !atuais.has(id))
          .map((id) => (
            <p key={id} className="mt-3 text-[0.65rem] dim">
              {POOL_LABEL[id]}: entra aqui quando fechar o primeiro dia pago com hashrate medido. O dia de uma troca
              de pool fica de fora, porque nele a fazenda se divide entre as duas.
            </p>
          ))}

        {data.atrasoAConfirmar.length > 0 && (
          <p className="mt-3 text-[0.62rem] text-warn">
            {data.atrasoAConfirmar.map((p) => POOL_LABEL[p]).join(' e ')}: ainda falta confirmar se o ganho e gravado
            no dia minerado ou no dia do credito. Ate la, o dia de cada pagamento pode estar deslocado em um.
          </p>
        )}
      </Panel>

      {data.periodos.length > destaque.length && (
        <Panel title="Todos os periodos">
          <div className="overflow-x-auto">
            <table className="term">
              <thead>
                <tr>
                  <th>Pool</th>
                  <th>Modo</th>
                  <th>Periodo</th>
                  <th>Dias</th>
                  <th>TH/s medio</th>
                  <th>Recebido</th>
                  <th>Valor justo</th>
                  <th>Do justo</th>
                  <th title="O que este periodo pagaria por dia com a rede de hoje e a fazenda no nominal.">
                    Hoje, no nominal
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.periodos.map((p) => (
                  <tr key={`${p.pool}-${p.desde}`}>
                    <td>{p.label}</td>
                    <td>{p.rotulo}</td>
                    <td className="dim">
                      {diaCurto(p.desde)} a {diaCurto(p.ate)}
                    </td>
                    <td className="dim">
                      {p.dias}
                      {p.diasFora > 0 && <span className="dimmer"> (+{p.diasFora})</span>}
                    </td>
                    <td className="dim">{fmtNum(p.thMedio, 0)}</td>
                    <td className="hot">{fmtNum(Math.round(p.recebidoSats))}</td>
                    <td className="dim">{fmtNum(Math.round(p.justoSats))}</td>
                    <td className="hot">
                      {fmtPct(p.pct, 1)}
                      {p.margemPct !== null && <span className="dimmer"> ±{fmtPct(p.margemPct, 1)}</span>}
                    </td>
                    <td className="dim">
                      {p.satsDiaNominal !== null ? `${fmtNum(Math.round(p.satsDiaNominal))} sats/dia` : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}

      <Panel title="Dia a dia" right="mais recente primeiro">
        <div className="max-h-[480px] overflow-auto">
          <table className="term">
            <thead className="sticky top-0 bg-[rgb(var(--bg))]">
              <tr>
                <th>Dia</th>
                <th>Pool</th>
                <th>Modo</th>
                <th>TH/s</th>
                <th>Recebido</th>
                <th>Valor justo</th>
                <th>Do justo</th>
              </tr>
            </thead>
            <tbody>
              {data.porDia.map((d) => (
                <tr key={`${d.date}-${d.pool}`} className={d.fora ? 'opacity-60' : ''}>
                  <td>{diaCurto(d.date)}</td>
                  <td>{POOL_LABEL[d.pool]}</td>
                  <td className="dim">{d.rotulo}</td>
                  <td className="dim">{d.th !== null ? fmtNum(d.th, 0) : '—'}</td>
                  <td className="hot">{fmtNum(Math.round(d.recebidoSats))}</td>
                  <td className="dim">{d.justoSats !== null ? fmtNum(Math.round(d.justoSats)) : '—'}</td>
                  <td className={d.fora ? 'dimmer' : 'hot'}>
                    {d.pct !== null ? fmtPct(d.pct, 1) : '—'}
                    {d.fora && <span className="dimmer"> · {d.fora}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-2 text-[0.62rem] dimmer">
          Valores em sats. Dia fora da conta aparece apagado, com o motivo. Em PPLNS cada dia oscila com os blocos que a
          pool achou: um dia so nao diz nada, e a margem de sorte encolhe com a raiz do numero de dias.
        </p>
      </Panel>
    </div>
  );
}
