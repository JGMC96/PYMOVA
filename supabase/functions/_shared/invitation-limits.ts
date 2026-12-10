// Límites de envío de las invitaciones al equipo (S5, auditoría de seguridad). Sin límite, una
// cuenta cualquiera podía crear un negocio con el nombre que quisiera y mandar o reenviar
// invitaciones sin fin a cualquier dirección desde PYMOVA (spam o phishing con nuestro dominio).
// Se cuentan los envíos de las últimas 24 h en email_send_log, como el ticket por correo.
// Sin imports de Deno ni npm: se prueba con Vitest (src/test/invitation-limits.test.ts).

export const INVITATION_TEMPLATE = 'team-invitation';

/** Envíos como mucho en 24 h: por invitación, por negocio y por persona que invita. */
export const INVITATION_LIMITS = {
  perInvitation: 3,
  perBusiness: 20,
  perSender: 30,
} as const;

export interface InvitationSend {
  invitationId: string;
  businessId: string;
  senderId: string;
}

/** Lo que se guarda en email_send_log.metadata de cada envío, para poder contarlos. */
export function invitationLogMetadata(s: InvitationSend): Record<string, string> {
  return { invitation_id: s.invitationId, business_id: s.businessId, sent_by: s.senderId };
}

type CountResult = { count: number | null; error: unknown };

/** Lo mínimo del constructor de consultas de supabase-js que se usa aquí. */
interface CountQuery extends PromiseLike<CountResult> {
  eq(column: string, value: unknown): CountQuery;
  gte(column: string, value: unknown): CountQuery;
}

/** Cualquier cliente de Supabase (el del service role en la función). */
export interface LogClient {
  from(table: string): unknown;
}

const CHECKS: { key: keyof InvitationSend; column: string; limit: number; message: string }[] = [
  {
    key: 'invitationId',
    column: 'invitation_id',
    limit: INVITATION_LIMITS.perInvitation,
    message: 'Esta invitación ya se ha enviado varias veces hoy. Inténtalo mañana o comparte el enlace.',
  },
  {
    key: 'businessId',
    column: 'business_id',
    limit: INVITATION_LIMITS.perBusiness,
    message: 'Este negocio ha enviado muchas invitaciones hoy. Inténtalo mañana o comparte el enlace.',
  },
  {
    key: 'senderId',
    column: 'sent_by',
    limit: INVITATION_LIMITS.perSender,
    message: 'Has enviado muchas invitaciones hoy. Inténtalo mañana o comparte el enlace.',
  },
];

/**
 * Comprueba los tres límites. Devuelve el mensaje del primero que se supera, o null si se
 * puede enviar. Si no se pueden contar los envíos, lanza un error: mejor no enviar.
 */
export async function invitationLimitMessage(
  client: LogClient,
  send: InvitationSend,
  now: number = Date.now(),
): Promise<string | null> {
  const since = new Date(now - 24 * 60 * 60 * 1000).toISOString();
  for (const check of CHECKS) {
    const table = client.from('email_send_log') as {
      select(columns: string, options: { count: 'exact'; head: true }): CountQuery;
    };
    const { count, error } = await table
      .select('id', { count: 'exact', head: true })
      .eq('template_name', INVITATION_TEMPLATE)
      .eq('status', 'pending')
      .eq(`metadata->>${check.column}`, send[check.key])
      .gte('created_at', since);
    if (error) throw new Error('No se pudo comprobar los envíos anteriores');
    if ((count ?? 0) >= check.limit) return check.message;
  }
  return null;
}
