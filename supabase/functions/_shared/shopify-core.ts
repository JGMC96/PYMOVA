// Núcleo puro de la integración con Shopify.
// Sin dependencias de Deno ni de Supabase: todo se inyecta.
// Esto permite ejecutar pruebas reales (token, 401, HMAC, paginación, inventario).

export const SHOPIFY_API_VERSION = '2026-07';

export const READ_SCOPES = [
  'read_products',
  'read_inventory',
  'read_locations',
  'read_orders',
  'read_customers',
  'read_fulfillments',
] as const;

/** Margen de seguridad para renovar el token antes de que caduque. */
export const RENEW_MARGIN_MS = 2 * 60 * 1000;

export class ShopifyError extends Error {
  status: number;
  missingScopes: string[];

  constructor(message: string, status = 500, missingScopes: string[] = []) {
    super(message);
    this.name = 'ShopifyError';
    this.status = status;
    this.missingScopes = missingScopes;
  }
}

export function normalizeShopDomain(domain: string): string {
  return domain.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
}


// ---------------------------------------------------------------------------
// HMAC de webhooks
// ---------------------------------------------------------------------------

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** Verifica la firma HMAC-SHA256 (base64) que envía Shopify en cada webhook. */
export async function verifyHmacSignature(
  secret: string,
  rawBody: string,
  headerValue: string | null,
): Promise<boolean> {
  if (!secret || !headerValue) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(rawBody));
  const expected = new Uint8Array(signature);

  let received: Uint8Array;
  try {
    const binary = atob(headerValue.trim());
    received = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  } catch {
    return false;
  }
  return timingSafeEqual(expected, received);
}

// ---------------------------------------------------------------------------
// Gestión de token (Client Credentials Grant)
// ---------------------------------------------------------------------------

export interface TokenRecord {
  token: string;
  scopes: string[];
  expiresAt: number | null;
}

export function isTokenUsable(record: TokenRecord | null, now = Date.now()): boolean {
  if (!record?.token) return false;
  if (!record.expiresAt) return true;
  return record.expiresAt - RENEW_MARGIN_MS > now;
}

export interface TokenManagerOptions {
  shop: string;
  clientId: string;
  clientSecret: string;
  fetchImpl?: typeof fetch;
  /** Carga el token persistido (base de datos). */
  load?: () => Promise<TokenRecord | null>;
  /** Persiste el token recién emitido. */
  persist?: (record: TokenRecord) => Promise<void>;
  now?: () => number;
}

export interface TokenManager {
  get(forceRefresh?: boolean): Promise<TokenRecord>;
  invalidate(): void;
}

export function createTokenManager(options: TokenManagerOptions): TokenManager {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => Date.now());
  let memory: TokenRecord | null = null;

  async function request(): Promise<TokenRecord> {
    const response = await fetchImpl(`https://${options.shop}/admin/oauth/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        grant_type: 'client_credentials',
        client_id: options.clientId,
        client_secret: options.clientSecret,
      }),
    });

    if (!response.ok) {
      await response.text().catch(() => '');
      throw new ShopifyError(
        response.status === 401 || response.status === 403
          ? 'Shopify ha rechazado las credenciales de la aplicación PYMOVA.'
          : `Shopify no ha podido emitir el token de acceso (código ${response.status}).`,
        502,
      );
    }

    const payload = (await response.json()) as {
      access_token?: string;
      scope?: string;
      expires_in?: number;
    };
    if (!payload.access_token) {
      throw new ShopifyError('Shopify no ha devuelto un token de acceso válido.', 502);
    }

    const record: TokenRecord = {
      token: payload.access_token,
      scopes: (payload.scope ?? '').split(',').map((s) => s.trim()).filter(Boolean),
      expiresAt: payload.expires_in ? now() + payload.expires_in * 1000 : null,
    };
    await options.persist?.(record);
    memory = record;
    return record;
  }

  return {
    invalidate() {
      memory = null;
    },
    async get(forceRefresh = false) {
      if (!forceRefresh && isTokenUsable(memory, now())) return memory!;
      if (!forceRefresh && options.load) {
        const stored = await options.load();
        if (isTokenUsable(stored, now())) {
          memory = stored;
          return stored!;
        }
      }
      return await request();
    },
  };
}

// ---------------------------------------------------------------------------
// Ejecución de GraphQL con reintento único ante 401 y backoff ante throttling
// ---------------------------------------------------------------------------

export interface GraphqlOptions {
  requiredScopes?: readonly string[];
  maxThrottleRetries?: number;
}

export interface GraphqlRunnerOptions {
  shop: string;
  tokens: TokenManager;
  fetchImpl?: typeof fetch;
  apiVersion?: string;
  sleep?: (ms: number) => Promise<void>;
}

export function missingScopes(granted: string[], required: readonly string[]): string[] {
  const set = new Set(granted);
  // En Shopify, write_X implica read_X: el alcance de escritura concede la lectura.
  for (const scope of granted) {
    if (scope.startsWith('write_')) set.add(`read_${scope.slice('write_'.length)}`);
  }
  return required.filter((scope) => !set.has(scope));
}

export type GraphqlRunner = <T = unknown>(
  query: string,
  variables?: Record<string, unknown>,
  options?: GraphqlOptions,
) => Promise<T>;

export function createGraphqlRunner(config: GraphqlRunnerOptions): GraphqlRunner {
  const fetchImpl = config.fetchImpl ?? fetch;
  const apiVersion = config.apiVersion ?? SHOPIFY_API_VERSION;
  const sleep = config.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  return async function run<T>(
    query: string,
    variables: Record<string, unknown> = {},
    options: GraphqlOptions = {},
  ): Promise<T> {
    const maxThrottleRetries = options.maxThrottleRetries ?? 3;
    let refreshed = false;
    let throttleAttempt = 0;

    for (;;) {
      const { token, scopes } = await config.tokens.get(refreshed);

      if (options.requiredScopes?.length && scopes.length > 0) {
        const missing = missingScopes(scopes, options.requiredScopes);
        if (missing.length > 0) {
          throw new ShopifyError(
            `Esta consulta necesita permisos adicionales en Shopify: ${missing.join(', ')}.`,
            403,
            missing,
          );
        }
      }

      const response = await fetchImpl(
        `https://${config.shop}/admin/api/${apiVersion}/graphql.json`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
          body: JSON.stringify({ query, variables }),
        },
      );

      if (response.status === 401) {
        await response.text().catch(() => '');
        if (!refreshed) {
          refreshed = true;
          config.tokens.invalidate();
          continue;
        }
        throw new ShopifyError('Shopify ha rechazado la autenticación de la app PYMOVA.', 401);
      }

      if (response.status === 403) {
        await response.text().catch(() => '');
        throw new ShopifyError('Shopify ha denegado el acceso por falta de permisos.', 403);
      }

      if (response.status === 429) {
        await response.text().catch(() => '');
        if (throttleAttempt < maxThrottleRetries) {
          throttleAttempt += 1;
          await sleep(1000 * throttleAttempt);
          continue;
        }
        throw new ShopifyError('Shopify está limitando las peticiones.', 429);
      }

      if (!response.ok) {
        throw new ShopifyError(`Shopify ha devuelto un error (código ${response.status}).`, 502);
      }

      const payload = (await response.json()) as {
        data?: T;
        errors?: Array<{ message: string; extensions?: { code?: string; requiredAccess?: string } }>;
      };

      if (payload.errors?.length) {
        if (
          payload.errors.some((e) => e.extensions?.code === 'THROTTLED') &&
          throttleAttempt < maxThrottleRetries
        ) {
          throttleAttempt += 1;
          await sleep(1000 * throttleAttempt);
          continue;
        }
        const denied = payload.errors.find((e) => e.extensions?.requiredAccess);
        if (denied) {
          const scope = denied.extensions?.requiredAccess ?? '';
          throw new ShopifyError(
            `Shopify requiere el permiso «${scope}» para esta consulta.`,
            403,
            scope ? [scope] : [],
          );
        }
        // Consulta demasiado costosa: reintentar pidiendo menos elementos por página.
        const tooCostly = payload.errors.some((e) =>
          /max cost limit/i.test(e.message ?? ''),
        );
        const currentFirst = Number(variables.first);
        if (tooCostly && Number.isFinite(currentFirst) && currentFirst > 1) {
          variables = { ...variables, first: Math.max(1, Math.floor(currentFirst / 2)) };
          continue;
        }
        const messages = Array.from(
          new Set(payload.errors.map((e) => e.message.replace(/\s+/g, ' ').trim())),
        ).slice(0, 3);
        throw new ShopifyError(`Error de Shopify: ${messages.join('. ')}`, 502);
      }

      if (!payload.data) throw new ShopifyError('Shopify no ha devuelto datos.', 502);
      return payload.data;
    }
  };
}

// ---------------------------------------------------------------------------
// Consultas de catálogo, inventario, clientes y fulfillments
// ---------------------------------------------------------------------------

export const VARIANT_FIELDS = `
  id
  title
  sku
  barcode
  price
  compareAtPrice
  availableForSale
  selectedOptions { name value }
  inventoryItem {
    id
    tracked
    unitCost { amount }
    inventoryLevels(first: 5) {
      pageInfo { hasNextPage endCursor }
      edges {
        node {
          location { id name isActive }
          quantities(names: ["available"]) { name quantity }
        }
      }
    }
  }
`;

export const PRODUCTS_QUERY = `
  query Products($first: Int!, $after: String, $query: String) {
    products(first: $first, after: $after, query: $query, sortKey: UPDATED_AT) {
      pageInfo { hasNextPage endCursor }
      edges {
        node {
          id
          title
          handle
          description
          productType
          vendor
          status
          updatedAt
          featuredImage { url altText }
          priceRangeV2 { minVariantPrice { amount currencyCode } }
          colorField: metafield(namespace: "custom", key: "color") { value }
          variants(first: 25) {
            pageInfo { hasNextPage endCursor }
            edges { node { ${VARIANT_FIELDS} } }
          }
        }
      }
    }
  }
`;

/** Un producto por su GID, con los mismos campos que un nodo de PRODUCTS_QUERY. */
export const PRODUCT_BY_ID_QUERY = `
  query ProductById($id: ID!) {
    product(id: $id) {
      id
      title
      handle
      description
      productType
      vendor
      status
      updatedAt
      featuredImage { url altText }
      priceRangeV2 { minVariantPrice { amount currencyCode } }
      colorField: metafield(namespace: "custom", key: "color") { value }
      variants(first: 25) {
        pageInfo { hasNextPage endCursor }
        edges { node { ${VARIANT_FIELDS} } }
      }
    }
  }
`;

/** Página adicional de variantes de un producto concreto. */
export const PRODUCT_VARIANTS_PAGE_QUERY = `
  query ProductVariants($id: ID!, $after: String) {
    product(id: $id) {
      id
      variants(first: 25, after: $after) {
        pageInfo { hasNextPage endCursor }
        edges { node { ${VARIANT_FIELDS} } }
      }
    }
  }
`;

/** Página adicional de niveles de inventario de un inventory item concreto. */
export const INVENTORY_LEVELS_PAGE_QUERY = `
  query InventoryLevels($id: ID!, $after: String) {
    inventoryItem(id: $id) {
      id
      inventoryLevels(first: 50, after: $after) {
        pageInfo { hasNextPage endCursor }
        edges {
          node {
            location { id name isActive }
            quantities(names: ["available"]) { name quantity }
          }
        }
      }
    }
  }
`;

export const CUSTOMERS_QUERY = `
  query Customers($first: Int!, $after: String) {
    customers(first: $first, after: $after, sortKey: UPDATED_AT) {
      pageInfo { hasNextPage endCursor }
      edges { node { id firstName lastName email phone note updatedAt } }
    }
  }
`;

export const LOCATIONS_QUERY = `
  query { locations(first: 100) { edges { node { id name isActive } } } }
`;

export const FULFILLMENTS_QUERY = `
  query OrderFulfillments($first: Int!, $after: String, $query: String) {
    orders(first: $first, after: $after, query: $query, sortKey: UPDATED_AT) {
      pageInfo { hasNextPage endCursor }
      edges {
        node {
          id
          name
          displayFulfillmentStatus
          fulfillments(first: 50) {
            id
            status
            createdAt
            deliveredAt
            trackingInfo { number company url }
            fulfillmentLineItems(first: 100) { edges { node { id quantity } } }
          }
        }
      }
    }
  }
`;

export interface ShopifyInventoryLevelNode {
  location: { id: string; name: string; isActive: boolean };
  quantities: Array<{ name: string; quantity: number }>;
}

export interface ShopifyVariantNode {
  id: string;
  title: string;
  sku: string | null;
  barcode: string | null;
  price: string;
  /** Precio anterior de una rebaja (0061); vacío sin rebaja. */
  compareAtPrice?: string | null;
  availableForSale: boolean;
  selectedOptions: Array<{ name: string; value: string }>;
  inventoryItem: {
    id: string;
    tracked: boolean;
    unitCost?: { amount: string | null } | null;
    inventoryLevels: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      edges: Array<{ node: ShopifyInventoryLevelNode }>;
    };
  } | null;
}

/**
 * Precio anterior de una rebaja puesta en Shopify (0061), o null. Solo si es mayor que el
 * precio: al acabar la promoción Shopify lo vacía, y así también se vacía en PYMOVA.
 */
export function variantCompareAtPrice(variant: ShopifyVariantNode): number | null {
  const raw = variant.compareAtPrice;
  if (raw === null || raw === undefined || raw === '') return null;
  const compare = Number(raw);
  const price = Number(variant.price);
  return Number.isFinite(compare) && Number.isFinite(price) && compare > price ? Math.round(compare * 100) / 100 : null;
}

/** Coste unitario informado en Shopify (inventoryItem.unitCost), o null si no está. */
export function variantUnitCost(variant: ShopifyVariantNode): number | null {
  const raw = variant.inventoryItem?.unitCost?.amount;
  if (raw === null || raw === undefined || raw === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

export interface ShopifyProductNode {
  id: string;
  title: string;
  handle: string;
  description: string;
  productType: string | null;
  vendor: string | null;
  status: string;
  featuredImage: { url: string; altText: string | null } | null;
  priceRangeV2: { minVariantPrice: { amount: string; currencyCode: string } };
  /** Metacampo custom.color (p. ej. «Piel Negro»), si la consulta lo pide. */
  colorField?: { value: string | null } | null;
  variants: {
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
    edges: Array<{ node: ShopifyVariantNode }>;
  };
}

export interface InventoryLevelRow {
  variant_external_id: string;
  inventory_item_gid: string;
  location_gid: string;
  location_name: string;
  available: number;
}

export function availableQuantity(node: ShopifyInventoryLevelNode): number {
  return node.quantities.find((q) => q.name === 'available')?.quantity ?? 0;
}

/** Convierte los niveles de inventario de una variante en filas por ubicación. */
export function inventoryRowsForVariant(
  variant: ShopifyVariantNode,
  extraLevels: ShopifyInventoryLevelNode[] = [],
): InventoryLevelRow[] {
  const item = variant.inventoryItem;
  if (!item) return [];
  const nodes = [...item.inventoryLevels.edges.map((e) => e.node), ...extraLevels];
  const byLocation = new Map<string, InventoryLevelRow>();
  for (const node of nodes) {
    byLocation.set(node.location.id, {
      variant_external_id: variant.id,
      inventory_item_gid: item.id,
      location_gid: node.location.id,
      location_name: node.location.name,
      available: availableQuantity(node),
    });
  }
  return [...byLocation.values()];
}

/** Suma no destructiva del inventario de todas las ubicaciones de una variante. */
export function totalAvailable(rows: InventoryLevelRow[]): number {
  return rows.reduce((sum, row) => sum + row.available, 0);
}

/**
 * Disponible en la ubicación de la tienda (la que usa Pymova como stock). Sin ubicación
 * por defecto, la suma de todas. Null si Shopify no da niveles para la variante.
 */
export function availableAtLocation(
  rows: InventoryLevelRow[],
  locationGid: string | null | undefined,
): number | null {
  if (rows.length === 0) return null;
  if (!locationGid) return totalAvailable(rows);
  return rows.filter((row) => row.location_gid === locationGid).reduce((sum, row) => sum + row.available, 0);
}

/**
 * Recupera TODAS las variantes de un producto siguiendo la paginación.
 * Devuelve `complete: false` si no se pudo agotar la paginación.
 */
export async function fetchAllVariants(
  run: GraphqlRunner,
  product: ShopifyProductNode,
  maxPages = 50,
): Promise<{ variants: ShopifyVariantNode[]; complete: boolean }> {
  const variants = product.variants.edges.map((e) => e.node);
  let { hasNextPage, endCursor } = product.variants.pageInfo;
  let pages = 0;

  while (hasNextPage && endCursor) {
    if (pages >= maxPages) return { variants, complete: false };
    pages += 1;
    const data = await run<{
      product: {
        variants: {
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
          edges: Array<{ node: ShopifyVariantNode }>;
        };
      } | null;
    }>(PRODUCT_VARIANTS_PAGE_QUERY, { id: product.id, after: endCursor }, {
      requiredScopes: ['read_products'],
    });
    if (!data.product) return { variants, complete: false };
    variants.push(...data.product.variants.edges.map((e) => e.node));
    hasNextPage = data.product.variants.pageInfo.hasNextPage;
    endCursor = data.product.variants.pageInfo.endCursor;
  }

  return { variants, complete: true };
}

/** Recupera todos los niveles de inventario de una variante (paginación completa). */
export async function fetchAllInventoryLevels(
  run: GraphqlRunner,
  variant: ShopifyVariantNode,
  maxPages = 20,
): Promise<{ rows: InventoryLevelRow[]; complete: boolean }> {
  const item = variant.inventoryItem;
  if (!item) return { rows: [], complete: true };

  const extra: ShopifyInventoryLevelNode[] = [];
  let { hasNextPage, endCursor } = item.inventoryLevels.pageInfo;
  let pages = 0;

  while (hasNextPage && endCursor) {
    if (pages >= maxPages) {
      return { rows: inventoryRowsForVariant(variant, extra), complete: false };
    }
    pages += 1;
    const data = await run<{
      inventoryItem: {
        inventoryLevels: {
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
          edges: Array<{ node: ShopifyInventoryLevelNode }>;
        };
      } | null;
    }>(INVENTORY_LEVELS_PAGE_QUERY, { id: item.id, after: endCursor }, {
      requiredScopes: ['read_inventory'],
    });
    if (!data.inventoryItem) break;
    extra.push(...data.inventoryItem.inventoryLevels.edges.map((e) => e.node));
    hasNextPage = data.inventoryItem.inventoryLevels.pageInfo.hasNextPage;
    endCursor = data.inventoryItem.inventoryLevels.pageInfo.endCursor;
  }

  return { rows: inventoryRowsForVariant(variant, extra), complete: true };
}

// ---------------------------------------------------------------------------
// Clientes: el GID manda, el email es un dato mutable
// ---------------------------------------------------------------------------

export interface LocalClientRef {
  id: string;
  external_id: string | null;
  email: string | null;
}

/**
 * Decide con qué cliente local se corresponde un cliente de Shopify.
 * Nunca fusiona clientes distintos por compartir email: si el email ya está
 * ocupado por otro GID, se crea un cliente nuevo.
 */
export function resolveClientMatch(
  shopifyGid: string,
  email: string | null,
  candidates: LocalClientRef[],
): { action: 'update'; id: string } | { action: 'insert' } {
  const byGid = candidates.find((c) => c.external_id === shopifyGid);
  if (byGid) return { action: 'update', id: byGid.id };

  if (email) {
    const byEmail = candidates.find(
      (c) => !c.external_id && c.email && c.email.toLowerCase() === email.toLowerCase(),
    );
    if (byEmail) return { action: 'update', id: byEmail.id };
  }
  return { action: 'insert' };
}

// ---------------------------------------------------------------------------
// Webhooks
// ---------------------------------------------------------------------------

/** Etiqueta de los pedidos que crea PYMOVA para las ventas de la caja (shopify-pos-order). */
export const POS_ORDER_TAG = 'pymova-tpv';

/**
 * ¿Es un pedido de una venta de la caja de PYMOVA? Mira sus etiquetas: en el pedido de la
 * API son una lista; en el aviso de un pedido, un texto separado por comas. El aviso de un
 * reembolso no trae etiquetas: hay que mirarlas en el pedido leído de Shopify.
 */
export function isPymovaPosOrder(order: { tags?: unknown } | null | undefined): boolean {
  const raw = order?.tags;
  const tags = Array.isArray(raw) ? raw.map(String) : String(raw ?? '').split(',');
  return tags.some((t) => t.trim() === POS_ORDER_TAG);
}

/** Línea de un reembolso de Shopify que repone stock en una ubicación. */
export interface RestockedRefundLine {
  /** Id de la línea del reembolso (refund_line_items[].id): identifica el +1. */
  refundLineId: string;
  variantGid: string;
  locationGid: string;
  quantity: number;
  /** Línea del pedido (gid://shopify/LineItem/…), para ver si ese par ya se cambió en tienda (0073). */
  lineItemGid: string | null;
}

/**
 * Líneas de un aviso refunds/create que reponen stock en Shopify: devoluciones (return) y
 * cancelaciones (cancel), con su ubicación y su talla. Las que no reponen (no_restock), las
 * antiguas (legacy_restock) y las que no traen ubicación, talla o cantidad no cuentan.
 */
export function restockedRefundLines(payload: unknown): RestockedRefundLine[] {
  const raw = (payload as { refund_line_items?: unknown } | null)?.refund_line_items;
  if (!Array.isArray(raw)) return [];
  const lines: RestockedRefundLine[] = [];
  for (const item of raw as Array<Record<string, unknown>>) {
    const type = String(item?.restock_type ?? '').toLowerCase();
    if (type !== 'return' && type !== 'cancel') continue;
    const id = item.id;
    const location = item.location_id;
    const variant = (item.line_item as { variant_id?: unknown } | null)?.variant_id;
    const lineItem = item.line_item_id ?? (item.line_item as { id?: unknown } | null)?.id;
    const quantity = Number(item.quantity);
    if (id == null || location == null || variant == null) continue;
    if (!Number.isInteger(quantity) || quantity <= 0) continue;
    lines.push({
      refundLineId: String(id),
      variantGid: `gid://shopify/ProductVariant/${variant}`,
      locationGid: `gid://shopify/Location/${location}`,
      quantity,
      lineItemGid: lineItem == null ? null : `gid://shopify/LineItem/${lineItem}`,
    });
  }
  return lines;
}

/**
 * source_id fijo del +1 de una línea de reembolso en stockagile_stock_moves: el mismo aviso
 * repetido da el mismo id y la cola (UNIQUE source_table, source_id) no lo encola dos veces.
 */
export async function refundLineSourceId(refundLineId: string): Promise<string> {
  const bytes = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`shopify-refund-line:${refundLineId}`)),
  ).slice(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50; // forma de uuid (versión 5)
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Origen en stockagile_stock_moves de los +1 de las devoluciones y cancelaciones web. */
export const REFUND_RESTOCK_SOURCE = 'shopify_refund_line_items';

export const ORDER_TOPICS = [
  'orders/create',
  'orders/updated',
  'orders/cancelled',
  'orders/fulfilled',
  'orders/paid',
  'fulfillments/create',
  'fulfillments/update',
  'refunds/create',
];

export const CATALOG_TOPICS_PREFIXES = ['products/', 'inventory_levels/', 'inventory_items/'];

export function isCatalogTopic(topic: string): boolean {
  return CATALOG_TOPICS_PREFIXES.some((p) => topic.startsWith(p));
}

/** Clave de deduplicación de un webhook (idempotencia). */
export function webhookDedupeKey(
  eventId: string | null,
  topic: string,
  payload: Record<string, unknown>,
): string {
  if (eventId) return eventId;
  const id = payload.admin_graphql_api_id ?? payload.id ?? 'unknown';
  const updated = payload.updated_at ?? payload.created_at ?? '';
  return `${topic}:${id}:${updated}`;
}

/** Extrae el GID del pedido de un payload de webhook. */
export function orderGidFromPayload(payload: Record<string, unknown>): string | null {
  const gid = payload.admin_graphql_api_id;
  if (typeof gid === 'string' && gid.includes('/Order/')) return gid;
  const orderId = payload.order_id;
  if (orderId !== undefined && orderId !== null) return `gid://shopify/Order/${orderId}`;
  const id = payload.id;
  if (id !== undefined && id !== null && typeof payload.admin_graphql_api_id !== 'string') {
    return `gid://shopify/Order/${id}`;
  }
  if (typeof gid === 'string' && gid.includes('/Fulfillment/') && orderId) {
    return `gid://shopify/Order/${orderId}`;
  }
  return null;
}

/** Backoff de reintentos de la cola de webhooks (segundos). */
export function retryDelaySeconds(attempts: number): number {
  return Math.min(3600, 30 * Math.pow(3, Math.max(0, attempts - 1)));
}

// ---------------------------------------------------------------------------
// Reembolsos de devoluciones del TPV
// ---------------------------------------------------------------------------

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Importe a reembolsar en Shopify por una devolución: la suma de sus líneas,
 * nunca por encima de lo que queda por reembolsar de la venta.
 */
export function refundAmountForReturn(
  items: { quantity: number; unit_price: number; total?: number | null }[],
  saleTotal: number,
  alreadyRefunded: number,
): number {
  // `total` es lo cobrado en la línea devuelta (con su descuento, dz/0021); las líneas
  // antiguas sin total usan unidades × precio.
  const lines = round2(
    items.reduce(
      (sum, i) => sum + (i.total != null ? Number(i.total) : Number(i.quantity) * Number(i.unit_price)),
      0,
    ),
  );
  const pending = Math.max(0, round2(Number(saleTotal) - Number(alreadyRefunded)));
  return Math.max(0, Math.min(lines, pending));
}

/**
 * Línea del pedido de Shopify que corresponde a un artículo devuelto y aún tiene
 * unidades por reembolsar. Primero por variante; si no, por nombre: los pedidos creados
 * antes de que el artículo estuviera emparejado llevan una línea suelta sin variante.
 */
export function findRefundLine<L extends { id: string; title: string; variant: { id: string } | null }>(
  lines: L[],
  remaining: Map<string, number>,
  item: { variantGid: string | null | undefined; productName: string },
): L | undefined {
  const open = lines.filter((n) => (remaining.get(n.id) ?? 0) > 0);
  return (
    (item.variantGid ? open.find((n) => n.variant?.id === item.variantGid) : undefined) ??
    open.find((n) => !n.variant && n.title === item.productName) ??
    (item.variantGid ? undefined : open.find((n) => n.title === item.productName))
  );
}

// ---------------------------------------------------------------------------
// Inventario desde Shopify (webhooks inventory_levels/update y refresco de stock)
// ---------------------------------------------------------------------------

/** Nivel de inventario listo para `apply_shopify_inventory_levels`. */
export interface ShopifyLevelUpdate {
  inventory_item_gid: string;
  location_gid: string;
  available: number;
  updated_at: string | null;
  location_name?: string | null;
}

/** Id numérico o GID de Shopify → GID del tipo indicado (null si no es válido). */
export function toShopifyGid(kind: 'InventoryItem' | 'Location', id: unknown): string | null {
  if (typeof id === 'string' && id.startsWith(`gid://shopify/${kind}/`)) return id;
  if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) return `gid://shopify/${kind}/${id}`;
  if (typeof id === 'string' && /^\d+$/.test(id)) return `gid://shopify/${kind}/${id}`;
  return null;
}

/** Payload REST del webhook inventory_levels/update → nivel a aplicar. */
export function levelFromInventoryWebhook(payload: Record<string, unknown>): ShopifyLevelUpdate | null {
  const item = toShopifyGid('InventoryItem', payload.inventory_item_id);
  const location = toShopifyGid('Location', payload.location_id);
  const available = typeof payload.available === 'number' && Number.isFinite(payload.available)
    ? Math.trunc(payload.available)
    : null;
  if (!item || !location || available === null) return null;
  return {
    inventory_item_gid: item,
    location_gid: location,
    available,
    updated_at: typeof payload.updated_at === 'string' ? payload.updated_at : null,
  };
}

/** Disponible de varios inventory items en todas sus ubicaciones (lotes de 40). */
export const INVENTORY_ITEMS_LEVELS_QUERY = `
  query InventoryItemsLevels($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on InventoryItem {
        id
        inventoryLevels(first: 10) {
          edges {
            node {
              updatedAt
              location { id name }
              quantities(names: ["available"]) { name quantity }
            }
          }
        }
      }
    }
  }
`;

export const INVENTORY_ITEMS_BATCH = 40;

export interface InventoryItemLevelsNode {
  id: string;
  inventoryLevels?: {
    edges: Array<{
      node: {
        updatedAt?: string | null;
        location: { id: string; name?: string | null };
        quantities: Array<{ name: string; quantity: number }>;
      };
    }>;
  };
}

/** Respuesta de INVENTORY_ITEMS_LEVELS_QUERY → niveles a aplicar. */
export function levelsFromInventoryItemNodes(
  nodes: Array<InventoryItemLevelsNode | null | Record<string, never>>,
): ShopifyLevelUpdate[] {
  const out: ShopifyLevelUpdate[] = [];
  for (const node of nodes) {
    if (!node || typeof (node as InventoryItemLevelsNode).id !== 'string') continue;
    const item = node as InventoryItemLevelsNode;
    for (const { node: level } of item.inventoryLevels?.edges ?? []) {
      const available = level.quantities.find((q) => q.name === 'available')?.quantity;
      if (typeof available !== 'number') continue;
      out.push({
        inventory_item_gid: item.id,
        location_gid: level.location.id,
        location_name: level.location.name ?? null,
        available,
        updated_at: level.updatedAt ?? null,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Catálogo desde Shopify (webhooks products/create, products/update, products/delete)
// ---------------------------------------------------------------------------

/** Payload REST de un webhook de producto → GID del producto (null si no es válido). */
export function productGidFromPayload(payload: Record<string, unknown>): string | null {
  const gid = payload.admin_graphql_api_id;
  if (typeof gid === 'string' && gid.startsWith('gid://shopify/Product/')) return gid;
  const id = payload.id;
  if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) return `gid://shopify/Product/${id}`;
  if (typeof id === 'string' && /^\d+$/.test(id)) return `gid://shopify/Product/${id}`;
  return null;
}

export type CatalogAction = 'import' | 'update' | 'deactivate' | 'skip';

/**
 * Qué hacer con un producto de Shopify según su estado (null = ya no existe en
 * Shopify) y si ya está en Pymova. Solo entran los activos; uno en borrador o archivado
 * que no estaba se ignora hasta que se active. Si ya estaba, se actualiza igual (queda
 * inactivo, pero con el precio de Shopify: el TPV vende los inactivos con stock, 0053).
 * Uno borrado en Shopify se desactiva.
 */
export function catalogAction(status: string | null, existsLocally: boolean): CatalogAction {
  if (status === 'ACTIVE') return existsLocally ? 'update' : 'import';
  if (!existsLocally) return 'skip';
  return status ? 'update' : 'deactivate';
}

/** Variantes locales (por su id de Shopify) que ya no existen en el producto de Shopify. */
export function variantsToDeactivate(localExternalIds: string[], shopifyIds: string[]): string[] {
  const current = new Set(shopifyIds);
  return localExternalIds.filter((id) => !current.has(id));
}

/** Emparejamiento local de un artículo de inventario. */
export interface LevelPairing {
  local_product_id: string | null;
  local_variant_id: string | null;
}

/**
 * Filas de inventario cuyo artículo es nuevo para Pymova o ha cambiado de
 * emparejamiento: son las únicas a las que un aviso de producto pone stock. El stock
 * de los artículos ya conocidos lo traen inventory_levels/update y el refresco nocturno.
 */
export function levelRowsNeedingStock<T extends { inventory_item_gid: string }>(
  rows: T[],
  known: Map<string, LevelPairing>,
  expected: (row: T) => LevelPairing,
): T[] {
  return rows.filter((row) => {
    const before = known.get(row.inventory_item_gid);
    if (!before) return true;
    const now = expected(row);
    return before.local_product_id !== now.local_product_id || before.local_variant_id !== now.local_variant_id;
  });
}

/**
 * Productos locales que ya no deben venderse: los que Shopify no devuelve (borrados) o
 * devuelve sin estar activos. `nodes` es la respuesta de `nodes(ids:)` en el mismo orden.
 */
export function productsGoneFromShopify(
  externalIds: string[],
  nodes: Array<{ id?: string; status?: string } | null>,
): string[] {
  return externalIds.filter((id, i) => {
    const node = nodes[i];
    return !node || node.id !== id || node.status !== 'ACTIVE';
  });
}

/** Estado de varios productos por GID (lotes de hasta 50). */
export const PRODUCTS_STATUS_QUERY = `
  query ProductsStatus($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Product { id status }
    }
  }
`;

// ---------------------------------------------------------------------------
// Ventas del TPV en Shopify: número de ticket y vendedor
// ---------------------------------------------------------------------------

/** Texto apto para etiqueta de Shopify: sin comas, espacios simples, como mucho 40 caracteres. */
export function shopifyTag(text: string | null | undefined): string | null {
  const clean = String(text ?? '').replace(/,/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40).trim();
  return clean || null;
}

/**
 * Etiquetas que identifican una venta del TPV en Shopify. El buscador de pedidos de
 * Shopify busca en las etiquetas (no en la nota), así que con el número de ticket como
 * etiqueta, el código de barras del ticket encuentra el pedido.
 */
export function posTicketTags(ticketNumber: string, sellerName: string | null | undefined): string[] {
  const seller = shopifyTag(sellerName ? `Vendedor: ${sellerName}` : null);
  return [shopifyTag(ticketNumber), seller].filter((t): t is string => !!t);
}

/** «Detalles adicionales» del pedido en Shopify: ticket y vendedor. */
export function posOrderAttributes(
  ticketNumber: string,
  sellerName: string | null | undefined,
): Array<{ key: string; value: string }> {
  const attrs = [{ key: 'Ticket', value: ticketNumber }];
  const seller = String(sellerName ?? '').trim();
  if (seller) attrs.push({ key: 'Vendedor', value: seller });
  return attrs;
}

/** Búsqueda de Shopify del pedido creado para una venta del TPV (sourceIdentifier = id de la venta). */
export function posOrderSearchQuery(saleId: string): string {
  if (!/^[0-9a-f-]{36}$/i.test(saleId)) throw new Error('Identificador de venta no válido');
  return `source_identifier:${saleId}`;
}

/** Pasarela con la que se apunta en Shopify lo pagado con vale de tienda. */
export const VOUCHER_GATEWAY = 'Vale de tienda';

/**
 * Cobros del pedido de una venta de tienda: lo pagado con vale (si hay) y el resto con el
 * método de la venta, o repartido entre sus formas de pago si es un pago mixto (0065). Sin
 * importes a 0: una venta de 0 € no tiene cobros, porque Shopify rechaza los de importe 0. El
 * vale nunca pasa del total (lo exige la venta). En un pago mixto, las partes no pasan del
 * resto (la propina, si la hubiera, no va al pedido): primero la tarjeta y lo demás, efectivo.
 */
export function posSaleTransactions(
  total: number,
  voucherAmount: number,
  gateway: string | { gateway: string; amount: number }[],
): { gateway: string; amount: number }[] {
  const t = Math.round(Number(total) * 100) / 100;
  const v = Math.min(Math.max(Math.round(Number(voucherAmount || 0) * 100) / 100, 0), t);
  const rest = Math.round((t - v) * 100) / 100;
  const voucher = v > 0 ? [{ gateway: VOUCHER_GATEWAY, amount: v }] : [];
  if (typeof gateway === 'string') return [...voucher, ...(rest > 0 ? [{ gateway, amount: rest }] : [])];
  let left = Math.round(rest * 100);
  const parts: { gateway: string; amount: number }[] = [];
  for (const p of gateway) {
    const take = Math.min(Math.max(Math.round(Number(p.amount) * 100), 0), left);
    if (take > 0) {
      parts.push({ gateway: p.gateway, amount: take / 100 });
      left -= take;
    }
  }
  return [...voucher, ...parts];
}

/** Nombre del IVA en los pedidos: el mismo que ponen los pedidos web, para que los informes los junten. */
export const POS_TAX_TITLE = 'ES IVA';

/**
 * IVA de cada línea de una venta de tienda, en euros. Los precios lo llevan dentro: la cuota
 * de cada línea es su total menos el total ÷ (1 + tipo). La suma tiene que ser el IVA de la
 * venta en PYMOVA (que se calcula sobre el total): el céntimo de redondeo que sobre o falte va
 * a la línea más grande. Las líneas a 0 € no llevan IVA.
 */
export function posLineTaxes(lineTotals: number[], ratePercent: number, saleTax: number | null): number[] {
  const cents = lineTotals.map((t) => Math.max(Math.round(Number(t || 0) * 100), 0));
  const rate = Number(ratePercent || 0) / 100;
  if (rate <= 0) return cents.map(() => 0);
  const taxes = cents.map((c) => c - Math.round(c / (1 + rate)));

  const total = cents.reduce((a, b) => a + b, 0);
  const target = saleTax == null
    ? total - Math.round(total / (1 + rate))
    : Math.round(Number(saleTax) * 100);
  const diff = target - taxes.reduce((a, b) => a + b, 0);
  // Solo el redondeo (un céntimo por línea como mucho); si es más, la venta no cuadra y se deja el cálculo.
  if (diff !== 0 && Math.abs(diff) <= cents.length && total > 0) {
    const biggest = cents.indexOf(Math.max(...cents));
    taxes[biggest] = Math.min(Math.max(taxes[biggest] + diff, 0), cents[biggest]);
  }
  return taxes.map((c) => c / 100);
}

export interface ShopifyOrderTransaction {
  id: string;
  kind: string;
  status: string;
  gateway: string;
  amountSet?: { shopMoney: { amount: string } } | null;
  parentTransaction?: { id: string } | null;
}

/**
 * Reparte un reembolso entre los cobros del pedido, sin pasar de lo que le queda a cada uno
 * (lo cobrado menos sus reembolsos). Primero el dinero (tarjeta, efectivo…) y al final el vale.
 * Con `preferredGateway` (la forma de reembolso en PYMOVA, p. ej. «Efectivo» en un pago mixto),
 * ese cobro va el primero. Si no llega, se reparte lo que se puede.
 */
export function planRefundTransactions(
  transactions: ShopifyOrderTransaction[],
  amount: number,
  preferredGateway?: string | null,
): { parentId: string; gateway: string; amount: number }[] {
  const cents = (s: string | number | undefined | null) => Math.round(Number(s ?? 0) * 100);
  const ok = transactions.filter((t) => t.status === 'SUCCESS');
  const refunded = new Map<string, number>();
  for (const t of ok) {
    if (t.kind === 'REFUND' && t.parentTransaction?.id) {
      refunded.set(t.parentTransaction.id, (refunded.get(t.parentTransaction.id) ?? 0) + cents(t.amountSet?.shopMoney.amount));
    }
  }
  const parents = ok
    .filter((t) => t.kind === 'SALE' || t.kind === 'CAPTURE')
    .sort((a, b) =>
      Number(a.gateway === VOUCHER_GATEWAY) - Number(b.gateway === VOUCHER_GATEWAY)
      || Number(b.gateway === preferredGateway) - Number(a.gateway === preferredGateway));
  let left = cents(amount);
  const plan: { parentId: string; gateway: string; amount: number }[] = [];
  for (const p of parents) {
    if (left <= 0) break;
    const available = cents(p.amountSet?.shopMoney.amount) - (refunded.get(p.id) ?? 0);
    const take = Math.min(available, left);
    if (take > 0) {
      plan.push({ parentId: p.id, gateway: p.gateway, amount: take / 100 });
      left -= take;
    }
  }
  return plan;
}

// ── Cambio de talla (0070) ────────────────────────────────────────────────────────────────
// Un cambio son dos documentos en Shopify: el reembolso del par devuelto en el pedido original
// y un pedido nuevo con la talla nueva. Lo que paga la talla nueva con el valor devuelto se
// reparte por forma de pago una sola vez, en la base de datos (sale_returns.exchange_allocation
// y sales.exchange_allocation); aquí solo se traduce a cobros y reembolsos de Shopify.

/** Pasarela de Shopify de cada forma de pago del TPV (las que pone shopify-pos-order). */
export const POS_PAYMENT_GATEWAY: Record<string, string> = {
  cash: 'Efectivo',
  card: 'Tarjeta',
  bizum: 'Bizum',
  transfer: 'Transferencia',
  store_credit: VOUCHER_GATEWAY,
  gift_card: 'Tarjeta regalo',
};

/** Etiqueta de los pedidos y reembolsos de un cambio de talla. */
export const EXCHANGE_TAG = 'Cambio de talla';

/** Una parte del reparto guardado: forma de pago del TPV e importe. */
export interface ExchangeAllocationEntry {
  method: string;
  amount: number | string;
}

const cents = (s: string | number | undefined | null) => Math.round(Number(s ?? 0) * 100);
const gatewayOf = (method: string) => POS_PAYMENT_GATEWAY[method] ?? method;

/** Junta los importes de la misma pasarela, en el orden en que aparecen, y quita los de 0 €. */
function mergeByGateway(parts: { gateway: string; amount: number }[]): { gateway: string; amount: number }[] {
  const order: string[] = [];
  const sum = new Map<string, number>();
  for (const p of parts) {
    const c = cents(p.amount);
    if (c <= 0) continue;
    if (!sum.has(p.gateway)) order.push(p.gateway);
    sum.set(p.gateway, (sum.get(p.gateway) ?? 0) + c);
  }
  return order.map((gateway) => ({ gateway, amount: (sum.get(gateway) ?? 0) / 100 }));
}

/**
 * Cobros del pedido de una venta de cambio: el valor del par devuelto, con las pasarelas del
 * ticket original según el reparto guardado (así Shopify cuadra con el reembolso del pedido
 * original), y la diferencia cobrada, si la hay, con su forma de pago.
 */
export function exchangeSaleTransactions(
  allocation: ExchangeAllocationEntry[] | null | undefined,
  payments: { method: string; amount: number | string }[],
): { gateway: string; amount: number }[] {
  return mergeByGateway([
    ...(allocation ?? []).map((e) => ({ gateway: gatewayOf(e.method), amount: Number(e.amount) })),
    ...payments.filter((p) => p.method !== 'exchange').map((p) => ({ gateway: gatewayOf(p.method), amount: Number(p.amount) })),
  ]);
}

/**
 * ¿Suman las partes de un cambio el importe esperado (con 1 céntimo de margen)? Si no, el pedido
 * nuevo quedaría pagado a medias o el reembolso no cuadraría: mejor parar con un error claro
 * (revisión de Shopify de la #118). Lo pagado con vale (0075) va en la venta, no en sus pagos:
 * se suma aparte con `voucherAmount`.
 */
export function exchangePartsMatch(
  parts: { amount: number | string }[] | null | undefined,
  expected: number,
  voucherAmount: number | string = 0,
): boolean {
  const total = (parts ?? []).reduce((sum, p) => sum + cents(p.amount), 0) + Math.max(cents(voucherAmount), 0);
  return Math.abs(total - cents(expected)) <= 1;
}

/**
 * Reembolso de la devolución de un cambio: plan fijo. Cada parte del reparto guardado va contra
 * los cobros de su misma pasarela en el pedido original, sin pasar de lo que le queda a cada uno.
 * Si alguna parte no cabe, lanza un error claro y no reparte de otra forma (revisión de Shopify,
 * 27/12): el pedido nuevo cobró con ese mismo reparto y los dos documentos tienen que decir lo mismo.
 */
export function planExchangeRefundTransactions(
  transactions: ShopifyOrderTransaction[],
  allocation: ExchangeAllocationEntry[],
): { parentId: string; gateway: string; amount: number }[] {
  const ok = transactions.filter((t) => t.status === 'SUCCESS');
  const parents = ok.filter((t) => t.kind === 'SALE' || t.kind === 'CAPTURE');
  const left = new Map<string, number>(parents.map((t) => [t.id, 0]));
  for (const t of parents) left.set(t.id, (left.get(t.id) ?? 0) + cents(t.amountSet?.shopMoney.amount));
  for (const t of ok) {
    if (t.kind === 'REFUND' && t.parentTransaction?.id && left.has(t.parentTransaction.id)) {
      left.set(t.parentTransaction.id, (left.get(t.parentTransaction.id) ?? 0) - cents(t.amountSet?.shopMoney.amount));
    }
  }
  const taken = new Map<string, number>();
  for (const e of allocation) {
    const gateway = gatewayOf(e.method);
    let wanted = cents(e.amount);
    for (const p of parents.filter((t) => t.gateway === gateway)) {
      if (wanted <= 0) break;
      const n = Math.min(Math.max(left.get(p.id) ?? 0, 0), wanted);
      if (n > 0) {
        left.set(p.id, (left.get(p.id) ?? 0) - n);
        taken.set(p.id, (taken.get(p.id) ?? 0) + n);
        wanted -= n;
      }
    }
    if (wanted > 0) {
      throw new Error(
        `El pedido original no tiene cobro de «${gateway}» para reembolsar ${(wanted / 100).toFixed(2)} € del cambio: revísalo en Shopify`,
      );
    }
  }
  return parents
    .filter((p) => (taken.get(p.id) ?? 0) > 0)
    .map((p) => ({ parentId: p.id, gateway: p.gateway, amount: (taken.get(p.id) ?? 0) / 100 }));
}

/**
 * Entrada de refundCreate para una devolución de tienda. Todas las líneas van con NO_RESTOCK:
 * el stock lo mueve la cola de envíos (shopify-inventory-push), y reponer aquí lo sumaría dos
 * veces. En un cambio de talla, la nota dice a qué ticket nuevo fue el par.
 */
export function posRefundInput(opts: {
  orderGid: string;
  returnNumber: string;
  sellerFirstName: string | null;
  reason: string | null;
  lines: { lineItemId: string; quantity: number }[];
  transactions: { parentId: string; gateway: string; amount: number }[];
  exchangeSaleNumber?: string | null;
  /** Cambio con diferencia a favor del cliente: importe y forma en que se le devolvió. */
  exchangeDifference?: { amount: number; method: string } | null;
  /** 0071: el reparto fijo no cabía porque el pago se corrigió; se repartió por los cobros del pedido. */
  paymentCorrectedAt?: string | Date | null;
}): Record<string, unknown> {
  const exchange = !!opts.exchangeSaleNumber;
  const input: Record<string, unknown> = {
    orderId: opts.orderGid,
    note: [
      exchange
        ? `${EXCHANGE_TAG} en tienda Pymova ${opts.returnNumber} → ${opts.exchangeSaleNumber}`
        : `Devolución en tienda Pymova ${opts.returnNumber}`,
      opts.sellerFirstName ? `Atendido por ${opts.sellerFirstName}` : null,
      // Shopify solo reembolsa por los cobros del pedido: si la diferencia se devolvió de otra
      // forma (p. ej. en efectivo de un ticket con tarjeta), queda dicho aquí.
      exchange && opts.exchangeDifference && opts.exchangeDifference.amount > 0
        ? `Diferencia de ${opts.exchangeDifference.amount.toFixed(2)} € devuelta en ${(POS_PAYMENT_GATEWAY[opts.exchangeDifference.method] ?? opts.exchangeDifference.method).toLowerCase()}`
        : null,
      opts.paymentCorrectedAt
        ? `Reparto según los cobros del pedido (pago corregido el ${madridDate(opts.paymentCorrectedAt).slice(0, 5)})`
        : null,
      exchange && opts.reason === EXCHANGE_TAG ? null : opts.reason,
    ].filter(Boolean).join(' — '),
    notify: false,
    refundLineItems: opts.lines.map((l) => ({ lineItemId: l.lineItemId, quantity: l.quantity, restockType: 'NO_RESTOCK' })),
  };
  if (opts.transactions.length) {
    input.transactions = opts.transactions.map((t) => ({
      orderId: opts.orderGid, parentId: t.parentId, kind: 'REFUND', gateway: t.gateway, amount: t.amount.toFixed(2),
    }));
  }
  return input;
}

// ---------------------------------------------------------------------------------------------
// Corregir ticket (0071): el pedido de Shopify no cambia sus cobros; se le añade la etiqueta
// «Pago corregido» y una línea en la nota. Cada línea lleva una marca con la corrección, para que
// un reintento no la repita.

/** Etiqueta de los pedidos cuya forma de pago se corrigió en PYMOVA. */
export const PAYMENT_CORRECTED_TAG = 'Pago corregido';

/** Forma de pago guardada en una corrección (old_value / new_value de sale_corrections). */
export interface PaymentCorrectionValue {
  method?: string | null;
  parts?: { method: string; amount: number | string }[] | null;
}

const euros = (n: number | string) => `${(cents(n) / 100).toFixed(2).replace('.', ',')} €`;

/** «tarjeta 100,00 €» o «tarjeta 100,00 € + efectivo 20,00 €» (la tarjeta primero). */
export function paymentSummary(value: PaymentCorrectionValue | null | undefined): string {
  const parts = [...(value?.parts ?? [])]
    .filter((p) => cents(p.amount) > 0)
    .sort((a, b) => Number(b.method === 'card') - Number(a.method === 'card'));
  if (!parts.length) return gatewayOf(value?.method ?? '¿?').toLowerCase();
  return parts.map((p) => `${gatewayOf(p.method).toLowerCase()} ${euros(p.amount)}`).join(' + ');
}

/** Marca de una corrección en la nota del pedido: «[C-1a2b3c4d]». */
export function correctionMarker(correctionId: string): string {
  return `[C-${correctionId.replace(/-/g, '').slice(0, 8)}]`;
}

const madridDate = (when: string | Date) =>
  new Intl.DateTimeFormat('es-ES', { timeZone: 'Europe/Madrid', day: '2-digit', month: '2-digit', year: 'numeric' })
    .format(typeof when === 'string' ? new Date(when) : when);

/** Línea de la nota del pedido para una corrección de la forma de pago. */
export function paymentCorrectionNoteLine(opts: {
  correctionId: string;
  saleNumber: string;
  oldValue: PaymentCorrectionValue | null;
  newValue: PaymentCorrectionValue | null;
  correctedAt: string | Date;
  reason?: string | null;
}): string {
  const reason = (opts.reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
  return [
    `${correctionMarker(opts.correctionId)} Pago corregido en PYMOVA el ${madridDate(opts.correctedAt)} (${opts.saleNumber}):`,
    `de ${paymentSummary(opts.oldValue)} a ${paymentSummary(opts.newValue)}.`,
    reason ? `Motivo: ${reason}.` : null,
    'Los cobros de este pedido no cambian.',
  ].filter(Boolean).join(' ');
}

/** Nota con la línea añadida al final, o null si la nota ya lleva esa marca (reintento). */
export function appendCorrectionNote(currentNote: string | null | undefined, line: string, marker: string): string | null {
  const note = (currentNote ?? '').trimEnd();
  if (note.includes(marker)) return null;
  return note ? `${note}\n${line}` : line;
}

/**
 * ¿Cuadran ya los cobros del pedido con la forma de pago actual de la venta? (con 1 céntimo de
 * margen por pasarela). Si es así, la corrección no necesita aviso: p. ej. se corrigió antes de
 * que el pedido se creara, o se volvió a la forma original.
 */
export function orderPaymentsMatch(
  transactions: ShopifyOrderTransaction[],
  expected: { gateway: string; amount: number }[],
): boolean {
  const have = mergeByGateway(
    transactions
      .filter((t) => t.status === 'SUCCESS' && (t.kind === 'SALE' || t.kind === 'CAPTURE'))
      .map((t) => ({ gateway: t.gateway, amount: Number(t.amountSet?.shopMoney.amount ?? 0) })),
  );
  const want = mergeByGateway(expected);
  if (have.length !== want.length) return false;
  const byGateway = new Map(have.map((h) => [h.gateway, cents(h.amount)]));
  return want.every((w) => byGateway.has(w.gateway) && Math.abs((byGateway.get(w.gateway) ?? 0) - cents(w.amount)) <= 1);
}

/** Cobros que tendría el pedido con la forma de pago actual de la venta (como al crearlo). */
export function expectedSaleTransactions(
  total: number,
  voucherAmount: number,
  payments: { method: string; amount: number | string }[],
): { gateway: string; amount: number }[] {
  const parts = [...payments]
    .filter((p) => p.method !== 'exchange')
    .sort((a, b) => Number(b.method === 'card') - Number(a.method === 'card'))
    .map((p) => ({ gateway: gatewayOf(p.method), amount: Number(p.amount) }));
  return posSaleTransactions(total, voucherAmount, parts.length === 1 ? parts[0].gateway : parts);
}

/** Nivel de inventario (artículo de Shopify en una ubicación) para un envío de stock. */
export interface PushLevel {
  inventory_item_gid: string;
  location_gid: string;
  available: number;
  local_variant_id: string | null;
  local_product_id: string | null;
}

/**
 * Elige la ubicación de Shopify a la que va un envío de stock. Si el envío lleva ubicación
 * (p. ej. una compra para el almacén), solo vale esa: sin nivel allí no se envía a otra.
 * Si no, la de la tienda; y si el artículo no está en ella, la que más stock tenga.
 */
export function pickPushLevel<L extends PushLevel>(
  levels: L[],
  row: { local_variant_id: string | null; local_product_id: string | null; location_gid?: string | null },
  preferred: string | null,
): L | null {
  const matches = levels.filter((l) =>
    row.local_variant_id
      ? l.local_variant_id === row.local_variant_id
      : !!row.local_product_id && l.local_product_id === row.local_product_id,
  );
  if (matches.length === 0) return null;
  if (row.location_gid) return matches.find((l) => l.location_gid === row.location_gid) ?? null;
  if (preferred) {
    const atPreferred = matches.find((l) => l.location_gid === preferred);
    if (atPreferred) return atPreferred;
  }
  return [...matches].sort((a, b) => b.available - a.available)[0];
}

/**
 * Color del producto para Pymova (metacampo custom.color de Shopify). `undefined` si la
 * consulta no lo trajo (no se toca lo guardado); null si el producto no lo tiene.
 */
export function productColor(node: Pick<ShopifyProductNode, 'colorField'>): string | null | undefined {
  if (!('colorField' in node)) return undefined;
  const value = node.colorField?.value?.replace(/\s+/g, ' ').trim();
  return value ? value.slice(0, 120) : null;
}

/** Un envío de stock de la cola, para saber si frena el pedido o el movimiento que le sigue. */
export interface QueuedPush {
  source_id: string | null;
  status: string;
}

/**
 * Líneas cuyo envío de stock aún no ha llegado a Shopify. Su pedido o su movimiento a Stockagile
 * tienen que esperar: Stockagile copia su cifra a Shopify y, si el envío llega después, se aplica
 * dos veces. `done` y `skipped` (sin emparejar) no frenan.
 */
export function pushesStillOwed(pushes: QueuedPush[]): Set<string> {
  return new Set(
    pushes
      .filter((p) => p.source_id && (p.status === 'pending' || p.status === 'failed'))
      .map((p) => p.source_id as string),
  );
}

/** Tiempo que un envío reclamado se considera en curso; después se puede reintentar. */
export const PUSH_LEASE_MS = 2 * 60 * 1000;

/** ¿Lo está enviando otra ejecución? Los que nunca se han intentado no lo están. */
export function pushInFlight(row: { attempts: number; updated_at: string }, now: number): boolean {
  return row.attempts > 0 && now - new Date(row.updated_at).getTime() < PUSH_LEASE_MS;
}

// ── Cambio de talla de un pedido web (0073, opción B: sin reembolso en Shopify) ──────────────

/** Forma del reparto guardado cuando el valor viene de un pedido web: «pagado en la web». */
export const WEB_ORDER_METHOD = 'web_order';
/** Etiqueta del pedido web cuyo par se cambió en la tienda. */
export const WEB_EXCHANGE_TAG = 'Cambio en tienda';
/** Etiqueta del pedido de 0 € de la talla nueva. */
export const WEB_EXCHANGE_POS_TAG = 'pymova-cambio-web';

/**
 * ¿Lo pagó un pedido web? La venta de un cambio de un pedido web (y las que salen de volver a
 * cambiarla) va a Shopify como pedido de 0 € sin cobros, y su devolución, sin transacciones.
 */
export function isWebPaidAllocation(allocation: ExchangeAllocationEntry[] | null | undefined): boolean {
  return !!allocation?.length && allocation.every((e) => e.method === WEB_ORDER_METHOD);
}

/** Título del descuento del pedido de 0 €: «Cambio del pedido web #1T6560ES». */
export function webExchangeDiscountTitle(orderNumber: string | null | undefined): string {
  return `Cambio del pedido web ${orderNumber?.trim() || 'de Shopify'}`;
}

/**
 * Descuento del pedido de 0 € de la talla nueva: el 100 % de las líneas, con el número del pedido
 * web. Un porcentaje no deja céntimos sueltos: el precio va por unidad y redondeado, y con un
 * importe fijo 2 pares por 100,01 € darían un pedido de 0,01 € sin cobro (revisión de la #122).
 * Sin importe, sin descuento.
 */
export function webExchangeOrderDiscount(
  orderNumber: string | null | undefined,
  lineTotals: Array<number | string>,
): { itemPercentageDiscountCode: { code: string; percentage: number } } | null {
  const total = lineTotals.reduce<number>((sum, t) => sum + cents(t), 0);
  if (total <= 0) return null;
  return { itemPercentageDiscountCode: { code: webExchangeDiscountTitle(orderNumber), percentage: 100 } };
}

// ── «Cambiar artículo» (0075): parte pagada en la web y parte cobrada en caja ────────────────

/**
 * Lo pagado en la web dentro del reparto de un cambio, en euros. Un reparto puede mezclar la web
 * con la caja: un cambio web en el que se cobró una diferencia, o el par que sale de volver a
 * cambiarlo (revisión de Shopify, 29/12, punto 2.1).
 */
export function webOrderPart(allocation: ExchangeAllocationEntry[] | null | undefined): number {
  return (allocation ?? [])
    .filter((e) => e.method === WEB_ORDER_METHOD)
    .reduce((sum, e) => sum + Math.max(cents(e.amount), 0), 0) / 100;
}

/** El reparto sin lo pagado en la web: lo que se cobró o se reembolsa con dinero. */
export function moneyAllocation(allocation: ExchangeAllocationEntry[] | null | undefined): ExchangeAllocationEntry[] {
  return (allocation ?? []).filter((e) => e.method !== WEB_ORDER_METHOD);
}

/**
 * Precio por unidad de una línea del pedido del TPV, en euros con 2 decimales: el total de la
 * línea en céntimos entre las unidades, redondeado al céntimo. Lo usan el priceSet del pedido y el
 * descuento de lo pagado en la web, para que los dos partan del mismo precio (revisión de Shopify
 * del 29/12: con 50,05 € en 2 unidades, toFixed daba 25,02 y Math.round 25,03).
 */
export function posUnitPrice(total: number | string, quantity: number): number {
  const q = Math.max(Number(quantity) || 0, 1);
  return Math.round(cents(total) / q) / 100;
}

/** Importe en euros para notas: «20,00 €». */
export function eurosText(amount: number): string {
  return `${(Math.round(Number(amount) * 100) / 100).toFixed(2).replace('.', ',')} €`;
}

/**
 * Precio del pedido de una venta de cambio con parte pagada en la web. Lo de la web va como un
 * descuento fijo con el número del pedido web, y el pedido queda en lo cobrado en caja:
 * - descuento = Σ(precio por unidad redondeado × cantidad) − cobrado, en céntimos, para que el
 *   total del pedido sea siempre lo cobrado, sin céntimos sueltos (el descuento fijo se resta una
 *   vez del total del pedido);
 * - si no se cobró nada, el 100 % de la 0073;
 * - IVA: solo de lo cobrado, repartido entre las líneas según su importe.
 */
export function webExchangeOrderPricing(opts: {
  orderNumber: string | null | undefined;
  lines: Array<{ total: number | string; quantity: number }>;
  charged: number;
  ratePercent: number;
}): {
  discount:
    | { itemPercentageDiscountCode: { code: string; percentage: number } }
    | { itemFixedDiscountCode: { code: string; amount: number } }
    | null;
  taxes: number[];
} {
  const gross = opts.lines.map((l) => cents(posUnitPrice(l.total, l.quantity)) * l.quantity);
  const grossTotal = gross.reduce((a, b) => a + b, 0);
  const charged = Math.min(Math.max(cents(opts.charged), 0), grossTotal);
  if (charged <= 0) {
    return { discount: webExchangeOrderDiscount(opts.orderNumber, opts.lines.map((l) => l.total)), taxes: gross.map(() => 0) };
  }
  // Lo cobrado, repartido por línea según su importe; el céntimo que sobre, a la línea más grande.
  const share = gross.map((g) => (grossTotal > 0 ? Math.floor((charged * g) / grossTotal) : 0));
  const rest = charged - share.reduce((a, b) => a + b, 0);
  if (rest !== 0) share[gross.indexOf(Math.max(...gross))] += rest;
  const taxes = posLineTaxes(share.map((c) => c / 100), opts.ratePercent, null);
  const amount = grossTotal - charged;
  return {
    discount: amount > 0 ? { itemFixedDiscountCode: { code: webExchangeDiscountTitle(opts.orderNumber), amount: amount / 100 } } : null,
    taxes,
  };
}

/** Marca de la línea de nota de un cambio en el pedido web: no se repite si se reintenta. */
export function webExchangeMarker(returnId: string): string {
  return `[X-${returnId.replace(/-/g, '').slice(0, 8)}]`;
}

/**
 * Línea de la nota del pedido web: qué se cambió, cuándo y qué hacer si devuelve el par nuevo
 * (hasta la parte 2: reembolsar sin «Reponer» y dar de alta la talla nueva a mano en Stockagile).
 */
export function webExchangeNoteLine(opts: {
  returnId: string;
  returnNumber: string;
  saleNumber: string | null;
  lines: Array<{ old?: string; new?: string; quantity: number | string }>;
  exchangedAt: string | Date;
  /** 0075: diferencia cobrada en caja (artículo nuevo más caro). No está en este pedido. */
  chargedInStore?: number | null;
}): string {
  const fmt = (name: string, qty: number | string) => (Number(qty) > 1 ? `${Number(qty)} × ${name}` : name);
  const olds = opts.lines.filter((l) => l.old).map((l) => fmt(l.old as string, l.quantity));
  const news = opts.lines.filter((l) => l.new).map((l) => fmt(l.new as string, l.quantity));
  return [
    `${webExchangeMarker(opts.returnId)} Cambiado en tienda el ${madridDate(opts.exchangedAt)}`,
    `(${opts.returnNumber}${opts.saleNumber ? `, ${opts.saleNumber}` : ''}):`,
    `${olds.join(', ') || 'par devuelto'} por ${news.join(', ') || 'otra talla'}.`,
    ...(Number(opts.chargedInStore ?? 0) > 0.005
      ? [`Se cobraron además ${eurosText(Number(opts.chargedInStore))} en tienda, que no están en este pedido ni los devuelve la tienda.`]
      : []),
    'Si devuelve el par nuevo: reembolsar sin «Reponer» y dar de alta esa talla a mano en Stockagile.',
  ].join(' ');
}

/** Pedido web leído para un cambio de talla (shopify-web-order). Importes en shopMoney. */
export interface WebExchangeOrder {
  id: string;
  name: string;
  createdAt: string;
  cancelledAt: string | null;
  tags?: string[] | null;
  taxesIncluded: boolean;
  currentTotalTaxSet: { shopMoney: { amount: string } } | null;
  lineItems: {
    nodes: Array<{
      id: string;
      name: string;
      quantity: number;
      refundableQuantity: number;
      unfulfilledQuantity: number;
      isGiftCard: boolean;
      variant: { id: string } | null;
    }>;
  };
  refunds: Array<{
    totalRefundedSet: { shopMoney: { amount: string } } | null;
    refundLineItems: { nodes: Array<{ quantity: number }> };
    refundShippingLines?: { nodes: Array<{ subtotalAmountSet: { shopMoney: { amount: string } }; taxAmountSet?: { shopMoney: { amount: string } } | null }> } | null;
  }>;
}

export interface WebExchangeLineRef {
  line_gid: string;
  variant_gid: string | null;
  product_name: string;
  quantity: number;
  refundable_quantity: number;
  unfulfilled_quantity: number;
  paid_total: number;
  paid_quantity: number;
  blocked_reason: string | null;
}

/**
 * Qué se puede cambiar de un pedido web (plan del 28/12, §6 y §11.5). Bloquea el pedido entero si
 * está cancelado, es una venta de la caja, no lleva IVA o tiene un reembolso solo de dinero (salvo
 * el del envío), y cada línea si es tarjeta regalo, no se ha entregado, ya está devuelta o no tiene
 * talla. Lo pagado por línea viene de suggestedRefund (importe exacto de las unidades que quedan):
 * `paid` da, por id de línea, el importe de sus refundableQuantity unidades.
 */
export function webExchangeLineRefs(order: WebExchangeOrder, paid: Map<string, number>): {
  blocked: string | null;
  lines: WebExchangeLineRef[];
} {
  let blocked: string | null = null;
  const tags = (order.tags ?? []).map((t) => t.trim().toLowerCase());
  if (order.cancelledAt) blocked = 'El pedido está cancelado';
  else if (tags.includes('pymova-tpv')) blocked = 'Es una venta de la tienda: usa «Cambiar talla» en su ticket';
  else if (!order.taxesIncluded || cents(order.currentTotalTaxSet?.shopMoney.amount) <= 0) {
    blocked = 'Pedido sin IVA (Canarias o fuera de la UE): hazlo a mano';
  } else {
    const moneyOnly = (order.refunds ?? []).some((r) => {
      const units = (r.refundLineItems?.nodes ?? []).reduce((n, l) => n + Number(l.quantity || 0), 0);
      if (units > 0) return false;
      const shipping = (r.refundShippingLines?.nodes ?? []).reduce(
        (n, s) => n + cents(s.subtotalAmountSet?.shopMoney.amount) + cents(s.taxAmountSet?.shopMoney.amount), 0);
      return cents(r.totalRefundedSet?.shopMoney.amount) - shipping > 1;
    });
    if (moneyOnly) blocked = 'Este pedido tiene un reembolso de dinero: hazlo a mano';
  }

  const lines = order.lineItems.nodes.map((l): WebExchangeLineRef => {
    let reason = blocked;
    if (!reason) {
      if (l.isGiftCard) reason = 'Es una tarjeta regalo: no se cambia';
      else if (l.unfulfilledQuantity > 0) reason = 'Aún no se ha entregado: no se puede cambiar en la tienda';
      else if (l.refundableQuantity <= 0) reason = 'Ya está devuelto en la web';
      else if (!l.variant?.id) reason = 'Artículo sin talla en Shopify';
      // Sin lo pagado, el cambio iría a 0 € y sin la marca «pagado en la web».
      else if (!paid.has(l.id)) reason = 'No se ha podido leer lo pagado: vuelve a abrirlo';
    }
    const amount = paid.get(l.id) ?? 0;
    return {
      line_gid: l.id,
      variant_gid: l.variant?.id ?? null,
      product_name: l.name,
      quantity: l.quantity,
      refundable_quantity: Math.max(l.refundableQuantity, 0),
      unfulfilled_quantity: Math.max(l.unfulfilledQuantity, 0),
      paid_total: Math.max(cents(amount), 0) / 100,
      paid_quantity: Math.max(l.refundableQuantity, 0),
      blocked_reason: reason,
    };
  });
  return { blocked, lines };
}

/**
 * Lo pagado por línea según suggestedRefund. Con taxesIncluded, subtotalSet ya lleva el IVA y los
 * descuentos (comprobado por el chat de Shopify en 25 pedidos); si no, se suma totalTaxSet.
 */
export function suggestedPaidByLine(
  suggested: { refundLineItems: Array<{ lineItem: { id: string }; subtotalSet: { shopMoney: { amount: string } }; totalTaxSet?: { shopMoney: { amount: string } } | null }> } | null | undefined,
  taxesIncluded: boolean,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of suggested?.refundLineItems ?? []) {
    const c = cents(r.subtotalSet?.shopMoney.amount) + (taxesIncluded ? 0 : cents(r.totalTaxSet?.shopMoney.amount));
    out.set(r.lineItem.id, ((out.get(r.lineItem.id) ?? 0) * 100 + c) / 100);
  }
  return out;
}
