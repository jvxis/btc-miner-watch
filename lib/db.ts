import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { GRACE_SEM_SHARE_MS } from './health';

/**
 * Banco local em SQLite (modulo nativo do Node 24, sem dependencia externa).
 * Ele existe porque a API da pool so entrega valores confiaveis de 10min/1h;
 * as medias de 24h por maquina vem inconsistentes. Guardando um snapshot por
 * minuto conseguimos medias, uptime, quedas e graficos de alta resolucao.
 */

const globalRef = globalThis as unknown as { __minerWatchDb?: DatabaseSync };

function resolveDbPath(): string {
  const raw = process.env.DB_PATH || 'data/miner-watch.db';
  // O rastreador do Next ve join(process.cwd(), ...) e conclui que o build
  // depende do projeto inteiro: ele tracava tudo e avisava. O caminho so e
  // resolvido em tempo de execucao; nada daqui precisa entrar no bundle.
  return isAbsolute(raw) ? raw : join(/*turbopackIgnore: true*/ process.cwd(), raw);
}

export function db(): DatabaseSync {
  if (globalRef.__minerWatchDb) return globalRef.__minerWatchDb;

  const path = resolveDbPath();
  mkdirSync(dirname(path), { recursive: true });
  const conn = new DatabaseSync(path);

  conn.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;

    CREATE TABLE IF NOT EXISTS snapshots (
      ts           INTEGER NOT NULL,
      worker       TEXT    NOT NULL,
      worker_id    INTEGER,
      hashrate_10m REAL    NOT NULL,
      hashrate_1h  REAL    NOT NULL,
      reject       REAL    NOT NULL,
      status       TEXT    NOT NULL,
      last_active  INTEGER,
      PRIMARY KEY (ts, worker)
    );
    CREATE INDEX IF NOT EXISTS idx_snapshots_worker_ts ON snapshots(worker, ts);
    CREATE INDEX IF NOT EXISTS idx_snapshots_ts ON snapshots(ts);

    CREATE TABLE IF NOT EXISTS fleet_snapshots (
      ts           INTEGER PRIMARY KEY,
      hashrate_10m REAL NOT NULL,
      hashrate_1h  REAL NOT NULL,
      active       INTEGER NOT NULL,
      inactive     INTEGER NOT NULL,
      reject       REAL NOT NULL,
      btc_usd      REAL,
      btc_brl      REAL
    );

    CREATE TABLE IF NOT EXISTS profit_days (
      date   TEXT PRIMARY KEY,
      total  REAL NOT NULL,
      pps    REAL NOT NULL,
      pplns  REAL NOT NULL,
      solo   REAL NOT NULL
    );

    -- Ganho diario de cada pool. profit_days guarda a soma, que e o que o resto
    -- do app le: no dia da troca de pool as duas pagam um pedaco do mesmo dia.
    CREATE TABLE IF NOT EXISTS profit_days_pool (
      pool   TEXT NOT NULL,
      date   TEXT NOT NULL,
      total  REAL NOT NULL,
      pps    REAL NOT NULL,
      pplns  REAL NOT NULL,
      solo   REAL NOT NULL,
      PRIMARY KEY (pool, date)
    );

    -- A chave inclui a pool: o id e de cada uma e pode se repetir entre elas.
    CREATE TABLE IF NOT EXISTS payments (
      pool        TEXT    NOT NULL DEFAULT 'viabtc',
      id          INTEGER NOT NULL,
      amount      REAL NOT NULL,
      address     TEXT,
      tx          TEXT,
      create_time INTEGER NOT NULL,
      PRIMARY KEY (pool, id)
    );

    -- Conta de energia efetivamente paga, em satoshis, por mes de competencia.
    CREATE TABLE IF NOT EXISTS energy_bills (
      month    TEXT PRIMARY KEY,   -- 'YYYY-MM'
      sats     INTEGER NOT NULL,
      paid_at  INTEGER,            -- quando foi pago, opcional
      note     TEXT NOT NULL DEFAULT '',
      updated  INTEGER NOT NULL
    );

    -- Serie de hashrate da conta importada da pool, usada para enxergar quedas
    -- anteriores ao inicio da nossa coleta. 'min' = pontos de 10 minutos.
    CREATE TABLE IF NOT EXISTS pool_chart (
      ts       INTEGER NOT NULL,
      interval TEXT    NOT NULL,
      hashrate REAL    NOT NULL,
      reject   REAL,
      PRIMARY KEY (ts, interval)
    );
    CREATE INDEX IF NOT EXISTS idx_pool_chart ON pool_chart(interval, ts);

    -- Consolidado mensal de indisponibilidade. Os snapshots sao podados depois
    -- de 45 dias; sem isto, o historico de paradas de uma competencia fechada
    -- desapareceria justamente quando fosse preciso para cobrar o credito.
    CREATE TABLE IF NOT EXISTS downtime_monthly (
      month       TEXT    NOT NULL,
      worker      TEXT    NOT NULL,
      down_ms     INTEGER NOT NULL,
      observed_ms INTEGER NOT NULL,
      updated     INTEGER NOT NULL,
      PRIMARY KEY (month, worker)
    );

    -- Cada queda total da fazenda, com inicio e fim. Guardado para o relatorio
    -- de negociacao sobreviver a poda dos snapshots.
    CREATE TABLE IF NOT EXISTS outage_events (
      from_ts INTEGER PRIMARY KEY,
      to_ts   INTEGER NOT NULL,
      month   TEXT    NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_outage_events_month ON outage_events(month);

    -- Paradas de cada maquina, para o relatorio distinguir a queda geral da
    -- maquina que ficou fora sozinha.
    CREATE TABLE IF NOT EXISTS miner_outage_events (
      worker  TEXT    NOT NULL,
      from_ts INTEGER NOT NULL,
      to_ts   INTEGER NOT NULL,
      month   TEXT    NOT NULL,
      PRIMARY KEY (worker, from_ts)
    );
    CREATE INDEX IF NOT EXISTS idx_miner_outage_month ON miner_outage_events(month);

    CREATE TABLE IF NOT EXISTS outage_monthly (
      month          TEXT PRIMARY KEY,
      full_outage_ms INTEGER NOT NULL,
      observed_from  INTEGER,
      updated        INTEGER NOT NULL
    );

    -- Desde quando cada maquina esta degradada. Persistido para o alerta de
    -- degradacao prolongada nao zerar quando o app reinicia.
    -- Tempo em que a fazenda inteira produziu abaixo da faixa aceita, e a
    -- producao que cada maquina deixou de entregar nesses periodos.
    --
    -- Diferente das paradas, isto nao da para refazer a partir dos snapshots
    -- depois: depende do limite vigente em cada leitura, que o dono pode
    -- mudar. Por isso o coletor acumula na hora.
    CREATE TABLE IF NOT EXISTS fleet_low_monthly (
      month    TEXT PRIMARY KEY,
      below_ms INTEGER NOT NULL,
      updated  INTEGER NOT NULL
    );

    -- Horas-equivalentes de parada: a fracao do nominal que faltou, vezes o
    -- tempo. Maquina a 60% durante uma hora perde 0,4 hora-equivalente.
    CREATE TABLE IF NOT EXISTS fleet_low_loss (
      month   TEXT    NOT NULL,
      worker  TEXT    NOT NULL,
      lost_ms INTEGER NOT NULL,
      PRIMARY KEY (month, worker)
    );

    -- Cada episodio abaixo da faixa, para o documento listar com data.
    CREATE TABLE IF NOT EXISTS fleet_low_events (
      from_ts  INTEGER PRIMARY KEY,
      to_ts    INTEGER NOT NULL,
      month    TEXT    NOT NULL,
      below_ms INTEGER NOT NULL,
      min_pct  REAL    NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_fleet_low_month ON fleet_low_events(month);

    -- Blocos encontrados pela pool. A ViaBTC nao os publica; vem do indice
    -- por pool do mempool.space, que identifica a origem pelo coinbase.
    CREATE TABLE IF NOT EXISTS pool_blocks (
      height      INTEGER PRIMARY KEY,
      ts          INTEGER NOT NULL,
      reward_sats INTEGER NOT NULL,
      fees_sats   INTEGER NOT NULL,
      tx_count    INTEGER NOT NULL,
      notified_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_pool_blocks_ts ON pool_blocks(ts);

    -- Dificuldade e recompensa media por bloco de cada dia, do mempool.space.
    -- Dao o valor justo de um TH/s no dia, a regua para comparar os modos de
    -- pagamento. A fonte so devolve uns tres meses; guardar aqui preserva a
    -- base de calculo quando um modo dura mais que isso.
    CREATE TABLE IF NOT EXISTS rede_dias (
      date             TEXT PRIMARY KEY,
      dificuldade      REAL NOT NULL,
      recompensa_media REAL NOT NULL
    );

    -- Peso de cada maquina em cada dia: a soma das leituras de 10 minutos.
    -- Os snapshots sao podados aos 45 dias e, sem isto, o rateio da receita
    -- por maquina voltava a ser por cabeca para todo dia mais antigo.
    CREATE TABLE IF NOT EXISTS worker_daily_weight (
      date     TEXT    NOT NULL,
      worker   TEXT    NOT NULL,
      peso     REAL    NOT NULL,
      amostras INTEGER NOT NULL,
      PRIMARY KEY (date, worker)
    );

    -- Hashrate de cada maquina em cada dia, so nas leituras em que ela estava
    -- ligada. E a base do desconto por entrega abaixo do nominal: o tempo
    -- parado ja tem credito proprio, e misturar os zeros dele na media cobraria
    -- a mesma hora duas vezes. Gravado pelo mesmo motivo do peso diario — a
    -- poda leva os snapshots aos 45 dias e a fatura fecha depois.
    CREATE TABLE IF NOT EXISTS worker_daily_running (
      date     TEXT    NOT NULL,
      worker   TEXT    NOT NULL,
      soma     REAL    NOT NULL,
      amostras INTEGER NOT NULL,
      PRIMARY KEY (date, worker)
    );

    -- Hashrate da conta em cada pool, somado leitura a leitura. Os snapshots
    -- juntam as maquinas das duas pools pelo nome; sem isto, o dia em que a
    -- fazenda se divide entre elas nao teria como ser comparado.
    CREATE TABLE IF NOT EXISTS pool_daily_hash (
      pool     TEXT    NOT NULL,
      date     TEXT    NOT NULL,
      soma     REAL    NOT NULL,
      amostras INTEGER NOT NULL,
      PRIMARY KEY (pool, date)
    );

    CREATE TABLE IF NOT EXISTS miner_health (
      worker         TEXT PRIMARY KEY,
      degraded_since INTEGER
    );

    -- Avisos ja enviados. Sem isto, cada ciclo do coletor reenviaria a mesma
    -- condicao e o canal viraria ruido.
    CREATE TABLE IF NOT EXISTS notifications (
      alert_id   TEXT PRIMARY KEY,
      texto_fim  TEXT,
      sent_at    INTEGER NOT NULL,
      cleared_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS kv (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      ts    INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS events (
      id     INTEGER PRIMARY KEY AUTOINCREMENT,
      ts     INTEGER NOT NULL,
      worker TEXT,
      level  TEXT NOT NULL,
      kind   TEXT NOT NULL,
      detail TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
  `);

  // Migracao: producao informada a mao, para meses que nenhuma fonte cobre.
  const cols = conn.prepare('PRAGMA table_info(energy_bills)').all() as { name: string }[];
  if (!cols.some((c) => c.name === 'mined_manual')) {
    conn.exec('ALTER TABLE energy_bills ADD COLUMN mined_manual INTEGER');
  }
  // Valor da fatura em dolar: o cobrador fatura em USD e o pagamento sai em
  // satoshis, entao os dois precisam conviver na mesma competencia.
  if (!cols.some((c) => c.name === 'invoice_usd')) {
    conn.exec('ALTER TABLE energy_bills ADD COLUMN invoice_usd REAL');
  }
  // O cobrador fatura adiantado e abate as paradas na fatura seguinte, entao a
  // competencia que gera o credito nao e a que o recebe. Registramos o abatimento
  // na fatura que o absorveu e de qual competencia ele veio.
  if (!cols.some((c) => c.name === 'credit_applied_usd')) {
    conn.exec('ALTER TABLE energy_bills ADD COLUMN credit_applied_usd REAL');
    conn.exec('ALTER TABLE energy_bills ADD COLUMN credit_applied_month TEXT');
  }

  // Migracao: ate a AntPool, tudo veio da ViaBTC e nada registrava a pool.
  // O historico diario antigo so existe aqui — a ViaBTC guarda uns 30 dias —
  // entao ele entra na tabela por pool em nome dela antes de qualquer soma.
  const porPool = conn.prepare('SELECT 1 AS x FROM profit_days_pool LIMIT 1').get();
  if (porPool === undefined) {
    conn.exec(
      `INSERT INTO profit_days_pool (pool, date, total, pps, pplns, solo)
       SELECT 'viabtc', date, total, pps, pplns, solo FROM profit_days`,
    );
  }
  const pagCols = conn.prepare('PRAGMA table_info(payments)').all() as { name: string }[];
  if (!pagCols.some((c) => c.name === 'pool')) {
    conn.exec(`
      BEGIN;
      CREATE TABLE payments_novo (
        pool        TEXT    NOT NULL DEFAULT 'viabtc',
        id          INTEGER NOT NULL,
        amount      REAL NOT NULL,
        address     TEXT,
        tx          TEXT,
        create_time INTEGER NOT NULL,
        PRIMARY KEY (pool, id)
      );
      INSERT INTO payments_novo (pool, id, amount, address, tx, create_time)
        SELECT 'viabtc', id, amount, address, tx, create_time FROM payments;
      DROP TABLE payments;
      ALTER TABLE payments_novo RENAME TO payments;
      COMMIT;
    `);
  }
  const blocoCols = conn.prepare('PRAGMA table_info(pool_blocks)').all() as { name: string }[];
  if (!blocoCols.some((c) => c.name === 'pool')) {
    conn.exec(`ALTER TABLE pool_blocks ADD COLUMN pool TEXT NOT NULL DEFAULT 'viabtc'`);
  }

  globalRef.__minerWatchDb = conn;
  return conn;
}

// ------------------------------------------------------------------ chave/valor

export function kvGet<T>(key: string): { value: T; ts: number } | null {
  const row = db().prepare('SELECT value, ts FROM kv WHERE key = ?').get(key) as
    | { value: string; ts: number }
    | undefined;
  if (!row) return null;
  try {
    return { value: JSON.parse(row.value) as T, ts: row.ts };
  } catch {
    return null;
  }
}

export function kvSet(key: string, value: unknown): void {
  db()
    .prepare('INSERT INTO kv (key, value, ts) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, ts = excluded.ts')
    .run(key, JSON.stringify(value), Date.now());
}

// ------------------------------------------------------------------ escrita

export interface SnapshotRow {
  worker: string;
  /** id da maquina na pool — numero na ViaBTC, nome completo na AntPool */
  workerId: string;
  h10m: number;
  h1h: number;
  reject: number;
  status: string;
  lastActive: number;
}

export function writeSnapshots(ts: number, rows: SnapshotRow[]): void {
  const conn = db();
  const stmt = conn.prepare(
    `INSERT INTO snapshots (ts, worker, worker_id, hashrate_10m, hashrate_1h, reject, status, last_active)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(ts, worker) DO UPDATE SET
       hashrate_10m = excluded.hashrate_10m,
       hashrate_1h  = excluded.hashrate_1h,
       reject       = excluded.reject,
       status       = excluded.status,
       last_active  = excluded.last_active`,
  );
  conn.exec('BEGIN');
  try {
    for (const r of rows) {
      stmt.run(ts, r.worker, r.workerId, r.h10m, r.h1h, r.reject, r.status, r.lastActive);
    }
    conn.exec('COMMIT');
  } catch (e) {
    conn.exec('ROLLBACK');
    throw e;
  }
}

export function writeFleetSnapshot(
  ts: number,
  v: { h10m: number; h1h: number; active: number; inactive: number; reject: number; btcUsd?: number; btcBrl?: number },
): void {
  db()
    .prepare(
      `INSERT INTO fleet_snapshots (ts, hashrate_10m, hashrate_1h, active, inactive, reject, btc_usd, btc_brl)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(ts) DO UPDATE SET hashrate_10m = excluded.hashrate_10m, hashrate_1h = excluded.hashrate_1h,
         active = excluded.active, inactive = excluded.inactive, reject = excluded.reject,
         btc_usd = excluded.btc_usd, btc_brl = excluded.btc_brl`,
    )
    .run(ts, v.h10m, v.h1h, v.active, v.inactive, v.reject, v.btcUsd ?? null, v.btcBrl ?? null);
}

/**
 * Grava o ganho diario de uma pool e refaz a soma do dia.
 *
 * O dia que a pool nao devolve mais (passou da janela dela) fica como estava:
 * a soma so e refeita para as datas que chegaram agora.
 */
export function upsertProfitDays(
  pool: string,
  days: { date: string; total: number; pps: number; pplns: number; solo: number }[],
): void {
  const conn = db();
  const porPool = conn.prepare(
    `INSERT INTO profit_days_pool (pool, date, total, pps, pplns, solo) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(pool, date) DO UPDATE SET total = excluded.total, pps = excluded.pps,
       pplns = excluded.pplns, solo = excluded.solo`,
  );
  const soma = conn.prepare(
    `INSERT INTO profit_days (date, total, pps, pplns, solo)
     SELECT date, SUM(total), SUM(pps), SUM(pplns), SUM(solo) FROM profit_days_pool WHERE date = ? GROUP BY date
     ON CONFLICT(date) DO UPDATE SET total = excluded.total, pps = excluded.pps,
       pplns = excluded.pplns, solo = excluded.solo`,
  );
  conn.exec('BEGIN');
  try {
    for (const d of days) {
      porPool.run(pool, d.date, d.total, d.pps, d.pplns, d.solo);
      soma.run(d.date);
    }
    conn.exec('COMMIT');
  } catch (e) {
    conn.exec('ROLLBACK');
    throw e;
  }
}

export function upsertPayments(
  pool: string,
  rows: { id: number; amount: number; address: string; tx: string; create_time: number }[],
): void {
  const stmt = db().prepare(
    `INSERT INTO payments (pool, id, amount, address, tx, create_time) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(pool, id) DO NOTHING`,
  );
  for (const r of rows) stmt.run(pool, r.id, r.amount, r.address, r.tx, r.create_time);
}

export function logEvent(level: string, kind: string, worker: string | null, detail: string): void {
  db().prepare('INSERT INTO events (ts, worker, level, kind, detail) VALUES (?, ?, ?, ?, ?)').run(
    Date.now(),
    worker,
    level,
    kind,
    detail,
  );
}

// ------------------------------------------------------------------ leitura

/**
 * Media do hashrate 10min por maquina numa janela (horas), em TH/s.
 *
 * `produzindo` e a media so das leituras com hashrate: o ritmo da maquina
 * quando esta ligada, sem as paradas. Fica nula se ela nao produziu na janela.
 */
export function avgHashrateByWorker(
  hours: number,
): Map<string, { avg: number; samples: number; online: number; produzindo: number | null }> {
  const since = Date.now() - hours * 3600_000;
  const rows = db()
    .prepare(
      `SELECT worker,
              AVG(hashrate_10m) AS avg,
              COUNT(*) AS samples,
              SUM(CASE WHEN hashrate_10m > 0 THEN 1 ELSE 0 END) AS online,
              AVG(CASE WHEN hashrate_10m > 0 THEN hashrate_10m END) AS produzindo
       FROM snapshots WHERE ts >= ? GROUP BY worker`,
    )
    .all(since) as { worker: string; avg: number; samples: number; online: number; produzindo: number | null }[];
  return new Map(
    rows.map((r) => [r.worker, { avg: r.avg, samples: r.samples, online: r.online, produzindo: r.produzindo }]),
  );
}

/**
 * Peso de cada maquina em cada dia, para ratear a receita diaria da pool.
 *
 * A soma do hashrate das leituras serve de peso porque a coleta e uniforme:
 * uma maquina que ficou metade do dia parada soma metade. E o mesmo criterio
 * que a pool usa para pagar, so que aplicado localmente, que e a unica forma
 * de saber quanto cada maquina rendeu — a ViaBTC paga a conta, nao o worker.
 */
export function dailyWorkerWeights(sinceDays: number): Map<string, Map<string, number>> {
  const since = Date.now() - sinceDays * 86_400_000;
  const desde = new Date(since).toLocaleDateString('sv-SE');
  const out = new Map<string, Map<string, number>>();

  const gravados = db()
    .prepare('SELECT date AS d, worker, peso FROM worker_daily_weight WHERE date >= ?')
    .all(desde) as { d: string; worker: string; peso: number }[];
  for (const r of gravados) {
    if (!out.has(r.d)) out.set(r.d, new Map());
    out.get(r.d)!.set(r.worker, r.peso);
  }

  // Dias recentes que o coletor ainda nao gravou saem direto dos snapshots.
  const diasGravados = new Set(gravados.map((g) => g.d));
  for (const r of pesosDosSnapshots(Math.max(since, Date.now() - 3 * 86_400_000))) {
    if (diasGravados.has(r.d)) continue;
    if (!out.has(r.d)) out.set(r.d, new Map());
    out.get(r.d)!.set(r.worker, r.peso);
  }
  return out;
}

/** Hashrate da conta em cada coleta do periodo, em ordem. */
export function contaNoPeriodo(since: number, until: number): { ts: number; h: number }[] {
  return db()
    .prepare('SELECT ts, hashrate_10m AS h FROM fleet_snapshots WHERE ts >= ? AND ts < ? ORDER BY ts')
    .all(since, until) as { ts: number; h: number }[];
}

/** Hashrate entregue por dia, em TH/s x hora, somando as maquinas. */
export function entregaDiaria(desde: string, ate: string): Map<string, number> {
  const rows = db()
    .prepare(
      `SELECT date, SUM(peso * 24.0 / amostras) AS thh
       FROM worker_daily_weight WHERE date >= ? AND date <= ? AND amostras > 0 GROUP BY date`,
    )
    .all(desde, ate) as { date: string; thh: number }[];
  return new Map(rows.map((r) => [r.date, r.thh]));
}

function pesosDosSnapshots(since: number): { d: string; worker: string; peso: number; amostras: number }[] {
  return db()
    .prepare(
      `SELECT strftime('%Y-%m-%d', ts / 1000, 'unixepoch', 'localtime') AS d,
              worker, SUM(hashrate_10m) AS peso, COUNT(*) AS amostras
       FROM snapshots WHERE ts >= ? GROUP BY d, worker`,
    )
    .all(since) as { d: string; worker: string; peso: number; amostras: number }[];
}

/**
 * Grava o peso diario de cada maquina a partir dos snapshots.
 *
 * So substitui o que ja esta gravado quando a leitura nova tem pelo menos
 * tantas amostras quanto a antiga: o dia mais velho dos snapshots e cortado
 * no meio pela poda, e recalcula-lo trocaria um dia inteiro por um pedaco.
 * O dia de hoje fica de fora porque ainda nao terminou.
 */
export function persistirPesosDiarios(sinceDays: number): number {
  const conn = db();
  const hoje = new Date().toLocaleDateString('sv-SE');
  const linhas = pesosDosSnapshots(Date.now() - sinceDays * 86_400_000).filter((r) => r.d < hoje);
  const stmt = conn.prepare(
    `INSERT INTO worker_daily_weight (date, worker, peso, amostras) VALUES (?, ?, ?, ?)
     ON CONFLICT(date, worker) DO UPDATE SET peso = excluded.peso, amostras = excluded.amostras
     WHERE excluded.amostras >= worker_daily_weight.amostras`,
  );
  conn.exec('BEGIN');
  try {
    for (const r of linhas) stmt.run(r.d, r.worker, r.peso, r.amostras);
    conn.exec('COMMIT');
  } catch (e) {
    conn.exec('ROLLBACK');
    throw e;
  }
  return linhas.length;
}

/**
 * Grava a media diaria de cada maquina ligada, a partir dos snapshots.
 *
 * "Ligada" e o mesmo criterio da tela: hashrate de 10 minutos acima de zero e
 * share recente, no limite de offline configurado. Mesma regra de troca do
 * peso diario: so substitui com pelo menos tantas amostras quanto a gravada,
 * para o dia cortado pela poda nao trocar um dia inteiro por um pedaco.
 */
export function persistirMediaLigada(sinceDays: number, offlineMs: number): number {
  const conn = db();
  const hoje = new Date().toLocaleDateString('sv-SE');
  const linhas = conn
    .prepare(
      `SELECT strftime('%Y-%m-%d', ts / 1000, 'unixepoch', 'localtime') AS d,
              worker, SUM(hashrate_10m) AS soma, COUNT(*) AS amostras
       FROM snapshots
       WHERE ts >= ? AND hashrate_10m > 0 AND (last_active IS NULL OR ts - last_active <= ?)
       GROUP BY d, worker`,
    )
    .all(Date.now() - sinceDays * 86_400_000, offlineMs) as {
    d: string;
    worker: string;
    soma: number;
    amostras: number;
  }[];
  const stmt = conn.prepare(
    `INSERT INTO worker_daily_running (date, worker, soma, amostras) VALUES (?, ?, ?, ?)
     ON CONFLICT(date, worker) DO UPDATE SET soma = excluded.soma, amostras = excluded.amostras
     WHERE excluded.amostras >= worker_daily_running.amostras`,
  );
  conn.exec('BEGIN');
  try {
    for (const r of linhas) if (r.d < hoje) stmt.run(r.d, r.worker, r.soma, r.amostras);
    conn.exec('COMMIT');
  } catch (e) {
    conn.exec('ROLLBACK');
    throw e;
  }
  return linhas.length;
}

/** Soma a leitura de hashrate de cada pool no dia local de `ts`. */
export function acumularHashPorPool(ts: number, porPool: { pool: string; th: number }[]): void {
  const stmt = db().prepare(
    `INSERT INTO pool_daily_hash (pool, date, soma, amostras)
     VALUES (?, strftime('%Y-%m-%d', ? / 1000, 'unixepoch', 'localtime'), ?, 1)
     ON CONFLICT(pool, date) DO UPDATE SET soma = soma + excluded.soma, amostras = amostras + 1`,
  );
  for (const p of porPool) if (Number.isFinite(p.th) && p.th >= 0) stmt.run(p.pool, ts, p.th);
}

/** Hashrate medio de cada pool em cada dia: pool -> dia -> media e leituras. */
export function hashDiarioPorPool(desde: string): Map<string, Map<string, { th: number; amostras: number }>> {
  const rows = db()
    .prepare('SELECT pool, date, soma, amostras FROM pool_daily_hash WHERE date >= ? AND amostras > 0')
    .all(desde) as { pool: string; date: string; soma: number; amostras: number }[];
  const out = new Map<string, Map<string, { th: number; amostras: number }>>();
  for (const r of rows) {
    const m = out.get(r.pool) ?? new Map();
    m.set(r.date, { th: r.soma / r.amostras, amostras: r.amostras });
    out.set(r.pool, m);
  }
  return out;
}

/** Media de cada maquina ligada no mes (dias fechados), e quantos dias entraram. */
export function mediaLigadaDoMes(month: string): Map<string, { media: number; amostras: number; dias: number }> {
  const rows = db()
    .prepare(
      `SELECT worker, SUM(soma) AS soma, SUM(amostras) AS amostras, COUNT(*) AS dias
       FROM worker_daily_running WHERE date LIKE ? AND amostras > 0 GROUP BY worker`,
    )
    .all(`${month}-%`) as { worker: string; soma: number; amostras: number; dias: number }[];
  return new Map(rows.map((r) => [r.worker, { media: r.soma / r.amostras, amostras: r.amostras, dias: r.dias }]));
}

/** Hashrate horario da conta na pool, em TH/s. Esta serie nao e podada. */
export function contaHoraria(since: number, until: number): { ts: number; h: number }[] {
  return db()
    .prepare(`SELECT ts, hashrate AS h FROM pool_chart WHERE interval = 'hour' AND ts >= ? AND ts < ? ORDER BY ts`)
    .all(since, until) as { ts: number; h: number }[];
}

/** Cotacao media do BTC em cada dia observado, em BRL. */
export function dailyBtcBrl(sinceDays: number): Map<string, number> {
  const since = Date.now() - sinceDays * 86_400_000;
  const rows = db()
    .prepare(
      `SELECT strftime('%Y-%m-%d', ts / 1000, 'unixepoch', 'localtime') AS d, AVG(btc_brl) AS v
       FROM fleet_snapshots WHERE ts >= ? AND btc_brl > 0 GROUP BY d`,
    )
    .all(since) as { d: string; v: number }[];
  return new Map(rows.map((r) => [r.d, r.v]));
}

/** Serie temporal por maquina, agrupada em buckets de N minutos. */
export function workerSeries(worker: string, hours: number, bucketMinutes = 10): { t: number; h: number; reject: number }[] {
  const since = Date.now() - hours * 3600_000;
  const bucket = bucketMinutes * 60_000;
  return db()
    .prepare(
      `SELECT (ts / ?) * ? AS t, AVG(hashrate_10m) AS h, AVG(reject) AS reject
       FROM snapshots WHERE worker = ? AND ts >= ?
       GROUP BY t ORDER BY t`,
    )
    .all(bucket, bucket, worker, since) as { t: number; h: number; reject: number }[];
}

/** Serie temporal da fazenda inteira. */
/**
 * Media do hashrate da fazenda numa janela longa.
 *
 * Vem do hashrate da conta, nao da soma por maquina: para 7 ou 30 dias e a
 * serie que sobrevive a poda e a mesma que alimenta o grafico. Devolve
 * tambem quantos dias entraram de fato — uma media de 30 dias montada com
 * 10 dias de coleta nao e a mesma coisa, e quem le precisa saber.
 */
export function fleetAverage(hours: number): { avg: number; days: number } | null {
  const since = Date.now() - hours * 3600_000;
  const r = db()
    .prepare(
      `SELECT AVG(hashrate_10m) AS avg, COUNT(*) AS n, MIN(ts) AS primeiro
       FROM fleet_snapshots WHERE ts >= ? AND hashrate_10m > 0`,
    )
    .get(since) as { avg: number | null; n: number; primeiro: number | null };

  if (!r || r.avg === null || r.n < 60 || r.primeiro === null) return null;
  return { avg: r.avg, days: (Date.now() - r.primeiro) / 86_400_000 };
}

/**
 * Serie horaria da conta importada da pool, desde um instante.
 *
 * E a unica fonte que alcanca o inicio da operacao: os snapshots locais sao
 * podados aos 45 dias, a serie da pool nao.
 */
export function poolHourly(since: number): { ts: number; hashrate: number }[] {
  return db()
    .prepare("SELECT ts, hashrate FROM pool_chart WHERE interval = 'hour' AND ts >= ? ORDER BY ts")
    .all(since) as { ts: number; hashrate: number }[];
}

export function fleetSeries(hours: number, bucketMinutes = 10): { t: number; h: number; h1h: number; active: number; reject: number }[] {
  const since = Date.now() - hours * 3600_000;
  const bucket = bucketMinutes * 60_000;
  return db()
    .prepare(
      `SELECT (ts / ?) * ? AS t, AVG(hashrate_10m) AS h, AVG(hashrate_1h) AS h1h,
              AVG(active) AS active, AVG(reject) AS reject
       FROM fleet_snapshots WHERE ts >= ?
       GROUP BY t ORDER BY t`,
    )
    .all(bucket, bucket, since) as { t: number; h: number; h1h: number; active: number; reject: number }[];
}

export function recentSparklines(hours = 6, bucketMinutes = 15): Map<string, { t: number; h: number }[]> {
  const since = Date.now() - hours * 3600_000;
  const bucket = bucketMinutes * 60_000;
  const rows = db()
    .prepare(
      `SELECT worker, (ts / ?) * ? AS t, AVG(hashrate_10m) AS h
       FROM snapshots WHERE ts >= ? GROUP BY worker, t ORDER BY t`,
    )
    .all(bucket, bucket, since) as { worker: string; t: number; h: number }[];
  const map = new Map<string, { t: number; h: number }[]>();
  for (const r of rows) {
    const arr = map.get(r.worker) ?? [];
    arr.push({ t: r.t, h: r.h });
    map.set(r.worker, arr);
  }
  return map;
}

/**
 * Leituras de 10min por maquina numa janela curta.
 * A leitura instantanea da pool oscila bastante (a mesma maquina varia +-30%
 * entre coletas), entao usamos a mediana desta janela para decidir status e
 * alerta: reage em poucos minutos sem tremer com o ruido.
 */
export function recentHashrates(minutes: number): Map<string, number[]> {
  const since = Date.now() - minutes * 60_000;
  const rows = db()
    .prepare('SELECT worker, hashrate_10m FROM snapshots WHERE ts >= ? ORDER BY ts')
    .all(since) as { worker: string; hashrate_10m: number }[];

  const map = new Map<string, number[]>();
  for (const r of rows) {
    const arr = map.get(r.worker) ?? [];
    arr.push(r.hashrate_10m);
    map.set(r.worker, arr);
  }
  return map;
}

export function profitDays(limit = 90): { date: string; total: number; pps: number; pplns: number; solo: number }[] {
  return db()
    .prepare('SELECT date, total, pps, pplns, solo FROM profit_days ORDER BY date DESC LIMIT ?')
    .all(limit) as { date: string; total: number; pps: number; pplns: number; solo: number }[];
}

/**
 * Todos os dias pagos de uma pool, para saber o modo de pagamento de cada uma.
 * Sem limite: cortar o historico faria o modo parecer mais novo do que e.
 */
export function profitDaysDaPool(pool: string): { date: string; pps: number; pplns: number; solo: number }[] {
  return db()
    .prepare('SELECT date, pps, pplns, solo FROM profit_days_pool WHERE pool = ? ORDER BY date DESC')
    .all(pool) as { date: string; pps: number; pplns: number; solo: number }[];
}

export function payments(
  limit = 60,
): { pool: string; id: number; amount: number; address: string; tx: string; create_time: number }[] {
  return db()
    .prepare('SELECT pool, id, amount, address, tx, create_time FROM payments ORDER BY create_time DESC LIMIT ?')
    .all(limit) as { pool: string; id: number; amount: number; address: string; tx: string; create_time: number }[];
}

// ------------------------------------------------------------------ contas de energia

export interface EnergyBillRow {
  month: string;
  sats: number;
  paid_at: number | null;
  note: string;
  mined_manual: number | null;
  invoice_usd: number | null;
  /** abatimento que veio nesta fatura, em dolar */
  credit_applied_usd: number | null;
  /** competencia de onde veio esse abatimento */
  credit_applied_month: string | null;
  updated: number;
}

export function energyBills(): EnergyBillRow[] {
  return db()
    .prepare(
      `SELECT month, sats, paid_at, note, mined_manual, invoice_usd,
              credit_applied_usd, credit_applied_month, updated
       FROM energy_bills ORDER BY month DESC`,
    )
    .all() as unknown as EnergyBillRow[];
}

export interface EnergyBillInput {
  month: string;
  sats: number;
  paidAt: number | null;
  note: string;
  minedManual: number | null;
  invoiceUsd: number | null;
  creditAppliedUsd: number | null;
  creditAppliedMonth: string | null;
}

export function saveEnergyBill(b: EnergyBillInput): void {
  db()
    .prepare(
      `INSERT INTO energy_bills (month, sats, paid_at, note, mined_manual, invoice_usd,
                                 credit_applied_usd, credit_applied_month, updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(month) DO UPDATE SET sats = excluded.sats, paid_at = excluded.paid_at,
         note = excluded.note, mined_manual = excluded.mined_manual,
         invoice_usd = excluded.invoice_usd,
         credit_applied_usd = excluded.credit_applied_usd,
         credit_applied_month = excluded.credit_applied_month,
         updated = excluded.updated`,
    )
    .run(
      b.month,
      Math.round(b.sats),
      b.paidAt,
      b.note,
      b.minedManual === null ? null : Math.round(b.minedManual),
      b.invoiceUsd,
      b.creditAppliedUsd,
      b.creditAppliedMonth,
      Date.now(),
    );
}

export function deleteEnergyBill(month: string): void {
  db().prepare('DELETE FROM energy_bills WHERE month = ?').run(month);
}

/**
 * BTC recebido por mes, a partir dos pagamentos.
 * A ViaBTC so mantem ~30 dias de historico diario, mas os pagamentos alcancam
 * mais longe — viram a fonte de producao dos meses que o diario nao cobre.
 */
export function paidByMonth(): Map<string, { btc: number; count: number; first: number; last: number }> {
  const rows = db()
    .prepare(
      `SELECT strftime('%Y-%m', create_time / 1000, 'unixepoch') AS month,
              SUM(amount) AS btc, COUNT(*) AS count,
              MIN(create_time) AS first, MAX(create_time) AS last
       FROM payments GROUP BY month ORDER BY month DESC`,
    )
    .all() as { month: string; btc: number; count: number; first: number; last: number }[];
  return new Map(rows.map((r) => [r.month, { btc: r.btc, count: r.count, first: r.first, last: r.last }]));
}

/** BTC minerado por mes de competencia, a partir do historico diario da pool. */
export function minedByMonth(): Map<string, { btc: number; days: number }> {
  const rows = db()
    .prepare(
      `SELECT substr(date, 1, 7) AS month, SUM(total) AS btc, COUNT(*) AS days
       FROM profit_days GROUP BY month ORDER BY month DESC`,
    )
    .all() as { month: string; btc: number; days: number }[];
  return new Map(rows.map((r) => [r.month, { btc: r.btc, days: r.days }]));
}

export function recentEvents(limit = 100): { id: number; ts: number; worker: string | null; level: string; kind: string; detail: string }[] {
  return db()
    .prepare('SELECT id, ts, worker, level, kind, detail FROM events ORDER BY ts DESC LIMIT ?')
    .all(limit) as { id: number; ts: number; worker: string | null; level: string; kind: string; detail: string }[];
}

export interface WorkerDowntime {
  worker: string;
  /** janela observada, ms */
  coverageMs: number;
  /** tempo em que a maquina realmente produziu, ms */
  activeMs: number;
  /** tempo parado dentro da janela, ms */
  downMs: number;
}

/**
 * A ViaBTC republica o last_active a cada ~5 minutos (medido: salto mediano de
 * 301s, muito regular). Uma maquina em operacao normal nunca fica mais que
 * isso sem atualizar.
 */
const REPORT_MS = 5 * 60_000;
/** Acima disso o intervalo sem share deixa de ser cadencia e vira parada. */
const GRACE_MS = GRACE_SEM_SHARE_MS;
/** Coletas mais espacadas que isso sao lacuna nossa, nao parada da maquina. */
const MAX_GAP_MS = 10 * 60_000;

/**
 * Parada exige duas evidencias independentes.
 *
 * O last_active diz QUANDO a maquina parou de enviar share, com precisao de
 * minuto. Mas ele e contabilidade da pool, e a pool muda sem avisar: ja foi
 * observada republicando a cada 10 minutos em vez dos 5 habituais por varios
 * dias seguidos. Com um limite calibrado para a cadencia antiga, todas as
 * maquinas parecem paradas ao mesmo tempo nos minutos antes de cada
 * atualizacao, e o mes enche de "quedas totais" de 1 a 2 minutos enquanto o
 * hashrate da conta nao se move — o credito de parada sai varias vezes maior
 * que o real. Ajustar os limites a cadencia so troca uma suposicao por outra.
 *
 * O hashrate diz SE ela parou. Nao serve para marcar o inicio — a media de 10
 * minutos decai devagar — mas nao mente sobre o fato: maquina parada vai a
 * zero, atraso de publicacao nao mexe nele. Entao um intervalo sem share so
 * vira parada quando o hashrate confirma.
 */
export interface PoolBlockRow {
  height: number;
  ts: number;
  rewardSats: number;
  feesSats: number;
  txCount: number;
}

export interface PisosParada {
  /** abaixo disto, em TH/s, a maquina esta de fato sem produzir */
  maquinaTh: number;
  /** abaixo disto, em TH/s, a fazenda inteira esta de fato sem produzir */
  fazendaTh: number;
}

/**
 * Tempo parado por maquina, somado intervalo a intervalo.
 *
 * Nao da para usar o hashrate: a media de 10 minutos da pool decai devagar e
 * so chega a zero muito depois da parada. Usamos o last_active, que so avanca
 * enquanto a maquina envia share.
 *
 * O ponto delicado e que, ao voltar, o last_active salta de uma vez cobrindo
 * toda a queda. Por isso limitamos o quanto cada intervalo pode ter produzido
 * ao tempo decorrido nele: durante a parada soma-se o intervalo inteiro como
 * parada e, no salto da volta, soma-se zero. Comparar apenas os extremos da
 * janela apagaria a queda assim que ela terminasse.
 */
export function downtimeByWorker(
  since: number,
  until: number,
  pisos: PisosParada,
): WorkerDowntime[] {
  // O menor hashrate dos 15 minutos que antecedem a volta: numa parada real
  // ele passou pelo fundo; num atraso de publicacao ficou no nivel de sempre.
  const rows = db()
    .prepare(
      `WITH d AS (
         SELECT worker,
                ts - LAG(ts) OVER w AS elapsed,
                last_active - LAG(last_active) OVER w AS gap,
                MIN(hashrate_10m) OVER (
                  PARTITION BY worker ORDER BY ts ROWS BETWEEN 15 PRECEDING AND CURRENT ROW
                ) AS fundo
         FROM snapshots
         WHERE ts >= ? AND ts < ? AND last_active IS NOT NULL
         WINDOW w AS (PARTITION BY worker ORDER BY ts)
       )
       SELECT worker,
              SUM(elapsed) AS observed,
              SUM(CASE WHEN gap > ? AND fundo < ? THEN gap - ? ELSE 0 END) AS down
       FROM d
       WHERE elapsed IS NOT NULL AND elapsed > 0 AND elapsed <= ?
       GROUP BY worker ORDER BY worker`,
    )
    .all(since, until, GRACE_MS, pisos.maquinaTh, REPORT_MS, MAX_GAP_MS) as {
    worker: string;
    observed: number;
    down: number;
  }[];

  // Parada ainda em curso nao aparece acima: o intervalo entre shares so se
  // fecha quando a maquina volta. Ate la, o que temos e a distancia entre a
  // ultima coleta e o ultimo share — que ja e tempo parado.
  const abertas = db()
    .prepare(
      `WITH u AS (
         SELECT worker, ts, last_active, hashrate_10m,
                ROW_NUMBER() OVER (PARTITION BY worker ORDER BY ts DESC) AS rn
         FROM snapshots WHERE ts >= ? AND ts < ? AND last_active IS NOT NULL
       )
       SELECT worker, ts - last_active AS aberto, hashrate_10m AS h FROM u WHERE rn = 1`,
    )
    .all(since, until) as { worker: string; aberto: number; h: number }[];

  const emCurso = new Map(
    abertas
      .filter((a) => a.aberto > GRACE_MS && a.h < pisos.maquinaTh)
      .map((a) => [a.worker, a.aberto - REPORT_MS]),
  );

  return rows.map((r) => {
    const downMs = Math.max(0, (r.down ?? 0) + (emCurso.get(r.worker) ?? 0));
    return {
      worker: r.worker,
      coverageMs: r.observed,
      activeMs: Math.max(0, r.observed - downMs),
      downMs,
    };
  });
}

/** Tempo em que a fazenda inteira esteve parada ao mesmo tempo. */
export function upsertChart(
  interval: 'min' | 'hour' | 'day',
  points: { ts: number; hashrate: number; reject: number }[],
): void {
  // Zero nao apaga producao ja gravada. Na troca de pool, a nova devolve zeros
  // para as horas anteriores a chegada das maquinas — que foram produzidas na
  // pool antiga. Sobrescrever viraria queda total falsa no relatorio.
  // Queda de verdade nao e afetada: um ponto de 10 minutos so termina em zero
  // se a pool nunca viu share nele, e entao nunca foi gravado com producao.
  const stmt = db().prepare(
    `INSERT INTO pool_chart (ts, interval, hashrate, reject) VALUES (?, ?, ?, ?)
     ON CONFLICT(ts, interval) DO UPDATE SET
       hashrate = CASE WHEN excluded.hashrate <= 0 AND pool_chart.hashrate > 0
                       THEN pool_chart.hashrate ELSE excluded.hashrate END,
       reject = excluded.reject`,
  );
  for (const p of points) stmt.run(p.ts, interval, p.hashrate, p.reject);
}

export interface OutagePeriod {
  from: number;
  to: number;
  ms: number;
}

/**
 * Quedas totais da fazenda vistas na serie importada da pool.
 *
 * Cuidado necessario: a serie diaria vem preenchida com zeros para os dias
 * anteriores ao historico real, e a de 10 minutos so cobre 24 horas. Por isso
 * so consideramos zeros que estejam dentro do trecho realmente povoado — entre
 * o primeiro e o ultimo ponto com producao.
 */
export function chartOutages(
  interval: 'min' | 'hour',
  from: number,
  to: number,
): { periods: OutagePeriod[]; totalMs: number; covered: { from: number; to: number } | null } {
  const stepMs = interval === 'min' ? 10 * 60_000 : 60 * 60_000;
  const rows = db()
    .prepare('SELECT ts, hashrate FROM pool_chart WHERE interval = ? AND ts >= ? AND ts < ? ORDER BY ts')
    .all(interval, from, to) as { ts: number; hashrate: number }[];

  if (rows.length === 0) return { periods: [], totalMs: 0, covered: null };

  // Recorta ao trecho com producao de verdade, descartando o zero de padding.
  const first = rows.findIndex((r) => r.hashrate > 0);
  const last = rows.map((r) => r.hashrate > 0).lastIndexOf(true);
  if (first < 0 || last <= first) return { periods: [], totalMs: 0, covered: null };

  const janela = rows.slice(first, last + 1);
  const periods: OutagePeriod[] = [];
  let atual: OutagePeriod | null = null;

  for (const r of janela) {
    if (r.hashrate <= 0) {
      if (atual && r.ts === atual.to) atual.to = r.ts + stepMs;
      else {
        if (atual) periods.push(atual);
        atual = { from: r.ts, to: r.ts + stepMs, ms: 0 };
      }
    } else if (atual) {
      periods.push(atual);
      atual = null;
    }
  }
  if (atual) periods.push(atual);

  for (const p of periods) p.ms = p.to - p.from;

  return {
    periods,
    totalMs: periods.reduce((a, p) => a + p.ms, 0),
    covered: { from: janela[0].ts, to: janela[janela.length - 1].ts + stepMs },
  };
}

/**
 * Grava o consolidado de indisponibilidade da competencia.
 *
 * Roda com os snapshots ainda em disco; depois da poda, o relatorio passa a ler
 * daqui. Como uma parada em curso so cresce, o valor gravado nunca diminui —
 * o relatorio usa sempre o maior entre o calculado e o persistido.
 */
export function persistMonthlyDowntime(
  month: string,
  since: number,
  until: number,
  pisos: PisosParada,
): void {
  const porWorker = downtimeByWorker(since, until, pisos);
  if (porWorker.length === 0) return;

  const conn = db();
  const stmt = conn.prepare(
    `INSERT INTO downtime_monthly (month, worker, down_ms, observed_ms, updated)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(month, worker) DO UPDATE SET
       down_ms     = MAX(down_ms, excluded.down_ms),
       observed_ms = MAX(observed_ms, excluded.observed_ms),
       updated     = excluded.updated`,
  );
  const agora = Date.now();
  conn.exec('BEGIN');
  try {
    for (const w of porWorker) stmt.run(month, w.worker, Math.round(w.downMs), Math.round(w.coverageMs), agora);
    conn.exec('COMMIT');
  } catch (e) {
    conn.exec('ROLLBACK');
    throw e;
  }

  const outage = fullOutages(since, until, pisos);
  persistOutageEvents(month, outage.periods);
  persistMinerOutages(month, minerOutagePeriods(since, until, pisos));
  const primeira = firstSnapshotSince(since, until);
  conn
    .prepare(
      `INSERT INTO outage_monthly (month, full_outage_ms, observed_from, updated)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(month) DO UPDATE SET
         full_outage_ms = MAX(full_outage_ms, excluded.full_outage_ms),
         observed_from  = COALESCE(MIN(observed_from, excluded.observed_from), excluded.observed_from),
         updated        = excluded.updated`,
    )
    .run(month, Math.round(outage.downMs), primeira, agora);
}

export function persistedDowntime(month: string): Map<string, WorkerDowntime> {
  const rows = db()
    .prepare('SELECT worker, down_ms, observed_ms FROM downtime_monthly WHERE month = ?')
    .all(month) as { worker: string; down_ms: number; observed_ms: number }[];
  return new Map(
    rows.map((r) => [
      r.worker,
      {
        worker: r.worker,
        downMs: r.down_ms,
        coverageMs: r.observed_ms,
        activeMs: Math.max(0, r.observed_ms - r.down_ms),
      },
    ]),
  );
}

export interface FleetLowEvent {
  from: number;
  to: number;
  belowMs: number;
  minPct: number;
}

export interface FleetLowMonth {
  belowMs: number;
  perdaPorWorker: Map<string, number>;
  eventos: FleetLowEvent[];
}

/**
 * Soma mais um ciclo de fazenda abaixo da faixa.
 *
 * `deltaMs` e o tempo desde a leitura anterior, ja limitado pelo chamador:
 * um app que ficou parado a noite inteira nao pode injetar essas horas como
 * se tivesse medido.
 */
export function acumularFazendaBaixa(
  month: string,
  desde: number,
  ate: number,
  deltaMs: number,
  pct: number,
  perdas: { worker: string; lostMs: number }[],
): void {
  const conn = db();
  const agora = Date.now();
  conn.exec('BEGIN');
  try {
    conn
      .prepare(
        `INSERT INTO fleet_low_monthly (month, below_ms, updated) VALUES (?, ?, ?)
         ON CONFLICT(month) DO UPDATE SET below_ms = below_ms + excluded.below_ms, updated = excluded.updated`,
      )
      .run(month, Math.round(deltaMs), agora);

    conn
      .prepare(
        `INSERT INTO fleet_low_events (from_ts, to_ts, month, below_ms, min_pct) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(from_ts) DO UPDATE SET
           to_ts    = excluded.to_ts,
           below_ms = fleet_low_events.below_ms + excluded.below_ms,
           min_pct  = MIN(fleet_low_events.min_pct, excluded.min_pct)`,
      )
      .run(desde, ate, month, Math.round(deltaMs), pct);

    const stmt = conn.prepare(
      `INSERT INTO fleet_low_loss (month, worker, lost_ms) VALUES (?, ?, ?)
       ON CONFLICT(month, worker) DO UPDATE SET lost_ms = lost_ms + excluded.lost_ms`,
    );
    for (const x of perdas) if (x.lostMs > 0) stmt.run(month, x.worker, Math.round(x.lostMs));
    conn.exec('COMMIT');
  } catch (e) {
    conn.exec('ROLLBACK');
    throw e;
  }
}

export function fazendaBaixaDoMes(month: string): FleetLowMonth {
  const conn = db();
  const total = conn.prepare('SELECT below_ms FROM fleet_low_monthly WHERE month = ?').get(month) as
    | { below_ms: number }
    | undefined;
  const perdas = conn
    .prepare('SELECT worker, lost_ms FROM fleet_low_loss WHERE month = ?')
    .all(month) as { worker: string; lost_ms: number }[];
  const eventos = conn
    .prepare('SELECT from_ts, to_ts, below_ms, min_pct FROM fleet_low_events WHERE month = ? ORDER BY from_ts')
    .all(month) as { from_ts: number; to_ts: number; below_ms: number; min_pct: number }[];

  return {
    belowMs: total?.below_ms ?? 0,
    perdaPorWorker: new Map(perdas.map((r) => [r.worker, r.lost_ms])),
    eventos: eventos.map((r) => ({ from: r.from_ts, to: r.to_ts, belowMs: r.below_ms, minPct: r.min_pct })),
  };
}

/**
 * Grava os blocos que ainda nao conheciamos.
 *
 * `jaAvisado` serve a primeira sincronizacao: a API devolve os ultimos cem
 * blocos de uma vez, e avisar sobre bloco de uma semana atras seria barulho.
 * Bloco ja gravado nao e tocado — o carimbo de aviso dele nao pode voltar.
 */
export function registrarBlocos(pool: string, blocos: PoolBlockRow[], jaAvisado: boolean): void {
  const conn = db();
  const stmt = conn.prepare(
    `INSERT INTO pool_blocks (pool, height, ts, reward_sats, fees_sats, tx_count, notified_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(height) DO NOTHING`,
  );
  const carimbo = jaAvisado ? Date.now() : null;
  conn.exec('BEGIN');
  try {
    for (const b of blocos) stmt.run(pool, b.height, b.ts, b.rewardSats, b.feesSats, b.txCount, carimbo);
    conn.exec('COMMIT');
  } catch (e) {
    conn.exec('ROLLBACK');
    throw e;
  }
}

/** Blocos gravados que ainda nao foram avisados, do mais antigo ao mais novo. */
export function blocosNovos(pool: string): PoolBlockRow[] {
  return db()
    .prepare(
      `SELECT height, ts, reward_sats AS rewardSats, fees_sats AS feesSats, tx_count AS txCount
       FROM pool_blocks WHERE pool = ? AND notified_at IS NULL ORDER BY height`,
    )
    .all(pool) as unknown as PoolBlockRow[];
}

export function marcarBlocosAvisados(alturas: number[]): void {
  if (alturas.length === 0) return;
  const conn = db();
  const stmt = conn.prepare('UPDATE pool_blocks SET notified_at = ? WHERE height = ?');
  const agora = Date.now();
  conn.exec('BEGIN');
  try {
    for (const h of alturas) stmt.run(agora, h);
    conn.exec('COMMIT');
  } catch (e) {
    conn.exec('ROLLBACK');
    throw e;
  }
}

export function poolBlocks(pool: string, limite: number): PoolBlockRow[] {
  return db()
    .prepare(
      `SELECT height, ts, reward_sats AS rewardSats, fees_sats AS feesSats, tx_count AS txCount
       FROM pool_blocks WHERE pool = ? ORDER BY height DESC LIMIT ?`,
    )
    .all(pool, limite) as unknown as PoolBlockRow[];
}

/** Ha blocos gravados desta pool? Decide se a proxima sincronizacao e a primeira. */
export function temBlocos(pool: string): boolean {
  const r = db().prepare('SELECT 1 AS x FROM pool_blocks WHERE pool = ? LIMIT 1').get(pool) as
    | { x: number }
    | undefined;
  return r !== undefined;
}

/**
 * Em que dia de pagamento cada bloco entra. Sem janela, e o dia local em que
 * o bloco foi achado; com ela, o dia (UTC ou local) do instante do bloco mais
 * o atraso ate a pool credita-lo.
 */
export interface JanelaDeBlocos {
  atrasoHoras: number;
  utc: boolean;
}

function diaDoBloco(coluna: string, janela?: JanelaDeBlocos): string {
  const segundos = `${coluna} / 1000 + ${Math.round((janela?.atrasoHoras ?? 0) * 3600)}`;
  return janela?.utc
    ? `strftime('%Y-%m-%d', ${segundos}, 'unixepoch')`
    : `strftime('%Y-%m-%d', ${segundos}, 'unixepoch', 'localtime')`;
}

/** Blocos da pool por dia de pagamento, com a recompensa somada (subsidio + taxas). */
export function blocosPorDia(
  pool: string,
  desde: string,
  janela?: JanelaDeBlocos,
): Map<string, { n: number; sats: number }> {
  const rows = db()
    .prepare(
      `SELECT ${diaDoBloco('ts', janela)} AS d, COUNT(*) AS n, SUM(reward_sats) AS sats
       FROM pool_blocks WHERE pool = ? GROUP BY d HAVING d >= ?`,
    )
    .all(pool, desde) as { d: string; n: number; sats: number }[];
  return new Map(rows.map((r) => [r.d, { n: r.n, sats: r.sats }]));
}

/** Primeiro dia com bloco gravado desta pool: antes dele, a contagem nao existe. */
export function primeiroDiaDeBlocos(pool: string, janela?: JanelaDeBlocos): string | null {
  const r = db()
    .prepare(`SELECT ${diaDoBloco('MIN(ts)', janela)} AS d FROM pool_blocks WHERE pool = ?`)
    .get(pool) as { d: string | null } | undefined;
  return r?.d ?? null;
}

export function gravarRedeDias(dias: { date: string; dificuldade: number; recompensaMedia: number }[]): void {
  const conn = db();
  const stmt = conn.prepare(
    `INSERT INTO rede_dias (date, dificuldade, recompensa_media) VALUES (?, ?, ?)
     ON CONFLICT(date) DO UPDATE SET dificuldade = excluded.dificuldade, recompensa_media = excluded.recompensa_media`,
  );
  conn.exec('BEGIN');
  try {
    for (const d of dias) stmt.run(d.date, d.dificuldade, d.recompensaMedia);
    conn.exec('COMMIT');
  } catch (e) {
    conn.exec('ROLLBACK');
    throw e;
  }
}

export function redeDias(desde: string): Map<string, { dificuldade: number; recompensaMedia: number }> {
  const rows = db()
    .prepare('SELECT date, dificuldade, recompensa_media AS r FROM rede_dias WHERE date >= ?')
    .all(desde) as { date: string; dificuldade: number; r: number }[];
  return new Map(rows.map((x) => [x.date, { dificuldade: x.dificuldade, recompensaMedia: x.r }]));
}

/**
 * Hashrate medio entregue pela fazenda em cada dia, em TH/s, e quantas
 * leituras a maquina mais vista teve. Dia com o coletor parado boa parte do
 * tempo nao serve de base: a media de poucas leituras nao representa o dia.
 */
export function entregaMediaDiaria(desde: string): Map<string, { th: number; amostras: number }> {
  const rows = db()
    .prepare(
      `SELECT date, SUM(peso * 1.0 / amostras) AS th, MAX(amostras) AS amostras
       FROM worker_daily_weight WHERE date >= ? AND amostras > 0 GROUP BY date`,
    )
    .all(desde) as { date: string; th: number; amostras: number }[];
  return new Map(rows.map((r) => [r.date, { th: r.th, amostras: r.amostras }]));
}

/** Ganho diario de uma pool com o total, do mais antigo ao mais novo. */
export function ganhosDaPool(pool: string): { date: string; total: number; pps: number; pplns: number; solo: number }[] {
  return db()
    .prepare('SELECT date, total, pps, pplns, solo FROM profit_days_pool WHERE pool = ? ORDER BY date')
    .all(pool) as { date: string; total: number; pps: number; pplns: number; solo: number }[];
}

export function persistedOutage(month: string): { downMs: number; observedFrom: number | null } | null {
  const r = db()
    .prepare('SELECT full_outage_ms, observed_from FROM outage_monthly WHERE month = ?')
    .get(month) as { full_outage_ms: number; observed_from: number | null } | undefined;
  return r ? { downMs: r.full_outage_ms, observedFrom: r.observed_from } : null;
}

/**
 * Marca ou limpa o inicio da degradacao.
 * So grava na transicao: enquanto a maquina segue degradada, o instante
 * original e preservado, que e justamente o que mede a duracao.
 */
export function markDegraded(worker: string, degraded: boolean, at: number): void {
  const conn = db();
  const atual = conn.prepare('SELECT degraded_since FROM miner_health WHERE worker = ?').get(worker) as
    | { degraded_since: number | null }
    | undefined;

  if (degraded) {
    if (atual?.degraded_since) return;
    conn
      .prepare(
        `INSERT INTO miner_health (worker, degraded_since) VALUES (?, ?)
         ON CONFLICT(worker) DO UPDATE SET degraded_since = excluded.degraded_since`,
      )
      .run(worker, at);
    return;
  }

  if (atual?.degraded_since) {
    conn.prepare('UPDATE miner_health SET degraded_since = NULL WHERE worker = ?').run(worker);
  }
}

export function degradedSinceMap(): Map<string, number> {
  const rows = db()
    .prepare('SELECT worker, degraded_since FROM miner_health WHERE degraded_since IS NOT NULL')
    .all() as { worker: string; degraded_since: number }[];
  return new Map(rows.map((r) => [r.worker, r.degraded_since]));
}

/** Primeira coleta dentro do periodo — inicio real da observacao. */
export function firstSnapshotSince(since: number, until = Number.MAX_SAFE_INTEGER): number | null {
  const r = db()
    .prepare('SELECT MIN(ts) AS t FROM snapshots WHERE ts >= ? AND ts < ?')
    .get(since, until) as { t: number | null };
  return r?.t ?? null;
}

export function fullOutages(
  since: number,
  until: number,
  pisos: PisosParada,
): { downMs: number; intervals: number; periods: OutagePeriod[] } {
  // Fazenda parada: nenhuma maquina enviando share E o hashrate da conta
  // abaixo do piso naquele mesmo ciclo. A leitura da conta e gravada no mesmo
  // instante das maquinas, entao o encontro e pelo ts exato.
  const rows = db()
    .prepare(
      `SELECT s.ts AS ts,
              COUNT(*) AS n,
              SUM(CASE WHEN s.ts - s.last_active > ? AND f.hashrate_10m < ? THEN 1 ELSE 0 END) AS down
       FROM snapshots s JOIN fleet_snapshots f ON f.ts = s.ts
       WHERE s.ts >= ? AND s.ts < ? AND s.last_active IS NOT NULL
       GROUP BY s.ts ORDER BY s.ts`,
    )
    .all(GRACE_MS, pisos.fazendaTh, since, until) as { ts: number; n: number; down: number }[];

  if (rows.length < 2) return { downMs: 0, intervals: 0, periods: [] };

  // Cada coleta representa o intervalo ate a proxima; ignoramos saltos longos,
  // que sao lacuna do coletor e nao queda da fazenda.
  let downMs = 0;
  let intervals = 0;
  const periods: OutagePeriod[] = [];
  let aberto: { from: number; to: number } | null = null;

  for (let i = 1; i < rows.length; i++) {
    const elapsed = rows[i].ts - rows[i - 1].ts;
    const cheia = elapsed > 0 && elapsed <= MAX_GAP_MS && rows[i].n > 0 && rows[i].down === rows[i].n;

    if (cheia) {
      downMs += elapsed;
      intervals++;
      if (aberto) aberto.to = rows[i].ts;
      else aberto = { from: rows[i - 1].ts, to: rows[i].ts };
    } else if (aberto) {
      periods.push({ from: aberto.from, to: aberto.to, ms: aberto.to - aberto.from });
      aberto = null;
    }
  }
  if (aberto) periods.push({ from: aberto.from, to: aberto.to, ms: aberto.to - aberto.from });

  return { downMs, intervals, periods };
}

export function persistOutageEvents(month: string, periods: OutagePeriod[]): void {
  const stmt = db().prepare(
    `INSERT INTO outage_events (from_ts, to_ts, month) VALUES (?, ?, ?)
     ON CONFLICT(from_ts) DO UPDATE SET to_ts = MAX(to_ts, excluded.to_ts)`,
  );
  for (const p of periods) stmt.run(p.from, p.to, month);
}

export interface MinerOutage extends OutagePeriod {
  worker: string;
}

/**
 * Paradas de cada maquina no periodo. Uma maquina esta parada enquanto o
 * ultimo share estiver mais distante que a tolerancia de republicacao.
 */
export function minerOutagePeriods(since: number, until: number, pisos: PisosParada): MinerOutage[] {
  const rows = db()
    .prepare(
      `SELECT worker, ts,
              CASE WHEN ts - last_active > ?
                    AND MIN(hashrate_10m) OVER (
                          PARTITION BY worker ORDER BY ts ROWS BETWEEN 15 PRECEDING AND CURRENT ROW
                        ) < ?
                   THEN 1 ELSE 0 END AS down
       FROM snapshots WHERE ts >= ? AND ts < ? AND last_active IS NOT NULL
       ORDER BY worker, ts`,
    )
    .all(GRACE_MS, pisos.maquinaTh, since, until) as { worker: string; ts: number; down: number }[];

  const out: MinerOutage[] = [];
  let atual: MinerOutage | null = null;
  let anterior: { worker: string; ts: number } | null = null;

  for (const r of rows) {
    const mesmoWorker = anterior?.worker === r.worker;
    const elapsed = mesmoWorker ? r.ts - anterior!.ts : 0;
    const contiguo = mesmoWorker && elapsed > 0 && elapsed <= MAX_GAP_MS;

    if (r.down && contiguo) {
      if (atual && atual.worker === r.worker) atual.to = r.ts;
      else {
        if (atual) out.push(atual);
        atual = { worker: r.worker, from: anterior!.ts, to: r.ts, ms: 0 };
      }
    } else if (atual) {
      out.push(atual);
      atual = null;
    }
    anterior = { worker: r.worker, ts: r.ts };
  }
  if (atual) out.push(atual);

  for (const p of out) p.ms = p.to - p.from;
  return out.filter((p) => p.ms > 0);
}

export function persistMinerOutages(month: string, periods: MinerOutage[]): void {
  const stmt = db().prepare(
    `INSERT INTO miner_outage_events (worker, from_ts, to_ts, month) VALUES (?, ?, ?, ?)
     ON CONFLICT(worker, from_ts) DO UPDATE SET to_ts = MAX(to_ts, excluded.to_ts)`,
  );
  for (const p of periods) stmt.run(p.worker, p.from, p.to, month);
}

export function minerOutageEvents(month: string): MinerOutage[] {
  const rows = db()
    .prepare('SELECT worker, from_ts, to_ts FROM miner_outage_events WHERE month = ? ORDER BY from_ts, worker')
    .all(month) as { worker: string; from_ts: number; to_ts: number }[];
  return rows.map((r) => ({ worker: r.worker, from: r.from_ts, to: r.to_ts, ms: r.to_ts - r.from_ts }));
}

export function outageEvents(month: string): OutagePeriod[] {
  const rows = db()
    .prepare('SELECT from_ts, to_ts FROM outage_events WHERE month = ? ORDER BY from_ts')
    .all(month) as { from_ts: number; to_ts: number }[];
  return rows.map((r) => ({ from: r.from_ts, to: r.to_ts, ms: r.to_ts - r.from_ts }));
}

export function snapshotCount(): number {
  const r = db().prepare('SELECT COUNT(*) AS c FROM snapshots').get() as { c: number };
  return r.c;
}

/** Descarta amostras antigas para o banco nao crescer sem limite. */
export function pruneOldData(days = 45): void {
  const cutoff = Date.now() - days * 86_400_000;
  db().prepare('DELETE FROM snapshots WHERE ts < ?').run(cutoff);
  db().prepare('DELETE FROM fleet_snapshots WHERE ts < ?').run(cutoff);
  db().prepare('DELETE FROM events WHERE ts < ?').run(cutoff);
}
