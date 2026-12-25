// Everything a real courier needs to create a shipment. Gathered once per booking (lib/bookingDetails.ts); the mock adapter ignores it.
export type BookingDetails = {
  sellerName: string; orderNumber: string; nexgoOrderId: string;
  /** 12-digit e-way bill (needed from ₹50,000) and the seller's GSTIN, when there are any. */
  ewayBillNumber?: string | null; sellerGstin?: string | null;
  /** How many courier bookings of this order were undone: a new booking must be a NEW order at the courier, never the cancelled one. */
  undone?: number;
  /** The courier's own id for the chosen service (courier_services.external_service_id). */
  externalServiceId: string | null;
  /** Ids of the same courier company's other products (same mode), lightest first: used when the chosen product refuses the parcel for its weight. */
  heavierServiceIds?: string[];
  /** The courier-side pickup address for this warehouse, once one exists (courier_pickup_hubs). */
  pickupHubId: string | null;
  warehouse: { id: string; name: string; contactName: string; phone: string; email: string | null; address1: string; address2: string | null; city: string; state: string; pincode: string };
  consignee: { name: string; phone: string; email: string | null; address1: string; address2: string | null; landmark: string | null; city: string; state: string; pincode: string };
  items: { name: string; sku: string; quantity: number; unitPricePaise: number; weightG: number }[];
  package: { weightG: number; lengthMm: number | null; widthMm: number | null; heightMm: number | null; volumetricWeightG: number };
};
export type CourierBookingRequest = { reference: string; destinationPincode: string; weightG: number; paymentMode: 'prepaid' | 'cod'; codAmountPaise: number; details?: BookingDetails };
export type CourierBookingResult = {
  providerShipmentId: string; awb: string; labelAvailable: boolean;
  /** The courier's sort / routing code for the label, when the courier gives one. */
  routingCode?: string;
  /** Set when the adapter had to create the pickup address; the caller remembers it for the next booking. */
  pickupHubId?: string;
};
/** A courier service as the aggregator lists it (for the admin's "+ Add courier" picker). */
export type ServiceSummary = { id: string; name: string; type: string };
export type CourierAdapter = {
  providerCode: string;
  /** The courier services this aggregator offers. Optional: only aggregators that expose a list implement it. */
  listServices?(): Promise<ServiceSummary[]>;
  /** A read-only call that proves the credentials work, for aggregators without a courier list (Admin > Integrations > Test connection). */
  ping?(): Promise<string>;
  book(request: CourierBookingRequest): Promise<CourierBookingResult>;
  cancel(providerShipmentId: string): Promise<void>;
  /**
   * Does the courier already hold a booking for exactly this request (an earlier call whose answer was lost)? The booking, or null when the courier says there is
   * none. Must THROW when the courier cannot be asked: "could not read" is never "not booked".
   */
  findBooking?(request: CourierBookingRequest): Promise<CourierBookingResult | null>;
  /** Tell the courier what to do with an undelivered parcel. Optional: only couriers with an NDR API implement it. */
  /** The courier's routing / sort code for a booked shipment, as the aggregator gives it (printed on the label). Optional. */
  routingCode?(providerShipmentId: string): Promise<string | null>;
  /** The platform's own prepaid balance with this aggregator, in rupees (it pays for every booking). Null when the aggregator does not say. Optional. */
  balance?(): Promise<number | null>;
  ndrAction?(awb: string, action: NdrCourierAction, comment: string): Promise<void>;
};
export type NdrCourierAction = 'reattempt' | 'return' | 'cancel';
