import { useCallback, useEffect, useMemo, useState } from 'react';
import { format } from 'date-fns';
import { es } from 'date-fns/locale';
import {
  ArrowLeftRight, Receipt, CreditCard, Banknote, FileText, Gift, Globe, Mail, PencilLine, Printer, RefreshCw, RotateCcw, ScanLine, SplitSquareHorizontal, X,
} from 'lucide-react';
import { toast } from 'sonner';
import { Input } from '@/components/ui/input';
import { normalizeTicketCode, pymovaTicketCode, stockagileTicketCode } from '@/lib/ticketCode';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { GiftCardPendingCard } from './GiftCardPendingCard';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useRetailSales, type SaleWithClient } from '@/hooks/useRetailSales';
import { useSaleReturns, type SaleReturn } from '@/hooks/useSaleReturns';
import { ReturnDialog } from './ReturnDialog';
import { ExchangeDialog } from './ExchangeDialog';
import { WebExchangeDialog } from './WebExchangeDialog';
import { findWebOrder, type FoundWebOrder } from '@/hooks/useWebSizeExchange';
import { webOrderNumberCandidates } from '@/lib/cambioTallaWeb';
import { RefundTicketDialog } from './RefundTicketDialog';
import { SendReceiptDialog } from './SendReceiptDialog';
import { SaleReprintDialog } from './SaleReprintDialog';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { CorrectSaleDialog, type SaleToCorrect } from './CorrectSaleDialog';
import { useCorrectedSales } from '@/hooks/useSaleCorrections';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useSellerSession } from '@/contexts/SellerSessionContext';
import { useRoleAccess } from '@/hooks/useRoleAccess';
import { useQueryClient } from '@tanstack/react-query';
import { useBusiness } from '@/contexts/BusinessContext';
import { fetchInvoiceDocument, useSaleInvoices } from '@/hooks/useInvoiceTicket';
import { InvoiceFromSaleDialog, type SaleToInvoice } from '@/components/invoices/InvoiceFromSaleDialog';
import { printInvoice } from '@/lib/invoiceDoc';
import { isSellerSessionError } from '@/lib/sellerSession';

const ALL_SELLERS = '__all__';
const NO_SELLER = '__none__';

interface SalesHistoryProps {
  /** Lo que se escribe en el buscador, para filtrar también otros historiales (Stockagile). */
  onQueryChange?: (query: string) => void;
  /** Busca el ticket en otro historial si no es de PYMOVA; true si lo encuentra. */
  searchElsewhere?: (query: string) => Promise<boolean>;
}

export function SalesHistory({ onQueryChange, searchElsewhere }: SalesHistoryProps = {}) {
  const { sales, isLoading, refreshSales, findSaleByTicket } = useRetailSales();
  const [query, setQueryState] = useState('');
  const [found, setFound] = useState<SaleWithClient | null>(null);
  const [foundElsewhere, setFoundElsewhere] = useState(false);
  /** 0073: pedido web de Shopify encontrado por su número, para cambiar talla en la tienda. */
  const [foundWeb, setFoundWeb] = useState<FoundWebOrder | null>(null);
  const [webExchange, setWebExchange] = useState<FoundWebOrder | null>(null);
  const [searching, setSearching] = useState(false);
  const setQuery = (q: string) => {
    setQueryState(q);
    onQueryChange?.(q);
  };
  const sellerSession = useSellerSession();
  const { employees } = sellerSession;
  const { activeBusinessId } = useBusiness();
  const queryClient = useQueryClient();
  const { isAdmin } = useRoleAccess('admin');
  const [sellerFilter, setSellerFilter] = useState(ALL_SELLERS);
  /** Corregir ticket (0071): forma de pago, vendedor, cliente y notas. Sustituye a «Cambiar vendedor». */
  const [correct, setCorrect] = useState<SaleToCorrect | null>(null);
  const [onlyCorrected, setOnlyCorrected] = useState(false);
  const [emailFor, setEmailFor] = useState<{ id: string; number: string } | null>(null);
  const [reprintId, setReprintId] = useState<string | null>(null);
  const closeReprint = useCallback(() => setReprintId(null), []);
  const sellerName = (id: string | null | undefined) => (id ? (employees.find((e) => e.id === id)?.name ?? '—') : '—');

  // Mientras se escribe, se filtran las ventas cargadas; con Intro (lo que manda el
  // lector de códigos de barras) se busca el ticket exacto, aunque sea antiguo.
  const filteredSales = useMemo(() => {
    if (found) return [found];
    const bySeller =
      sellerFilter === ALL_SELLERS
        ? sales
        : sales.filter((s) => (sellerFilter === NO_SELLER ? !s.seller_employee_id : s.seller_employee_id === sellerFilter));
    const q = query.trim().toUpperCase();
    if (!q) return bySeller;
    const code = normalizeTicketCode(q);
    return bySeller.filter((s) => s.sale_number.includes(q) || (code !== null && s.sale_number === code));
  }, [sales, query, found, sellerFilter]);
  // Tickets corregidos (0071): etiqueta «Corregido» y filtro.
  const corrected = useCorrectedSales(filteredSales.map((s) => s.id)).data;
  const visibleSales = useMemo(
    () => (onlyCorrected && !found ? filteredSales.filter((s) => corrected?.has(s.id)) : filteredSales),
    [filteredSales, onlyCorrected, corrected, found],
  );

  // Primero en PYMOVA (VTA-…, DEV-…); después, un pedido de la web (#1T…); y si es un número de
  // Stockagile (VT…), allí.
  const searchTicket = async () => {
    const code = pymovaTicketCode(query);
    const other = searchElsewhere ? stockagileTicketCode(query) : null;
    const web = webOrderNumberCandidates(query).length > 0;
    if (!code && !other && !web) {
      toast.error('No es un número de ticket ni de pedido válido');
      return;
    }
    setFoundElsewhere(false);
    setFoundWeb(null);
    if (code) {
      const local = sales.find((s) => s.sale_number === code);
      if (local) {
        setFound(local);
        setQuery(code);
        return;
      }
      setSearching(true);
      const sale = await findSaleByTicket(code);
      setSearching(false);
      if (sale) {
        setFound(sale);
        setQuery(code);
        return;
      }
    }
    if (web && activeBusinessId) {
      setSearching(true);
      const order = await findWebOrder(activeBusinessId, query);
      setSearching(false);
      if (order) {
        setFoundWeb(order);
        return;
      }
    }
    if (other && searchElsewhere) {
      setSearching(true);
      const ok = await searchElsewhere(query);
      setSearching(false);
      if (ok) {
        setFoundElsewhere(true);
        return;
      }
    }
    toast.error(code || other ? `No se encuentra el ticket ${code ?? other}` : 'No se encuentra ningún ticket ni pedido web con ese número');
  };

  const clearSearch = () => {
    setQuery('');
    setFound(null);
    setFoundElsewhere(false);
    setFoundWeb(null);
  };
  const { fetchReturns } = useSaleReturns();
  const [returns, setReturns] = useState<SaleReturn[]>([]);
  const [selectedSale, setSelectedSale] = useState<{ id: string; number: string } | null>(null);
  /** Cambiar en un paso (0070; 0075: también por otro artículo). */
  const [exchangeSale, setExchangeSale] = useState<{ id: string; number: string } | null>(null);
  // Ticket de abono abierto: recién registrado (se imprime solo) o reimpresión desde la lista.
  const [refundTicket, setRefundTicket] = useState<{ id: string; justCreated: boolean } | null>(null);

  // Facturas de canje (0068): la venta facturada enseña su número y ya no se devuelve aquí.
  const [toInvoice, setToInvoice] = useState<SaleToInvoice | null>(null);
  const saleInvoices = useSaleInvoices(visibleSales.map((s) => s.id)).data;
  const reprintInvoice = async (invoiceId: string) => {
    if (!activeBusinessId) return;
    let sessionId: string | null = null;
    if (!isAdmin) {
      const pick = await sellerSession.chooseSeller('reimprimir la factura');
      if (pick.cancelled) return;
      sessionId = pick.seller?.sessionId ?? null;
    }
    try {
      printInvoice(await fetchInvoiceDocument(activeBusinessId, invoiceId, sessionId), { copy: true });
    } catch (e) {
      const message = (e as { message?: string }).message ?? 'No se ha podido leer la factura';
      if (sessionId && isSellerSessionError(message)) sellerSession.dropSession(sessionId);
      toast.error(message);
    }
  };

  const loadReturns = useCallback(() => {
    fetchReturns().then(setReturns);
  }, [fetchReturns]);

  useEffect(() => {
    loadReturns();
  }, [loadReturns]);

  const returnedTotal = (saleId: string) =>
    returns.filter((r) => r.sale_id === saleId).reduce((sum, r) => sum + Number(r.total), 0);

  const getPaymentIcon = (method: string | null) => {
    switch (method) {
      case 'card':
        return <CreditCard className="w-4 h-4" />;
      case 'mixed':
        return <SplitSquareHorizontal className="w-4 h-4" />;
      case 'gift_card':
        return <Gift className="w-4 h-4" />;
      case 'exchange':
        return <ArrowLeftRight className="w-4 h-4" />;
      case 'cash':
      default:
        return <Banknote className="w-4 h-4" />;
    }
  };

  const getPaymentLabel = (method: string | null) => {
    switch (method) {
      case 'card':
        return 'Tarjeta';
      case 'cash':
        return 'Efectivo';
      case 'transfer':
        return 'Transferencia';
      case 'store_credit':
        return 'Vale';
      case 'mixed':
        return 'Mixto';
      case 'gift_card':
        return 'Tarjeta regalo';
      case 'exchange':
        return 'Cambio de talla';
      default:
        return method || 'N/A';
    }
  };

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between">
        <CardTitle className="flex items-center gap-2">
          <Receipt className="w-5 h-5" />
          Ventas en PYMOVA
        </CardTitle>
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            refreshSales();
            loadReturns();
          }}
        >
          <RefreshCw className="w-4 h-4 mr-2" />
          Actualizar
        </Button>
      </CardHeader>
      <CardContent>
        {isAdmin && <GiftCardPendingCard />}
        <div className="mb-4 flex flex-col gap-3 sm:flex-row">
        <div className="relative flex-1">
          <ScanLine className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setFound(null);
              setFoundElsewhere(false);
              setFoundWeb(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void searchTicket();
              } else if (e.key === 'Escape') {
                clearSearch();
              }
            }}
            placeholder={
              searchElsewhere
                ? 'Escanea el ticket o escribe su número (VTA-000123, pedido web #1T6560ES o, de Stockagile, VT2510383)'
                : 'Escanea el ticket o escribe su número (VTA-000123 o pedido web #1T6560ES)'
            }
            className="pl-9 pr-9"
            aria-label="Buscar ticket"
            disabled={searching}
          />
          {query && (
            <button
              type="button"
              onClick={clearSearch}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              aria-label="Limpiar búsqueda"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
        <Button
          variant={onlyCorrected ? 'secondary' : 'outline'}
          onClick={() => setOnlyCorrected((v) => !v)}
          aria-pressed={onlyCorrected}
          title="Ver solo los tickets corregidos"
        >
          <PencilLine className="w-4 h-4 mr-2" />
          Solo corregidos
        </Button>
        {employees.length > 0 && (
          <Select value={sellerFilter} onValueChange={setSellerFilter}>
            <SelectTrigger className="sm:w-56" aria-label="Filtrar por vendedor">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL_SELLERS}>Todos los vendedores</SelectItem>
              <SelectItem value={NO_SELLER}>Sin vendedor</SelectItem>
              {employees.map((e) => (
                <SelectItem key={e.id} value={e.id}>
                  {e.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        </div>
        {foundWeb && (
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3">
            <div className="min-w-0">
              <p className="flex items-center gap-2 font-medium">
                <Globe className="w-4 h-4 text-muted-foreground" />
                Pedido web {foundWeb.order_number}
              </p>
              <p className="text-sm text-muted-foreground">
                {foundWeb.customer_name || 'Cliente sin nombre'} · {format(new Date(foundWeb.created_at), 'dd/MM/yyyy', { locale: es })}
                {foundWeb.status === 'cancelled' ? ' · cancelado' : ''}
              </p>
              <p className="text-xs text-muted-foreground">
                Una devolución con dinero se hace en Shopify; aquí, solo el cambio (otra talla u otro artículo).
              </p>
            </div>
            <Button onClick={() => setWebExchange(foundWeb)} disabled={foundWeb.status === 'cancelled'}>
              <ArrowLeftRight className="w-4 h-4 mr-2" />
              Cambiar
            </Button>
          </div>
        )}
        {isLoading ? (
          <div className="flex items-center justify-center py-8">
            <div className="animate-spin w-6 h-6 border-4 border-primary border-t-transparent rounded-full" />
          </div>
        ) : visibleSales.length === 0 ? (
          <div className="text-center py-8 text-muted-foreground">
            <Receipt className="w-12 h-12 mx-auto mb-4 opacity-50" />
            <p>
              {foundWeb
                ? 'Es un pedido de la web: está arriba.'
                : foundElsewhere
                ? 'No es un ticket de PYMOVA: está en «Ventas de la tienda en Stockagile», más abajo.'
                : onlyCorrected
                  ? 'Ningún ticket de la lista está corregido.'
                  : query
                    ? 'Ningún ticket coincide. Pulsa Intro para buscarlo entre todos.'
                    : 'No hay ventas registradas'}
            </p>
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead># Venta</TableHead>
                <TableHead>Fecha</TableHead>
                <TableHead>Cliente</TableHead>
                <TableHead>Vendedor</TableHead>
                <TableHead>Método</TableHead>
                <TableHead className="text-right">Total</TableHead>
                <TableHead className="text-right">Acciones</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visibleSales.map((sale) => {
                const refunded = returnedTotal(sale.id);
                const invoice = saleInvoices?.get(sale.id);
                const fullyRefunded = refunded >= Number(sale.total) - 0.005;
                return (
                  <TableRow key={sale.id}>
                    <TableCell className="font-medium">
                      <div className="flex items-center gap-2">
                        {sale.sale_number}
                        {refunded > 0 && (
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <button type="button" aria-label="Devoluciones de esta venta">
                                <Badge variant="destructive" className="text-xs cursor-pointer">
                                  −{refunded.toFixed(2)} €
                                </Badge>
                              </button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="start">
                              <DropdownMenuLabel>Reimprimir abono</DropdownMenuLabel>
                              {returns
                                .filter((r) => r.sale_id === sale.id)
                                .map((r) => (
                                  <DropdownMenuItem
                                    key={r.id}
                                    onSelect={() => setRefundTicket({ id: r.id, justCreated: false })}
                                  >
                                    {r.return_number} · −{Number(r.total).toFixed(2)} €
                                  </DropdownMenuItem>
                                ))}
                            </DropdownMenuContent>
                          </DropdownMenu>
                        )}
                        {corrected?.has(sale.id) && (
                          <Badge
                            variant="outline"
                            className="text-xs"
                            title={`Corregido el ${format(new Date(corrected.get(sale.id) as string), 'dd/MM/yyyy HH:mm', { locale: es })}`}
                          >
                            Corregido
                          </Badge>
                        )}
                        {invoice && (
                          <button
                            type="button"
                            onClick={() => void reprintInvoice(invoice.invoice_id)}
                            aria-label={`Reimprimir la factura ${invoice.invoice_number}`}
                            title="Reimprimir la factura (copia)"
                          >
                            <Badge variant="secondary" className="cursor-pointer text-xs">
                              Facturada {invoice.invoice_number}
                            </Badge>
                          </button>
                        )}
                      </div>
                    </TableCell>
                    <TableCell>
                      {format(new Date(sale.created_at), 'dd MMM yyyy HH:mm', { locale: es })}
                    </TableCell>
                    <TableCell>
                      <Badge variant="outline">{sale.client_name}</Badge>
                    </TableCell>
                    <TableCell>{sellerName(sale.seller_employee_id)}</TableCell>
                    <TableCell>
                      <div className="flex items-center gap-2">
                        {getPaymentIcon(sale.payment_method)}
                        <span>{getPaymentLabel(sale.payment_method)}</span>
                      </div>
                    </TableCell>
                    <TableCell className="text-right font-semibold">
                      {Number(sale.total).toFixed(2)} €
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="flex justify-end gap-1">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setCorrect({ ...(sale as unknown as SaleToCorrect), client_name: sale.client_id ? sale.client_name : null })}
                          aria-label="Corregir ticket"
                          title="Corregir forma de pago, vendedor, cliente o notas"
                        >
                          <PencilLine className="w-4 h-4" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setReprintId(sale.id)}
                          aria-label="Reimprimir ticket"
                          title="Reimprimir ticket"
                        >
                          <Printer className="w-4 h-4" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setEmailFor({ id: sale.id, number: sale.sale_number })}
                          aria-label="Enviar ticket por correo"
                          title="Enviar ticket por correo"
                        >
                          <Mail className="w-4 h-4" />
                        </Button>
                        {!invoice && !fullyRefunded && (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() =>
                              setToInvoice({
                                id: sale.id,
                                number: sale.sale_number,
                                clientId: sale.client_id ?? null,
                                amount: Math.max(0, Number(sale.total) - refunded),
                              })
                            }
                            aria-label="Hacer factura de este ticket"
                            title="Hacer factura de este ticket"
                          >
                            <FileText className="w-4 h-4" />
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={!!invoice}
                          title={
                            invoice
                              ? `Tiene la factura ${invoice.invoice_number}: la devolución necesita una factura rectificativa, que aún no se puede hacer desde PYMOVA`
                              : undefined
                          }
                          onClick={() => setSelectedSale({ id: sale.id, number: sale.sale_number })}
                        >
                          <RotateCcw className="w-4 h-4 mr-2" />
                          Devolver
                        </Button>
                        {!fullyRefunded && (
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={!!invoice}
                            title={
                              invoice
                                ? `Tiene la factura ${invoice.invoice_number}: el cambio necesita una factura rectificativa, que aún no se puede hacer desde PYMOVA`
                                : 'Cambiar por otra talla u otro artículo'
                            }
                            onClick={() => setExchangeSale({ id: sale.id, number: sale.sale_number })}
                          >
                            <ArrowLeftRight className="w-4 h-4 mr-2" />
                            Cambiar
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </CardContent>

      <CorrectSaleDialog
        sale={correct}
        invoiced={!!(correct && saleInvoices?.get(correct.id))}
        onClose={() => setCorrect(null)}
        onCorrected={() => refreshSales()}
        onReprint={(id) => {
          setCorrect(null);
          setReprintId(id);
        }}
        onReturn={() => {
          if (correct) setSelectedSale({ id: correct.id, number: correct.sale_number });
          setCorrect(null);
        }}
        onExchange={() => {
          if (correct) setExchangeSale({ id: correct.id, number: correct.sale_number });
          setCorrect(null);
        }}
      />
      <ReturnDialog
        open={!!selectedSale}
        onOpenChange={(open) => !open && setSelectedSale(null)}
        saleId={selectedSale?.id ?? null}
        saleNumber={selectedSale?.number}
        onCompleted={() => {
          loadReturns();
          refreshSales();
        }}
        onReturned={(id) => setRefundTicket({ id, justCreated: true })}
      />
      <ExchangeDialog
        open={!!exchangeSale}
        onOpenChange={(open) => !open && setExchangeSale(null)}
        saleId={exchangeSale?.id ?? null}
        saleNumber={exchangeSale?.number}
        onCompleted={() => {
          loadReturns();
          refreshSales();
        }}
        onExchanged={(newSaleId) => setReprintId(newSaleId)}
      />
      <WebExchangeDialog
        open={!!webExchange}
        onOpenChange={(open) => !open && setWebExchange(null)}
        orderId={webExchange?.id ?? null}
        orderNumber={webExchange?.order_number}
        onExchanged={(newSaleId) => {
          loadReturns();
          refreshSales();
          setReprintId(newSaleId);
        }}
      />
      <SendReceiptDialog sale={emailFor} onClose={() => setEmailFor(null)} onClientChanged={() => refreshSales()} />
      <SaleReprintDialog saleId={reprintId} onClose={closeReprint} />
      <InvoiceFromSaleDialog
        sale={toInvoice}
        onClose={() => setToInvoice(null)}
        onIssued={() => {
          void queryClient.invalidateQueries({ queryKey: ['sale-invoices'] });
          refreshSales();
        }}
      />
      <RefundTicketDialog
        returnId={refundTicket?.id ?? null}
        justCreated={refundTicket?.justCreated}
        onClose={() => setRefundTicket(null)}
      />
    </Card>
  );
}
