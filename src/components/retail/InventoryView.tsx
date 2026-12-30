import { Fragment, useMemo, useState } from 'react';
import { Package, RefreshCw, Edit2, Layers, History, Tag, Barcode, Search, X, ChevronRight, ChevronDown } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useInventory, type ProductWithStock } from '@/hooks/useInventory';
import { VariantsDialog } from './VariantsDialog';
import { StockHistoryPanel } from './StockHistoryPanel';
import { StockAdjustDialog, type StockAdjustTarget } from './StockAdjustDialog';
import { useMyPermissions } from '@/hooks/useMyPermissions';
import { useCanAdjustStock } from '@/hooks/useStockAdjust';
import type { StockMovementSource } from '@/hooks/useStockMovements';
import { LabelPrintDialog } from '@/components/labels/LabelPrintDialog';
import { labelDataFor } from '@/lib/labels';
import { needsCodes } from '@/lib/catalogCodes';
import { GenerateCodesDialog } from './GenerateCodesDialog';
import { filterInventory, INVENTORY_STOCK_FILTERS, type InventoryStockFilter } from '@/lib/inventoryFilters';
import { cn } from '@/lib/utils';

/** Un producto sin tallas se ajusta solo; uno con tallas, todas en la rejilla. */
function adjustTargetFor(product: ProductWithStock): StockAdjustTarget {
  return {
    productId: product.id,
    name: product.name,
    rows: product.variants.length
      ? product.variants.map((v) => ({ variantId: v.id, name: v.name, current: v.stock_quantity }))
      : [{ variantId: null, name: product.name, current: product.stock_quantity }],
  };
}

export function InventoryView() {
  const { products, isLoading, isUpdating, toggleTracking, refreshProducts } = useInventory();
  // 0031: cambiar el control de stock, con su permiso. Ajustar: con PIN, lo decide la persona (0057).
  const { canEditCatalog } = useMyPermissions();
  const canAdjustStock = useCanAdjustStock();
  const [adjustTarget, setAdjustTarget] = useState<StockAdjustTarget | null>(null);
  const [variantProduct, setVariantProduct] = useState<ProductWithStock | null>(null);
  // Historial a la derecha: de un producto si se elige, y de un origen si se filtra.
  const [historyProduct, setHistoryProduct] = useState<ProductWithStock | null>(null);
  const [historySource, setHistorySource] = useState<StockMovementSource | null>(null);
  const [historyReload, setHistoryReload] = useState(0);
  const afterAdjust = () => {
    void refreshProducts();
    setHistoryReload((n) => n + 1);
  };
  const [labelsProduct, setLabelsProduct] = useState<ProductWithStock | null>(null);
  const [codesProduct, setCodesProduct] = useState<ProductWithStock | null>(null);
  // Buscador (el mismo criterio que el TPV), filtro de stock y tallas desplegadas en la fila.
  const [query, setQuery] = useState('');
  const [stockFilter, setStockFilter] = useState<InventoryStockFilter>('all');
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const hits = useMemo(() => filterInventory(products, query, stockFilter), [products, query, stockFilter]);
  const filtering = query.trim() !== '' || stockFilter !== 'all';
  const toggleExpanded = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  // Todos los SKU del negocio, para proponer el siguiente modelo y no repetir.
  const existingSkus = useMemo(
    () => products.flatMap((p) => [p.sku, ...p.variants.map((v) => v.sku)]),
    [products],
  );
  // Una etiqueta de cada talla (las cantidades se cambian en Comercio › Etiquetas).
  const labelItems = labelsProduct
    ? labelsProduct.variants.length
      ? labelsProduct.variants.filter((v) => v.is_active).map((v) => ({ data: labelDataFor(labelsProduct, v), quantity: 1 }))
      : [{ data: labelDataFor(labelsProduct), quantity: 1 }]
    : [];


  const handleTrackingChange = async (productId: string, checked: boolean) => {
    await toggleTracking(productId, checked);
  };

  return (
    <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_272px] xl:gap-4 2xl:grid-cols-[minmax(0,1fr)_380px] 2xl:gap-6">
      <Card className="min-w-0">
        <CardHeader className="flex flex-row items-center justify-between">
          <CardTitle className="flex items-center gap-2">
            <Package className="w-5 h-5" />
            Stock por producto
          </CardTitle>
          <Button variant="outline" size="sm" onClick={refreshProducts}>
            <RefreshCw className="w-4 h-4 mr-2" />
            Actualizar
          </Button>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <div className="flex items-center justify-center py-8">
              <div className="animate-spin w-6 h-6 border-4 border-primary border-t-transparent rounded-full" />
            </div>
          ) : products.length === 0 ? (
            <div className="text-center py-8 text-muted-foreground">
              <Package className="w-12 h-12 mx-auto mb-4 opacity-50" />
              <p>No hay productos registrados</p>
            </div>
          ) : (
            <>
            <div className="mb-4 flex flex-wrap items-center gap-2">
              <div className="relative min-w-[16rem] flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') setQuery('');
                    // La pistola acaba en Intro: se selecciona el código para que el siguiente lo sustituya.
                    if (e.key === 'Enter') e.currentTarget.select();
                  }}
                  placeholder="Busca por nombre, talla, SKU o código de barras"
                  aria-label="Buscar producto"
                  className="pl-8 pr-8"
                />
                {query && (
                  <button
                    type="button"
                    onClick={() => setQuery('')}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
                    aria-label="Borrar la búsqueda"
                  >
                    <X className="h-4 w-4" />
                  </button>
                )}
              </div>
              <Select value={stockFilter} onValueChange={(v) => setStockFilter(v as InventoryStockFilter)}>
                <SelectTrigger className="w-[13rem]" aria-label="Filtrar por stock">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {INVENTORY_STOCK_FILTERS.map((f) => (
                    <SelectItem key={f.value} value={f.value}>
                      {f.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <span className="text-sm text-muted-foreground">
                {filtering ? `${hits.length} de ${products.length} productos` : `${products.length} productos`}
              </span>
            </div>
            {hits.length === 0 ? (
              <div className="py-8 text-center text-muted-foreground">
                <p>{query.trim() ? 'Ningún producto encaja con la búsqueda' : 'Ningún producto con ese stock'}</p>
              </div>
            ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Producto</TableHead>
                  <TableHead>Categoría</TableHead>
                  <TableHead className="text-right">Precio</TableHead>
                  <TableHead className="text-center">Stock</TableHead>
                  <TableHead className="text-center">Seguimiento</TableHead>
                  <TableHead className="text-center">Variantes</TableHead>
                  <TableHead className="text-center">Movimientos</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {hits.map(({ product, variant }) => {
                  const open = expanded.has(product.id);
                  return (
                  <Fragment key={product.id}>
                  <TableRow className={open ? 'border-b-0' : undefined}>
                    <TableCell className="font-medium">
                      <div className="flex items-start gap-1">
                        {product.variants.length > 0 ? (
                          <button
                            type="button"
                            onClick={() => toggleExpanded(product.id)}
                            className="mt-0.5 rounded p-0.5 text-muted-foreground hover:text-foreground"
                            title={open ? 'Ocultar las tallas' : 'Ver el stock de cada talla'}
                            aria-expanded={open}
                            aria-label={`${open ? 'Ocultar' : 'Ver'} las tallas de ${product.name}`}
                          >
                            {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                          </button>
                        ) : (
                          <span className="w-5 shrink-0" />
                        )}
                        <div>
                          {product.name}
                          {product.barcode && (
                            <span className="block text-xs text-muted-foreground">{product.barcode}</span>
                          )}
                          {variant && (
                            <span className="block whitespace-nowrap text-xs font-normal text-primary">
                              Talla {variant.name} · {variant.stock_quantity} {variant.stock_quantity === 1 ? 'ud' : 'uds'}
                            </span>
                          )}
                        </div>
                      </div>
                    </TableCell>

                    <TableCell>
                      {product.category ? (
                        <Badge variant="outline">{product.category}</Badge>
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-right">{product.price.toFixed(2)} €</TableCell>
                    <TableCell>
                      {product.track_inventory ? (
                        <div className="flex items-center justify-center gap-2">
                          <Badge
                            variant={product.stock_quantity > 10 ? 'secondary' : product.stock_quantity > 0 ? 'outline' : 'destructive'}
                            title={product.variants.length > 0 ? 'Suma de las tallas' : undefined}
                          >
                            {product.stock_quantity}
                          </Badge>
                          {canAdjustStock && (
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-7 w-7"
                              title={product.variants.length > 0 ? 'Ajustar el stock de las tallas' : 'Ajustar stock'}
                              onClick={() => setAdjustTarget(adjustTargetFor(product))}
                            >
                              <Edit2 className="w-3 h-3" />
                            </Button>
                          )}
                        </div>
                      ) : (
                        <span className="text-muted-foreground text-center block">—</span>
                      )}
                    </TableCell>
                    <TableCell className="text-center">
                      <Switch
                        checked={product.track_inventory}
                        onCheckedChange={(checked) => handleTrackingChange(product.id, checked)}
                        disabled={isUpdating || !canEditCatalog}
                      />
                    </TableCell>
                    <TableCell className="text-center">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setVariantProduct(product)}
                      >
                        <Layers className="w-3.5 h-3.5 mr-1.5" />
                        {product.variants.length}
                      </Button>
                    </TableCell>
                    <TableCell className="text-center">
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setHistoryProduct(product)}
                        title="Ver sus movimientos en el historial"
                      >
                        <History className="w-4 h-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setLabelsProduct(product)}
                        title="Imprimir etiquetas (una por talla)"
                      >
                        <Tag className="w-4 h-4" />
                      </Button>
                      {canEditCatalog && needsCodes(product.variants) && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setCodesProduct(product)}
                          title="Poner SKU y código de barras a las tallas que no tienen"
                        >
                          <Barcode className="w-4 h-4" />
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                  {open && (
                    <TableRow className="hover:bg-transparent">
                      <TableCell colSpan={7} className="pt-0">
                        <div className="flex flex-wrap gap-1.5 pl-6">
                          {product.variants.map((v) => (
                            <span
                              key={v.id}
                              className={cn(
                                'rounded-md border px-2 py-0.5 text-xs',
                                v.stock_quantity <= 0 && 'border-destructive/40 bg-destructive/10 text-destructive',
                                variant?.id === v.id && 'ring-2 ring-primary',
                              )}
                              title={v.sku ?? undefined}
                            >
                              {v.name} · <span className="font-semibold">{v.stock_quantity}</span>
                            </span>
                          ))}
                        </div>
                      </TableCell>
                    </TableRow>
                  )}
                  </Fragment>
                  );
                })}
              </TableBody>
            </Table>
            )}
            </>
          )}
        </CardContent>

        {variantProduct && (
          <VariantsDialog
            open={!!variantProduct}
            onOpenChange={(o) => !o && setVariantProduct(null)}
            productId={variantProduct.id}
            productName={variantProduct.name}
            basePrice={variantProduct.price}
            onChanged={afterAdjust}
          />
        )}

        <LabelPrintDialog
          open={labelsProduct !== null}
          onOpenChange={(o) => !o && setLabelsProduct(null)}
          title={`Etiquetas · ${labelsProduct?.name ?? ''}`}
          items={labelItems}
        />
        <StockAdjustDialog target={adjustTarget} onClose={() => setAdjustTarget(null)} onDone={afterAdjust} />
        <GenerateCodesDialog
          product={codesProduct}
          existingSkus={existingSkus}
          onClose={() => setCodesProduct(null)}
          onDone={refreshProducts}
        />
      </Card>

      <StockHistoryPanel
        product={historyProduct}
        source={historySource}
        onSourceChange={setHistorySource}
        onClearProduct={() => setHistoryProduct(null)}
        refreshKey={historyReload}
      />
    </div>
  );

}
