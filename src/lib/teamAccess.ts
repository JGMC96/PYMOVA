import type { AccessScope, AppRole } from '@/types/database';

/** Lo que se elige al invitar: un rol con acceso a todo el negocio, o solo Marketing (0074). */
export type TeamAccess = AppRole | 'marketing';

export const TEAM_ACCESS_LABEL: Record<TeamAccess, string> = {
  owner: 'Propietario',
  admin: 'Administrador',
  staff: 'Personal',
  marketing: 'Solo Marketing',
};

export const TEAM_ACCESS_HINT: Record<TeamAccess, string> = {
  owner: 'Control total del negocio.',
  admin: 'Gestiona el negocio y al personal.',
  staff: 'Vende en el TPV, consulta productos, stock y clientes, y ficha.',
  marketing: 'Gestiona Marketing entero y no ve nada más del negocio: ni ventas, ni clientes, ni stock.',
};

/** Acceso de un miembro o de una invitación. Sin `access_scope`, el completo de su rol. */
export function teamAccessOf(x: { role: AppRole; access_scope?: string | null }): TeamAccess {
  return x.access_scope === 'marketing' ? 'marketing' : x.role;
}

/** Lo que se guarda para ese acceso: el limitado va siempre con el rol de personal. */
export function toRoleAndScope(access: TeamAccess): { role: AppRole; access_scope: AccessScope } {
  return access === 'marketing' ? { role: 'staff', access_scope: 'marketing' } : { role: access, access_scope: 'full' };
}
