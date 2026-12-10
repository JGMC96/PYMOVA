import { describe, expect, it } from 'vitest';
import {
  INVITATION_LIMITS, INVITATION_TEMPLATE, invitationLimitMessage, invitationLogMetadata, type LogClient,
} from '../../supabase/functions/_shared/invitation-limits';

const SEND = { invitationId: 'inv-1', businessId: 'neg-1', senderId: 'user-1' };
const NOW = Date.parse('2026-12-10T12:00:00Z');

/**
 * Cliente falso de email_send_log: cada consulta apunta sus filtros y devuelve el recuento
 * que toque según la columna de metadata por la que cuenta.
 */
function fakeLog(counts: Partial<Record<'invitation_id' | 'business_id' | 'sent_by', number>>, error: unknown = null) {
  const queries: { table: string; filters: [string, string, unknown][] }[] = [];
  const client: LogClient = {
    from(table: string) {
      const q = { table, filters: [] as [string, string, unknown][] };
      queries.push(q);
      const builder = {
        eq(column: string, value: unknown) {
          q.filters.push(['eq', column, value]);
          return builder;
        },
        gte(column: string, value: unknown) {
          q.filters.push(['gte', column, value]);
          return builder;
        },
        then<A, B>(ok?: (v: { count: number | null; error: unknown }) => A, ko?: (e: unknown) => B) {
          const meta = q.filters.find(([, c]) => c.startsWith('metadata->>'))?.[1].slice('metadata->>'.length);
          const count = counts[meta as keyof typeof counts] ?? 0;
          return Promise.resolve({ count, error }).then(ok, ko);
        },
      };
      return { select: () => builder };
    },
  };
  return { client, queries };
}

describe('límites de envío de invitaciones (S5)', () => {
  it('guarda en el registro la invitación, el negocio y quién la envía', () => {
    expect(invitationLogMetadata(SEND)).toEqual({ invitation_id: 'inv-1', business_id: 'neg-1', sent_by: 'user-1' });
  });

  it('por debajo de los límites se puede enviar; cuenta solo envíos de invitaciones de las últimas 24 h', async () => {
    const { client, queries } = fakeLog({
      invitation_id: INVITATION_LIMITS.perInvitation - 1,
      business_id: INVITATION_LIMITS.perBusiness - 1,
      sent_by: INVITATION_LIMITS.perSender - 1,
    });
    expect(await invitationLimitMessage(client, SEND, NOW)).toBeNull();
    expect(queries).toHaveLength(3);
    for (const q of queries) {
      expect(q.table).toBe('email_send_log');
      expect(q.filters).toEqual(expect.arrayContaining([
        ['eq', 'template_name', INVITATION_TEMPLATE],
        ['eq', 'status', 'pending'],
        ['gte', 'created_at', '2026-12-09T12:00:00.000Z'],
      ]));
    }
    expect(queries.map((q) => q.filters.find(([, c]) => c.startsWith('metadata->>')))).toEqual([
      ['eq', 'metadata->>invitation_id', 'inv-1'],
      ['eq', 'metadata->>business_id', 'neg-1'],
      ['eq', 'metadata->>sent_by', 'user-1'],
    ]);
  });

  it('la misma invitación, como mucho 3 veces al día', async () => {
    const { client, queries } = fakeLog({ invitation_id: INVITATION_LIMITS.perInvitation });
    expect(await invitationLimitMessage(client, SEND, NOW)).toMatch(/Esta invitación ya se ha enviado varias veces hoy/);
    expect(queries).toHaveLength(1);
  });

  it('un negocio, como mucho 20 al día, aunque sean invitaciones distintas', async () => {
    const { client } = fakeLog({ business_id: INVITATION_LIMITS.perBusiness });
    expect(await invitationLimitMessage(client, SEND, NOW)).toMatch(/Este negocio ha enviado muchas invitaciones hoy/);
  });

  it('una persona, como mucho 30 al día, aunque reparta entre varios negocios', async () => {
    const { client } = fakeLog({ sent_by: INVITATION_LIMITS.perSender });
    expect(await invitationLimitMessage(client, SEND, NOW)).toMatch(/Has enviado muchas invitaciones hoy/);
  });

  it('si no se pueden contar los envíos, no se envía', async () => {
    const { client } = fakeLog({}, new Error('caída'));
    await expect(invitationLimitMessage(client, SEND, NOW)).rejects.toThrow('No se pudo comprobar los envíos anteriores');
  });
});
