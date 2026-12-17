import { describe, expect, it } from 'vitest';
import { isValidPostalCode, isValidTaxId, missingFiscalData, normalizeTaxId } from './nif';

describe('NIF', () => {
  it('normaliza: mayúsculas, sin separadores y sin el ES delante', () => {
    expect(normalizeTaxId(' es-b12.345.674 ')).toBe('B12345674');
    expect(normalizeTaxId('12345678-z')).toBe('12345678Z');
    expect(normalizeTaxId(null)).toBe('');
    // Un DNI que empieza por «ES»… no existe, pero «ES» solo se quita delante de 9 caracteres.
    expect(normalizeTaxId('ES1234')).toBe('ES1234');
  });

  it('valida DNI, NIE, NIF K/L/M y CIF con su control (igual que is_valid_es_tax_id)', () => {
    expect(isValidTaxId('12345678Z')).toBe(true);
    expect(isValidTaxId('12345678A')).toBe(false);
    expect(isValidTaxId('X1234567L')).toBe(true);
    expect(isValidTaxId('Y1234567X')).toBe(true);
    expect(isValidTaxId('X1234567A')).toBe(false);
    expect(isValidTaxId('B12345674')).toBe(true);
    expect(isValidTaxId('A58818501')).toBe(true);
    expect(isValidTaxId('B12345675')).toBe(false);
    expect(isValidTaxId('Q2826000H')).toBe(true); // control con letra
    expect(isValidTaxId('')).toBe(false);
    expect(isValidTaxId('ABC')).toBe(false);
  });

  it('código postal de 5 cifras', () => {
    expect(isValidPostalCode('46001')).toBe(true);
    expect(isValidPostalCode(' 46001 ')).toBe(true);
    expect(isValidPostalCode('4600')).toBe(false);
  });

  it('dice qué falta para facturar', () => {
    expect(missingFiscalData({ client_type: 'particular', name: 'Ana', tax_id: '12345678Z', address: 'C/ A', postal_code: '46001', city: 'Valencia' })).toEqual([]);
    expect(missingFiscalData({ client_type: 'empresa', name: 'Sur', tax_id: '12345678A', postal_code: '460' })).toEqual([
      'razón social', 'NIF válido', 'dirección', 'código postal de 5 cifras', 'población',
    ]);
  });
});
