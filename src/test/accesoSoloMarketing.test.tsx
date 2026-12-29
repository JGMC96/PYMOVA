import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const estado = vi.hoisted(() => ({
  scope: 'marketing' as 'marketing' | 'full',
  role: 'staff' as 'owner' | 'admin' | 'staff',
  modules: ['marketing', 'retail'],
  equipo: {
    members: [] as unknown[],
    inviteUser: vi.fn(),
    updateMemberRole: vi.fn(),
  },
}));

vi.mock('@/integrations/supabase/client', () => ({ supabase: {} }));
vi.mock('@/contexts/BusinessContext', () => ({
  useBusiness: () => ({
    user: { id: 'yo', email: 'yo@ejemplo.test' },
    activeBusiness: { id: 'b1', name: 'TUILUS', role: estado.role, access_scope: estado.scope },
    activeBusinessId: 'b1',
    userRole: estado.role,
    enabledModules: estado.modules,
    signOut: vi.fn(),
    refreshBusinesses: vi.fn(),
  }),
}));
vi.mock('@/hooks/useTeam', () => ({
  requestLeaveBusiness: vi.fn(),
  useTeam: () => ({ invitations: [], isLoading: false, sendingId: null, ...estado.equipo }),
}));

// Pantallas del panel: solo importa cuál se abre.
vi.mock('@/components/dashboard/DashboardSidebar', () => ({ DashboardSidebar: () => null }));
vi.mock('@/components/dashboard/DashboardHeader', () => ({ DashboardHeader: () => null }));
vi.mock('@/components/dashboard/DashboardOverview', () => ({ DashboardOverview: () => <p>Pantalla Inicio</p> }));
vi.mock('@/pages/dashboard/Clients', () => ({ default: () => <p>Pantalla Clientes</p> }));
vi.mock('@/pages/dashboard/Products', () => ({ default: () => null }));
vi.mock('@/pages/dashboard/Invoices', () => ({ default: () => null }));
vi.mock('@/pages/dashboard/Payments', () => ({ default: () => null }));
vi.mock('@/components/retail/RetailLayout', () => ({ RetailLayout: () => <p>Pantalla Tienda</p> }));
vi.mock('@/pages/dashboard/retail/RetailPages', () => ({
  PosPage: () => null, PurchasesPage: () => null, SalesHistoryPage: () => null, SellersPage: () => null,
}));
vi.mock('@/components/retail/CashRegisterPanel', () => ({ CashRegisterPanel: () => null }));
vi.mock('@/components/retail/EcommercePanel', () => ({ EcommercePanel: () => null }));
vi.mock('@/components/retail/InventoryView', () => ({ InventoryView: () => null }));
vi.mock('@/components/labels/LabelsPanel', () => ({ LabelsPanel: () => null }));
vi.mock('@/pages/dashboard/Marketing', () => ({ default: () => <p>Pantalla Marketing</p> }));
vi.mock('@/pages/dashboard/Hr', () => ({ default: () => <p>Pantalla RRHH</p> }));
vi.mock('@/pages/dashboard/Informes', () => ({ default: () => <p>Pantalla Informes</p> }));
vi.mock('@/pages/dashboard/Integrations', () => ({
  default: () => <p>Pantalla Integraciones</p>,
  IntegrationsIndex: () => null,
}));
vi.mock('@/components/settings/ProfileSettings', () => ({ ProfileSettings: () => <p>Mi perfil</p> }));
vi.mock('@/components/settings/TwoFactorSettings', () => ({ TwoFactorSettings: () => null }));
vi.mock('@/components/settings/BusinessSettings', () => ({ BusinessSettings: () => <p>Datos del negocio</p> }));
vi.mock('@/components/settings/StoreSettings', () => ({ StoreSettings: () => null }));
vi.mock('@/components/settings/BillingSettings', () => ({ BillingSettings: () => null }));
vi.mock('@/components/settings/SecurityAuditSettings', () => ({ SecurityAuditSettings: () => null }));

import Dashboard from '@/pages/Dashboard';
import Settings from '@/pages/dashboard/Settings';
import { TeamSettings } from '@/components/settings/TeamSettings';
import { teamAccessOf, toRoleAndScope } from '@/lib/teamAccess';

/** El panel vive en /dashboard/*, pero aquí sus rutas relativas cuelgan de la raíz del router. */
const abrirPanel = async (ruta: string) => {
  const { Route, Routes } = await import('react-router-dom');
  render(
    <MemoryRouter initialEntries={[ruta]}>
      <Routes>
        <Route path="/dashboard/*" element={<Dashboard />} />
      </Routes>
    </MemoryRouter>,
  );
};

beforeAll(() => {
  // Lo que Radix usa y jsdom no tiene.
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
});

beforeEach(() => {
  estado.scope = 'marketing';
  estado.role = 'staff';
  estado.modules = ['marketing', 'retail'];
  estado.equipo.members = [];
  estado.equipo.inviteUser.mockReset().mockResolvedValue(null);
});

describe('panel de quien está invitado solo a Marketing', () => {
  it.each(['/dashboard', '/dashboard/sales/pos', '/dashboard/clients', '/dashboard/hr', '/dashboard/informes', '/dashboard/integrations'])(
    '%s lleva a Marketing',
    async (ruta) => {
      await abrirPanel(ruta);
      expect(await screen.findByText('Pantalla Marketing')).toBeTruthy();
    },
  );

  it('con acceso completo cada dirección abre lo suyo', async () => {
    estado.scope = 'full';
    await abrirPanel('/dashboard/clients');
    expect(await screen.findByText('Pantalla Clientes')).toBeTruthy();
  });

  it('en Configuración solo tiene su perfil y su acceso', () => {
    render(<MemoryRouter initialEntries={['/?tab=business']}><Settings /></MemoryRouter>);
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Mi Perfil', 'Mi Rol']);
    expect(screen.getByText('Mi perfil')).toBeTruthy();
    expect(screen.queryByText('Datos del negocio')).toBeNull();
  });

  it('en Mi Rol ve qué puede hacer y puede salir del negocio', () => {
    render(<MemoryRouter initialEntries={['/?tab=role']}><Settings /></MemoryRouter>);
    expect(screen.getByText('Solo Marketing')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Salir' })).toBeTruthy();
  });
});

describe('Equipo', () => {
  const persona = (extra: object) => ({
    user_id: 'otra', full_name: 'Marta', email: 'marta@ejemplo.test', role: 'staff', access_scope: 'full', is_active: true, joined_at: null, ...extra,
  });
  const abrirInvitar = () => {
    render(<TeamSettings />);
    fireEvent.click(screen.getByRole('button', { name: 'Invitar' }));
  };

  beforeEach(() => {
    estado.scope = 'full';
    estado.role = 'admin';
  });

  it('se invita a alguien solo a Marketing', async () => {
    abrirInvitar();
    fireEvent.change(screen.getByLabelText('Correo electrónico'), { target: { value: 'marta@ejemplo.test' } });
    fireEvent.keyDown(screen.getByLabelText('Acceso'), { key: 'Enter' });
    const opcion = await screen.findByRole('option', { name: 'Solo Marketing' });
    // Un administrador no puede invitar a otro administrador (0030).
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Personal', 'Solo Marketing']);
    fireEvent.keyDown(opcion, { key: 'Enter' });
    expect(await screen.findByText(/no ve nada más del negocio/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Crear invitación' }));
    await waitFor(() => expect(estado.equipo.inviteUser).toHaveBeenCalledWith('marta@ejemplo.test', 'marketing'));
  });

  it('sin el módulo de Marketing, la opción no sale', async () => {
    estado.modules = ['retail'];
    abrirInvitar();
    fireEvent.keyDown(screen.getByLabelText('Acceso'), { key: 'Enter' });
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual(['Personal']);
  });

  it('en la lista se ve el acceso y no se le cambia el rol; sí se puede quitar', () => {
    estado.equipo.members = [persona({ access_scope: 'marketing' })];
    render(<TeamSettings />);
    expect(screen.getByText('Solo Marketing')).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByRole('button', { name: 'Quitar' })).toBeTruthy();
  });

  it('no se le puede transferir la propiedad', () => {
    estado.role = 'owner';
    estado.equipo.members = [persona({ access_scope: 'marketing' })];
    render(<TeamSettings />);
    expect(screen.queryByRole('button', { name: 'Transferir la propiedad' })).toBeNull();
  });
});

it('el acceso limitado se guarda siempre con el rol de personal', () => {
  expect(toRoleAndScope('marketing')).toEqual({ role: 'staff', access_scope: 'marketing' });
  expect(toRoleAndScope('admin')).toEqual({ role: 'admin', access_scope: 'full' });
  expect(teamAccessOf({ role: 'staff', access_scope: 'marketing' })).toBe('marketing');
  expect(teamAccessOf({ role: 'staff' })).toBe('staff');
});
