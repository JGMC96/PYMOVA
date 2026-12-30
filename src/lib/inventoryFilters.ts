// Buscador y filtro de stock de «Stock › Inventario». Busca igual que el TPV (posSearch):
// nombre, categoría, SKU y código de barras del producto y de cada talla, palabra a palabra.
import { searchPosProducts, type PosSearchHit, type PosSearchProduct } from './posSearch';

export type InventoryStockFilter = 'all' | 'some_out' | 'out';

export const INVENTORY_STOCK_FILTERS: { value: InventoryStockFilter; label: string }[] = [
  { value: 'all', label: 'Todo el stock' },
  { value: 'some_out', label: 'Con alguna talla a 0' },
  { value: 'out', label: 'Sin stock' },
];

/** Cantidades de las que se lleva el stock: las tallas, o el producto si no tiene. */
function trackedQuantities(p: PosSearchProduct): number[] | null {
  if (p.variants.length > 0) return p.variants.map((v) => v.stock_quantity);
  return p.track_inventory ? [p.stock_quantity ?? 0] : null;
}

/**
 * ¿Pasa el filtro de stock? «Con alguna talla a 0»: alguna talla (o el producto sin tallas)
 * a 0 o menos, incluidos los que no tienen nada. «Sin stock»: todas a 0 o menos. Un producto
 * sin tallas que no lleva el stock no entra en ninguno de los dos.
 */
export function matchesStockFilter(p: PosSearchProduct, filter: InventoryStockFilter): boolean {
  if (filter === 'all') return true;
  const quantities = trackedQuantities(p);
  if (!quantities) return false;
  return filter === 'out' ? quantities.every((q) => q <= 0) : quantities.some((q) => q <= 0);
}

/** Productos que encajan con la búsqueda y el filtro, en el orden del buscador del TPV. */
export function filterInventory<P extends PosSearchProduct>(
  products: P[],
  query: string,
  filter: InventoryStockFilter,
): PosSearchHit<P>[] {
  return searchPosProducts(products, query).filter((hit) => matchesStockFilter(hit.product, filter));
}
