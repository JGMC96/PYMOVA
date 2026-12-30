import { describe, expect, it } from 'vitest';
import { filterInventory, matchesStockFilter } from '@/lib/inventoryFilters';

const talla = (name: string, sku: string | null, barcode: string | null, stock = 1) => ({
  name,
  sku,
  barcode,
  attributes: { Talla: name },
  stock_quantity: stock,
});

const denia = {
  name: 'Zueco Denia Pala Pelo Menta',
  category: 'Zuecos Verano',
  sku: 'TSSD25ZU001',
  barcode: null,
  track_inventory: true,
  variants: [
    talla('37', 'TSSD25ZU001-37', '8435000000376', 2),
    talla('38', 'TSSD25ZU001-38', '8435000000383', 3),
    talla('39', 'TSSD25ZU001-39', '8435000000390', 0),
  ],
};
const paris = {
  name: 'Sandalia París Crema',
  category: 'Verano',
  sku: null,
  barcode: null,
  track_inventory: true,
  variants: [talla('36', null, null, 0), talla('38', null, null, -1)],
};
const bolso = {
  name: 'Bolso Zueco Charol',
  category: 'Complementos',
  sku: 'BOL-1',
  barcode: '8435000001111',
  track_inventory: true,
  stock_quantity: 4,
  variants: [],
};
const tarjeta = {
  name: 'Tarjeta Regalo',
  category: null,
  sku: null,
  barcode: null,
  track_inventory: false,
  stock_quantity: 0,
  variants: [],
};
const products = [bolso, paris, tarjeta, denia];
const names = (hits: { product: { name: string } }[]) => hits.map((h) => h.product.name);

describe('filterInventory: buscador', () => {
  it('sin búsqueda ni filtro, todos en el orden recibido', () => {
    expect(filterInventory(products, '', 'all').map((h) => h.product.name)).toEqual(products.map((p) => p.name));
  });

  it('busca por nombre sin tildes ni mayúsculas, palabra a palabra', () => {
    expect(names(filterInventory(products, 'paris', 'all'))).toEqual(['Sandalia París Crema']);
    // Primero el nombre que empieza por lo escrito, como en el TPV.
    expect(names(filterInventory(products, 'zueco', 'all'))).toEqual(['Zueco Denia Pala Pelo Menta', 'Bolso Zueco Charol']);
  });

  it('«zueco denia 38» señala la talla 38', () => {
    const [hit, ...rest] = filterInventory(products, 'zueco denia 38', 'all');
    expect(rest).toHaveLength(0);
    expect(hit.product.name).toBe('Zueco Denia Pala Pelo Menta');
    expect(hit.variant?.name).toBe('38');
  });

  it('el código de barras escaneado de una talla da solo esa talla', () => {
    const hits = filterInventory(products, '8435000000390', 'all');
    expect(hits).toHaveLength(1);
    expect(hits[0].exactCode).toBe(true);
    expect(hits[0].variant?.name).toBe('39');
  });

  it('el SKU de una talla y el código del producto también encuentran', () => {
    expect(filterInventory(products, 'tssd25zu001-37', 'all')[0].variant?.name).toBe('37');
    expect(names(filterInventory(products, '8435000001111', 'all'))).toEqual(['Bolso Zueco Charol']);
  });

  it('nada encaja: lista vacía', () => {
    expect(filterInventory(products, 'mocasin', 'all')).toEqual([]);
  });
});

describe('filtro de stock', () => {
  it('«Con alguna talla a 0» incluye los que no tienen nada y deja fuera los que no llevan stock', () => {
    expect(names(filterInventory(products, '', 'some_out'))).toEqual(['Sandalia París Crema', 'Zueco Denia Pala Pelo Menta']);
  });

  it('«Sin stock»: todas las tallas a 0 o menos', () => {
    expect(names(filterInventory(products, '', 'out'))).toEqual(['Sandalia París Crema']);
  });

  it('un producto sin tallas cuenta su propio stock', () => {
    expect(matchesStockFilter({ ...bolso, stock_quantity: 0 }, 'out')).toBe(true);
    expect(matchesStockFilter(bolso, 'some_out')).toBe(false);
    expect(matchesStockFilter(tarjeta, 'out')).toBe(false);
  });

  it('búsqueda y filtro a la vez', () => {
    expect(names(filterInventory(products, 'zueco', 'some_out'))).toEqual(['Zueco Denia Pala Pelo Menta']);
    expect(filterInventory(products, 'zueco', 'out')).toEqual([]);
  });
});
