import { useCallback, useEffect, useRef, useState } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { useBusiness } from '@/contexts/BusinessContext';
import { toast } from '@/hooks/use-toast';
import { inviteOrigin } from '@/lib/inviteLink';
import type { AppRole } from '@/types/database';



export interface TeamMember {
  user_id: string;
  full_name: string | null;
  email: string | null;
  role: AppRole;
  is_active: boolean;
  joined_at: string | null;
}

export interface TeamInvitation {
  id: string;
  email: string;
  role: AppRole;
  token: string;
  status: string;
  expires_at: string;
  created_at: string;
  accepted_at: string | null;
  updated_at: string;
  invited_by: string | null;
}

export function useTeam() {
  const { activeBusinessId, user } = useBusiness();
  const [members, setMembers] = useState<TeamMember[]>([]);
  const [invitations, setInvitations] = useState<TeamInvitation[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [sendingId, setSendingId] = useState<string | null>(null);
  const requestIdRef = useRef(0);

  /** Envía (o reenvía) el correo de invitación al destinatario. */
  const sendInvitationEmail = useCallback(
    async (invitation: TeamInvitation) => {
      // El servidor resuelve destinatario y contenido a partir de la invitación:
      // aquí solo se identifica cuál se envía.
      const { data, error } = await supabase.functions.invoke('send-transactional-email', {
        body: {
          templateName: 'team-invitation',
          invitationId: invitation.id,
          inviteOrigin: inviteOrigin(),
        },
      });

      if (error) {
        // Límite de envíos de invitaciones (S5): el servidor responde 429 con el motivo.
        const ctx = (error as { context?: Response }).context;
        if (ctx?.status === 429) {
          const body = await ctx.clone().json().catch(() => null);
          return { ok: false, reason: 'limit' as const, message: typeof body?.error === 'string' ? body.error : null };
        }
        console.error('send-transactional-email failed:', error);
        return { ok: false, reason: 'error' as const, message: null };
      }
      if (data?.success === false) {
        return { ok: false, reason: (data?.reason as string) ?? 'error', message: null };
      }
      return { ok: true, reason: null, message: null };
    },
    [],
  );


  const fetchAll = useCallback(async () => {
    if (!activeBusinessId) {
      setMembers([]);
      setInvitations([]);
      setIsLoading(false);
      return;
    }

    const requestId = ++requestIdRef.current;
    setIsLoading(true);

    const [teamRes, invRes] = await Promise.all([
      supabase.rpc('get_business_team', { _business_id: activeBusinessId }),
      supabase
        .from('business_invitations')
        .select('id, email, role, token, status, expires_at, created_at, accepted_at, updated_at, invited_by')
        .eq('business_id', activeBusinessId)
        .order('created_at', { ascending: false }),
    ]);

    if (requestId !== requestIdRef.current) return;

    if (teamRes.error) {
      console.error('get_business_team failed:', teamRes.error);
      toast({ title: 'Error', description: teamRes.error.message, variant: 'destructive' });
    } else {
      setMembers((teamRes.data ?? []) as TeamMember[]);
    }

    if (invRes.error) {
      // Staff members cannot read invitations — silent
      setInvitations([]);
    } else {
      setInvitations((invRes.data ?? []) as TeamInvitation[]);
    }

    setIsLoading(false);
  }, [activeBusinessId]);

  useEffect(() => {
    fetchAll();
  }, [fetchAll]);

  const inviteUser = useCallback(
    async (email: string, role: AppRole) => {
      if (!activeBusinessId || !user) return null;

      const cleanEmail = email.trim().toLowerCase();
      const { data, error } = await supabase
        .from('business_invitations')
        .insert({
          business_id: activeBusinessId,
          email: cleanEmail,
          role,
          invited_by: user.id,
        })
        .select('id, email, role, token, status, expires_at, created_at, accepted_at, updated_at, invited_by')
        .single();

      if (error) {
        const duplicate = error.code === '23505';
        toast({
          title: 'No se pudo invitar',
          description: duplicate
            ? 'Ya existe una invitación pendiente para este correo.'
            : error.message,
          variant: 'destructive',
        });
        return null;
      }

      const invitation = data as TeamInvitation;
      const sent = await sendInvitationEmail(invitation);

      toast({
        title: 'Invitación creada',
        description: sent.ok
          ? `Hemos enviado un correo a ${cleanEmail}.`
          : sent.message ?? `No pudimos enviar el correo automáticamente. Copia el enlace y compártelo con ${cleanEmail}.`,
        variant: sent.ok ? undefined : 'destructive',
      });
      await fetchAll();
      return invitation;
    },
    [activeBusinessId, user, fetchAll, sendInvitationEmail],
  );

  const resendInvitation = useCallback(
    async (invitation: TeamInvitation) => {
      setSendingId(invitation.id);
      const sent = await sendInvitationEmail(invitation);
      setSendingId(null);

      if (sent.ok) {
        toast({
          title: 'Invitación reenviada',
          description: `Correo enviado a ${invitation.email}.`,
        });
        return true;
      }

      toast({
        title: 'No se pudo reenviar',
        description:
          sent.message ??
          (sent.reason === 'email_suppressed'
            ? 'Ese correo está dado de baja o rebotó. Comparte el enlace manualmente.'
            : 'Revisa el estado del envío de correos e inténtalo de nuevo, o comparte el enlace manualmente.'),
        variant: 'destructive',
      });
      return false;
    },
    [sendInvitationEmail],
  );


  const revokeInvitation = useCallback(
    async (id: string) => {
      const { error } = await supabase
        .from('business_invitations')
        .update({ status: 'revoked' })
        .eq('id', id);

      if (error) {
        toast({ title: 'Error', description: error.message, variant: 'destructive' });
        return false;
      }
      toast({ title: 'Invitación revocada' });
      await fetchAll();
      return true;
    },
    [fetchAll],
  );

  const updateMemberRole = useCallback(
    async (userId: string, role: AppRole) => {
      if (!activeBusinessId) return false;
      const { error } = await supabase
        .from('business_members')
        .update({ role })
        .eq('business_id', activeBusinessId)
        .eq('user_id', userId);

      if (error) {
        toast({ title: 'Error', description: error.message, variant: 'destructive' });
        return false;
      }
      toast({ title: 'Rol actualizado' });
      await fetchAll();
      return true;
    },
    [activeBusinessId, fetchAll],
  );

  const setMemberActive = useCallback(
    async (userId: string, isActive: boolean) => {
      if (!activeBusinessId) return false;
      const { error } = await supabase
        .from('business_members')
        .update({ is_active: isActive })
        .eq('business_id', activeBusinessId)
        .eq('user_id', userId);

      if (error) {
        toast({ title: 'Error', description: error.message, variant: 'destructive' });
        return false;
      }
      toast({ title: isActive ? 'Acceso restaurado' : 'Acceso suspendido' });
      await fetchAll();
      return true;
    },
    [activeBusinessId, fetchAll],
  );

  /** 0035: quita a una persona del negocio (propietario: a cualquiera; administrador: a personal). */
  const removeMember = useCallback(
    async (userId: string) => {
      if (!activeBusinessId) return false;
      const { error } = await supabase.rpc('remove_member' as never, {
        _business_id: activeBusinessId,
        _user_id: userId,
      } as never);
      if (error) {
        toast({ title: 'No se pudo quitar', description: error.message, variant: 'destructive' });
        return false;
      }
      toast({ title: 'Persona quitada del negocio' });
      await fetchAll();
      return true;
    },
    [activeBusinessId, fetchAll],
  );

  /** 0035: salir del negocio activo. El último propietario tiene que transferir antes. */
  const leaveBusiness = useCallback(async () => {
    if (!activeBusinessId) return false;
    const { error } = await supabase.rpc('leave_business' as never, {
      _business_id: activeBusinessId,
    } as never);
    if (error) {
      toast({ title: 'No has podido salir', description: error.message, variant: 'destructive' });
      return false;
    }
    toast({ title: 'Has salido del negocio' });
    return true;
  }, [activeBusinessId]);

  /** 0035: da la propiedad a otro miembro activo; si no se queda, el actual pasa a administrador. */
  const transferOwnership = useCallback(
    async (newOwnerId: string, keepOwner: boolean) => {
      if (!activeBusinessId) return false;
      const { error } = await supabase.rpc('transfer_ownership' as never, {
        _business_id: activeBusinessId,
        _new_owner: newOwnerId,
        _keep_owner: keepOwner,
      } as never);
      if (error) {
        toast({ title: 'No se pudo transferir', description: error.message, variant: 'destructive' });
        return false;
      }
      toast({ title: 'Propiedad transferida' });
      await fetchAll();
      return true;
    },
    [activeBusinessId, fetchAll],
  );

  return {
    members,
    invitations,
    isLoading,
    sendingId,
    resendInvitation,
    refetch: fetchAll,

    inviteUser,
    revokeInvitation,
    updateMemberRole,
    setMemberActive,
    removeMember,
    leaveBusiness,
    transferOwnership,
  };
}
