// What happened to every row of a bulk upload, kept apart from the screen so it can be tested (spec 4.2: no row disappears, counts add up,
// "booked" only with a courier answer that carries an AWB, "queued" never counted as assigned).
//
// A row's outcome is a plain object:
//   { created, orderId }            order saved
//   { failure }                     could not be created
//   { courier, awb }                booked (the courier answered with an AWB); `already: true` when it was booked before this upload
//   { unassigned: true, failure }   order saved, the courier network refused it
//   { queued: true }                order saved and sent for booking, but NO answer came back (paused, worker busy or down): it is still waiting
//
// Exactly one of these states applies to a created order. Anything else is a defect.

/**
 * Applies the assignment results to the per-row outcomes. `outcome` is a Map(orderNumber -> outcome), `submittedIds` the order ids that were sent for booking,
 * `results` what the assignment helper returned ([{ orderId, ok, awb, courier, error }]). Returns a NEW Map.
 */
export function applyAssignmentResults(outcome, submittedIds, results) {
  const submitted = new Set(submittedIds);
  const by = new Map((results || []).map((r) => [r.orderId, r]));
  const next = new Map();
  for (const [num, x] of outcome) {
    const a = x.orderId && by.get(x.orderId);
    if (a) next.set(num, a.ok ? { ...x, courier: a.courier, awb: a.awb, ...(a.already ? { already: true } : {}) } : { ...x, unassigned: true, failure: `Order saved, but no courier yet: ${a.error}` });
    else if (x.orderId && submitted.has(x.orderId)) next.set(num, { ...x, queued: true }); // sent, no answer: waiting, NOT booked
    else next.set(num, x);
  }
  return next;
}

/** Saved includes orders whose courier refused. Existing orders are a subset of saved. */
export function summarizeBulk(rows) {
  const created = rows.filter((o) => o.created && !o.unassigned);
  const booked = created.filter((o) => o.awb).length;
  const already = created.filter((o) => o.already).length; // of the booked ones, how many were booked before this upload
  const queued = created.filter((o) => !o.awb && o.queued).length;
  const waiting = created.filter((o) => !o.awb && !o.queued).length; // saved, not sent for booking (Track > Ready to ship)
  const refused = rows.filter((o) => o.created && o.unassigned).length; // saved, the courier network refused it
  const failed = rows.filter((o) => !o.created && (o.errors?.length || o.failure)).length;
  const existing = rows.filter((o) => o.created && o.existing).length;
  return { total: rows.length, created: created.length, saved: created.length + refused, existing, booked, already, queued, waiting, refused, failed };
}

/** One honest sentence for the toast after an upload that sent orders for booking. */
export function bookingSentence({ created, booked, queued, refused = 0 }) {
  const n = (c) => `${c} order${c === 1 ? '' : 's'}`;
  if (queued > 0) return `${n(created + refused)} saved. ${booked} booked, ${queued} saved and waiting for courier booking.${refused ? ` Check ${refused} more in Track.` : ''}`;
  if (refused) return `${n(booked)} booked. ${n(refused)} saved without a courier: see the reason below, then assign from Track > Ready to ship.`;
  if (booked === created) return `${n(created)} created and assigned to a courier.`;
  return `${n(created)} created, ${booked} booked.`;
}
