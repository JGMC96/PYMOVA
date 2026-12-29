import { useEffect, useMemo, useState } from 'react';
import { Loader2, Search } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { useInventory, type ProductWithStock } from '@/hooks/useInventory';
import { findByCode, searchPosProducts } from '@/lib/posSearch';
import { isGiftCardName, sortSizes } from '@/lib/cambioTalla';

/** Artículo nuevo elegido para un par (0075). */
export interface ExchangeChoice {
  variantId: string;
  productId: string;
  /** «Sandalia · 38», como lo guarda la venta. */
  label: string;
  price: number;
  stock: number;
  /** ¿Está enlazado con Shopify? Si no, Shopify no restará ese artículo. */
  linked: boolean;
}

const eur = (n: number) => `${n.toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`;
const MAX_HITS = 8;

type Variant = ProductWithStock['variants'][number] & { external_id?: string | null };

/** Solo artículos con talla y que no sean tarjetas regalo (pregunta 9 del plan). */
const exchangeable = (p: ProductWithStock) => p.variants.length > 0 && !isGiftCardName(p.name);

const choiceOf = (p: ProductWithStock, v: Variant): ExchangeChoice => ({
  variantId: v.id,
  productId: p.id,
  label: `${p.name} · ${v.name}`,
  price: Number(v.price ?? p.price ?? 0),
  stock: Number(v.stock_quantity ?? 0),
  linked: !!v.external_id,
});

/**
 * Carga el catálogo del TPV una vez por cambio, solo cuando se elige «Otro artículo» (se monta
 * entonces), y se lo pasa a los buscadores de cada par.
 */
export function ExchangeCatalogLoader({ onLoaded }: { onLoaded: (products: ProductWithStock[] | null) => void }) {
  const { products, isLoading } = useInventory({ inactiveWithStock: true });
  useEffect(() => {
    onLoaded(isLoading ? null : products);
  }, [products, isLoading, onLoaded]);
  return null;
}

/**
 * Buscador del artículo nuevo de un cambio (0075): como el del TPV (nombre, talla, SKU o código de
 * barras). Enseña las tallas con su stock y su precio de hoy; las que no tienen unidades
 * suficientes no se pueden elegir.
 */
export function ExchangeItemPicker({
  products,
  qty,
  excludeProductId,
  onPick,
}: {
  /** Catálogo del TPV (null mientras se carga). */
  products: ProductWithStock[] | null;
  /** Pares que se cambian: una talla con menos unidades no se puede elegir. */
  qty: number;
  /** El modelo del par devuelto: otra talla suya se elige en «Otra talla». */
  excludeProductId: string | null;
  onPick: (choice: ExchangeChoice) => void;
}) {
  const isLoading = products == null;
  const [query, setQuery] = useState('');
  const candidates = useMemo(
    () => (products ?? []).filter((p) => exchangeable(p) && p.id !== excludeProductId),
    [products, excludeProductId],
  );
  const hits = useMemo(
    () => (query.trim() ? searchPosProducts(candidates, query).slice(0, MAX_HITS) : []),
    [candidates, query],
  );

  // Con el lector de códigos: si el código señala una talla con stock, se elige directamente.
  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const hit = findByCode(candidates, query);
    if (hit?.variant && Number(hit.variant.stock_quantity) >= qty) {
      onPick(choiceOf(hit.product, hit.variant as Variant));
      setQuery('');
    }
  };

  return (
    <div className="space-y-2">
      <div className="relative">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
        <Input
          autoFocus
          className="pl-9 h-9"
          placeholder="Busca el artículo nuevo: nombre, talla, SKU o código"
          aria-label="Buscar el artículo nuevo"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
        />
      </div>
      {isLoading && query.trim() ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="w-3 h-3 animate-spin" /> Cargando el catálogo…
        </div>
      ) : query.trim() && hits.length === 0 ? (
        <p className="text-xs text-muted-foreground">Ningún artículo con talla encaja con la búsqueda.</p>
      ) : hits.length > 0 ? (
        <div className="max-h-52 overflow-y-auto rounded-md border divide-y">
          {hits.map(({ product, variant }) => {
            const sizes = variant ? [variant as Variant] : sortSizes(product.variants as Variant[]);
            return (
              <div key={product.id} className="px-3 py-2 space-y-1">
                <p className="text-sm font-medium truncate">
                  {product.name}
                  {!product.is_active && <span className="ml-2 text-xs font-normal text-muted-foreground">(inactivo en Shopify)</span>}
                </p>
                <div className="flex flex-wrap gap-1">
                  {sizes.map((v) => {
                    const enough = Number(v.stock_quantity) >= qty;
                    return (
                      <button
                        key={v.id}
                        type="button"
                        disabled={!enough}
                        onClick={() => {
                          onPick(choiceOf(product, v));
                          setQuery('');
                        }}
                        className="rounded-md border px-2 py-1 text-xs hover:bg-accent disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        {v.name} · {Number(v.stock_quantity)} uds · {eur(Number(v.price ?? product.price ?? 0))}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
