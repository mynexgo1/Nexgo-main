import type { PoolClient } from 'pg';
import { laneZone, type LaneZone } from './zone.js';

// The lane, billed weight and COD value of one order, read the way booking prices it. The quote for an existing order uses the same
// function, so the price a seller sees in the chooser is the amount the wallet is charged.
export type OrderLane = { zone: LaneZone; weightG: number; deadWeightG: number; volumetricG: number; isCod: boolean; codValuePaise: number; destinationPincode: string; destinationCity: string; destinationState: string; pickupPincode: string };

export async function orderLane(client: PoolClient, sellerId: string, orderId: string): Promise<OrderLane | null> {
  const row = (await client.query<{ wc: string; ws: string; cc: string; cs: string; weight: number; dead: number; volumetric: number; payment_mode: string; cod: number; dest: string; pickup: string }>(
    `SELECT COALESCE(wp.city, w.city) AS wc, COALESCE(wp.state, w.state) AS ws, COALESCE(p.city, c.city) AS cc, COALESCE(p.state, c.state) AS cs,
            GREATEST(o.total_weight_g, o.volumetric_weight_g, 1)::int AS weight, o.total_weight_g AS dead, o.volumetric_weight_g AS volumetric, o.payment_mode, COALESCE(o.cod_amount_paise, 0)::int AS cod, c.pincode AS dest, w.pincode AS pickup
     FROM orders o JOIN warehouses w ON w.id = o.warehouse_id JOIN customers c ON c.id = o.customer_id
     LEFT JOIN pincodes p ON p.pincode = c.pincode LEFT JOIN pincodes wp ON wp.pincode = w.pincode
     WHERE o.id = $1 AND o.seller_id = $2`, [orderId, sellerId])).rows[0];
  if (!row) return null;
  const isCod = row.payment_mode === 'cod';
  return { zone: laneZone({ city: row.wc, state: row.ws }, { city: row.cc, state: row.cs }), weightG: row.weight, deadWeightG: row.dead, volumetricG: row.volumetric, isCod, codValuePaise: isCod ? row.cod : 0, destinationPincode: row.dest, destinationCity: row.cc, destinationState: row.cs, pickupPincode: row.pickup };
}
