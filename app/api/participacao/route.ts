import { NextResponse } from 'next/server';
import { simularParticipacao } from '@/lib/participacao';
import { getSettings } from '@/lib/settings';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** E se a operacao inteira tivesse sido no modelo de participacao do host. */
export async function GET() {
  try {
    const data = await simularParticipacao(getSettings());
    return NextResponse.json(data, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Erro desconhecido' },
      { status: 502 },
    );
  }
}
