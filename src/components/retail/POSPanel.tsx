import { useState, useMemo, useRef, useEffect } from 'react';
import {
  Search, Plus, Minus, Trash2, CreditCard, Banknote,
  ScanLine, ArrowRightLeft, Layers, LayoutGrid, ChevronRight, ChevronDown,
  MoreVertical, X, PenLine, Ticket, SplitSquareHorizontal, Gift,
} from 'lucide-react';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Separator } from '@/components/ui/separator';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useInventory, ProductWithStock } from '@/hooks/useInventory';
import { useRetailSales, CartItem } from '@/hooks/useRetailSales';
import { useBusinessSettings } from '@/hooks/useBusinessSettings';
import { useStoreProfile } from '@/hooks/useStoreProfile';
import { useCashRegister } from '@/hooks/useCashRegister';
import type { ProductVariant } from '@/hooks/useProductVariants';
import { PAYMENT_LABELS } from '@/lib/storeProfiles';
import { SaleTicketDialog, TicketData } from './SaleTicketDialog';
import { PromoPrice } from './PromoPrice';
import { catalogCompareAt, promoPct } from '@/lib/promoPrice';
import { SellerBar } from './SellerBar';
import { PosClientPicker } from './PosClientPicker';
import { canEmailReceipt, type PosClient } from '@/hooks/usePosClients';
import { useSellerSession } from '@/contexts/SellerSessionContext';
import { discountPct, isSellerSessionError } from '@/lib/sellerSession';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { DEFAULT_TAX_RATE, taxBreakdown } from '@/lib/tax';
import { cashChange, mixedPayments, mixedSplit, parseCash, quickCashAmounts } from '@/lib/cobro';
import { CashRegisterStaleBanner } from './CashRegisterStaleBanner';
import { VariosDialog } from './VariosDialog';
import { VoucherDialog, type AppliedVoucher } from './VoucherDialog';
import { GiftCardDialog } from './GiftCardDialog';
import { OpenRegisterDialog } from './OpenRegisterDialog';
import { suggestedOpening } from '@/lib/cierreCaja';
import { isRegisterClosedError } from '@/lib/cobro';
import { giftCardApplied, maskedGiftCard, newGiftCardKey, type AppliedGiftCard } from '@/lib/giftCards';
import { debitGiftCard, voidGiftCardDebit, type GiftCardCharge } from '@/hooks/useGiftCards';
import { useBusiness } from '@/contexts/BusinessContext';
import { voucherApplied } from '@/lib/vales';
import { matchesVarios } from '@/lib/varios';
import { findByCode, POS_SEARCH_LIMIT, searchPosProducts, type PosSearchHit } from '@/lib/posSearch';
import { useFitToViewport } from '@/hooks/useFitToViewport';
import { finalPriceDiscount, lineDiscountAmount, lineDiscountPct, type LineDiscount } from '@/lib/lineDiscount';

// Desde `xl` (dos columnas), carrito y recibo ocupan lo que queda de ventana y «Cobrar» va
// debajo del recibo, siempre a la vista. Por debajo, «Cobrar» se queda pegado abajo.
const XL = 1280;
const PAGE_BOTTOM_PADDING = 24; // p-6 de <main> en Dashboard
const MIN_POS_HEIGHT = 360;

const PAYMENT_ICONS: Record<string, typeof Banknote> = {
  cash: Banknote,
  card: CreditCard,
  transfer: ArrowRightLeft,
  mixed: SplitSquareHorizontal,
  gift_card: Gift,
};

export function POSPanel({ onGoToRegister }: { onGoToRegister?: () => void } = {}) {
  // También los inactivos en Shopify que aún tienen stock en la tienda (0053), marcados y detrás.
  const { products, isLoading: productsLoading, refreshProducts } = useInventory({ inactiveWithStock: true });
  const { createSale, isCreating } = useRetailSales();
  const { settings } = useBusinessSettings();
  const { activeBusiness } = useBusiness();
  const { profile } = useStoreProfile();
  const {
    openSession, history: registerHistory, isWorking: registerWorking, openRegister, refresh: refreshRegister,
  } = useCashRegister();
  const sellerSession = useSellerSession();

  const [searchQuery, setSearchQuery] = useState('');
  const [barcode, setBarcode] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<string | null>(null);
  const [showCatalog, setShowCatalog] = useState(false);
  const [cart, setCart] = useState<CartItem[]>([]);
  // Descuento de cada línea: en %, en € o por el precio final escrito (lib/lineDiscount).
  const [lineDiscounts, setLineDiscounts] = useState<Record<string, LineDiscount>>({});
  const [priceEdit, setPriceEdit] = useState<{ key: string; draft: string } | null>(null);
  const [selectedPayment, setSelectedPayment] = useState<string>(profile.paymentMethods[0] ?? 'cash');
  const [tipInput, setTipInput] = useState('');
  const [cashInput, setCashInput] = useState('');
  // Pago mixto (0065): lo que se cobra con tarjeta; el resto, en efectivo.
  const [cardPart, setCardPart] = useState('');
  const [notes, setNotes] = useState('');
  const [client, setClient] = useState<PosClient | null>(null);
  const [breakdownOpen, setBreakdownOpen] = useState(false);
  const [variantProduct, setVariantProduct] = useState<ProductWithStock | null>(null);
  const [variosOpen, setVariosOpen] = useState(false);
  const [voucher, setVoucher] = useState<AppliedVoucher | null>(null);
  const [voucherOpen, setVoucherOpen] = useState(false);
  // Tarjeta regalo de Shopify (0067): se descuenta al cobrar, con una clave por intento.
  const [giftCard, setGiftCardState] = useState<AppliedGiftCard | null>(null);
  const [giftOpen, setGiftOpen] = useState(false);
  const giftKeyRef = useRef<string | null>(null);
  const setGiftCard = (g: AppliedGiftCard | null) => {
    giftKeyRef.current = null;
    setGiftCardState(g);
  };
  const [ticket, setTicket] = useState<TicketData | null>(null);
  const [ticketOpen, setTicketOpen] = useState(false);
  // Caja cerrada: se pide abrirla. `forCheckout`: al pulsar «Cobrar», y después sigue el cobro.
  const [openAsk, setOpenAsk] = useState(false);
  const [openAskForCheckout, setOpenAskForCheckout] = useState(true);
  const askToOpenRegister = (forCheckout: boolean) => {
    setOpenAskForCheckout(forCheckout);
    setOpenAsk(true);
  };
  const barcodeRef = useRef<HTMLInputElement>(null);
  const layoutRef = useRef<HTMLDivElement>(null);
  const fitHeight = useFitToViewport(layoutRef, {
    below: PAGE_BOTTOM_PADDING,
    minHeight: MIN_POS_HEIGHT,
    minWidth: XL,
  });

  const taxRate = settings?.tax_rate ?? DEFAULT_TAX_RATE;
  // Método con el que empieza cada venta (el primero del perfil: efectivo).
  const defaultPayment = profile.paymentMethods[0] ?? 'cash';

  const categories = useMemo(() => {
    const fromProducts = products.map((p) => p.category).filter(Boolean) as string[];
    return Array.from(new Set([...fromProducts, ...profile.categories]));
  }, [products, profile.categories]);

  // Sin tildes ni mayúsculas, palabra a palabra y también por talla, SKU o código de la talla.
  const searchHits = useMemo(
    () => searchPosProducts(products.filter((p) => !categoryFilter || p.category === categoryFilter), searchQuery),
    [products, searchQuery, categoryFilter]
  );
  const filteredProducts = useMemo(() => searchHits.map((h) => h.product), [searchHits]);

  // Con el catálogo abierto, la búsqueda filtra el catálogo y no sale el desplegable.
  const searchResults = useMemo(
    () => (searchQuery.trim() && !showCatalog ? searchHits.slice(0, POS_SEARCH_LIMIT) : []),
    [searchHits, searchQuery, showCatalog]
  );
  // «Varios» no es un producto del catálogo: al buscarlo, sale como primera opción.
  const showVariosResult = matchesVarios(searchQuery);

  // «Mixto» (efectivo + tarjeta), si la tienda cobra de las dos formas.
  const payOptions = useMemo(
    () => (profile.paymentMethods.includes('cash') && profile.paymentMethods.includes('card')
      ? [...profile.paymentMethods, 'mixed']
      : profile.paymentMethods),
    [profile.paymentMethods],
  );

  useEffect(() => {
    if (!payOptions.includes(selectedPayment)) {
      setSelectedPayment(profile.paymentMethods[0] ?? 'cash');
    }
  }, [payOptions, profile.paymentMethods, selectedPayment]);

  const pushToCart = (
    product: ProductWithStock,
    variant?: ProductVariant | null,
    qty = 1
  ) => {
    const unitPrice = variant?.price ?? product.price;
    const compareAt = catalogCompareAt(product, variant);
    const name = variant ? `${product.name} · ${variant.name}` : product.name;
    const key = variant?.id ?? product.id;

    setCart((prev) => {
      const existing = prev.find((item) => (item.variant_id ?? item.product_id) === key);
      if (existing) {
        return prev.map((item) =>
          (item.variant_id ?? item.product_id) === key
            ? { ...item, quantity: item.quantity + qty, total: (item.quantity + qty) * item.unit_price }
            : item
        );
      }
      return [
        ...prev,
        {
          product_id: product.id,
          variant_id: variant?.id ?? null,
          product_name: name,
          quantity: qty,
          unit_price: unitPrice,
          total: unitPrice * qty,
          compare_at_price: compareAt,
        },
      ];
    });
  };

  const handleProductClick = (product: ProductWithStock) => {
    setSearchQuery('');
    if (product.variants.length > 0) {
      setVariantProduct(product);
      return;
    }
    pushToCart(product);
  };

  // Si la búsqueda señala una talla con stock, va directa al ticket; si no, se elige.
  const handleSearchHitClick = (hit: PosSearchHit<ProductWithStock>) => {
    if (hit.variant && hit.variant.stock_quantity > 0) {
      setSearchQuery('');
      pushToCart(hit.product, hit.variant);
      return;
    }
    handleProductClick(hit.product);
  };

  const handleBarcodeSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const code = barcode.trim();
    if (!code) return;

    const hit = findByCode(products, code);
    if (hit) {
      pushToCart(hit.product, hit.variant);
    } else {
      toast.error(`Sin coincidencias para "${code}"`);
    }
    setBarcode('');
  };

  const updateQuantity = (key: string, delta: number) => {
    // Un precio final escrito era para la cantidad de antes, y una línea que se quita no
    // guarda su descuento: en los dos casos, fuera.
    const line = cart.find((item) => (item.variant_id ?? item.product_id) === key);
    if (line && (line.quantity + delta <= 0 || lineDiscounts[key]?.mode === 'price')) dropLineDiscount(key);
    setCart((prev) =>
      prev
        .map((item) => {
          if ((item.variant_id ?? item.product_id) === key) {
            const newQty = item.quantity + delta;
            if (newQty <= 0) return null;
            return { ...item, quantity: newQty, total: newQty * item.unit_price };
          }
          return item;
        })
        .filter(Boolean) as CartItem[]
    );
  };

  function dropLineDiscount(key: string) {
    setLineDiscounts((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }

  const setLineDiscount = (key: string, discount: LineDiscount | null) =>
    discount ? setLineDiscounts((prev) => ({ ...prev, [key]: discount })) : dropLineDiscount(key);

  /** Precio final escrito en la línea: queda como descuento sobre el precio del catálogo. */
  const commitPriceEdit = (key: string, lineTotal: number) => {
    if (!priceEdit || priceEdit.key !== key) return;
    setLineDiscount(key, finalPriceDiscount(lineTotal, priceEdit.draft));
    setPriceEdit(null);
  };

  const removeFromCart = (key: string) => {
    setCart((prev) => prev.filter((item) => (item.variant_id ?? item.product_id) !== key));
    dropLineDiscount(key);
  };

  const clearCart = () => {
    setCart([]);
    setLineDiscounts({});
    setTipInput('');
    setCashInput('');
    setCardPart('');
    setNotes('');
    setClient(null);
    setVoucher(null);
    setGiftCard(null);
  };

  const round2 = (n: number) => Math.round(n * 100) / 100;

  const lineDiscountValue = (key: string, lineTotal: number) => lineDiscountAmount(lineTotal, lineDiscounts[key]);

  const grossSubtotal = cart.reduce((sum, item) => sum + item.total, 0);
  const discountValue = round2(
    cart.reduce(
      (sum, item) => sum + lineDiscountValue(item.variant_id ?? item.product_id, item.total),
      0
    )
  );
  // Los precios del catálogo incluyen el IVA: el total es lo que paga el cliente y
  // la base imponible y la cuota se deducen de él (como en el ticket y en la RPC).
  const total = round2(grossSubtotal - discountValue);
  const { base: subtotal, tax } = taxBreakdown(total, taxRate);
  const tip = profile.tipEnabled ? Math.max(round2(parseFloat(tipInput) || 0), 0) : 0;
  // Vale de tienda: paga como mucho su saldo y el total (si el ticket baja, baja con él).
  const voucherAmount = voucher ? voucherApplied(voucher.amount, voucher.balance, total) : 0;
  // Tarjeta regalo: igual que el vale, como mucho su saldo y el total (no se combinan, 0067).
  const giftAmount = giftCard ? giftCardApplied(giftCard.amount, giftCard.balance, total) : 0;
  const dueTotal = round2(total + tip - voucherAmount - giftAmount);
  const paidByVoucher = voucherAmount > 0 && dueTotal === 0;
  const paidByGift = giftAmount > 0 && dueTotal === 0;
  const paymentMethod = paidByVoucher ? 'store_credit' : paidByGift ? 'gift_card' : selectedPayment;
  const isMixed = paymentMethod === 'mixed';
  const split = isMixed ? mixedSplit(dueTotal, cardPart) : null;
  // Con efectivo de por medio (todo o una parte): entregado y cambio, sobre la parte en efectivo.
  const isCash = paymentMethod === 'cash' || isMixed;
  const cashDue = split ? split.cash : dueTotal;
  // Sin importe entregado se entiende que paga el importe exacto.
  const cashReceived = isCash ? parseCash(cashInput) : null;
  const change = isCash ? cashChange(cashInput, cashDue) : null;
  const cashShortfall = change !== null && change < 0;
  const itemCount = cart.reduce((sum, i) => sum + i.quantity, 0);
  const PayIcon = paidByVoucher ? Ticket : paidByGift ? Gift : PAYMENT_ICONS[selectedPayment] ?? Banknote;

  /** `registerReady`: la caja se acaba de abrir desde el TPV (el estado aún no lo sabe). */
  const handleCheckout = async (opts: { registerReady?: boolean } = {}) => {
    if (cart.length === 0 || isCreating) return;
    const method = paymentMethod;
    const usesCash = method === 'cash' || method === 'mixed';
    if (split?.problem) {
      toast.error(split.problem);
      return;
    }
    // Sin caja abierta no se cobra, con ninguna forma de pago (antes de descontar nada de una
    // tarjeta regalo). Primero se mira de nuevo: puede que otro equipo la haya abierto.
    if (!openSession && !opts.registerReady) {
      const current = await refreshRegister();
      if (!current) {
        askToOpenRegister(true);
        return;
      }
    }
    if (usesCash && cashShortfall) {
      toast.error('El efectivo entregado es menor que el total');
      return;
    }
    // Con dependientes con PIN, la venta va a nombre de quien la hace: si hay una persona
    // conectada se usa esa, si hay varias se pregunta y si no hay nadie se pide el PIN.
    const pick = await sellerSession.chooseSeller('la venta');
    if (pick.cancelled) return;
    const seller = pick.seller;
    // Descuento por encima del máximo de quien vende: lo autoriza un encargado con su PIN.
    const pct = discountPct(discountValue, total);
    let authorizationId: string | null = null;
    if (pct > 0 && !sellerSession.can(seller, 'discount', pct)) {
      authorizationId = await sellerSession.authorize('discount', 'la venta', pct);
      if (!authorizationId) return;
    }
    const snapshot = cart.map((item) => {
      const key = item.variant_id ?? item.product_id;
      const disc = lineDiscountValue(key, item.total);
      return { ...item, total: round2(item.total - disc) };
    });

    // Tarjeta regalo: se descuenta en Shopify antes de guardar la venta. La clave hace que, si
    // se repite el cobro (se cortó la conexión), no se descuente dos veces.
    let charge: GiftCardCharge | null = null;
    if (giftCard && giftAmount > 0 && activeBusiness?.id) {
      giftKeyRef.current ??= newGiftCardKey();
      try {
        charge = await debitGiftCard(activeBusiness.id, { cardId: giftCard.id, amount: giftAmount, key: giftKeyRef.current });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'No se pudo descontar de la tarjeta regalo';
        // Sin respuesta de Shopify se reintenta con la misma clave; con un error claro, con otra.
        if (!/no ha respondido/i.test(message)) giftKeyRef.current = null;
        toast.error(message);
        return;
      }
    }
    const restPayments = split
      ? mixedPayments(split)
      : dueTotal > 0 ? [{ method: selectedPayment, amount: dueTotal }] : [];
    const payments = charge
      ? [{ method: 'gift_card', amount: giftAmount, charge_id: charge.charge_id }, ...restPayments]
      : split ? mixedPayments(split) : null;
    const saleMethod = charge ? (dueTotal > 0 ? 'mixed' : 'gift_card') : method;

    let failure = '';
    const result = await createSale({
      payment_method: saleMethod,
      client_id: client?.id ?? null,
      items: snapshot,
      notes: notes.trim() || undefined,
      subtotal,
      tax,
      total,
      discount: discountValue,
      tip,
      cash_received: usesCash ? cashReceived : null,
      change_given: change !== null && change >= 0 ? change : null,
      register_session_id: openSession?.id ?? null,
      seller_session_id: seller?.sessionId ?? null,
      authorization_id: authorizationId,
      voucher_code: voucherAmount > 0 ? voucher?.code ?? null : null,
      voucher_amount: voucherAmount > 0 ? voucherAmount : null,
      payments,
    }, { onError: (m) => { failure = m; } });

    if (!result && charge && activeBusiness?.id) {
      // La venta no se guardó: se devuelve el saldo a la tarjeta. Si tampoco se puede, queda en
      // «Cobros de tarjeta regalo sin venta» para un administrador.
      try {
        await voidGiftCardDebit(activeBusiness.id, charge.charge_id);
        toast.info('No se cobró la venta: el saldo ha vuelto a la tarjeta regalo.');
      } catch {
        toast.error('La venta no se guardó y no se pudo devolver el saldo a la tarjeta regalo: avisa a un encargado.');
      }
      giftKeyRef.current = null;
    }

    if (!result && isRegisterClosedError(failure)) {
      // La caja se cerró en otro equipo: se recarga y, si no hay otra abierta, se ofrece abrirla.
      // El carrito sigue intacto.
      const current = await refreshRegister();
      if (current) toast.info('La caja ha cambiado en otro equipo. Vuelve a pulsar «Cobrar».');
      else askToOpenRegister(true);
    }

    if (!result && seller && isSellerSessionError(failure)) {
      // La sesión ya no vale (caducada o cerrada en otro sitio): fuera de la lista;
      // al volver a cobrar se preguntará de nuevo.
      sellerSession.dropSession(seller.sessionId);
    }

    if (result) {
      setTicket({
        saleNumber: result.sale_number,
        items: snapshot,
        subtotal,
        tax,
        taxRate,
        // La tarjeta regalo es una forma de pago (no rebaja el total, a diferencia del vale).
        total: round2(dueTotal + giftAmount),
        paymentMethod: method,
        createdAt: new Date(),
        originalTotals: Object.fromEntries(cart.map((i) => [i.variant_id ?? i.product_id, i.total])),
        tip,
        cashReceived: usesCash ? cashReceived : null,
        change: change !== null && change >= 0 ? change : null,
        notes: notes.trim() || null,
        cashier: seller?.name ?? null,
        saleId: result.id,
        clientName: client?.name ?? null,
        clientCanEmail: canEmailReceipt(client),
        payments: charge
          ? [
            { method: 'gift_card', amount: giftAmount, last: charge.last_characters, balanceLeft: charge.balance_after },
            ...restPayments,
          ]
          : split ? mixedPayments(split) : null,
        voucherPaid: voucher && voucherAmount > 0
          ? { code: voucher.code, amount: voucherAmount, balanceLeft: round2(voucher.balance - voucherAmount) }
          : null,
      });
      setTicketOpen(true);
      if (change !== null && change > 0) {
        toast.success(`Cambio a devolver: ${change.toFixed(2)} €`);
      }
      giftKeyRef.current = null;
      clearCart();
      setSelectedPayment(defaultPayment);
      refreshProducts();
      refreshRegister();
      barcodeRef.current?.focus();
    }
  };

  /** Abre la caja desde el TPV (con el PIN de quien abre) y, si venía de «Cobrar», sigue. */
  const openRegisterFromPos = async (amount: number, thenCheckout: boolean) => {
    const pick = await sellerSession.chooseSeller('la apertura de caja');
    if (pick.cancelled) return;
    const ok = await openRegister(amount, { sellerSessionId: pick.seller?.sessionId ?? null, okIfAlreadyOpen: true });
    if (!ok) {
      if (pick.seller) sellerSession.dropSession(pick.seller.sessionId);
      return;
    }
    if (thenCheckout) await handleCheckout({ registerReady: true });
  };

  return (
    <>
      <SellerBar />
      {!openSession ? (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-2.5 text-sm text-amber-600 dark:text-amber-400">
          <span>No hay caja abierta. Ábrela para poder cobrar.</span>
          <Button size="sm" variant="outline" className="h-8" onClick={() => askToOpenRegister(false)}>
            Abrir caja
          </Button>
        </div>
      ) : (
        <CashRegisterStaleBanner openedAt={openSession.opened_at} onGoToRegister={onGoToRegister} />
      )}

      {/* Top search bar */}
      <div className="flex flex-col lg:flex-row gap-3 mb-3">
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
          <Input
            placeholder="Buscar producto"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="pl-9 h-11"
          />
          {searchQuery && (
            <button
              onClick={() => setSearchQuery('')}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              aria-label="Limpiar búsqueda"
            >
              <X className="w-4 h-4" />
            </button>
          )}

          {(searchResults.length > 0 || showVariosResult) && (
            <div className="absolute z-30 mt-1 w-full max-h-[60vh] overflow-y-auto rounded-lg border bg-popover shadow-lg">
              {showVariosResult && (
                <button
                  onClick={() => {
                    setSearchQuery('');
                    setVariosOpen(true);
                  }}
                  className="w-full flex items-center justify-between gap-3 px-3 py-2.5 text-left hover:bg-accent/60 transition-colors duration-100 ease-smooth"
                >
                  <div className="min-w-0">
                    <p className="text-sm font-medium truncate flex items-center gap-1.5">
                      <PenLine className="w-3.5 h-3.5" />
                      Varios
                    </p>
                    <p className="text-xs text-muted-foreground truncate">Línea libre: escribe la descripción y el precio</p>
                  </div>
                </button>
              )}
              {searchResults.map((hit) => {
                const { product, variant } = hit;
                return (
                  <button
                    key={variant?.id ?? product.id}
                    onClick={() => handleSearchHitClick(hit)}
                    className="w-full flex items-center justify-between gap-3 px-3 py-2.5 text-left hover:bg-accent/60 transition-colors duration-100 ease-smooth"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-medium truncate">
                        {variant ? `${product.name} · ${variant.name}` : product.name}
                        {!product.is_active && <InactiveBadge className="ml-2" />}
                      </p>
                      <p className="text-xs text-muted-foreground truncate">
                        {[variant ? variant.sku ?? variant.barcode : product.sku, product.category]
                          .filter(Boolean)
                          .join(' · ')}
                        {variant && ` · Stock: ${variant.stock_quantity}`}
                      </p>
                    </div>
                    <PromoPrice
                      className="text-sm font-semibold shrink-0"
                      price={variant?.price ?? product.price}
                      listPrice={catalogCompareAt(product, variant)}
                    />
                  </button>
                );
              })}
              {searchHits.length > searchResults.length && (
                <button
                  onClick={() => setShowCatalog(true)}
                  className="w-full px-3 py-2.5 text-left text-sm font-medium text-primary border-t hover:bg-accent/60 transition-colors duration-100 ease-smooth"
                >
                  Ver los {searchHits.length} resultados en el catálogo
                </button>
              )}
            </div>
          )}
        </div>

        <form onSubmit={handleBarcodeSubmit} className="relative lg:w-72">
          <ScanLine className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-primary" />
          <Input
            ref={barcodeRef}
            placeholder="Escanear código"
            value={barcode}
            onChange={(e) => setBarcode(e.target.value)}
            className="pl-9 h-11"
            autoFocus
          />
        </form>

        <Button
          type="button"
          variant="outline"
          className="h-11 shrink-0 gap-2"
          onClick={() => setVariosOpen(true)}
        >
          <PenLine className="w-4 h-4" />
          Varios
        </Button>

        <Button
          type="button"
          variant={showCatalog ? 'default' : 'outline'}
          size="icon"
          className="h-11 w-11 shrink-0"
          onClick={() => setShowCatalog((v) => !v)}
          aria-label="Ver catálogo"
        >
          <LayoutGrid className="w-4 h-4" />
        </Button>
      </div>

      <div
        ref={layoutRef}
        className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_340px] xl:grid-rows-[minmax(0,1fr)_auto]"
        style={fitHeight ? { height: fitHeight } : undefined}
      >
        {/* Ticket lines */}
        <Card className="flex flex-col overflow-hidden min-h-[420px] xl:min-h-0 xl:row-span-2">
          <div className="grid grid-cols-[72px_1fr_110px_100px_40px] items-center gap-2 px-4 py-3 border-b text-xs font-medium text-muted-foreground">
            <span>Uds.</span>
            <span>Producto</span>
            <span className="text-right">Descuento</span>
            <span className="text-right">Precio</span>
            <span />
          </div>

          <ScrollArea className="flex-1">
            {cart.length === 0 ? (
              <p className="text-center text-sm text-muted-foreground py-16">
                Busca o escanea un producto para empezar la venta
              </p>
            ) : (
              <div className="divide-y">
                {cart.map((item) => {
                  const key = item.variant_id ?? item.product_id;
                  const disc = lineDiscountValue(key, item.total);
                  return (
                    <div
                      key={key}
                      className="grid grid-cols-[72px_1fr_110px_100px_40px] items-center gap-2 px-4 py-3"
                    >
                      <div className="flex items-center rounded-md border overflow-hidden">
                        <button
                          onClick={() => updateQuantity(key, -1)}
                          className="px-1.5 py-1.5 hover:bg-accent transition-colors duration-100 ease-smooth"
                          aria-label="Restar unidad"
                        >
                          <Minus className="w-3 h-3" />
                        </button>
                        <span className="flex-1 text-center text-sm font-medium">{item.quantity}</span>
                        <button
                          onClick={() => updateQuantity(key, 1)}
                          className="px-1.5 py-1.5 hover:bg-accent transition-colors duration-100 ease-smooth"
                          aria-label="Sumar unidad"
                        >
                          <Plus className="w-3 h-3" />
                        </button>
                      </div>

                      <div className="min-w-0">
                        <p className="text-sm font-medium truncate">{item.product_name}</p>
                        <p className="text-xs text-muted-foreground">
                          {item.unit_price.toFixed(2)} € c/u
                          {item.compare_at_price ? (
                            <>
                              {' · antes '}
                              <span className="line-through">{item.compare_at_price.toFixed(2)} €</span>
                              <span className="ml-1 font-medium text-emerald-700 dark:text-emerald-400">
                                −{promoPct(item.unit_price, item.compare_at_price)} %
                              </span>
                            </>
                          ) : null}
                        </p>
                        {item.compare_at_price && disc > 0 ? (
                          <p className="text-xs text-amber-700 dark:text-amber-500">
                            Ya rebajado un {promoPct(item.unit_price, item.compare_at_price)} %: este descuento se suma
                          </p>
                        ) : null}
                      </div>

                      <div className="flex items-center gap-1 justify-end">
                        {lineDiscounts[key]?.mode === 'price' ? (
                          <button
                            type="button"
                            className="text-xs tabular-nums text-muted-foreground hover:text-destructive"
                            title="Quitar el precio final"
                            onClick={() => dropLineDiscount(key)}
                          >
                            −{lineDiscountPct(item.total, disc).toFixed(2).replace('.', ',')} %
                          </button>
                        ) : (
                          <>
                            <Input
                              inputMode="decimal"
                              placeholder="0"
                              aria-label={`Descuento de ${item.product_name}`}
                              value={lineDiscounts[key]?.value ?? ''}
                              onChange={(e) =>
                                setLineDiscount(key, { mode: lineDiscounts[key]?.mode ?? 'pct', value: e.target.value })
                              }
                              className="h-8 w-16 text-right"
                            />
                            <button
                              type="button"
                              className="w-5 text-xs font-medium text-muted-foreground hover:text-foreground"
                              title={lineDiscounts[key]?.mode === 'eur' ? 'Descuento en €: pasar a %' : 'Descuento en %: pasar a €'}
                              onClick={() =>
                                setLineDiscount(key, { mode: lineDiscounts[key]?.mode === 'eur' ? 'pct' : 'eur', value: '' })
                              }
                            >
                              {lineDiscounts[key]?.mode === 'eur' ? '€' : '%'}
                            </button>
                          </>
                        )}
                      </div>

                      {priceEdit?.key === key ? (
                        <Input
                          autoFocus
                          inputMode="decimal"
                          aria-label={`Precio final de ${item.product_name}`}
                          value={priceEdit.draft}
                          onChange={(e) => setPriceEdit({ key, draft: e.target.value })}
                          onFocus={(e) => e.target.select()}
                          onBlur={() => commitPriceEdit(key, item.total)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              commitPriceEdit(key, item.total);
                              barcodeRef.current?.focus();
                            } else if (e.key === 'Escape') {
                              setPriceEdit(null);
                            }
                          }}
                          className="h-8 w-full text-right"
                        />
                      ) : (
                        <button
                          type="button"
                          className="rounded px-1 text-right transition-colors duration-100 ease-smooth hover:bg-accent"
                          title="Escribir el precio final de la línea"
                          onClick={() => setPriceEdit({ key, draft: (item.total - disc).toFixed(2).replace('.', ',') })}
                        >
                          {disc > 0 && (
                            <span className="block text-xs tabular-nums text-muted-foreground line-through">
                              {item.total.toFixed(2)} €
                            </span>
                          )}
                          <span className="text-sm font-semibold tabular-nums">{(item.total - disc).toFixed(2)} €</span>
                        </button>
                      )}

                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button variant="ghost" size="icon" className="h-8 w-8">
                            <MoreVertical className="w-4 h-4" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem
                            className="text-destructive"
                            onClick={() => removeFromCart(key)}
                          >
                            <Trash2 className="w-4 h-4 mr-2" />
                            Quitar de la venta
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  );
                })}
              </div>
            )}

            {showCatalog && (
              <div className="border-t p-4 space-y-3">
                {categories.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    <Badge
                      variant={categoryFilter === null ? 'default' : 'outline'}
                      className="cursor-pointer"
                      onClick={() => setCategoryFilter(null)}
                    >
                      Todas
                    </Badge>
                    {categories.map((cat) => (
                      <Badge
                        key={cat}
                        variant={categoryFilter === cat ? 'default' : 'outline'}
                        className="cursor-pointer"
                        onClick={() => setCategoryFilter(cat === categoryFilter ? null : cat)}
                      >
                        {cat}
                      </Badge>
                    ))}
                  </div>
                )}

                {productsLoading ? (
                  <div className="flex items-center justify-center py-6">
                    <div className="animate-spin w-6 h-6 border-4 border-primary border-t-transparent rounded-full" />
                  </div>
                ) : (
                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2">
                    {filteredProducts.map((product) => (
                      <button
                        key={product.id}
                        onClick={() => handleProductClick(product)}
                        className="p-3 rounded-lg border bg-card hover:bg-accent/50 transition-[background-color,transform] duration-100 ease-smooth active:scale-[0.98] text-left"
                      >
                        <p className="font-medium text-sm truncate">{product.name}</p>
                        <p className="text-primary font-semibold">
                          <PromoPrice price={product.price} listPrice={catalogCompareAt(product)} showPct={false} />
                          {product.unit && (
                            <span className="text-xs text-muted-foreground"> / {product.unit}</span>
                          )}
                        </p>
                        <div className="flex flex-wrap gap-1 mt-1">
                          {!product.is_active && <InactiveBadge />}
                          {product.variants.length > 0 && (
                            <Badge variant="outline" className="text-xs gap-1">
                              <Layers className="w-3 h-3" />
                              {product.variants.length}
                            </Badge>
                          )}
                          {product.track_inventory && product.variants.length === 0 && (
                            <Badge
                              variant={product.stock_quantity > 0 ? 'secondary' : 'destructive'}
                              className="text-xs"
                            >
                              Stock: {product.stock_quantity}
                            </Badge>
                          )}
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </ScrollArea>

          <div className="border-t p-3">
            <Input
              placeholder="Notas o comentarios"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              className="border-0 shadow-none focus-visible:ring-0 px-1"
            />
          </div>
        </Card>

        {/* Receipt summary: si no cabe, hace scroll el recibo y no la página. */}
        <div className="flex flex-col gap-3 xl:min-h-0 xl:overflow-y-auto">
          <Card className="p-4">
            <div className="flex items-baseline justify-between">
              <h3 className="text-lg font-semibold">Recibo</h3>
              {cart.length > 0 && (
                <button
                  className="text-xs text-muted-foreground hover:text-destructive transition-colors duration-100 ease-smooth"
                  onClick={clearCart}
                >
                  Vaciar
                </button>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              {itemCount} {itemCount === 1 ? 'producto' : 'productos'}
            </p>

            <PosClientPicker value={client} onChange={setClient} className="mt-3" />

            <Separator className="my-3" />

            <button
              className="w-full flex items-center justify-between text-sm"
              onClick={() => setBreakdownOpen((v) => !v)}
            >
              <span className="flex items-center gap-1 text-muted-foreground">
                {breakdownOpen ? (
                  <ChevronDown className="w-3.5 h-3.5" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5" />
                )}
                Subtotal (IVA incl.)
              </span>
              <span>{total.toFixed(2)} €</span>
            </button>

            {breakdownOpen && (
              <div className="mt-2 space-y-1.5 text-sm pl-5">
                <div className="flex justify-between text-muted-foreground">
                  <span>Bruto</span>
                  <span>{grossSubtotal.toFixed(2)} €</span>
                </div>
                {discountValue > 0 && (
                  <div className="flex justify-between text-destructive">
                    <span>Descuentos</span>
                    <span>-{discountValue.toFixed(2)} €</span>
                  </div>
                )}
                <div className="flex justify-between text-muted-foreground">
                  <span>Base imponible</span>
                  <span>{subtotal.toFixed(2)} €</span>
                </div>
                <div className="flex justify-between text-muted-foreground">
                  <span>IVA ({taxRate}%) incluido</span>
                  <span>{tax.toFixed(2)} €</span>
                </div>
                {tip > 0 && (
                  <div className="flex justify-between text-muted-foreground">
                    <span>Propina</span>
                    <span>{tip.toFixed(2)} €</span>
                  </div>
                )}
              </div>
            )}

            <Separator className="my-3" />

            {voucher && voucherAmount > 0 ? (
              <div className="mb-2 flex items-center justify-between rounded-lg bg-primary/10 px-3 py-2 text-sm">
                <span className="flex items-center gap-1.5">
                  <Ticket className="w-4 h-4" />
                  Vale {voucher.code}
                </span>
                <span className="flex items-center gap-2">
                  <span className="font-semibold">-{voucherAmount.toFixed(2)} €</span>
                  <button
                    type="button"
                    className="text-muted-foreground hover:text-destructive"
                    aria-label="Quitar el vale"
                    onClick={() => setVoucher(null)}
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </span>
              </div>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="mb-2 w-full"
                disabled={total <= 0 || !!giftCard}
                title={giftCard ? 'No se puede usar un vale con una tarjeta regalo' : undefined}
                onClick={() => setVoucherOpen(true)}
              >
                <Ticket className="w-4 h-4 mr-1.5" />
                Pagar con vale
              </Button>
            )}

            {giftCard && giftAmount > 0 ? (
              <div className="mb-2 flex items-center justify-between rounded-lg bg-primary/10 px-3 py-2 text-sm">
                <span className="flex items-center gap-1.5">
                  <Gift className="w-4 h-4" />
                  Tarjeta regalo {maskedGiftCard(giftCard.last)}
                </span>
                <span className="flex items-center gap-2">
                  <span className="font-semibold">-{giftAmount.toFixed(2)} €</span>
                  <button
                    type="button"
                    className="text-muted-foreground hover:text-destructive"
                    aria-label="Quitar la tarjeta regalo"
                    onClick={() => setGiftCard(null)}
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </span>
              </div>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="mb-2 w-full"
                disabled={total <= 0 || voucherAmount > 0}
                title={voucherAmount > 0 ? 'No se puede usar una tarjeta regalo con un vale' : undefined}
                onClick={() => setGiftOpen(true)}
              >
                <Gift className="w-4 h-4 mr-1.5" />
                Tarjeta regalo
              </Button>
            )}

            <div className="flex justify-between text-xl font-bold">
              <span>{voucherAmount > 0 || giftAmount > 0 ? 'Resto a pagar' : 'Total'}</span>
              <span>{dueTotal.toFixed(2)} €</span>
            </div>
            {/* Método de pago: se elige antes de cobrar (no hace falta si el vale lo paga todo). */}
            {!paidByVoucher && !paidByGift && (
            <div
              className="mt-3 grid gap-2"
              style={{ gridTemplateColumns: `repeat(${payOptions.length || 1}, minmax(0, 1fr))` }}
              role="radiogroup"
              aria-label="Método de pago"
            >
              {payOptions.map((method) => {
                const Icon = PAYMENT_ICONS[method] ?? Banknote;
                const active = method === selectedPayment;
                return (
                  <Button
                    key={method}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    variant={active ? 'default' : 'outline'}
                    className="h-11"
                    onClick={() => setSelectedPayment(method)}
                  >
                    <Icon className="w-4 h-4 mr-1.5" />
                    {PAYMENT_LABELS[method] ?? method}
                  </Button>
                );
              })}
            </div>
            )}

            {isMixed && split && (
              <div className="mt-3 space-y-2">
                <Label htmlFor="pos-card-part" className="text-xs text-muted-foreground">
                  Con tarjeta (lo que marca el datáfono)
                </Label>
                <Input
                  id="pos-card-part"
                  inputMode="decimal"
                  placeholder="0,00"
                  value={cardPart}
                  onChange={(e) => setCardPart(e.target.value)}
                  className="h-11 text-lg"
                  autoFocus
                />
                <div className="flex items-baseline justify-between rounded-lg bg-muted px-3 py-2 text-sm">
                  <span className="font-medium">En efectivo</span>
                  <span className="text-lg font-semibold">{split.cash.toFixed(2)} €</span>
                </div>
                {split.problem && cardPart.trim() !== '' && (
                  <p className="text-xs text-destructive">{split.problem}</p>
                )}
              </div>
            )}

            {isCash && (
              <div className="mt-3 space-y-2">
                <Label htmlFor="pos-cash" className="text-xs text-muted-foreground">
                  {isMixed ? 'Entregado en efectivo' : 'Entregado'}
                </Label>
                <Input
                  id="pos-cash"
                  inputMode="decimal"
                  placeholder={`${cashDue.toFixed(2)} (exacto)`}
                  value={cashInput}
                  onChange={(e) => setCashInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleCheckout();
                    }
                  }}
                  className="h-11 text-lg"
                />
                {cashDue > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {quickCashAmounts(cashDue).map((amount, i) => (
                      <Button
                        key={amount}
                        type="button"
                        size="sm"
                        variant="secondary"
                        onClick={() => setCashInput(amount.toFixed(2))}
                      >
                        {i === 0 ? 'Exacto' : `${amount} €`}
                      </Button>
                    ))}
                  </div>
                )}
                <div
                  className={cn(
                    'flex items-baseline justify-between rounded-lg px-3 py-2',
                    cashShortfall ? 'bg-destructive/10 text-destructive' : 'bg-primary/10',
                  )}
                  aria-live="polite"
                >
                  <span className="text-sm font-medium">{cashShortfall ? 'Faltan' : 'Cambio'}</span>
                  <span className="text-2xl font-bold">
                    {change === null ? '0.00' : Math.abs(change).toFixed(2)} €
                  </span>
                </div>
              </div>
            )}

            {profile.tipEnabled && (
              <div className="mt-3">
                <Label className="text-xs text-muted-foreground">Propina</Label>
                <Input
                  type="number"
                  min={0}
                  step="0.01"
                  placeholder="0.00"
                  value={tipInput}
                  onChange={(e) => setTipInput(e.target.value)}
                  className="h-9"
                />
              </div>
            )}
          </Card>
        </div>

        {/* Cobro: un solo botón con el método elegido, siempre a la vista. */}
        <div className="sticky bottom-0 z-20 -mt-4 bg-background/95 py-3 backdrop-blur-sm xl:mt-0 xl:py-0">
          <Button
            size="lg"
            className="h-14 w-full text-base"
            disabled={cart.length === 0 || isCreating || (isCash && (!openSession || cashShortfall)) || !!split?.problem}
            onClick={() => void handleCheckout()}
          >
            <PayIcon className="w-5 h-5 mr-2" />
            {isCreating
              ? 'Procesando...'
              : paidByVoucher
                ? `Cobrar con vale · ${voucherAmount.toFixed(2)} €`
                : paidByGift
                  ? `Cobrar con tarjeta regalo · ${giftAmount.toFixed(2)} €`
                : split && !split.problem
                  ? `Cobrar ${dueTotal.toFixed(2)} € · Tarjeta ${split.card.toFixed(2)} + Efectivo ${split.cash.toFixed(2)}`
                  : `Cobrar ${dueTotal.toFixed(2)} € · ${PAYMENT_LABELS[selectedPayment] ?? selectedPayment}`}
          </Button>
        </div>
      </div>

      <OpenRegisterDialog
        open={openAsk}
        onOpenChange={setOpenAsk}
        lastKeep={suggestedOpening(registerHistory[0])}
        forCheckout={openAskForCheckout}
        isWorking={registerWorking}
        onConfirm={(amount) => void openRegisterFromPos(amount, openAskForCheckout)}
      />
      <GiftCardDialog
        open={giftOpen}
        onOpenChange={(o) => {
          setGiftOpen(o);
          if (!o) barcodeRef.current?.focus();
        }}
        total={total}
        onApply={setGiftCard}
      />
      <VoucherDialog
        open={voucherOpen}
        onOpenChange={(o) => {
          setVoucherOpen(o);
          if (!o) barcodeRef.current?.focus();
        }}
        total={total}
        onApply={setVoucher}
      />

      {/* Variant picker */}
      <VariosDialog
        open={variosOpen}
        onOpenChange={(o) => {
          setVariosOpen(o);
          if (!o) barcodeRef.current?.focus();
        }}
        onAdd={(item) => setCart((prev) => [...prev, item])}
      />

      <Dialog open={!!variantProduct} onOpenChange={(o) => !o && setVariantProduct(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Elige una opción · {variantProduct?.name}</DialogTitle>
            {variantProduct && !variantProduct.is_active && (
              <p className="text-sm text-muted-foreground">
                <InactiveBadge className="mr-1.5" />
                No está activo en Shopify: se vende en tienda, pero no sale en la web.
              </p>
            )}
          </DialogHeader>
          <div className="grid grid-cols-2 gap-2 max-h-[50vh] overflow-y-auto">
            {variantProduct?.variants.map((variant) => (
              <button
                key={variant.id}
                disabled={variant.stock_quantity <= 0}
                onClick={() => {
                  pushToCart(variantProduct, variant);
                  setVariantProduct(null);
                }}
                className="p-3 rounded-lg border bg-card hover:bg-accent/50 transition-[background-color,transform] duration-100 ease-smooth active:scale-[0.98] disabled:opacity-40 disabled:cursor-not-allowed text-left"
              >
                <p className="font-medium text-sm">{variant.name}</p>
                <p className="text-primary font-semibold text-sm">
                  <PromoPrice
                    price={variant.price ?? variantProduct.price}
                    listPrice={catalogCompareAt(variantProduct, variant)}
                    showPct={false}
                  />
                </p>
                <Badge
                  variant={variant.stock_quantity > 0 ? 'secondary' : 'destructive'}
                  className="mt-1 text-xs"
                >
                  Stock: {variant.stock_quantity}
                </Badge>
              </button>
            ))}
          </div>
        </DialogContent>
      </Dialog>

      <SaleTicketDialog open={ticketOpen} onOpenChange={setTicketOpen} ticket={ticket} />
    </>
  );
}

/** Producto inactivo en Shopify (borrador o archivado) que aún tiene stock en la tienda. */
function InactiveBadge({ className }: { className?: string }) {
  return (
    <Badge variant="outline" className={cn('text-xs font-normal text-muted-foreground', className)}>
      Inactivo en Shopify
    </Badge>
  );
}
