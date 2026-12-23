import { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Button } from '@/components/ui/button';
import type { Client } from '@/types/database';
import type { ClientFormData } from '@/hooks/useClients';
import { supabase } from '@/integrations/supabase/client';
import { FiscalDataFields } from '@/components/invoices/FiscalDataFields';
import { EMPTY_FISCAL_DATA, isValidPostalCode, isValidTaxId, type FiscalData } from '@/lib/nif';

const FISCAL_COLUMNS = 'client_type, tax_id, legal_name, address, postal_code, city, province';

const clientSchema = z.object({
  name: z.string()
    .min(1, 'El nombre es requerido')
    .min(2, 'El nombre debe tener al menos 2 caracteres'),
  email: z.string()
    .email('Email inválido')
    .optional()
    .or(z.literal('')),
  phone: z.string().optional(),
  company: z.string().optional(),
  notes: z.string().optional(),
});

type FormValues = z.infer<typeof clientSchema>;

interface ClientFormDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  client?: (Pick<Client, 'name' | 'email' | 'phone' | 'company' | 'notes'> & { id?: string }) | null;
  onSubmit: (data: ClientFormData) => Promise<boolean>;
  isSubmitting: boolean;
}

export function ClientFormDialog({
  open,
  onOpenChange,
  client,
  onSubmit,
  isSubmitting,
}: ClientFormDialogProps) {
  const isEditing = !!client;
  const [fiscal, setFiscal] = useState<FiscalData>(EMPTY_FISCAL_DATA);
  const [fiscalError, setFiscalError] = useState<string | null>(null);

  // Datos fiscales de la ficha (la lista de clientes no los trae).
  useEffect(() => {
    setFiscalError(null);
    setFiscal(EMPTY_FISCAL_DATA);
    if (!open || !client?.id) return;
    let cancelled = false;
    void supabase
      .from('clients')
      .select(FISCAL_COLUMNS)
      .eq('id', client.id)
      .maybeSingle()
      .then(({ data }) => {
        if (cancelled || !data) return;
        const d = data as Partial<Record<keyof FiscalData, string | null>>;
        setFiscal({
          client_type: d.client_type === 'empresa' ? 'empresa' : 'particular',
          name: '',
          legal_name: d.legal_name ?? '',
          tax_id: d.tax_id ?? '',
          address: d.address ?? '',
          postal_code: d.postal_code ?? '',
          city: d.city ?? '',
          province: d.province ?? '',
        });
      });
    return () => {
      cancelled = true;
    };
  }, [open, client?.id]);

  const form = useForm<FormValues>({
    resolver: zodResolver(clientSchema),
    defaultValues: {
      name: '',
      email: '',
      phone: '',
      company: '',
      notes: '',
    },
  });

  // Reset form when dialog opens/closes or client changes
  useEffect(() => {
    if (open) {
      if (client) {
        form.reset({
          name: client.name,
          email: client.email || '',
          phone: client.phone || '',
          company: client.company || '',
          notes: client.notes || '',
        });
      } else {
        form.reset({
          name: '',
          email: '',
          phone: '',
          company: '',
          notes: '',
        });
      }
    }
  }, [open, client, form]);

  const handleSubmit = async (values: FormValues) => {
    if (fiscal.tax_id.trim() && !isValidTaxId(fiscal.tax_id)) {
      setFiscalError('El NIF no es válido.');
      return;
    }
    if (fiscal.postal_code.trim() && !isValidPostalCode(fiscal.postal_code)) {
      setFiscalError('El código postal tiene que tener 5 cifras.');
      return;
    }
    setFiscalError(null);
    const { name: _n, ...fiscalData } = fiscal;
    const success = await onSubmit({
      fiscal: fiscalData,
      name: values.name,
      email: values.email || undefined,
      phone: values.phone || undefined,
      company: values.company || undefined,
      notes: values.notes || undefined,
    });

    if (success) {
      onOpenChange(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle>
            {isEditing ? 'Editar cliente' : 'Nuevo cliente'}
          </DialogTitle>
          <DialogDescription>
            {isEditing 
              ? 'Modifica los datos del cliente' 
              : 'Ingresa los datos del nuevo cliente'}
          </DialogDescription>
        </DialogHeader>

        <Form {...form}>
          <form onSubmit={form.handleSubmit(handleSubmit)} className="space-y-4">
            <FormField
              control={form.control}
              name="name"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Nombre *</FormLabel>
                  <FormControl>
                    <Input placeholder="Nombre del cliente" {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="email"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Email</FormLabel>
                  <FormControl>
                    <Input 
                      type="email" 
                      placeholder="correo@ejemplo.com" 
                      {...field} 
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="phone"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Teléfono</FormLabel>
                  <FormControl>
                    <Input 
                      type="tel" 
                      placeholder="+52 555 123 4567" 
                      {...field} 
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="company"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Empresa</FormLabel>
                  <FormControl>
                    <Input placeholder="Nombre de la empresa" {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="notes"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Notas</FormLabel>
                  <FormControl>
                    <Textarea 
                      placeholder="Notas adicionales sobre el cliente..." 
                      className="resize-none"
                      rows={3}
                      {...field} 
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            <fieldset className="space-y-3 rounded-md border p-3">
              <legend className="px-1 text-sm font-medium">Datos fiscales</legend>
              <p className="text-xs text-muted-foreground">
                Para hacerle facturas: NIF, dirección, código postal y población.
              </p>
              <FiscalDataFields value={fiscal} onChange={setFiscal} disabled={isSubmitting} />
              {fiscalError && <p className="text-sm text-destructive">{fiscalError}</p>}
            </fieldset>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => onOpenChange(false)}
                disabled={isSubmitting}
              >
                Cancelar
              </Button>
              <Button type="submit" disabled={isSubmitting}>
                {isSubmitting 
                  ? 'Guardando...' 
                  : isEditing 
                    ? 'Guardar cambios' 
                    : 'Crear cliente'}
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  );
}
