/**
 * NIF, NIE y CIF españoles. Lo mismo que `normalize_tax_id` e `is_valid_es_tax_id` de la
 * migración 0068: la base de datos es la que manda; esto avisa antes de enviar.
 */

const LETRAS_DNI = 'TRWAGMYFPDXBNJZSQVHLCKE';

/** Sin espacios, puntos ni guiones, en mayúsculas y sin el «ES» delante. */
export function normalizeTaxId(value: string | null | undefined): string {
  const s = (value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return /^ES[A-Z0-9]{9}$/.test(s) ? s.slice(2) : s;
}

const letraDni = (n: string) => LETRAS_DNI[Number(n) % 23];

/** ¿Es un DNI, NIE, NIF K/L/M o CIF con el control correcto? */
export function isValidTaxId(value: string | null | undefined): boolean {
  const s = normalizeTaxId(value);
  if (/^[0-9]{8}[A-Z]$/.test(s)) return letraDni(s.slice(0, 8)) === s[8];
  if (/^[XYZ][0-9]{7}[A-Z]$/.test(s)) return letraDni('XYZ'.indexOf(s[0]) + s.slice(1, 8)) === s[8];
  if (/^[KLM][0-9]{7}[A-Z]$/.test(s)) return letraDni(s.slice(1, 8)) === s[8];
  if (/^[ABCDEFGHJNPQRSUVW][0-9]{7}[0-9A-J]$/.test(s)) {
    let suma = 0;
    for (let i = 1; i <= 7; i++) {
      let d = Number(s[i]);
      if (i % 2 === 1) {
        d *= 2;
        d = Math.floor(d / 10) + (d % 10);
      }
      suma += d;
    }
    const control = (10 - (suma % 10)) % 10;
    return s[8] === String(control) || s[8] === 'JABCDEFGHI'[control];
  }
  return false;
}

/** ¿Es un código postal español (5 cifras)? */
export function isValidPostalCode(value: string | null | undefined): boolean {
  return /^[0-9]{5}$/.test((value ?? '').trim());
}

export type ClientType = 'particular' | 'empresa';

/** Datos fiscales de quien recibe la factura (ficha del cliente). */
export interface FiscalData {
  client_type: ClientType;
  name: string;
  legal_name: string;
  tax_id: string;
  address: string;
  postal_code: string;
  city: string;
  province: string;
}

export const EMPTY_FISCAL_DATA: FiscalData = {
  client_type: 'particular',
  name: '',
  legal_name: '',
  tax_id: '',
  address: '',
  postal_code: '',
  city: '',
  province: '',
};

/** Qué falta para poder facturar a este cliente (vacío si está completo). */
export function missingFiscalData(d: Partial<FiscalData>): string[] {
  const faltan: string[] = [];
  if (d.client_type === 'empresa') {
    if (!d.legal_name?.trim()) faltan.push('razón social');
  } else if (!d.name?.trim()) {
    faltan.push('nombre');
  }
  if (!d.tax_id?.trim()) faltan.push('NIF');
  else if (!isValidTaxId(d.tax_id)) faltan.push('NIF válido');
  if (!d.address?.trim()) faltan.push('dirección');
  if (!d.postal_code?.trim()) faltan.push('código postal');
  else if (!isValidPostalCode(d.postal_code)) faltan.push('código postal de 5 cifras');
  if (!d.city?.trim()) faltan.push('población');
  return faltan;
}
