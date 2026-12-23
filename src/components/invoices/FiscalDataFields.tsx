// Datos fiscales de quien recibe una factura (0068): particular o empresa, NIF, domicilio.
// Lo usan la ficha de cliente y «Facturar ticket». Controlado: el padre guarda el valor.
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { isValidPostalCode, isValidTaxId, type ClientType, type FiscalData } from '@/lib/nif';

interface Props {
  value: FiscalData;
  onChange: (value: FiscalData) => void;
  /** Mostrar el campo «Nombre» (en la ficha de cliente ya está arriba). */
  showName?: boolean;
  disabled?: boolean;
}

export function FiscalDataFields({ value, onChange, showName = false, disabled }: Props) {
  const set = <K extends keyof FiscalData>(k: K, v: FiscalData[K]) => onChange({ ...value, [k]: v });
  const nifMal = value.tax_id.trim() !== '' && !isValidTaxId(value.tax_id);
  const cpMal = value.postal_code.trim() !== '' && !isValidPostalCode(value.postal_code);
  const empresa = value.client_type === 'empresa';

  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="space-y-1.5">
        <Label>Tipo</Label>
        <Select value={value.client_type} onValueChange={(v) => set('client_type', v as ClientType)} disabled={disabled}>
          <SelectTrigger><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="particular">Particular o autónomo</SelectItem>
            <SelectItem value="empresa">Empresa</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="fiscal-nif">NIF / NIE / CIF</Label>
        <Input
          id="fiscal-nif"
          value={value.tax_id}
          onChange={(e) => set('tax_id', e.target.value.toUpperCase())}
          placeholder={empresa ? 'B12345674' : '12345678Z'}
          aria-invalid={nifMal}
          disabled={disabled}
        />
        {nifMal && <p className="text-xs text-destructive">Este NIF no es válido: revisa la letra o el dígito de control.</p>}
      </div>
      {showName && !empresa && (
        <div className="space-y-1.5 sm:col-span-2">
          <Label htmlFor="fiscal-name">Nombre y apellidos</Label>
          <Input id="fiscal-name" value={value.name} onChange={(e) => set('name', e.target.value)} disabled={disabled} />
        </div>
      )}
      {empresa && (
        <div className="space-y-1.5 sm:col-span-2">
          <Label htmlFor="fiscal-legal">Razón social</Label>
          <Input
            id="fiscal-legal"
            value={value.legal_name}
            onChange={(e) => set('legal_name', e.target.value)}
            placeholder="Calzados del Sur SL"
            disabled={disabled}
          />
        </div>
      )}
      {showName && empresa && (
        <div className="space-y-1.5 sm:col-span-2">
          <Label htmlFor="fiscal-name">Nombre comercial o de contacto</Label>
          <Input id="fiscal-name" value={value.name} onChange={(e) => set('name', e.target.value)} disabled={disabled} />
        </div>
      )}
      <div className="space-y-1.5 sm:col-span-2">
        <Label htmlFor="fiscal-address">Dirección</Label>
        <Input
          id="fiscal-address"
          value={value.address}
          onChange={(e) => set('address', e.target.value)}
          placeholder="Calle, número, piso"
          disabled={disabled}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="fiscal-cp">Código postal</Label>
        <Input
          id="fiscal-cp"
          inputMode="numeric"
          maxLength={5}
          value={value.postal_code}
          onChange={(e) => set('postal_code', e.target.value.replace(/\D/g, ''))}
          aria-invalid={cpMal}
          disabled={disabled}
        />
        {cpMal && <p className="text-xs text-destructive">Tiene que tener 5 cifras.</p>}
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="fiscal-city">Población</Label>
        <Input id="fiscal-city" value={value.city} onChange={(e) => set('city', e.target.value)} disabled={disabled} />
      </div>
      <div className="space-y-1.5 sm:col-span-2">
        <Label htmlFor="fiscal-province">Provincia</Label>
        <Input id="fiscal-province" value={value.province} onChange={(e) => set('province', e.target.value)} disabled={disabled} />
      </div>
    </div>
  );
}
