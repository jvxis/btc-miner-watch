import ExcelJS from 'exceljs';
import type { DowntimeMiner, DowntimeReport, EnergiaNaoCobrada } from './energyReport';
import type { Settings } from './types';

/**
 * Planilha da fatura de energia, para quem confere a cobranca em Excel.
 *
 * Mesmo conteudo do extrato em texto, nos mesmos numeros — os dois saem do
 * mesmo relatorio montado em energyReport.ts. Na planilha, cada desconto vem
 * com a medicao que o sustenta numa aba
 * propria, e a cotacao fica numa celula editavel, entao refazer a conversao
 * nao exige pedir documento novo.
 *
 * As formulas levam o resultado junto. Um visualizador que nao recalcula —
 * previa de anexo, Drive, celular — mostraria celula vazia no lugar do total.
 */

const FONTE = 'Arial';
const USD = '"US$ "#,##0.00';
const BRL = '"R$ "#,##0.00';
const SATS = '#,##0" sats"';
const HORAS = '#,##0.00" h"';

const titulo = { name: FONTE, size: 14, bold: true };
const cabecalho = { name: FONTE, size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
const normal = { name: FONTE, size: 10 };
const negrito = { name: FONTE, size: 10, bold: true };
/** azul: valor digitado, que o leitor pode trocar */
const entrada = { name: FONTE, size: 10, color: { argb: 'FF0000FF' } };
/** verde: vem de outra aba */
const vinculo = { name: FONTE, size: 10, color: { argb: 'FF008000' } };
const nota = { name: FONTE, size: 9, italic: true, color: { argb: 'FF595959' } };
const destaque = { name: FONTE, size: 12, bold: true };

const fundo = (argb: string): ExcelJS.Fill => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
const FUNDO_CAB = fundo('FF1F3864');
const FUNDO_TOTAL = fundo('FFD9E1F2');
const FUNDO_INPUT = fundo('FFFFF2CC');

const fino = { style: 'thin' as const, color: { argb: 'FFBFBFBF' } };
const GRADE = { top: fino, left: fino, bottom: fino, right: fino };

const MESES = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
const mesLabel = (m: string) => `${MESES[Number(m.split('-')[1]) - 1]}/${m.split('-')[0].slice(2)}`;
const dm = (t: number) =>
  new Date(t).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const data = (t: number) => new Date(t).toLocaleDateString('pt-BR');

function cabecalhoDe(ws: ExcelJS.Worksheet, linha: number, valores: string[], inicio = 2): void {
  valores.forEach((v, i) => {
    const c = ws.getCell(linha, inicio + i);
    c.value = v;
    c.font = cabecalho;
    c.fill = FUNDO_CAB;
    c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    c.border = GRADE;
  });
}

function emoldurar(ws: ExcelJS.Worksheet, linha: number, de: number, ate: number, fill?: ExcelJS.Fill): void {
  for (let col = de; col <= ate; col++) {
    const c = ws.getCell(linha, col);
    c.border = GRADE;
    if (fill) c.fill = fill;
  }
}

/** Escreve um texto corrido, uma linha por item, e devolve a linha seguinte. */
function paragrafo(ws: ExcelJS.Worksheet, linha: number, linhas: string[], col = 2): number {
  for (const t of linhas) {
    ws.getCell(linha, col).value = t;
    ws.getCell(linha, col).font = nota;
    linha += 1;
  }
  return linha;
}

export interface DadosPlanilha {
  /** competencia da fatura, ex.: 2026-10 */
  month: string;
  /** medicao que sustenta o desconto — a competencia anterior */
  base: DowntimeReport;
  baseMonth: string;
  contratoUsd: number;
  market: { btcUsd: number; usdBrl: number; updatedAt: number };
  settings: Settings;
  conta: string;
  /**
   * Como entra a entrega abaixo do nominal.
   * 1: todo o tempo abaixo do nominal, maquina a maquina, na fatia acordada.
   * 2: maquinas equivalentes que faltaram para o nominal, pelo contrato cheio.
   */
  opcao: 1 | 2;
  /** energia da competencia anterior que a fatura adiantada dela nao cobrou */
  naoCobrada: EnergiaNaoCobrada | null;
}

export async function montarPlanilha(d: DadosPlanilha): Promise<ArrayBuffer> {
  const { base, market } = d;
  const maquinas = [...base.miners].sort((a, b) => a.label.localeCompare(b.label));
  const precoUnitario = Math.max(...maquinas.map((m: DowntimeMiner) => m.monthlyUsd), 0);
  const op1 = base.abaixoNominal;
  const op2 = base.gapNominal;
  if (d.opcao === 1 && !op1) throw new Error(`Sem media por maquina gravada para ${d.baseMonth}.`);
  if (d.opcao === 2 && !op2) throw new Error(`Sem serie horaria da conta para ${d.baseMonth}.`);

  // Linhas conhecidas de antemao, para as referencias entre abas fecharem.
  const P0 = 7;
  const P_TOTAL = P0 + maquinas.length;
  const D0 = 9;
  const DN = D0 + (op1?.maquinas.length ?? 1) - 1;
  const Q0 = 6;

  const creditoUsd = base.combinedCreditUsd;
  const naoCobradaUsd = d.naoCobrada?.usd ?? 0;
  const descontoUsd = d.opcao === 1 ? op1!.parteUsd : op2!.adicionalUsd;
  const totalUsd = d.contratoUsd + naoCobradaUsd - creditoUsd - descontoUsd;
  const sats = (usd: number) => (market.btcUsd > 0 ? Math.round((usd / market.btcUsd) * 1e8) : 0);

  const wb = new ExcelJS.Workbook();
  wb.creator = 'miner-watch';
  wb.created = new Date();

  // ======================================================== aba RESUMO
  const ws = wb.addWorksheet('Resumo', { views: [{ showGridLines: false }] });
  ws.getColumn('A').width = 3;
  ws.getColumn('B').width = 50;
  ws.getColumn('C').width = 16;
  ws.getColumn('D').width = 16;
  ws.getColumn('E').width = 18;

  ws.getCell('B2').value = `COBRANCA DE ENERGIA — COMPETENCIA ${mesLabel(d.month).toUpperCase()}`;
  ws.getCell('B2').font = titulo;
  ws.getCell('B3').value = `Conta na pool: ${d.conta} · ${maquinas.length} maquinas · emitido em ${data(Date.now())}`;
  ws.getCell('B3').font = nota;

  ws.getCell('B5').value = 'COTACAO E CONTRATO';
  ws.getCell('B5').font = negrito;
  const entradas: [string, number, string, number][] = [
    ['Bitcoin (US$)', market.btcUsd, '"US$ "#,##0', 6],
    ['Dolar (R$)', market.usdBrl, '"R$ "#,##0.0000', 7],
    ['Maquinas no contrato', maquinas.length, '#,##0', 8],
    ['Contrato por maquina (US$/mes)', precoUnitario, USD, 9],
  ];
  for (const [rotulo, valor, fmt, ln] of entradas) {
    ws.getCell(ln, 2).value = rotulo;
    ws.getCell(ln, 2).font = normal;
    const c = ws.getCell(ln, 3);
    c.value = valor;
    c.font = entrada;
    c.numFmt = fmt;
    c.fill = FUNDO_INPUT;
    c.border = GRADE;
  }
  ws.getCell('E6').value = 'Celulas em amarelo sao editaveis;';
  ws.getCell('E6').font = nota;
  ws.getCell('E7').value = 'o resto da planilha recalcula sozinho.';
  ws.getCell('E7').font = nota;
  ws.getCell('B10').value = `Cotacao lida em ${dm(market.updatedAt)}`;
  ws.getCell('B10').font = nota;

  cabecalhoDe(ws, 12, ['Composicao da fatura', 'US$', 'R$', 'Satoshis']);
  const itens: [string, string | null, number, Partial<ExcelJS.Font>][] = [
    [`Contrato de energia de ${mesLabel(d.month)}`, 'C8*C9', d.contratoUsd, normal],
  ];
  if (d.naoCobrada) {
    itens.push([
      `(+) Energia de ${mesLabel(d.baseMonth)} nao cobrada (maquina que entrou no mes)`,
      null,
      naoCobradaUsd,
      normal,
    ]);
  }
  const linhaCredito = 13 + itens.length;
  itens.push([`(-) Credito de indisponibilidade de ${mesLabel(d.baseMonth)}`, `-Paradas!E${P_TOTAL}`, -creditoUsd, vinculo]);
  itens.push(
    d.opcao === 1
      ? [
          `(-) ${op1!.fatiaPct}% do tempo abaixo do nominal em ${mesLabel(d.baseMonth)}`,
          '-Desempenho!D6',
          -descontoUsd,
          vinculo,
        ]
      : [
          `(-) Hashrate abaixo do nominal contratado em ${mesLabel(d.baseMonth)}, alem das paradas`,
          '-Desempenho!C12',
          -descontoUsd,
          vinculo,
        ],
  );
  let L = 13;
  for (const [rotulo, formula, valor, fonte] of itens) {
    ws.getCell(L, 2).value = rotulo;
    ws.getCell(L, 2).font = normal;
    const c = ws.getCell(L, 3);
    c.value = formula ? { formula, result: valor } : valor;
    c.font = fonte;
    c.numFmt = USD;
    const r = ws.getCell(L, 4);
    r.value = { formula: `C${L}*$C$7`, result: valor * market.usdBrl };
    r.font = normal;
    r.numFmt = BRL;
    const s = ws.getCell(L, 5);
    s.value = { formula: `ROUND(C${L}/$C$6*100000000,0)`, result: sats(valor) };
    s.font = normal;
    s.numFmt = SATS;
    emoldurar(ws, L, 2, 5);
    L += 1;
  }

  const LT = L;
  ws.getCell(LT, 2).value = 'TOTAL A PAGAR';
  ws.getCell(LT, 2).font = destaque;
  const totais: [number, string, number, string][] = [
    [3, `SUM(C13:C${LT - 1})`, totalUsd, USD],
    [4, `C${LT}*$C$7`, totalUsd * market.usdBrl, BRL],
    [5, `ROUND(C${LT}/$C$6*100000000,0)`, sats(totalUsd), SATS],
  ];
  for (const [col, formula, result, fmt] of totais) {
    const c = ws.getCell(LT, col);
    c.value = { formula, result };
    c.font = destaque;
    c.numFmt = fmt;
  }
  emoldurar(ws, LT, 2, 5, FUNDO_TOTAL);

  L = LT + 2;
  ws.getCell(L, 2).value = `O QUE SUSTENTA CADA LINHA (medido em ${mesLabel(d.baseMonth)})`;
  ws.getCell(L, 2).font = negrito;
  L += 1;
  cabecalhoDe(ws, L, ['Medicao', 'Quantidade', 'US$', 'Observacao']);
  L += 1;
  const horasCobraveis = base.miners
    .filter((m: DowntimeMiner) => m.monthlyUsd > 0)
    .reduce((a: number, m: DowntimeMiner) => a + m.downHours, 0);
  const DIAS = '#,##0.0" dias"';
  const medicoes: [string, number, string, string | null, number | null, string][] = [];
  for (const m of d.naoCobrada?.maquinas ?? []) {
    medicoes.push([
      `${m.label}: entrou em ${data(m.desde)}`,
      m.dias,
      DIAS,
      null,
      m.usd,
      'fora da fatura adiantada do mes; contrato proporcional aos dias',
    ]);
  }
  medicoes.push(
    [
      'Fazenda inteira parada (tempo de relogio)',
      base.combinedOutageHours,
      HORAS,
      `-C${linhaCredito}`,
      creditoUsd,
      `${base.measuredPeriods.length} quedas, listadas na aba Quedas`,
    ],
    ['Horas-maquina paradas (base do rateio)', base.totalDownHours, HORAS, null, null, 'soma do tempo parado de cada maquina'],
  );
  if (d.opcao === 1) {
    const abaixo = op1!.maquinas.filter((m) => m.horasMaquina > 0.005).length;
    medicoes.push([
      'Producao nao entregue abaixo do nominal',
      op1!.horasMaquina,
      HORAS,
      'Desempenho!D4',
      op1!.usd,
      `${abaixo} maquinas abaixo do nominal; ${op1!.fatiaPct}% entra na fatura`,
    ]);
  } else {
    medicoes.push([
      'Maquinas equivalentes que faltaram',
      op2!.maquinasEquivalentes,
      '#,##0.00',
      'Desempenho!C10',
      op2!.totalUsd,
      `faltaram ${op2!.gapTh.toFixed(0)} TH/s dos ${op2!.nominalMedioTh.toFixed(0)} TH/s contratados`,
    ]);
  }
  for (const [rotulo, qtd, fmtQtd, formula, valor, obs] of medicoes) {
    ws.getCell(L, 2).value = rotulo;
    ws.getCell(L, 2).font = normal;
    const c = ws.getCell(L, 3);
    c.value = qtd;
    c.font = normal;
    c.numFmt = fmtQtd;
    if (valor !== null) {
      const v = ws.getCell(L, 4);
      v.value = formula ? { formula, result: valor } : valor;
      v.font = formula ? vinculo : normal;
      v.numFmt = USD;
    }
    ws.getCell(L, 5).value = obs;
    ws.getCell(L, 5).font = nota;
    emoldurar(ws, L, 2, 5);
    L += 1;
  }
  if (horasCobraveis < base.totalDownHours - 0.005) {
    ws.getCell(L, 2).value = `Das horas paradas, ${horasCobraveis.toFixed(2)} h sao cobraveis — maquina em cortesia nao gera credito.`;
    ws.getCell(L, 2).font = nota;
    L += 1;
  }

  L += 1;
  ws.getCell(L, 2).value = 'A PROPOSTA';
  ws.getCell(L, 2).font = negrito;
  L += 1;
  const textoEntrada = d.naoCobrada
    ? [
        `A fatura de ${mesLabel(d.baseMonth)} saiu adiantada, antes de ${d.naoCobrada.maquinas.map((m) => m.label).join(', ')}`,
        'entrar em operacao. A energia dessa entrada entra aqui, proporcional aos dias em que rodou.',
        '',
      ]
    : [];
  const textoDesempenho =
    d.opcao === 1
      ? [
          'O tempo abaixo do nominal e outra coisa. A maquina ficou ligada, consumiu a energia quase toda',
          'e entregou menos — nao e devolucao de consumo, e servico contratado que nao foi entregue. Conta',
          'todo o tempo abaixo do nominal, maquina a maquina e so com ela ligada, sem faixa de tolerancia.',
          `Como a causa pode estar dos dois lados, a perda entra pela fatia combinada de ${op1!.fatiaPct}%.`,
        ]
      : [
          `O contrato e de ${maquinas.length} maquinas de ${op2!.nominalPorMaquinaTh.toFixed(0)} TH/s. Na media do mes, a conta recebeu`,
          `${op2!.entregueMedioTh.toFixed(0)} TH/s de ${op2!.nominalMedioTh.toFixed(0)} TH/s contratados: o equivalente a ${op2!.maquinasEquivalentes.toFixed(2)} maquinas a menos.`,
          'Cada maquina que falta vale o contrato mensal dela. A conta e pelo total que chegou a pool, entao',
          'maquina acima do nominal compensa a que ficou abaixo. As paradas ja sao parte dessa falta e saem',
          'no credito acima; aqui entra so o restante, e nenhuma hora e descontada duas vezes.',
        ];
  paragrafo(ws, L, [
    ...textoEntrada,
    'O credito de indisponibilidade e devolucao de consumo: maquina parada nao gasta energia, entao',
    'as horas paradas saem do contrato do mes. Esse item nao esta em discussao.',
    '',
    ...textoDesempenho,
    '',
    'Todos os numeros vem de medicao propria a cada minuto, com data e hora, detalhada nas abas',
    'seguintes. O valor em satoshis vale para a cotacao declarada acima; na hora do pagamento a',
    'conversao e refeita pela cotacao do momento.',
  ]);

  // ======================================================= aba PARADAS
  const ws2 = wb.addWorksheet('Paradas', { views: [{ showGridLines: false }] });
  ws2.getColumn('A').width = 3;
  ws2.getColumn('B').width = 16;
  ws2.getColumn('C').width = 16;
  ws2.getColumn('D').width = 18;
  ws2.getColumn('E').width = 16;
  ws2.getColumn('F').width = 38;

  ws2.getCell('B2').value = `CREDITO DE INDISPONIBILIDADE — ${mesLabel(d.baseMonth).toUpperCase()}`;
  ws2.getCell('B2').font = titulo;
  ws2.getCell('B3').value =
    `Medido de ${dm(base.since)} a ${dm(base.until)} · cobertura ${base.coverageHours.toFixed(1)} h de ${base.hoursInMonth.toFixed(0)} h do mes`;
  ws2.getCell('B3').font = nota;
  ws2.getCell('B4').value = 'Horas no mes';
  ws2.getCell('B4').font = normal;
  const hm = ws2.getCell('C4');
  hm.value = Math.round(base.hoursInMonth);
  hm.font = entrada;
  hm.numFmt = '#,##0';
  hm.fill = FUNDO_INPUT;
  hm.border = GRADE;
  ws2.getCell('D4').value = 'divisor do custo por hora';
  ws2.getCell('D4').font = nota;

  cabecalhoDe(ws2, 6, ['Maquina', 'Horas paradas', 'Contrato US$/mes', 'Credito US$', 'Observacao']);
  let linha = P0;
  for (const m of maquinas) {
    ws2.getCell(linha, 2).value = m.label;
    ws2.getCell(linha, 2).font = normal;
    const h = ws2.getCell(linha, 3);
    h.value = m.downHours;
    h.font = normal;
    h.numFmt = HORAS;
    const u = ws2.getCell(linha, 4);
    u.value = m.monthlyUsd;
    u.font = normal;
    u.numFmt = USD;
    const cr = ws2.getCell(linha, 5);
    cr.value = { formula: `C${linha}*D${linha}/$C$4`, result: m.creditUsd };
    cr.font = normal;
    cr.numFmt = USD;
    if (m.monthlyUsd <= 0) {
      ws2.getCell(linha, 6).value = 'em cortesia: sem contrato, sem credito';
      ws2.getCell(linha, 6).font = nota;
    }
    emoldurar(ws2, linha, 2, 6);
    linha += 1;
  }
  ws2.getCell(P_TOTAL, 2).value = 'TOTAL';
  ws2.getCell(P_TOTAL, 2).font = negrito;
  const th = ws2.getCell(P_TOTAL, 3);
  th.value = { formula: `SUM(C${P0}:C${P_TOTAL - 1})`, result: base.totalDownHours };
  th.font = negrito;
  th.numFmt = HORAS;
  const tc = ws2.getCell(P_TOTAL, 5);
  tc.value = { formula: `SUM(E${P0}:E${P_TOTAL - 1})`, result: creditoUsd };
  tc.font = negrito;
  tc.numFmt = USD;
  emoldurar(ws2, P_TOTAL, 2, 6, FUNDO_TOTAL);

  linha = P_TOTAL + 2;
  ws2.getCell(linha, 2).value = 'Fazenda inteira parada';
  ws2.getCell(linha, 2).font = negrito;
  const fp = ws2.getCell(linha, 3);
  fp.value = base.combinedOutageHours;
  fp.font = negrito;
  fp.numFmt = HORAS;
  ws2.getCell(linha, 4).value = `${base.measuredPeriods.length} quedas — ver aba Quedas`;
  ws2.getCell(linha, 4).font = nota;
  linha = paragrafo(ws2, linha + 2, [
    'A soma dos periodos listados na aba Quedas da uma fracao de minuto a mais: cada periodo e',
    'desenhado a partir da leitura anterior a primeira sem shares, e esse minuto de entrada e',
    'atribuido, nao medido. O valor acima e o tempo efetivamente medido.',
    '',
    'Sao duas contagens diferentes, e confundi-las infla o pedido: horas-maquina paradas e a soma',
    'do tempo de cada maquina; fazenda parada e tempo de relogio com todas paradas ao mesmo tempo.',
    'Uma maquina que cai sozinha move a primeira e nao move a segunda.',
    '',
    'O credito se apura maquina a maquina, pelo custo por hora da propria maquina. Maquina parada',
    'nao consome energia, entao as horas paradas saem do contrato do mes.',
  ]);

  // ==================================================== aba DESEMPENHO
  const ws3 = wb.addWorksheet('Desempenho', { views: [{ showGridLines: false }] });
  ws3.getColumn('A').width = 3;
  if (d.opcao === 1) {
    const o = op1!;
    ws3.getColumn('B').width = 16;
    ws3.getColumn('C').width = 14;
    ws3.getColumn('D').width = 16;
    ws3.getColumn('E').width = 14;
    ws3.getColumn('F').width = 18;
    ws3.getColumn('G').width = 16;
    ws3.getColumn('H').width = 16;

    ws3.getCell('B2').value = `TEMPO ABAIXO DO NOMINAL — ${mesLabel(d.baseMonth).toUpperCase()}`;
    ws3.getCell('B2').font = titulo;
    ws3.getCell('B3').value =
      `Media de cada maquina so com ela ligada, em ${o.dias} dias fechados. Todo tempo abaixo do nominal conta.`;
    ws3.getCell('B3').font = nota;

    ws3.getCell('B4').value = 'Producao nao entregue';
    ws3.getCell('B4').font = negrito;
    const pn = ws3.getCell('C4');
    pn.value = { formula: `SUM(F${D0}:F${DN})`, result: o.horasMaquina };
    pn.font = negrito;
    pn.numFmt = HORAS;
    const pu = ws3.getCell('D4');
    pu.value = { formula: `SUM(H${D0}:H${DN})`, result: o.usd };
    pu.font = negrito;
    pu.numFmt = USD;
    ws3.getCell('E4').value = 'horas-maquina equivalentes';
    ws3.getCell('E4').font = nota;

    ws3.getCell('B5').value = 'Maquinas abaixo do nominal';
    ws3.getCell('B5').font = normal;
    ws3.getCell('C5').value = o.maquinas.filter((m) => m.horasMaquina > 0.005).length;
    ws3.getCell('C5').font = normal;
    ws3.getCell('E5').value = `de ${o.maquinas.length} medidas`;
    ws3.getCell('E5').font = nota;

    ws3.getCell('B6').value = `RATEIO ACORDADO: ${o.fatiaPct}% da perda`;
    ws3.getCell('B6').font = negrito;
    const rt = ws3.getCell('D6');
    rt.value = { formula: `D4*${o.fatiaPct / 100}`, result: o.parteUsd };
    rt.font = destaque;
    rt.numFmt = USD;
    rt.fill = FUNDO_TOTAL;
    rt.border = GRADE;
    ws3.getCell('E6').value = 'e este valor que entra no Resumo';
    ws3.getCell('E6').font = nota;

    cabecalhoDe(ws3, 8, [
      'Maquina',
      'Nominal TH/s',
      'Media ligada TH/s',
      'Horas ligada',
      'Nao entregue (h-maquina)',
      'Contrato US$/mes',
      'Equivalente US$',
    ]);
    let linha = D0;
    for (const m of o.maquinas) {
      const celulas: [number, ExcelJS.CellValue, string][] = [
        [2, m.label, '@'],
        [3, m.nominalTh, '#,##0'],
        [4, m.mediaTh, '#,##0.0'],
        [5, m.horasLigada, HORAS],
        [6, { formula: `MAX(0,1-D${linha}/C${linha})*E${linha}`, result: m.horasMaquina }, HORAS],
        [7, m.contratoUsd, USD],
        [8, { formula: `F${linha}*G${linha}/Paradas!$C$4`, result: m.usd }, USD],
      ];
      for (const [col, valor, fmt] of celulas) {
        const c = ws3.getCell(linha, col);
        c.value = valor;
        c.font = normal;
        if (fmt !== '@') c.numFmt = fmt;
      }
      emoldurar(ws3, linha, 2, 8);
      linha += 1;
    }
    paragrafo(ws3, DN + 2, [
      'Maquina degradada consome a energia quase toda e entrega menos. Por isso este item nao e',
      'devolucao de consumo como o credito de parada: e a parte do servico contratado que nao foi',
      'entregue — tese diferente, e por isso vem separado.',
      '',
      'A media de cada maquina usa so as leituras com ela ligada, e as horas ligadas sao as observadas',
      'menos as paradas da aba Paradas: o tempo parado ja e credito e nao entra aqui de novo.',
      '',
      'A perda e a fracao do nominal que faltou, vezes as horas ligada — uma maquina a 80% do nominal',
      'por 100 horas perde 20 horas-equivalentes — e cada hora vale o contrato da propria maquina',
      'dividido pelas horas do mes, o mesmo criterio do credito de parada.',
    ]);
  } else {
    const o = op2!;
    ws3.getColumn('B').width = 44;
    ws3.getColumn('C').width = 16;
    ws3.getColumn('D').width = 16;
    ws3.getColumn('E').width = 16;
    ws3.getColumn('F').width = 16;

    ws3.getCell('B2').value = `HASHRATE ENTREGUE CONTRA O NOMINAL CONTRATADO — ${mesLabel(d.baseMonth).toUpperCase()}`;
    ws3.getCell('B2').font = titulo;
    ws3.getCell('B3').value =
      `Media de ${o.horas} horas da serie horaria da conta na pool: o que a pool de fato recebeu.`;
    ws3.getCell('B3').font = nota;

    const TH = '#,##0.0" TH/s"';
    const linhas: [number, string, ExcelJS.CellValue, string, Partial<ExcelJS.Font>, string][] = [
      [4, 'Nominal contratado medio', o.nominalMedioTh, TH, normal, 'cada maquina conta desde que entrou'],
      [5, 'Hashrate medio entregue na pool', o.entregueMedioTh, TH, normal, 'paradas incluidas'],
      [6, 'Falta para o nominal', { formula: 'MAX(0,C4-C5)', result: o.gapTh }, TH, normal, ''],
      [7, 'Nominal de uma maquina', o.nominalPorMaquinaTh, TH, normal, ''],
      [8, 'Maquinas equivalentes que faltaram', { formula: 'C6/C7', result: o.maquinasEquivalentes }, '#,##0.00', negrito, 'o mes inteiro'],
      [9, 'Contrato por maquina (US$/mes)', o.contratoPorMaquinaUsd, USD, normal, ''],
      [10, 'Valor da falta', { formula: 'C8*C9', result: o.totalUsd }, USD, negrito, ''],
      [11, '(-) Ja descontado como parada', { formula: `Paradas!E${P_TOTAL}`, result: creditoUsd }, USD, vinculo, 'credito da aba Paradas'],
    ];
    for (const [ln, rotulo, valor, fmt, fonte, obs] of linhas) {
      ws3.getCell(ln, 2).value = rotulo;
      ws3.getCell(ln, 2).font = fonte === vinculo ? normal : fonte;
      const c = ws3.getCell(ln, 3);
      c.value = valor;
      c.font = fonte;
      c.numFmt = fmt;
      if (obs) {
        ws3.getCell(ln, 4).value = obs;
        ws3.getCell(ln, 4).font = nota;
      }
      emoldurar(ws3, ln, 2, 3);
    }
    ws3.getCell('B12').value = 'ADICIONAL QUE ENTRA NA FATURA';
    ws3.getCell('B12').font = destaque;
    const ad = ws3.getCell('C12');
    ad.value = { formula: 'MAX(0,C10-C11)', result: o.adicionalUsd };
    ad.font = destaque;
    ad.numFmt = USD;
    emoldurar(ws3, 12, 2, 3, FUNDO_TOTAL);
    ws3.getCell('D12').value = 'e este valor que entra no Resumo';
    ws3.getCell('D12').font = nota;

    cabecalhoDe(ws3, 14, ['Dia', 'Nominal TH/s', 'Entregue TH/s', 'Falta TH/s', 'Horas na serie']);
    let linha = 15;
    for (const x of o.porDia) {
      const [y, mm, dd] = x.date.split('-');
      ws3.getCell(linha, 2).value = `${dd}/${mm}/${y}`;
      ws3.getCell(linha, 2).font = normal;
      const vals: [number, ExcelJS.CellValue, string][] = [
        [3, x.nominalTh, '#,##0.0'],
        [4, x.entregueTh, '#,##0.0'],
        [5, { formula: `MAX(0,C${linha}-D${linha})`, result: Math.max(0, x.nominalTh - x.entregueTh) }, '#,##0.0'],
        [6, x.horas, '#,##0'],
      ];
      for (const [col, valor, fmt] of vals) {
        const c = ws3.getCell(linha, col);
        c.value = valor;
        c.font = normal;
        c.numFmt = fmt;
      }
      emoldurar(ws3, linha, 2, 6);
      linha += 1;
    }
    paragrafo(ws3, linha + 1, [
      'A conta e pelo hashrate que chegou a pool, e nao maquina a maquina: uma maquina acima do',
      'nominal entrega de verdade e compensa outra abaixo. O que falta para o nominal contratado,',
      'dividido pelo nominal de uma maquina, e quantas maquinas o mes rodou a menos.',
      '',
      'As paradas ja sao parte dessa falta: maquina parada entrega zero. O credito delas sai do',
      'valor da falta, e so o restante entra como linha nova. Nenhuma hora e descontada duas vezes.',
    ]);
  }

  // ======================================================== aba QUEDAS
  const ws4 = wb.addWorksheet('Quedas', { views: [{ showGridLines: false }] });
  ws4.getColumn('A').width = 3;
  ws4.getColumn('B').width = 20;
  ws4.getColumn('C').width = 20;
  ws4.getColumn('D').width = 14;
  ws4.getColumn('E').width = 26;

  ws4.getCell('B2').value = `QUEDAS TOTAIS DA FAZENDA — ${mesLabel(d.baseMonth).toUpperCase()}`;
  ws4.getCell('B2').font = titulo;
  ws4.getCell('B3').value = 'Periodos sem nenhuma maquina enviando share e com o hashrate da conta no chao.';
  ws4.getCell('B3').font = nota;

  cabecalhoDe(ws4, 5, ['Inicio', 'Fim', 'Minutos', 'Origem']);
  const eventos = [
    ...base.measuredPeriods.map((p) => ({ ...p, fonte: 'medido pelo coletor' })),
    ...base.importedPeriods.map((p) => ({ ...p, fonte: 'historico da pool' })),
  ].sort((a, b) => a.from - b.from);
  linha = Q0;
  for (const e of eventos) {
    ws4.getCell(linha, 2).value = new Date(e.from).toLocaleString('pt-BR');
    ws4.getCell(linha, 2).font = normal;
    ws4.getCell(linha, 3).value = new Date(e.to).toLocaleString('pt-BR');
    ws4.getCell(linha, 3).font = normal;
    const mn = ws4.getCell(linha, 4);
    mn.value = e.ms / 60000;
    mn.font = normal;
    mn.numFmt = '#,##0.0';
    ws4.getCell(linha, 5).value = e.fonte;
    ws4.getCell(linha, 5).font = normal;
    emoldurar(ws4, linha, 2, 5);
    linha += 1;
  }
  const minutos = eventos.reduce((a, e) => a + e.ms / 60000, 0);
  ws4.getCell(linha, 2).value = 'TOTAL (minutos)';
  ws4.getCell(linha, 2).font = negrito;
  const tm = ws4.getCell(linha, 4);
  tm.value = { formula: `SUM(D${Q0}:D${linha - 1})`, result: minutos };
  tm.font = negrito;
  tm.numFmt = '#,##0.0';
  emoldurar(ws4, linha, 2, 5, FUNDO_TOTAL);
  ws4.getCell(linha + 1, 2).value = 'TOTAL (horas)';
  ws4.getCell(linha + 1, 2).font = negrito;
  const th2 = ws4.getCell(linha + 1, 4);
  th2.value = { formula: `D${linha}/60`, result: minutos / 60 };
  th2.font = negrito;
  th2.numFmt = '#,##0.00';

  // writeBuffer devolve o ArrayBuffer do exceljs, que serve direto de corpo
  // de resposta; o tipo dele nao bate com o do Node, dai a conversao.
  return (await wb.xlsx.writeBuffer()) as unknown as ArrayBuffer;
}
