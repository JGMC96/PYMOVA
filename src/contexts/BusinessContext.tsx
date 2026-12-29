import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { supabase } from '@/integrations/supabase/client';
import { User } from '@supabase/supabase-js';
import type { 
  AccessScope,
  Business, 
  AppRole, 
  ModuleKey,
  BusinessWithMembership,
  BusinessModuleWithKey
} from '@/types/database';

interface BusinessContextType {
  // Auth state
  user: User | null;
  isAuthLoading: boolean;
  isBusinessesLoading: boolean;
  /** Tiene la verificación en dos pasos y aún no ha metido el código en esta sesión (0049). */
  mfaPending: boolean;
  
  // Business state
  activeBusinessId: string | null;
  activeBusiness: BusinessWithMembership | null;
  userBusinesses: BusinessWithMembership[];
  userRole: AppRole | null;
  enabledModules: ModuleKey[];
  
  // Actions
  setActiveBusiness: (businessId: string) => Promise<void>;
  refreshBusinesses: () => Promise<void>;
  signOut: () => Promise<void>;
}

const BusinessContext = createContext<BusinessContextType | undefined>(undefined);

const ACTIVE_BUSINESS_KEY = 'totalbusiness_active_business_id';

export function BusinessProvider({ children }: { children: React.ReactNode }) {
  const navigate = useNavigate();
  
  // Auth state
  const [user, setUser] = useState<User | null>(null);
  const [isAuthLoading, setIsAuthLoading] = useState(true);
  const [isBusinessesLoading, setIsBusinessesLoading] = useState(true);
  // Segundo paso: 'unknown' mientras se comprueba para este usuario. Con 'pending', el
  // servidor no le deja ver ningún negocio hasta que mete el código (0049).
  const [mfaState, setMfaState] = useState<'unknown' | 'ok' | 'pending'>('unknown');
  const mfaUserIdRef = useRef<string | null>(null);
  
  // Business state
  const [activeBusinessId, setActiveBusinessId] = useState<string | null>(null);
  const [activeBusiness, setActiveBusinessState] = useState<BusinessWithMembership | null>(null);
  const [userBusinesses, setUserBusinesses] = useState<BusinessWithMembership[]>([]);
  const [enabledModules, setEnabledModules] = useState<ModuleKey[]>([]);

  // Derived state
  const userRole = activeBusiness?.role ?? null;
  const userId = user?.id ?? null;
  // Usuario para el que ya se cargaron los negocios. Al refrescarse la sesión (cada hora o al
  // volver a la pestaña) Supabase entrega un objeto de usuario nuevo con el mismo id: si se
  // volvieran a cargar, RequireBusiness enseñaría el cargando y desmontaría el panel, y se
  // perdería lo que no estuviera guardado (por ejemplo, el carrito del TPV).
  const loadedUserIdRef = useRef<string | null>(null);

  // Fetch user's businesses with memberships
  const fetchUserBusinesses = useCallback(async (userId: string): Promise<BusinessWithMembership[]> => {
    // `as '*'`: access_scope llega con la 0074 y aún no está en types.ts (se regenera al aplicarla).
    const { data, error } = await supabase
      .from('business_members')
      .select(`
        role,
        access_scope,
        business_id,
        businesses (
          id,
          name,
          slug,
          logo_url,
          legal_name,
          tax_id,
          trade_name,

          industry,
          currency,
          timezone,
          created_at,
          updated_at
        )
      ` as '*')
      .eq('user_id', userId)
      .eq('is_active', true);

    if (error) {
      console.error('Error fetching businesses:', error);
      return [];
    }

    const memberships = (data ?? []) as unknown as {
      role: AppRole;
      access_scope: AccessScope | null;
      businesses: Business | null;
    }[];

    return memberships
      .filter((m): m is typeof m & { businesses: Business } => m.businesses !== null)
      .map((m) => ({
        ...m.businesses,
        role: m.role,
        access_scope: m.access_scope ?? 'full',
      }));
  }, []);

  // Fetch modules for a business (now using module_id FK and joining with modules table)
  const fetchBusinessModules = useCallback(async (businessId: string): Promise<ModuleKey[]> => {
    const { data, error } = await supabase
      .from('business_modules')
      .select(`
        module_id,
        is_enabled,
        modules (
          key
        )
      `)
      .eq('business_id', businessId)
      .eq('is_enabled', true);

    if (error) {
      console.error('Error fetching modules:', error);
      return [];
    }

    return (data || [])
      .filter((m) => m.modules !== null)
      .map((m) => (m.modules as { key: string }).key as ModuleKey);
  }, []);

  // Fetch active business from profile
  const fetchActiveBusinessFromProfile = useCallback(async (): Promise<string | null> => {
    const { data, error } = await supabase
      .from('profiles')
      .select('active_business_id')
      .eq('id', user?.id)
      .single();

    if (error || !data) {
      return null;
    }

    return data.active_business_id;
  }, [user?.id]);

  // Set active business (persists to DB and localStorage)
  const handleSetActiveBusiness = useCallback(async (businessId: string) => {
    let business = userBusinesses.find((b) => b.id === businessId);
    if (!business && userId) {
      // Recién aceptada una invitación, el negocio aún no está en la lista cargada.
      const fresh = await fetchUserBusinesses(userId);
      business = fresh.find((b) => b.id === businessId);
      if (business) setUserBusinesses(fresh);
    }
    if (!business) {
      console.error('Business not found in user businesses');
      return;
    }

    // Update local state immediately
    setActiveBusinessId(businessId);
    setActiveBusinessState(business);
    localStorage.setItem(ACTIVE_BUSINESS_KEY, businessId);

    // Persist to database via RPC
    try {
      await supabase.rpc('set_active_business', { _business_id: businessId });
    } catch (error) {
      console.error('Error persisting active business:', error);
    }

    // Fetch enabled modules
    const modules = await fetchBusinessModules(businessId);
    setEnabledModules(modules);
  }, [userBusinesses, userId, fetchUserBusinesses, fetchBusinessModules]);

  // Refresh businesses
  const refreshBusinesses = useCallback(async () => {
    if (!user) return;

    const businesses = await fetchUserBusinesses(user.id);
    setUserBusinesses(businesses);
    const fresh = activeBusinessId ? businesses.find((b) => b.id === activeBusinessId) : null;
    if (fresh) setActiveBusinessState(fresh);

    // If active business no longer accessible, clear it
    if (activeBusinessId && !businesses.find((b) => b.id === activeBusinessId)) {
      setActiveBusinessId(null);
      setActiveBusinessState(null);
      setEnabledModules([]);
      localStorage.removeItem(ACTIVE_BUSINESS_KEY);
    }
  }, [user, activeBusinessId, fetchUserBusinesses]);

  // Sign out — revoca sesión global + limpia storage + cierra sesión Google
  // Lanza error si la revocación falla, para que la UI pueda ofrecer reintento.
  const signOut = useCallback(async () => {
    // 1. Revocar sesión globalmente (invalida refresh tokens en el servidor)
    // Si esto falla, NO limpiamos nada y propagamos el error para reintento.
    const { error } = await supabase.auth.signOut({ scope: 'global' });
    if (error) {
      console.error('signOut error:', error);
      throw new Error(error.message || 'No se pudo revocar la sesión en el servidor');
    }

    // 2. Reset estado local
    setUser(null);
    setActiveBusinessId(null);
    setActiveBusinessState(null);
    setUserBusinesses([]);
    setEnabledModules([]);

    // 3. Borrar TODO rastro de sesión (incluye claves sb-* de Supabase)
    try {
      localStorage.removeItem(ACTIVE_BUSINESS_KEY);
      Object.keys(localStorage)
        .filter((k) => k.startsWith('sb-') || k.includes('supabase'))
        .forEach((k) => localStorage.removeItem(k));
      Object.keys(sessionStorage)
        .filter((k) => k.startsWith('sb-') || k.includes('supabase'))
        .forEach((k) => sessionStorage.removeItem(k));
    } catch {
      // Sin acceso al almacenamiento del navegador: no hay nada que limpiar.
    }

    // 4. Revocar cookie de Google en background para evitar auto-login
    try {
      const img = new Image();
      img.referrerPolicy = 'no-referrer';
      img.src = 'https://accounts.google.com/Logout';
    } catch {
      // Si falla, el cierre de sesión sigue igual.
    }

    navigate('/');
  }, [navigate]);


  // Initialize auth listener
  useEffect(() => {
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      setUser(session?.user ?? null);
      setIsAuthLoading(false);

      if (!session?.user) {
        setActiveBusinessId(null);
        setActiveBusinessState(null);
        setUserBusinesses([]);
        setEnabledModules([]);
      }
    });

    supabase.auth.getSession().then(({ data: { session } }) => {
      setUser(session?.user ?? null);
      setIsAuthLoading(false);
    });

    return () => subscription.unsubscribe();
  }, []);

  // ¿Le falta el segundo paso? Se mira con cada sesión nueva (al meter el código cambia),
  // pero solo vuelve a 'unknown' si cambia el usuario, para no desmontar el panel al refrescar.
  useEffect(() => {
    if (!user) {
      mfaUserIdRef.current = null;
      setMfaState('unknown');
      return;
    }
    if (mfaUserIdRef.current !== user.id) {
      mfaUserIdRef.current = user.id;
      setMfaState('unknown');
    }
    let cancelled = false;
    void supabase.auth.mfa.getAuthenticatorAssuranceLevel().then(({ data, error }) => {
      if (cancelled) return;
      const pending = !error && data?.nextLevel === 'aal2' && data.currentLevel !== 'aal2';
      setMfaState(pending ? 'pending' : 'ok');
    });
    return () => {
      cancelled = true;
    };
  }, [user]);

  // Fetch businesses when the signed-in user changes (not on every session refresh)
  useEffect(() => {
    if (!userId) {
      loadedUserIdRef.current = null;
      if (!isAuthLoading) setIsBusinessesLoading(false);
      return;
    }
    // Sin el segundo paso, el servidor no devuelve sus negocios: se cargan después del código.
    if (mfaState !== 'ok') return;
    if (loadedUserIdRef.current === userId) return;
    loadedUserIdRef.current = userId;

    const loadBusinesses = async () => {
      setIsBusinessesLoading(true);
      const businesses = await fetchUserBusinesses(userId);
      setUserBusinesses(businesses);

      // Try to restore active business: 1) from DB profile, 2) from localStorage, 3) auto-select if only one
      let activeId: string | null = null;
      
      // First, try to get from profile (DB source of truth)
      const profileActiveId = await fetchActiveBusinessFromProfile();
      if (profileActiveId && businesses.find((b) => b.id === profileActiveId)) {
        activeId = profileActiveId;
      }

      // Fallback to localStorage
      if (!activeId) {
        const storedBusinessId = localStorage.getItem(ACTIVE_BUSINESS_KEY);
        if (storedBusinessId && businesses.find((b) => b.id === storedBusinessId)) {
          activeId = storedBusinessId;
        }
      }

      // Auto-select if only one business
      if (!activeId && businesses.length === 1) {
        activeId = businesses[0].id;
      }

      if (activeId) {
        const activeBiz = businesses.find((b) => b.id === activeId)!;
        setActiveBusinessId(activeId);
        setActiveBusinessState(activeBiz);
        localStorage.setItem(ACTIVE_BUSINESS_KEY, activeId);
        
        const modules = await fetchBusinessModules(activeId);
        setEnabledModules(modules);
      }
      setIsBusinessesLoading(false);
    };

    loadBusinesses();
  }, [userId, isAuthLoading, mfaState, fetchUserBusinesses, fetchBusinessModules, fetchActiveBusinessFromProfile]);

  const value: BusinessContextType = {
    user,
    // Hasta saber si le falta el segundo paso, se sigue «cargando».
    isAuthLoading: isAuthLoading || (!!user && mfaState === 'unknown'),
    isBusinessesLoading,
    mfaPending: mfaState === 'pending',
    activeBusinessId,
    activeBusiness,
    userBusinesses,
    userRole,
    enabledModules,
    setActiveBusiness: handleSetActiveBusiness,
    refreshBusinesses,
    signOut,
  };

  return (
    <BusinessContext.Provider value={value}>
      {children}
    </BusinessContext.Provider>
  );
}

export function useBusiness() {
  const context = useContext(BusinessContext);
  if (context === undefined) {
    throw new Error('useBusiness must be used within a BusinessProvider');
  }
  return context;
}
