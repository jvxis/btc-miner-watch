'use client';

import { useSettings } from '@/lib/client';
import { POOL_LABEL, type PoolChoice } from '@/lib/pools/types';

/** Nome da pool selecionada, como o cabecalho e o rodape mostram. */
export function rotuloPool(pool: PoolChoice | undefined): string {
  if (!pool) return 'POOL';
  return pool === 'ambas' ? `${POOL_LABEL.viabtc} + ${POOL_LABEL.antpool}` : POOL_LABEL[pool];
}

export function useRotuloPool(): string {
  const { data } = useSettings();
  return rotuloPool(data?.pool);
}

/** Linha de fonte do rodape: segue a pool escolhida na configuracao. */
export function FonteRodape() {
  const pool = useRotuloPool();
  return (
    <span className="hidden sm:inline">FONTE: {pool.toUpperCase()} POOL API · MEMPOOL.SPACE · COINGECKO</span>
  );
}
