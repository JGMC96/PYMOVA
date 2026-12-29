# Stock: quién cambia la cifra de Shopify

Aplica a los negocios con Shopify y Stockagile conectados (hoy, TUILUS). Sin Stockagile, PYMOVA envía sus cambios directamente a Shopify por la cola `shopify_inventory_pushes`.

## La regla

**Stockagile es el dueño de la cifra de Shopify.** Cuando cambia su stock, copia la cifra entera a Shopify.

Lo que PYMOVA envía a Shopify es una diferencia (+1/−1) y tiene que llegar **antes** que esa copia. Si llega después, la diferencia se aplica sobre la cifra ya copiada y cuenta dos veces. Eso fue el doble descuento de las ventas del TPV, arreglado en la PR #90.

Desde la PR #90, este orden lo garantiza el servidor:
- `shopify-pos-order` no crea el pedido de una venta hasta que su envío de stock está hecho;
- `stockagile` no manda un movimiento hasta que el envío de esa misma línea está hecho.

Ese envío, compartido, está en `_shared/shopify-stock-push.ts`.

PYMOVA sigue a Shopify. Su cifra es la de la ubicación de la tienda más los envíos pendientes (`recompute_local_stock`), y le llega por los avisos `inventory_levels/update` y por el refresco de las 03:00.

## Cada camino

| Camino | Escribe en Shopify | Cómo le llega a Stockagile | Cómo le llega a PYMOVA |
|---|---|---|---|
| Venta en el TPV de PYMOVA | 1) PYMOVA −1 (cola de envíos); 2) Stockagile copia su cifra, unos 75 s después | Por el pedido de Shopify (`pymova-tpv`, `inventoryBehaviour: BYPASS`) | Resta al vender (`decrement_stock_on_sale`) |
| Devolución en el TPV con reposición (también de tickets de Stockagile, 0060) | 1) PYMOVA +1; 2) Stockagile copia | Movimiento `stockagile_stock_moves`, después del envío a Shopify | Suma al devolver. El reembolso en Shopify es `NO_RESTOCK` |
| «Cambiar talla» en el TPV (0070) | Las dos filas de arriba a la vez: la talla devuelta, como una devolución (solo si se repone); la nueva, como una venta. Un envío de cada una | Talla devuelta: movimiento `stockagile_stock_moves` (solo si se repone). Talla nueva: por el pedido nuevo (`pymova-tpv`) | Suma la devuelta (si se repone) y resta la nueva en la misma transacción. El reembolso del pedido original es `NO_RESTOCK` |
| «Cambiar talla» de un pedido web en el TPV (0073) | Como el de arriba, siempre con reposición: +1 de la talla devuelta (Tienda Valencia) y −1 de la nueva. El pedido web no se reembolsa: solo etiqueta «Cambio en tienda» y una nota. La talla nueva va en un pedido de 0 € (`pymova-tpv`, `pymova-cambio-web`) | Talla devuelta: movimiento `stockagile_stock_moves` (origen `sale_return_items`). Talla nueva: por el pedido de 0 € | Suma la devuelta y resta la nueva en la misma transacción. Si después la web reembolsa ese par con «Reponer», PYMOVA manda −N a Shopify en la ubicación del reembolso, no manda el +1 a Stockagile y lo avisa en «Problemas de Shopify». Límite conocido: con 2 pares de la misma talla en una línea y 1 cambiado, si se reembolsa primero uno sin «Reponer» y después el otro con «Reponer», el segundo cuenta como de más aunque vuelva (Shopify no dice qué unidad es); el aviso permite verlo |
| «Cambiar» por otro artículo en el TPV (0075), de un ticket o de un pedido web | Igual que «Cambiar talla» (las dos filas de arriba): el par devuelto, como una devolución (en tickets, solo si se repone; en pedidos web, siempre); el artículo nuevo, como una venta. Si cuesta más, la diferencia cobrada va en el mismo pedido nuevo (`pymova-tpv`; `pymova-cambio-web` si hay parte web, con esa parte como descuento) | Par devuelto: movimiento `stockagile_stock_moves`. Artículo nuevo: por el pedido nuevo | Suma el devuelto y resta el nuevo en la misma transacción. Un artículo nuevo sin enlazar con Shopify se puede dar (el TPV avisa), pero Shopify no lo resta |
| Compra recibida (0040) | Igual que una devolución | Igual que una devolución | Igual que una devolución |
| Ajuste de stock en PYMOVA, con PIN (0057) | Solo Stockagile, al copiar. PYMOVA no envía nada a Shopify | Movimiento `stockagile_stock_moves` | Ajusta al guardar |
| Venta web | Shopify, al entrar el pedido; después Stockagile copia | Por el pedido | Solo por los avisos: las líneas web no tienen la talla enlazada |
| Devolución o cancelación web, repuesta en Shopify | Shopify, al reembolsar | PYMOVA le manda el +1 con el aviso `refunds/create` (`stockagile_stock_moves`, origen `shopify_refund_line_items`, en el almacén de esa ubicación). **No darla de alta a mano en Stockagile**: contaría dos veces | Por los avisos. El +1 de Stockagile no cuenta como pendiente |
| Devolución web sin reponer en Shopify | Nada | Si el par vuelve, se da de alta a mano en Stockagile, que copia a Shopify | Por los avisos |
| Cambio de talla con la devolución nativa de Shopify | La parte devuelta, como una devolución repuesta; el artículo nuevo, como una venta web | Sin comprobar con un cambio real | Por los avisos |
| Venta o ajuste en Stockagile | Solo Stockagile, al copiar | — | Por los avisos. La copia de los tickets (`stockagile_sales`) no mueve stock |
| Ajuste a mano en Shopify | Shopify. Stockagile no lo ve | No le llega | Por los avisos |
| Refresco de las 03:00 (`shopify-stock-nocturno`) | Nada: solo lee Shopify | — | Se pone al día con Shopify |

## Antes de tocar un camino que mueve stock

- Para cambiar el stock, nada de escribir en `stock_quantity` con `update`: los cambios van por RPC transaccional.
- Si el camino nuevo escribe en Shopify y en Stockagile, primero Shopify. Usa `flushStockPushes`.
- Para corregir a mano una cifra de Shopify que ya está bien en Stockagile, se ajusta solo en Shopify. El ajuste de PYMOVA iría también a Stockagile.
- La Tarjeta Regalo no lleva stock en Shopify. Que PYMOVA tampoco se lo controle está pendiente: plan aprobado, sin código.
