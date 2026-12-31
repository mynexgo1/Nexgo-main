'use client';

import { useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { apiFetch, ApiError } from '@/lib/api';
import { saveRows } from '@/lib/exportFile';
import { annexureRows, monthlyInvoiceFigures } from './monthlyInvoice';

// The monthly tax invoice (open with ?id=<invoiceId>): Print / Save as PDF uses the browser, so the PDF is real text.
// Layout chosen by the owner (2026-12-31): logo and company on the left, invoice facts on the right, client, one amounts table, bank details.
const money = (paise) => `₹${(Number(paise || 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const DUE_DAYS = 5; // the due date is this many days after the invoice date
/** DD/MM/YYYY in India time, `plusDays` later. */
const day = (v, plusDays = 0) => (v ? new Date(new Date(v).getTime() + plusDays * 86_400_000).toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata' }) : '');
/** One "Label: value" line; nothing at all when there is no value. */
const Fact = ({ k, v }) => (v ? <div><b>{k}:</b> {v}</div> : null);
/** An address on two lines of about the same length, broken at a comma (at a space when it has none). A very short one stays on one line. */
function Address({ text }) {
  const parts = String(text || '').split(/[,\n]+/).map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  const [bits, sep] = parts.length > 1 ? [parts, ', '] : [parts[0].split(/\s+/), ' '];
  const splits = bits.slice(1).map((_, i) => [bits.slice(0, i + 1).join(sep) + sep.trim(), bits.slice(i + 1).join(sep)]);
  const longest = (lines) => Math.max(...lines.map((l) => l.length));
  const lines = splits.length && bits.join(sep).length > 30 ? splits.reduce((best, l) => (longest(l) < longest(best) ? l : best)) : [bits.join(sep)];
  return lines.map((l) => <div key={l}>{l}</div>);
}

const SHOW_REGD_OFFICE = false; // hidden for now at the owner's request (2026-12-31)

/** The invoice itself, as the client gets it. Also shown to the admin before issuing (wrap it in .mi-root). */
export function MonthlyInvoiceSheet({ data }) {
  const f = monthlyInvoiceFigures(data);
  const { invoice: inv, seller, company: co } = data;
  const invoiceDate = inv.issued_at || inv.created_at;
  const taxes = [['IGST 18%', f.igst], ['SGST 9%', f.sgst], ['CGST 9%', f.cgst]].filter(([, paise]) => paise > 0);
  return (
    <main className="mi-page">
      {/* eslint-disable-next-line @next/next/no-img-element -- printed page: the plain file, not a lazy resized one */}
      <img className="mi-logo" src="/nexgo-invoice-logo.png" alt="NEXGO" />
      <div className="mi-two">
        <div>
          <b>{co.name}</b>
          <Address text={co.address} />
          <Fact k="Email" v={co.email} />
        </div>
        <h1 className="mi-title">TAX INVOICE</h1>
      </div>
      <div className="mi-two mi-gap">
        <div>
          <Fact k="PAN Number" v={co.pan} />
          <Fact k="CIN Number" v={co.cin} />
          <Fact k="GSTIN" v={co.gstin} />
        </div>
        <div>
          <Fact k="Invoice No." v={inv.invoice_number} />
          <Fact k="Invoice Date" v={day(invoiceDate)} />
          <Fact k="Due Date" v={day(invoiceDate, DUE_DAYS)} />
          <Fact k="Invoice Period" v={`${day(inv.period_start)} to ${day(inv.period_end)}`} />
        </div>
      </div>
      <hr />
      <div className="mi-two">
        <div>
          <b>Invoice To:</b>
          <div>{seller.legal_name}</div>
          <Address text={seller.registered_address} />
          <Fact k="Mobile" v={seller.phone} />
          <Fact k="Nexgo Code" v={seller.nexgo_code} />
        </div>
        <div>
          <Fact k="State Code" v={f.stateCode} />
          <Fact k="Place of Supply" v={f.placeOfSupply} />
          <Fact k="GSTIN" v={seller.gstin} />
          {/* Hidden at the owner's request (2026-12-31): <Fact k="Reverse Charge" v="No" /> */}
        </div>
      </div>
      <table className="mi-table">
        <thead><tr><th>Description</th><th className="c">HSN Code</th><th className="r">Shipments</th><th className="r">Amount</th></tr></thead>
        <tbody>
          <tr><td>Freight (shipping charges)</td><td className="c">996812</td><td className="r">{inv.shipment_count}</td><td className="r">{money(f.shippingPaise)}</td></tr>
          {taxes.map(([label, paise]) => <tr key={label}><td colSpan={3} className="r">{label}</td><td className="r">{money(paise)}</td></tr>)}
          <tr className="mi-total"><td colSpan={3} className="r">Invoice Amount</td><td className="r">{money(f.netPaise)}</td></tr>
        </tbody>
      </table>
      {(co.bank || co.accountNo) && (
        <>
          <hr />
          <div><b>Bank Details</b> (ignore if already paid)</div>
          <div className="mi-two">
            <div>
              <Fact k="Name" v={co.bankAccountName || co.name} />
              <Fact k="Bank" v={co.bank} />
              <Fact k="Account No." v={co.accountNo} />
            </div>
            <div>
              <Fact k="IFSC Code" v={co.ifsc} />
              <Fact k="Branch" v={co.branch} />
            </div>
          </div>
        </>
      )}
      <footer className="mi-foot">
        {SHOW_REGD_OFFICE && co.regdOffice && <div><b>Regd. Office:</b> {co.regdOffice}</div>}
        <div>This is a computer generated invoice. No signature is required.</div>
      </footer>
    </main>
  );
}

export default function MonthlyInvoiceViewer() {
  const id = useSearchParams().get('id') || '';
  const [state, setState] = useState({ id: '', data: null, error: '' });
  useEffect(() => {
    if (!id) return undefined;
    let live = true;
    apiFetch(`/v1/seller/invoices/${encodeURIComponent(id)}/lines`)
      .then((data) => live && setState({ id, data, error: '' }))
      .catch((e) => live && setState({ id, data: null, error: e instanceof ApiError && e.status === 401 ? 'Sign in to view this invoice.' : e.message || 'The invoice could not be loaded.' }));
    return () => { live = false; };
  }, [id]);

  const loading = !!id && state.id !== id;
  const data = state.data; const error = id ? state.error : 'No invoice selected.';
  const inv = data?.invoice;
  const download = (format) => saveRows(annexureRows(data), `invoice-${String(inv.invoice_number).replace(/[^A-Za-z0-9._-]+/g, '-')}`, format, 'Invoice');
  return (
    <div className="mi-root">
      <style>{INVOICE_CSS}</style>
      <header className="mi-bar">
        <b>Tax invoice{inv ? ` · ${inv.invoice_number}` : ''}</b>
        <button type="button" onClick={() => window.print()} disabled={!data}>Print / Save as PDF</button>
        <button type="button" onClick={() => download('xlsx')} disabled={!data}>Download Excel</button>
        <button type="button" onClick={() => download('csv')} disabled={!data}>Download CSV</button>
      </header>
      {loading && <p className="mi-msg">Preparing invoice…</p>}
      {!loading && error && <p className="mi-msg mi-err">{error}</p>}
      {!loading && data && (
        <MonthlyInvoiceSheet data={data} />
      )}
    </div>
  );
}

export const INVOICE_CSS = `
@page { size: A4; margin: 0; }
.mi-root { min-height: 100vh; background: #e9edf2; color: #111; font-family: Arial, 'Liberation Sans', Helvetica, sans-serif; }
.mi-bar { position: sticky; top: 0; z-index: 5; display: flex; align-items: center; gap: 12px; padding: 10px 20px; background: #fff; border-bottom: 1px solid #d5dce4; font-family: Arial, Helvetica, sans-serif; }
.mi-bar b { margin-right: auto; font-size: 15px; }
.mi-bar button { height: 36px; border-radius: 8px; border: 1px solid #3877fc; background: #3877fc; color: #fff; padding: 0 12px; font-size: 13px; font-weight: 700; cursor: pointer; }
.mi-bar button:disabled { opacity: .5; cursor: not-allowed; }
.mi-msg { text-align: center; padding: 40px; font-size: 14px; color: #52677a; font-family: Arial, Helvetica, sans-serif; }
.mi-err { color: #b23a2b; }
.mi-page { box-sizing: border-box; display: flex; flex-direction: column; width: 210mm; min-height: 297mm; margin: 20px auto; padding: 7mm 8mm; background: #fff; font-size: 11.5px; line-height: 1.55; overflow-wrap: break-word; box-shadow: 0 2px 14px rgba(20,44,66,.18); print-color-adjust: exact; -webkit-print-color-adjust: exact; }
.mi-logo { height: 46px; align-self: flex-start; margin-bottom: 12px; }
.mi-two { display: grid; grid-template-columns: 1.45fr 1fr; gap: 20px; }
.mi-gap { margin-top: 12px; }
.mi-title { margin: 0; font-size: 18px; line-height: 1.2; }
.mi-page hr { width: 100%; margin: 10px 0; border: 0; border-top: 1px solid #9aa3af; }
.mi-table { width: 100%; margin-top: 14px; border-collapse: collapse; line-height: 1.4; }
.mi-table th, .mi-table td { padding: 6px 9px; border: 1px solid #c9d0da; text-align: left; }
.mi-table th, .mi-total td { background: #f1f4f9; }
.mi-table .r { text-align: right; white-space: nowrap; }
.mi-table .c { text-align: center; }
.mi-total td { font-size: 12.5px; font-weight: 700; }
.mi-foot { margin-top: 18px; padding-top: 8px; border-top: 1px solid #c9d0da; font-size: 10px; color: #555; }
/* Inside the admin's check-before-issuing box: as wide as the box, no paper edge. */
.mi-root.mi-inbox { min-height: 0; background: #fff; }
.mi-inbox .mi-page { width: 100%; min-height: 0; margin: 0; padding: 22px clamp(12px, 4%, 34px); box-shadow: none; }
@media screen and (max-width: 640px) {
  .mi-bar { flex-wrap: wrap; padding: 10px 12px; }
  .mi-bar b { width: 100%; }
  .mi-page { width: 100%; min-height: 0; margin: 0; padding: 20px 14px; box-shadow: none; }
  .mi-two { grid-template-columns: 1fr; gap: 14px; }
  .mi-table th, .mi-table td { padding: 7px 6px; font-size: 11.5px; }
}
@media print { .mi-root { background: #fff; } .mi-bar { display: none; } .mi-page { margin: 0; box-shadow: none; } }
`;
