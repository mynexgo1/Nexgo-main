import type { PoolClient } from 'pg';
import type { BookingDetails } from '../couriers/types.js';

// Order, consignee, pickup warehouse and line items for the courier call, read inside the booking transaction.
export async function loadBookingDetails(client: PoolClient, sellerId: string, orderId: string, serviceId: string): Promise<BookingDetails> {
  const r = (await client.query(
    `SELECT o.order_number, o.nexgo_order_id, o.total_weight_g, o.volumetric_weight_g, o.package_length_mm, o.package_width_mm, o.package_height_mm, o.eway_bill_number, (SELECT k.gstin FROM seller_kyc k WHERE k.seller_id = o.seller_id) AS gstin,
            w.id AS wid, w.name AS wname, w.contact_name, w.phone AS wphone, w.email AS wemail, w.address_line_1 AS wa1, w.address_line_2 AS wa2, w.city AS wcity, w.state AS wstate, w.pincode AS wpin,
            c.full_name, c.phone, c.email, c.address_line_1, c.address_line_2, c.landmark, c.city, c.state, c.pincode,
            s.legal_name, cs.external_service_id, h.external_hub_id, (SELECT count(*)::int FROM booking_attempts ba WHERE ba.order_id = o.id AND ba.state = 'cancelled') + (SELECT count(*)::int FROM shipments rs WHERE rs.order_id = o.id AND rs.order_released) AS undone,
            -- Same courier company, same mode, lightest product first (by the platform cost card): what carries the parcel when the chosen product is too light for it.
            ARRAY(SELECT x.external_service_id FROM courier_services x LEFT JOIN LATERAL (SELECT min(r.base_weight_g) AS g FROM rate_card_rates r JOIN rate_cards rc ON rc.id = r.rate_card_id AND rc.seller_id IS NULL AND rc.state = 'active' WHERE r.service_id = x.id) slab ON true
                   WHERE x.provider_id = cs.provider_id AND x.service_type = cs.service_type AND x.id <> cs.id AND x.is_active AND x.external_service_id IS NOT NULL ORDER BY slab.g NULLS LAST, x.code) AS heavier
       FROM orders o JOIN warehouses w ON w.id = o.warehouse_id JOIN customers c ON c.id = o.customer_id JOIN sellers s ON s.id = o.seller_id
       JOIN courier_services cs ON cs.id = $3 JOIN courier_providers cp ON cp.id = cs.provider_id
       LEFT JOIN courier_pickup_hubs h ON h.warehouse_id = w.id AND h.aggregator = cp.aggregator
      WHERE o.id = $1 AND o.seller_id = $2`, [orderId, sellerId, serviceId])).rows[0];
  if (!r) throw Object.assign(new Error('Order not found'), { statusCode: 404 });
  const items = (await client.query<{ name: string; sku: string; quantity: number; unit_price_paise: number; weight_g: number }>('SELECT name, sku, quantity, unit_price_paise, weight_g FROM order_items WHERE order_id = $1 ORDER BY created_at', [orderId])).rows;
  return {
    sellerName: r.legal_name, ewayBillNumber: r.eway_bill_number, sellerGstin: r.gstin, orderNumber: r.order_number, nexgoOrderId: r.nexgo_order_id, undone: r.undone, externalServiceId: r.external_service_id, heavierServiceIds: r.heavier, pickupHubId: r.external_hub_id,
    warehouse: { id: r.wid, name: r.wname, contactName: r.contact_name, phone: r.wphone, email: r.wemail, address1: r.wa1, address2: r.wa2, city: r.wcity, state: r.wstate, pincode: r.wpin },
    consignee: { name: r.full_name, phone: r.phone, email: r.email, address1: r.address_line_1, address2: r.address_line_2, landmark: r.landmark, city: r.city, state: r.state, pincode: r.pincode },
    items: items.map((i) => ({ name: i.name, sku: i.sku, quantity: i.quantity, unitPricePaise: i.unit_price_paise, weightG: i.weight_g })),
    package: { weightG: r.total_weight_g, lengthMm: r.package_length_mm, widthMm: r.package_width_mm, heightMm: r.package_height_mm, volumetricWeightG: r.volumetric_weight_g },
  };
}
