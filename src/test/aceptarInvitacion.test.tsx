import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

// Persona recién registrada: no tiene ningún negocio hasta que acepta la invitación.
const { supabase } = vi.hoisted(() => {
  let aceptada = false;
  const tabla = (t: string): unknown => {
    if (t === 'business_members') {
      return aceptada
        ? [{ role: 'staff', access_scope: 'marketing', business_id: 'b1', businesses: { id: 'b1', name: 'TUILUS' } }]
        : [];
    }
    if (t === 'business_modules') return [{ module_id: 'm1', is_enabled: true, modules: { key: 'marketing' } }];
    return { active_business_id: null };
  };
  const from = (t: string) => {
    const q: Record<string, unknown> = {
      select: () => q,
      eq: () => q,
      single: () => Promise.resolve({ data: tabla(t), error: null }),
      then: (resolve: (v: unknown) => unknown) => Promise.resolve({ data: tabla(t), error: null }).then(resolve),
    };
    return q;
  };
  return {
    supabase: {
      from,
      rpc: async (nombre: string) => {
        if (nombre === 'accept_business_invitation') {
          // Como en la realidad: la app ya ha cargado «ningún negocio» cuando se acepta.
          await new Promise((r) => setTimeout(r, 50));
          aceptada = true;
        }
        return { data: 'b1', error: null };
      },
      auth: {
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => undefined } } }),
        getSession: () => Promise.resolve({ data: { session: { user: { id: 'u1' } } } }),
        mfa: {
          getAuthenticatorAssuranceLevel: () =>
            Promise.resolve({ data: { currentLevel: 'aal1', nextLevel: 'aal1' }, error: null }),
        },
      },
    },
  };
});
vi.mock('@/integrations/supabase/client', () => ({ supabase }));

import AcceptInvitation from '@/pages/AcceptInvitation';
import { BusinessProvider, useBusiness } from '@/contexts/BusinessContext';

function Panel() {
  const { activeBusiness, enabledModules } = useBusiness();
  return <p>Activo: {activeBusiness ? `${activeBusiness.name} · ${enabledModules.join(',')}` : 'ninguno'}</p>;
}

describe('aceptar una invitación', () => {
  it('quien acaba de registrarse entra con el negocio ya activo, sin recargar', async () => {
    render(
      <MemoryRouter initialEntries={['/invite/abc']}>
        <BusinessProvider>
          <Routes>
            <Route path="/invite/:token" element={<AcceptInvitation />} />
            <Route path="/dashboard" element={<Panel />} />
          </Routes>
        </BusinessProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByText(/^Activo:/)).toBeTruthy(), { timeout: 4000 });
    expect(screen.getByText('Activo: TUILUS · marketing')).toBeTruthy();
  });
});
