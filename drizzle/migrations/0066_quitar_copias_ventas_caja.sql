-- 0066 · Quitar de «Pedidos web» las copias de ventas de la caja
--
-- Hasta la PR #105, el aviso refunds/create de Shopify guardaba como pedido web (online_orders)
-- el pedido de una venta de la caja de PYMOVA al devolverla: el aviso del reembolso no trae las
-- etiquetas del pedido y se saltaba el filtro «pymova-tpv». En producción quedaron 9 (VTA-000001,
-- 002, 003, 004, 005, 007, 008, 042 y 105), todos a 0 € y sin clienta.
--
-- Se borran los pedidos de Shopify enlazados con una venta de la caja (sales.shopify_order_gid),
-- con sus líneas y envíos. No mueven stock (source = 'shopify') y la venta, su devolución y su
-- pedido en Shopify no se tocan. Uno que tuviera una devolución web no se borra: eso habría que
-- mirarlo a mano. Idempotente: si no queda ninguno, no hace nada.

DELETE FROM public.online_order_items i
USING public.online_orders o, public.sales s
WHERE i.order_id = o.id
  AND o.source = 'shopify'
  AND s.business_id = o.business_id
  AND s.shopify_order_gid = o.external_id
  AND NOT EXISTS (SELECT 1 FROM public.online_order_returns r WHERE r.order_id = o.id);

DELETE FROM public.shopify_fulfillments f
USING public.online_orders o, public.sales s
WHERE f.order_id = o.id
  AND o.source = 'shopify'
  AND s.business_id = o.business_id
  AND s.shopify_order_gid = o.external_id
  AND NOT EXISTS (SELECT 1 FROM public.online_order_returns r WHERE r.order_id = o.id);

DELETE FROM public.online_orders o
USING public.sales s
WHERE o.source = 'shopify'
  AND s.business_id = o.business_id
  AND s.shopify_order_gid = o.external_id
  AND NOT EXISTS (SELECT 1 FROM public.online_order_returns r WHERE r.order_id = o.id);
