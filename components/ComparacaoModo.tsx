'use client';

import type {
  ComparacaoIndisponivel,
  ComparacaoModo as Comparacao,
  FatorModo,
  PeriodoModo,
} from '@/lib/comparacaoModo';
import { fmtMoney, fmtNum, fmtPct } from '@/lib/format';
import { KeyValue, Panel } from './ui';

/** '2026-11-07' vira '07/11'. */
const diaCurto = (dia: string): string => dia.slice(8, 10) + '/' + dia.slice(5, 7);
const sats = (v: number): string => `${fmtNum(Math.round(v))} sats`;
const comSinal = (v: number): string => (v > 0 ? '+' : v < 0 ? '−' : '') + fmtNum(Math.abs(Math.round(v)));

function textoBase(f: FatorModo, regua: string): string {
  return f.medido ? `${fmtPct(f.valor * 100, 1)} ${regua}, medido em ${f.dias} dias` : `${fmtPct(f.valor * 100, 1)} (taxa publicada)`;
}

/** Balanco de cada periodo ja encerrado em outro modo: some da comparacao principal quando o modo troca. */
function PeriodosAnteriores({
  periodos,
  price,
  cur,
}: {
  periodos: PeriodoModo[];
  price: number;
  cur: 'BRL' | 'USD';
}) {
  if (periodos.length === 0) return null;
  return (
    <div className="mt-4">
      <p className="text-[0.7rem] dim">Periodos anteriores</p>
      <div className="mt-1 overflow-x-auto border-t border-phos/15">
        <table className="term">
          <thead>
            <tr>
              <th>Periodo</th>
              <th>Modo</th>
              <th>Dias</th>
              <th>Recebido</th>
              <th>Outro modo teria pago</th>
              <th>Diferenca</th>
              <th title="Blocos achados pela pool contra os esperados para o hashrate dela, nos dias que entraram na conta.">
                Sorte da pool
              </th>
            </tr>
          </thead>
          <tbody>
            {periodos.map((p) => {
              const dif = p.recebidoSats - p.alternativaSats;
              const pct = p.alternativaSats > 0 ? (dif / p.alternativaSats) * 100 : 0;
              const dentro = p.margemPct !== null && Math.abs(pct) <= p.margemPct;
              const cor = dif >= 0 ? 'hot' : dentro ? 'text-warn' : 'text-crit';
              return (
                <tr key={`${p.modo}-${p.desde}`}>
                  <td>
                    {diaCurto(p.desde)} a {diaCurto(p.ate)}
                  </td>
                  <td>{p.rotulo}</td>
                  <td className="dim">
                    {p.dias}
                    {p.diasSemMedida > 0 && <span className="dimmer"> (+{p.diasSemMedida} fora)</span>}
                  </td>
                  <td className="hot" title={fmtMoney((p.recebidoSats / 1e8) * price, cur, true)}>
                    {fmtNum(Math.round(p.recebidoSats))}
                  </td>
                  <td className="dim" title={fmtMoney((p.alternativaSats / 1e8) * price, cur, true)}>
                    {p.rotuloAlternativa}: {fmtNum(Math.round(p.alternativaSats))}
                  </td>
                  <td className={cor}>
                    {comSinal(dif)} ({pct > 0 ? '+' : ''}
                    {fmtPct(pct, 1)})
                  </td>
                  <td className="dim">
                    {p.sorte
                      ? `${fmtPct((p.sorte.blocos / p.sorte.esperados) * 100, 0)} ±${fmtPct(p.margemPct ?? 0, 1)}`
                      : '—'}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="mt-1 text-[0.62rem] dimmer">
        Valores em sats; o valor em dinheiro aparece ao parar o mouse. Na troca, o que o modo antigo ainda paga cai nos
        primeiros dias do novo, e o dia em que a troca foi feita fica de fora do periodo que terminou.
      </p>
    </div>
  );
}

export function ComparacaoModo({
  dados,
  price,
  cur,
}: {
  dados: Comparacao | ComparacaoIndisponivel | null | undefined;
  price: number;
  cur: 'BRL' | 'USD';
}) {
  if (!dados) return null;
  if (!dados.ok) {
    return (
      <Panel title="Modo de pagamento: comparacao">
        <p className="text-[0.7rem] dim">{dados.motivo}</p>
        <PeriodosAnteriores periodos={dados.anteriores ?? []} price={price} cur={cur} />
      </Panel>
    );
  }

  const c = dados;
  const dif = c.recebidoSats - c.alternativaSats;
  const difPct = c.alternativaSats > 0 ? (dif / c.alternativaSats) * 100 : 0;
  const dentro = c.margemPct !== null && Math.abs(difPct) <= c.margemPct;
  const emPplns = c.modoAtual === 'pplns';
  const dinheiro = (v: number) => fmtMoney((v / 1e8) * price, cur, true);
  const textoJanela = c.janelaBlocos
    ? `Blocos que a pool pagou em cada dia: o dia dela fecha a meia-noite ${c.janelaBlocos.utc ? 'UTC' : 'local'} ` +
      `e o bloco entra umas ${c.janelaBlocos.atrasoHoras} horas depois de achado. Por isso a contagem nao bate ` +
      'com os blocos achados no dia pelo relogio daqui.'
    : 'Blocos achados pela pool em cada dia, pelo relogio daqui.';

  return (
    <Panel
      title={`${c.rotuloAtual} x ${c.rotuloAlternativa}`}
      right={`${diaCurto(c.desde)} a ${diaCurto(c.ate)} · ${c.dias} ${c.dias === 1 ? 'dia' : 'dias'}`}
    >
      <div className="grid gap-x-8 sm:grid-cols-2">
        <div>
          <KeyValue k={`Recebido em ${c.rotuloAtual}`} v={`${sats(c.recebidoSats)} · ${dinheiro(c.recebidoSats)}`} />
          <KeyValue
            k={`${c.rotuloAlternativa} teria pago`}
            v={`${sats(c.alternativaSats)} · ${dinheiro(c.alternativaSats)}`}
            hint={
              emPplns
                ? `Valor justo da rede em cada dia, vezes o hashrate entregue, vezes a fracao que o ${c.rotuloAlternativa} pagava.`
                : 'A nossa parte dos blocos que a pool achou em cada dia (hashrate entregue sobre o da pool), menos a taxa.'
            }
          />
          <KeyValue
            k="Diferenca"
            v={`${comSinal(dif)} sats (${difPct > 0 ? '+' : ''}${fmtPct(difPct, 1)})`}
            tone={dif < 0 && !dentro ? 'crit' : dif < 0 ? 'warn' : undefined}
          />
          {c.margemPct !== null && (
            <KeyValue
              k="Leitura"
              v={dentro ? 'dentro da variacao da sorte' : 'fora da variacao da sorte'}
              tone={dentro ? undefined : 'warn'}
              hint="Diferenca menor que um desvio padrao da sorte da pool no periodo nao indica que um modo e melhor."
            />
          )}
        </div>
        <div>
          {c.sorte && (
            <KeyValue
              k="Sorte da pool"
              v={`${fmtPct((c.sorte.blocos / c.sorte.esperados) * 100, 0)} · ${c.sorte.blocos} de ${fmtNum(c.sorte.esperados, 0)} blocos`}
              tone={c.sorte.blocos < c.sorte.esperados * 0.9 ? 'warn' : undefined}
              hint={
                'Blocos achados pela pool contra os esperados para o hashrate dela, estimado pelos blocos dos ultimos 28 dias. ' +
                textoJanela
              }
            />
          )}
          {c.margemPct !== null && <KeyValue k="Variacao normal da sorte" v={`±${fmtPct(c.margemPct, 1)}`} />}
          <KeyValue
            k="PPLNS com sorte media"
            v={sats(c.pplnsSorteMediaSats)}
            hint="O que o PPLNS pagaria se a pool achasse exatamente os blocos esperados. A longo prazo, e para isso que ele tende."
          />
          <KeyValue k={`Base do ${c.modoAtual === 'pps' ? c.rotuloAtual : c.rotuloAlternativa}`} v={textoBase(c.fatores.pps, 'do valor justo')} />
          <KeyValue k="Base do PPLNS" v={textoBase(c.fatores.pplns, 'da parte nos blocos')} />
        </div>
      </div>

      <p className="mt-2 text-[0.62rem] dimmer">
        {emPplns
          ? 'Parte do que a fazenda minerou nos ultimos dias ainda vai ser paga: em PPLNS cada share continua rendendo por um tempo depois de enviado. Com poucos dias, a sorte da pool pesa mais que a diferenca de taxa entre os modos.'
          : 'O PPLNS e estimado com os blocos que a pool realmente achou. O atraso proprio dele, que desloca a receita alguns dias sem mudar o total, nao entra na conta.'}
        {c.janelaBlocos &&
          ` Os blocos de cada dia sao os que a pool pagou nele: o dia dela fecha a meia-noite ${c.janelaBlocos.utc ? 'UTC' : 'local'} e cada bloco entra umas ${c.janelaBlocos.atrasoHoras} horas depois de achado.`}
        {c.diasSemMedida > 0 &&
          ` ${c.diasSemMedida} ${c.diasSemMedida === 1 ? 'dia ficou' : 'dias ficaram'} de fora por falta de hashrate gravado ou de dados da rede.`}
      </p>

      {/* Altura fixa: o periodo cresce um dia por dia e o card nao pode crescer junto. */}
      <div className="mt-3 max-h-[260px] overflow-y-auto border-t border-phos/15">
        <table className="term">
          <thead className="sticky top-0 z-10 bg-[rgb(var(--bg-panel))]">
            <tr>
              <th>Dia</th>
              <th>Recebido</th>
              <th>{c.rotuloAlternativa}</th>
              <th>TH/s</th>
              <th title={textoJanela}>{c.janelaBlocos ? 'Blocos pagos' : 'Blocos'}</th>
            </tr>
          </thead>
          <tbody>
            {c.porDia.map((d) => (
              <tr key={d.date}>
                <td>{diaCurto(d.date)}</td>
                <td className="hot">{fmtNum(Math.round(d.recebidoSats))}</td>
                <td className="dim">{fmtNum(Math.round(d.alternativaSats))}</td>
                <td className="dim">{fmtNum(d.th, 0)}</td>
                <td className="dim">{d.blocos ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <PeriodosAnteriores periodos={c.anteriores ?? []} price={price} cur={cur} />
    </Panel>
  );
}
