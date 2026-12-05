import {
  kvGet,
  kvSet,
  acumularFazendaBaixa,
  marcarBlocosAvisados,
  temBlocos,
  avgHashrateByWorker,
  degradedSinceMap,
  logEvent,
  markDegraded,
  persistMonthlyDowntime,
  persistirMediaLigada,
  acumularHashPorPool,
  persistirPesosDiarios,
  recentHashrates,
  pruneOldData,
  upsertChart,
  upsertPayments,
  upsertProfitDays,
  writeFleetSnapshot,
  writeSnapshots,
  type SnapshotRow,
} from './db';
import { sincronizarBlocos } from './blocks';
import { sincronizarRede } from './rede';
import { fetchMarket } from './market';
import { GRACE_SEM_SHARE_MS, hashrateRef, isDegraded, isOffline, pisosDeParada } from './health';
import { avisosAbertos, despacharAvisos, sendTelegram, type Aviso } from './notify';
import { lerGrafico, lerMaquinas, modoDaPool, poolPrincipal, poolsConfiguradas, rotuloFonte } from './pools';
import { avisoDeBloco } from './pools/modo';
import { getSettings, minerConfig, syncMiners } from './settings';
import { fmtNum } from './format';
import { simularParticipacao } from './participacao';
import { participacaoHoje } from './participacaoConta';
import type { Settings } from './types';

export interface PollStatus {
  ok: boolean;
  message: string;
  lastSuccess: number | null;
  lastAttempt: number;
  consecutiveErrors: number;
}

const STATUS_KEY = 'poll_status';
const FLEET_KEY = 'fleet_degraded_since';
const FLEET_UP_KEY = 'fleet_above_since';
const FLEET_LAST_KEY = 'fleet_low_last_ts';
const FLEET_LOW_FROM_KEY = 'fleet_low_from';
/**
 * Teto do intervalo somado por ciclo. O coletor roda a cada minuto; se o
 * app passou a noite fora, esse tempo nao foi observado e nao pode entrar
 * como se tivesse sido.
 */
const FLEET_STEP_MAX_MS = 5 * 60_000;
/**
 * Quanto a fazenda precisa passar acima do limite para o relogio zerar.
 *
 * Sem isso o alerta nunca sai numa fazenda real. Medindo em producao, o
 * conjunto oscila em torno do limite: cruza para cima varias vezes por turno
 * e o maior trecho continuo abaixo fica na casa da meia hora, ainda que o
 * tempo somado abaixo passe de um terco do dia.
 * Exigir uma hora ininterrupta era exigir uma falha que nao acontece.
 */
const FLEET_GRACE_MS = 15 * 60_000;
const globalRef = globalThis as unknown as { __minerWatchPoller?: NodeJS.Timeout; __minerWatchTick?: number };

export function pollStatus(): PollStatus {
  return (
    kvGet<PollStatus>(STATUS_KEY)?.value ?? {
      ok: false,
      message: 'Coletor ainda nao executou',
      lastSuccess: null,
      lastAttempt: 0,
      consecutiveErrors: 0,
    }
  );
}

/** Competencia (ano-mes) de um instante. */
function mesCorrente(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

/** Estado anterior por maquina, usado para registrar transicoes no log de eventos. */
const lastStatus = new Map<string, string>();

/**
 * Ciclos seguidos em que a maquina apareceu parada.
 *
 * Uma leitura isolada nao vira alerta critico. A pool ja mostrou que publica
 * estado inconsistente por um ciclo — e mesmo o nosso proprio criterio pode
 * tropecar numa coleta ruim. Acordar alguem as duas da manha exige que o
 * problema sobreviva ao ciclo seguinte.
 */
const ciclosParada = new Map<string, number>();

const ID_PARTICIPACAO = 'participacao';

/**
 * Margem para o aviso abrir: o BTC precisa estar 5% abaixo do preco de virada.
 * Fecha so quando volta a ficar acima dele. Sem essa folga, o preco oscilando
 * em volta da virada mandaria um aviso a cada hora.
 */
const PARTICIPACAO_FOLGA = 0.95;

/** Ultima avaliacao do modelo de participacao; nulo ate a primeira. */
let participacao: { aberta: boolean; aviso: Aviso | null } | null = null;

/**
 * O modelo de participacao (o host fica com parte da producao em vez de cobrar
 * a energia) rende mais que pagar a energia?
 *
 * Usa a mesma projecao do painel: o ritmo de 24h das maquinas, ao rendimento
 * de hoje da rede e da pool. A escolha depende do preco do BTC, entao o aviso
 * abre abaixo do preco de virada e fecha quando ele volta a ficar acima.
 */
async function avaliarParticipacao(settings: Settings): Promise<void> {
  const { buildOverview } = await import('./metrics');
  const ov = await buildOverview();
  const pct = settings.hostParticipacaoPct;
  const hoje = participacaoHoje(ov.totals, ov.market.usdBrl, pct);
  const usd = ov.market.btcUsd;
  if (!hoje || usd <= 0) return; // sem conta possivel: fica como estava

  const antes = participacao ? participacao.aberta : avisosAbertos().has(ID_PARTICIPACAO);
  let aberta = antes;
  if (!antes && usd < hoje.viradaUsd * PARTICIPACAO_FOLGA) aberta = true;
  else if (antes && usd >= hoje.viradaUsd) aberta = false;
  if (!aberta) {
    participacao = { aberta: false, aviso: null };
    return;
  }

  // O texto so e enviado quando o aviso abre; depois disso, so segura o id.
  let historico = '';
  try {
    const sim = await simularParticipacao(settings);
    if (sim.desde && sim.meses.length > 0) {
      const d = sim.total.diferenca;
      historico =
        `\n\nDesde ${sim.desde.slice(5, 7)}/${sim.desde.slice(0, 4)}, a participacao teria deixado ` +
        `${fmtNum(Math.abs(Math.round(d)))} sats a ${d >= 0 ? 'mais' : 'menos'} que pagar a energia.`;
    }
  } catch {
    // o historico e complemento; o aviso sai sem ele
  }
  const usdFmt = (v: number) => `US$ ${fmtNum(Math.round(v))}`;
  participacao = {
    aberta: true,
    aviso: {
      id: ID_PARTICIPACAO,
      texto:
        `💡 MODELO DE ${pct}% PARA O HOST RENDE MAIS AGORA\n\n` +
        `Com o BTC a ${usdFmt(usd)} e a rede de hoje:\n` +
        `  pagando a energia:  sobram ${fmtNum(Math.round(hoje.sobraEnergiaDia))} sats/dia\n` +
        `  entregando ${pct}%:   sobram ${fmtNum(Math.round(hoje.sobraParticipacaoDia))} sats/dia ` +
        `(+${fmtNum(Math.round(hoje.diferencaDia))})\n\n` +
        `Pagar a energia so volta a render mais com o BTC acima de ${usdFmt(hoje.viradaUsd)} ` +
        `(R$ ${fmtNum(Math.round(hoje.viradaBrl))}).` +
        historico,
      textoFim: `🔵 Pagar a energia voltou a render mais que o modelo de ${pct}% para o host. Os numeros estao no card do painel.`,
    },
  };
}

export async function pollOnce(): Promise<PollStatus> {
  const prev = pollStatus();
  const ts = Date.now();

  try {
    const { workers, account, falhas, porPool } = await lerMaquinas(getSettings());

    const rows: SnapshotRow[] = workers.map((w) => ({
      worker: w.name,
      workerId: w.id,
      h10m: w.h10m,
      h1h: w.h1h,
      reject: w.rejectPct,
      status: w.status,
      lastActive: w.lastActive,
    }));

    writeSnapshots(ts, rows);
    // Base do comparativo das pools: quanto cada uma recebeu de hashrate no dia.
    try {
      acumularHashPorPool(ts, porPool);
    } catch (e) {
      console.error('[miner-watch] falha ao gravar hashrate por pool:', (e as Error).message);
    }
    syncMiners(rows.map((r) => ({ worker: r.worker, hashing: r.h10m > 0 })));

    const settings = getSettings();

    // Marca desde quando cada maquina esta degradada, pelo mesmo criterio que
    // a tela usa. Maquina parada nao conta como degradada: e outro problema.
    const recentes = recentHashrates(15);
    const avisos: Aviso[] = [];
    const sustentadas: Aviso[] = [];
    const degradadaDesde = degradedSinceMap();
    let nominalTotal = 0;
    let medidoTotal = 0;
    /** hashrate instantaneo somado, para o mesmo teste que o credito usa */
    let brutoTotal = 0;
    const deficit: { worker: string; fracao: number }[] = [];

    for (const r of rows) {
      const cfg = minerConfig(settings, r.worker);
      const nome = cfg.label || r.worker;
      const parada = isOffline(settings, r, ts);
      ciclosParada.set(r.worker, parada ? (ciclosParada.get(r.worker) ?? 0) + 1 : 0);
      const paradaFirme = (ciclosParada.get(r.worker) ?? 0) >= 2;
      const ref = hashrateRef(recentes.get(r.worker) ?? [], r.h10m);
      const degradada = !parada && isDegraded(settings, cfg, ref, r.reject);
      markDegraded(r.worker, degradada, ts);

      if (cfg.enabled) {
        nominalTotal += cfg.nominalTh;
        medidoTotal += parada ? 0 : ref;
        brutoTotal += r.h10m;
        // Maquina parada e assunto do credito de indisponibilidade, que ja
        // cobre as horas dela. Aqui entra so quem estava ligada entregando
        // menos, para as duas contas nunca cobrarem a mesma perda.
        if (!parada && cfg.nominalTh > 0) {
          deficit.push({ worker: r.worker, fracao: Math.max(0, 1 - ref / cfg.nominalTh) });
        }
      }

      if (parada) {
        // Parada de um ciclo so nao avisa, mas tambem nao vira degradacao:
        // enquanto nao se confirma, a maquina fica fora das duas contas.
        if (!paradaFirme) continue;
        avisos.push({
          id: `off:${r.worker}`,
          texto: `🔴 ${nome} OFFLINE\nSem shares ha ${Math.round((ts - r.lastActive) / 60000)} min.`,
          textoFim: `🟢 ${nome} voltou a produzir.`,
        });
        continue;
      }

      // So o que persiste e candidato a aviso: queda de poucos minutos e ruido.
      const desde = degradadaDesde.get(r.worker);
      if (degradada && desde && ts - desde >= settings.alertDegradedMinutes * 60_000) {
        const pct = cfg.nominalTh > 0 ? (ref / cfg.nominalTh) * 100 : 0;
        sustentadas.push({
          id: `sust:${r.worker}`,
          texto:
            `🟡 ${nome} degradada ha ${Math.round((ts - desde) / 60000)} min\n` +
            `${ref.toFixed(1)} TH/s = ${pct.toFixed(0)}% do nominal (${cfg.nominalTh} TH/s)\n` +
            `Rejeicao ${r.reject.toFixed(2)}%.`,
          textoFim: `🟢 ${nome} normalizou.`,
        });
      }
    }

    // Uma unidade oscilando e rotina de fazenda e nao justifica interromper
    // ninguem. O que justifica e o conjunto produzindo abaixo do nominal —
    // entao a degradacao individual so vira mensagem quando a fazenda inteira
    // tambem esta abaixo do limite dela ha o mesmo tempo. O limite do
    // conjunto e mais alto que o de uma unidade: a fazenda so chega la se
    // varias cairem juntas, ou se uma cair muito.
    const fazendaPct = nominalTotal > 0 ? (medidoTotal / nominalTotal) * 100 : 100;
    const fazendaAbaixo = fazendaPct < settings.alertFleetPct;
    const fazendaDesde = kvGet<number | null>(FLEET_KEY)?.value ?? null;
    const acimaDesde = kvGet<number | null>(FLEET_UP_KEY)?.value ?? null;

    if (fazendaAbaixo) {
      if (fazendaDesde === null) kvSet(FLEET_KEY, ts);
      // Recaiu antes de cumprir a carencia: a recuperacao nao valeu.
      if (acimaDesde !== null) kvSet(FLEET_UP_KEY, null);
    } else if (fazendaDesde !== null) {
      if (acimaDesde === null) {
        kvSet(FLEET_UP_KEY, ts);
      } else if (ts - acimaDesde >= FLEET_GRACE_MS) {
        kvSet(FLEET_KEY, null);
        kvSet(FLEET_UP_KEY, null);
      }
    }

    // Guarda o tempo abaixo da faixa e a producao perdida, para virar
    // sugestao de abatimento na cobranca do mes seguinte.
    //
    // Fazenda inteira parada nao conta aqui: aquelas horas ja viram credito
    // de indisponibilidade, e uma queda total deixa o conjunto em 0% do
    // nominal — apareceria como o pior episodio de desempenho do mes, com o
    // host sendo cobrado duas vezes pela mesma janela. Por isso o episodio
    // tem relogio proprio, que so corre quando ha maquina ligada.
    // Fazenda parada pelo mesmo criterio do credito: nenhuma maquina enviando
    // share ha mais do que a carencia E o hashrate da conta no chao. Usar aqui
    // um criterio mais frouxo — esperar os quinze minutos do offline — deixava
    // os sete minutos do meio contados nas duas contas.
    const pisos = pisosDeParada(settings);
    const paradaGeral =
      rows.length > 0 &&
      rows.every((r) => ts - r.lastActive > GRACE_SEM_SHARE_MS) &&
      brutoTotal < pisos.fazendaTh;
    const semProducao = deficit.length === 0;
    const contaBaixa = fazendaAbaixo && !semProducao && !paradaGeral;
    const baixaDesde = kvGet<number | null>(FLEET_LOW_FROM_KEY)?.value ?? null;
    if (contaBaixa && baixaDesde === null) kvSet(FLEET_LOW_FROM_KEY, ts);
    if (!contaBaixa && baixaDesde !== null) kvSet(FLEET_LOW_FROM_KEY, null);

    const ultimaMedida = kvGet<number>(FLEET_LAST_KEY)?.value ?? null;
    kvSet(FLEET_LAST_KEY, ts);
    if (contaBaixa && ultimaMedida !== null) {
      const passo = Math.min(ts - ultimaMedida, FLEET_STEP_MAX_MS);
      if (passo > 0) {
        try {
          acumularFazendaBaixa(
            mesCorrente(ts),
            baixaDesde ?? ts,
            ts,
            passo,
            fazendaPct,
            deficit.map((x) => ({ worker: x.worker, lostMs: x.fracao * passo })),
          );
        } catch (e) {
          console.error('[miner-watch] falha ao acumular fazenda abaixo da faixa:', (e as Error).message);
        }
      }
    }

    const fazendaMin = fazendaDesde !== null ? Math.round((ts - fazendaDesde) / 60000) : 0;
    // So avisa enquanto esta de fato abaixo: completar a hora durante um
    // repique acima do limite daria uma mensagem desmentida pelo painel.
    const fazendaSustentada =
      fazendaAbaixo && fazendaDesde !== null && ts - fazendaDesde >= settings.alertDegradedMinutes * 60_000;

    // Uma vez avisada, a condicao segue aberta ate a propria maquina
    // normalizar. Fecha-la porque a fazenda melhorou mandaria um "voltou ao
    // normal" com a maquina ainda ruim.
    if (sustentadas.length > 0) {
      const jaAvisadas = avisosAbertos();
      for (const a of sustentadas) {
        if (fazendaSustentada) {
          avisos.push({
            ...a,
            texto: `${a.texto}\nFazenda em ${fazendaPct.toFixed(0)}% do nominal ha ${fazendaMin} min.`,
          });
        } else if (jaAvisadas.has(a.id)) {
          avisos.push(a);
        }
      }
    }

    // --------------------------------------------- terceiro nivel: cronico
    //
    // Os dois primeiros avisos reagem a mudanca: algo caiu, algo degradou.
    // Nenhum dispara quando a fazenda simplesmente vive abaixo do contratado
    // ha dias sem piorar — que e justamente o caso que mais custa dinheiro,
    // porque ninguem e acordado por ele.
    //
    // O criterio e a media da janela, nao um cronometro: oscilar em torno do
    // limite nao zera nada, e o numero que dispara o aviso e o mesmo que a
    // mensagem mostra, entao da para conferir sem abrir o painel.
    const janelaH = Math.max(1, settings.alertChronicHours);
    const medias = avgHashrateByWorker(janelaH);
    const amostras = [...medias.values()].map((x) => x.samples);
    const amostrasMax = amostras.length > 0 ? Math.max(...amostras) : 0;
    // Sem a janela quase inteira coletada a media puxaria para baixo sozinha.
    const janelaCompleta = amostrasMax >= janelaH * 60 * 0.8;

    if (janelaCompleta) {
      const linhas = rows
        .map((r) => {
          const cfg = minerConfig(settings, r.worker);
          const media = medias.get(r.worker)?.avg ?? 0;
          const desde = degradadaDesde.get(r.worker) ?? null;
          return {
            nome: cfg.label || r.worker,
            nominal: cfg.enabled ? cfg.nominalTh : 0,
            media,
            deficit: Math.max(0, (cfg.enabled ? cfg.nominalTh : 0) - media),
            horas: desde !== null ? (ts - desde) / 3_600_000 : null,
          };
        })
        .filter((x) => x.nominal > 0);

      const nominalJanela = linhas.reduce((a, x) => a + x.nominal, 0);
      const mediaJanela = linhas.reduce((a, x) => a + x.media, 0);
      const pctJanela = nominalJanela > 0 ? (mediaJanela / nominalJanela) * 100 : 100;
      const cronicas = linhas.filter((x) => x.horas !== null && x.horas >= janelaH);

      if (pctJanela < settings.alertFleetPct && cronicas.length > 0) {
        const faltando = Math.max(0, nominalJanela - mediaJanela);
        const piores = linhas
          .filter((x) => x.deficit > 0.5)
          .sort((a, b) => b.deficit - a.deficit)
          .slice(0, 10);
        const somaPiores = piores.reduce((a, x) => a + x.deficit, 0);

        const detalhe = piores.map((x) => {
          const pct = x.nominal > 0 ? (x.media / x.nominal) * 100 : 0;
          // Arredondar para hora diria "ha 0h" em quem degradou agora.
          const tempo =
            x.horas === null
              ? ''
              : x.horas >= 1
                ? ` · degradada ha ${Math.round(x.horas)}h`
                : ` · degradada ha ${Math.round(x.horas * 60)}min`;
          return (
            `  ${x.nome}  ${x.media.toFixed(0)}/${x.nominal.toFixed(0)} TH` +
            ` (${pct.toFixed(0)}%, -${x.deficit.toFixed(0)})${tempo}`
          );
        });

        avisos.push({
          id: 'cronico',
          texto:
            `🟠 FAZENDA ABAIXO DO NOMINAL HA ${janelaH}H\n\n` +
            `Media de ${janelaH}h: ${mediaJanela.toFixed(0)} TH/s = ${pctJanela.toFixed(1)}% do nominal\n` +
            `Deveria estar:  ${nominalJanela.toFixed(0)} TH/s (limite ${settings.alertFleetPct}%)\n` +
            `Faltando:       ${faltando.toFixed(0)} TH/s\n\n` +
            `${cronicas.length} maquina(s) degradadas ha mais de ${janelaH}h.\n\n` +
            `Quem mais derruba a media:\n${detalhe.join('\n')}\n\n` +
            `Essas ${piores.length} somam ${somaPiores.toFixed(0)} TH/s dos ` +
            `${faltando.toFixed(0)} TH/s que faltam.`,
          textoFim: `🟢 A media de ${janelaH}h da fazenda voltou ao nivel contratado.`,
        });
      }
    }

    if (rows.length > 0 && rows.every((r) => (ciclosParada.get(r.worker) ?? 0) >= 2)) {
      avisos.push({
        id: 'fazenda-parada',
        texto: `🔴 FAZENDA PARADA\nAs ${rows.length} maquinas estao sem produzir.`,
        textoFim: '🟢 Fazenda voltou a produzir.',
      });
    }
    for (const r of rows) {
      const state = (ciclosParada.get(r.worker) ?? 0) >= 2 ? 'offline' : 'online';
      const before = lastStatus.get(r.worker);
      if (before && before !== state) {
        logEvent(
          state === 'offline' ? 'critical' : 'info',
          state === 'offline' ? 'miner_offline' : 'miner_online',
          r.worker,
          state === 'offline'
            ? `Sem shares ha ${Math.round((ts - r.lastActive) / 60000)} min`
            : `Maquina voltou a produzir (${r.h10m.toFixed(1)} TH/s)`,
        );
      }
      lastStatus.set(r.worker, state);
    }

    const market = await fetchMarket();
    const rejectAvg = rows.length ? rows.reduce((s, r) => s + r.reject, 0) / rows.length : 0;

    writeFleetSnapshot(ts, {
      h10m: account.h10m,
      h1h: account.h1h,
      active: account.active,
      inactive: account.inactive,
      reject: rejectAvg,
      btcUsd: market.btcUsd,
      btcBrl: market.btcBrl,
    });

    // Dados diarios e pagamentos mudam devagar: a cada 10 ciclos.
    const tick = (globalRef.__minerWatchTick ?? 0) + 1;
    globalRef.__minerWatchTick = tick;

    // Consolida a indisponibilidade do mes corrente para que o historico
    // sobreviva a poda dos snapshots.
    const agora = new Date();
    const mes = `${agora.getFullYear()}-${String(agora.getMonth() + 1).padStart(2, '0')}`;
    const inicioMes = new Date(agora.getFullYear(), agora.getMonth(), 1).getTime();
    const fimMes = new Date(agora.getFullYear(), agora.getMonth() + 1, 1).getTime();
    // Percorrer o mes inteiro custa segundos de SQLite travado, e o SQLite e
    // sincrono: enquanto roda, ninguem carrega o painel. O consolidado alimenta
    // relatorio e cobranca, nao alerta, entao dez minutos de granularidade nao
    // muda nada para quem le — e devolve 90% do tempo bloqueado.
    if (tick === 1 || tick % 10 === 0) {
      try {
        persistMonthlyDowntime(mes, inicioMes, Math.min(ts + 1, fimMes), pisos);
      } catch (e) {
        console.error('[miner-watch] falha ao consolidar indisponibilidade:', (e as Error).message);
      }
    }

    // A serie de 10 minutos da pool cobre 24h e a horaria cobre 3 dias.
    // Importar sempre garante que quedas ocorridas com o app parado — ou
    // anteriores a instalacao — apareçam no relatorio de indisponibilidade.
    if (tick === 1 || tick % 5 === 0) {
      const [min10, hourly] = await Promise.all([
        lerGrafico(settings, 'min', 24).catch(() => []),
        lerGrafico(settings, 'hour', 72).catch(() => []),
      ]);
      if (min10.length) {
        upsertChart('min', min10.map((p) => ({ ts: p.ts, hashrate: p.th, reject: p.rejectPct })));
      }
      if (hourly.length) {
        upsertChart('hour', hourly.map((p) => ({ ts: p.ts, hashrate: p.th, reject: p.rejectPct })));
      }
    }

    // Ganhos e pagamentos vem de toda pool com chave, nao so da escolhida: a
    // pool que ficou para tras ainda fecha o ultimo dia e paga o saldo.
    if (tick === 1 || tick % 10 === 0) {
      for (const pool of poolsConfiguradas()) {
        const [profits, pays] = await Promise.all([
          pool.profitHistory(90).catch(() => []),
          pool.paymentHistory(90).catch(() => []),
        ]);
        if (profits.length) upsertProfitDays(pool.id, profits);
        if (pays.length) {
          upsertPayments(
            pool.id,
            pays.map((p) => ({ id: p.id, amount: p.amount, address: p.address, tx: p.tx, create_time: p.createdAt })),
          );
        }
      }
    }
    // Peso diario de cada maquina, guardado antes que a poda leve os
    // snapshots. Na partida varre os 45 dias inteiros; depois, de hora em
    // hora, so os ultimos dias, que e o que pode ter mudado.
    if (tick === 1 || tick % 60 === 0) {
      try {
        persistirPesosDiarios(tick === 1 ? 46 : 3);
      } catch (e) {
        console.error('[miner-watch] falha ao gravar pesos diarios:', (e as Error).message);
      }
      // Media de cada maquina ligada, base do desconto por entrega abaixo do
      // nominal na fatura do mes seguinte.
      try {
        persistirMediaLigada(tick === 1 ? 46 : 3, getSettings().alertOfflineMinutes * 60_000);
      } catch (e) {
        console.error('[miner-watch] falha ao gravar media ligada:', (e as Error).message);
      }
    }
    if (tick % 1440 === 0) {
      // A poda so vem depois de os pesos do periodo estarem gravados.
      persistirPesosDiarios(46);
      try {
        persistirMediaLigada(46, getSettings().alertOfflineMinutes * 60_000);
      } catch (e) {
        console.error('[miner-watch] falha ao gravar media ligada:', (e as Error).message);
      }
      pruneOldData();
    }

    // Bloco leva ~10 minutos para aparecer na rede, entao olhar a cada 5
    // ciclos avisa quase na hora sem martelar a fonte.
    if (tick === 1 || tick % 5 === 0) {
      try {
        const slug = poolPrincipal(settings).mempoolSlug;
        const primeira = !temBlocos(slug);
        const novos = await sincronizarBlocos(slug, primeira);
        if (novos.length > 0) {
          // Registra o aviso mesmo com o canal desligado: ligar amanha nao
          // pode despejar os blocos de hoje.
          if (settings.telegramBlocks) {
            const linhas = novos.map(
              (b) =>
                `  #${b.height}  ${(b.rewardSats / 1e8).toFixed(4)} BTC` +
                ` (taxas ${(b.feesSats / 1e8).toFixed(4)})`,
            );
            const titulo =
              novos.length === 1 ? 'BLOCO ENCONTRADO PELA POOL' : `${novos.length} BLOCOS ENCONTRADOS PELA POOL`;
            const r = await sendTelegram(
              settings,
              `⛏️ ${titulo}\n\n${linhas.join('\n')}\n\n` + avisoDeBloco(modoDaPool(poolPrincipal(settings).id)),
            );
            if (!r.ok) console.error('[miner-watch] telegram falhou no bloco:', r.erro);
          }
          marcarBlocosAvisados(novos.map((b) => b.height));
        }
      } catch (e) {
        console.error('[miner-watch] falha ao sincronizar blocos:', (e as Error).message);
      }
    }

    // Dificuldade e recompensa media do dia, regua da comparacao entre modos
    // de pagamento. Mudam devagar: a cada 6 horas basta.
    if (tick === 1 || tick % 360 === 0) {
      try {
        await sincronizarRede();
      } catch (e) {
        console.error('[miner-watch] falha ao ler dados da rede:', (e as Error).message);
      }
    }

    // Modelo de participacao: avaliado a cada hora, segurado entre avaliacoes.
    if (tick === 1 || tick % 60 === 0) {
      try {
        await avaliarParticipacao(settings);
      } catch (e) {
        console.error('[miner-watch] falha ao avaliar o modelo de participacao:', (e as Error).message);
      }
    }
    if (participacao?.aviso) avisos.push(participacao.aviso);
    // Antes da primeira avaliacao (logo depois de reiniciar), o aviso que ja
    // estava aberto continua aberto: sem isto sairia um "voltou" falso.
    else if (participacao === null && avisosAbertos().has(ID_PARTICIPACAO)) {
      avisos.push({ id: ID_PARTICIPACAO, texto: '' });
    }

    await despacharAvisos(settings, avisos);

    const fonte = rotuloFonte(settings);
    const status: PollStatus = {
      ok: true,
      message:
        `${rows.length} maquinas lidas (${fonte})` +
        falhas.map((f) => ` · ${f.pool} falhou: ${f.erro}`).join(''),
      lastSuccess: ts,
      lastAttempt: ts,
      consecutiveErrors: 0,
    };
    kvSet(STATUS_KEY, status);
    if (prev.consecutiveErrors > 0) logEvent('info', 'pool_recovered', null, `Conexao com a ${fonte} restabelecida`);
    return status;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const status: PollStatus = {
      ok: false,
      message,
      lastSuccess: prev.lastSuccess,
      lastAttempt: ts,
      consecutiveErrors: prev.consecutiveErrors + 1,
    };
    kvSet(STATUS_KEY, status);
    if (prev.consecutiveErrors === 0) logEvent('critical', 'pool_error', null, message);

    // Tres falhas seguidas: passa de instabilidade momentanea a problema real.
    if (status.consecutiveErrors >= 3) {
      try {
        const settings = getSettings();
        const fonte = rotuloFonte(settings);
        await despacharAvisos(settings, [
          {
            id: 'pool-inacessivel',
            texto: `🔴 SEM CONTATO COM A ${fonte.toUpperCase()}\n${message}\n${status.consecutiveErrors} tentativas seguidas.`,
            textoFim: `🟢 Conexao com a ${fonte} restabelecida.`,
          },
        ]);
      } catch {
        /* nao deixa a notificacao derrubar o coletor */
      }
    }
    return status;
  }
}

export function startPoller(): void {
  if (globalRef.__minerWatchPoller) return;
  const seconds = Math.max(30, Number(process.env.POLL_INTERVAL_SECONDS) || 60);
  void pollOnce();
  const timer = setInterval(() => void pollOnce(), seconds * 1000);
  timer.unref?.();
  globalRef.__minerWatchPoller = timer;
  console.log(`[miner-watch] coletor iniciado, intervalo de ${seconds}s`);
}
