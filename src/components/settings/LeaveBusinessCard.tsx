import { useState } from 'react';
import { LogOut } from 'lucide-react';
import { useBusiness } from '@/contexts/BusinessContext';
import { requestLeaveBusiness } from '@/hooks/useTeam';
import { Button } from '@/components/ui/button';
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';

/** Salir del negocio para quien no ve la pestaña Equipo (acceso «Solo Marketing»). */
export function LeaveBusinessCard() {
  const { activeBusiness, refreshBusinesses } = useBusiness();
  const [open, setOpen] = useState(false);
  const [working, setWorking] = useState(false);
  if (!activeBusiness) return null;

  const leave = async () => {
    setWorking(true);
    const ok = await requestLeaveBusiness(activeBusiness.id);
    setWorking(false);
    setOpen(false);
    if (ok) await refreshBusinesses();
  };

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-4">
        <div className="space-y-1.5">
          <CardTitle className="text-lg">Salir del negocio</CardTitle>
          <CardDescription>Dejarás de tener acceso a {activeBusiness.name}.</CardDescription>
        </div>
        <Button variant="outline" onClick={() => setOpen(true)}>
          <LogOut className="mr-2 h-4 w-4" />
          Salir
        </Button>
      </CardHeader>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>¿Salir de {activeBusiness.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              Para volver a entrar necesitarás una invitación nueva.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={working}>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              disabled={working}
              onClick={(e) => {
                e.preventDefault();
                void leave();
              }}
            >
              {working ? 'Saliendo...' : 'Salir del negocio'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
