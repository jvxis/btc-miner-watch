import { NextResponse } from 'next/server';
import { compararPools } from '@/lib/comparacaoPools';
import { getSettings } from '@/lib/settings';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Comparativo das pools: o que cada uma pagou sobre o valor justo da rede. */
export async function GET() {
  try {
    const data = await compararPools(getSettings());
    return NextResponse.json(data, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Erro desconhecido' },
      { status: 502 },
    );
  }
}
