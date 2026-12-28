import { TriangleAlert } from 'lucide-react';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { buttonVariants } from '@/components/ui/button';
import type { OnlineOrder } from '@/hooks/useOnlineOrders';
import { cancelButtonLabel, cancelConsequences } from '@/lib/cancelOrder';

/** Aviso antes de cancelar un pedido web. Al confirmar se cierra y después sale el PIN. */
export function CancelOrderDialog({
  order,
  onClose,
  onConfirm,
}: {
  order: OnlineOrder | null;
  onClose: () => void;
  onConfirm: (order: OnlineOrder) => void;
}) {
  return (
    <AlertDialog open={!!order} onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent>
        {order && (
          <>
            <AlertDialogHeader>
              <AlertDialogTitle className="flex items-center gap-2">
                <TriangleAlert className="w-5 h-5 text-destructive" />
                ¿Cancelar el pedido {order.order_number}?
              </AlertDialogTitle>
              <AlertDialogDescription asChild>
                <div className="space-y-2">
                  <p>
                    Pedido de <strong>{order.customer_name}</strong>. Si sigues:
                  </p>
                  <ul className="list-disc pl-5 space-y-1">
                    {cancelConsequences(order).map((line) => (
                      <li key={line}>{line}</li>
                    ))}
                  </ul>
                  <p className="font-medium text-destructive">No se puede deshacer.</p>
                </div>
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>No cancelar</AlertDialogCancel>
              <AlertDialogAction
                className={buttonVariants({ variant: 'destructive' })}
                onClick={() => onConfirm(order)}
              >
                {cancelButtonLabel(order)}
              </AlertDialogAction>
            </AlertDialogFooter>
          </>
        )}
      </AlertDialogContent>
    </AlertDialog>
  );
}
