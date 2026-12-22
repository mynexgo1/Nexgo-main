'use client';

import { useLayoutEffect, useRef } from 'react';

// Size against the actual panel, including drawers and split views. Keep a single
// set of controls mounted so resizing never discards a selection or draft.
export default function FitTable({ children, className = '', style, ...props }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const table = ref.current;
    const heads = Array.from(table.tHead?.rows[0]?.cells || []);
    if (!heads.length) return undefined;
    const labels = heads.flatMap((cell) => {
      const text = cell.textContent.trim() || (cell.querySelector('input') ? 'Select' : 'Actions');
      return Array(cell.colSpan).fill(text);
    });
    const grouped = heads.length !== labels.length;
    let narrow;
    const fit = (width) => {
      const compact = width < Math.max(480, labels.length * (grouped ? 86 : 70));
      if (compact === narrow) return;
      narrow = compact;
      table.classList.toggle('nx-stacked', compact);
      if (!compact) return;
      for (const body of table.tBodies) {
        for (const row of body.rows) {
          for (const cell of row.cells) {
            if (cell.colSpan > 1) continue;
            const field = grouped ? cell.querySelector('input:not([type=checkbox]), select') : null;
            cell.dataset.label = field?.getAttribute('aria-label') || labels[cell.cellIndex] || '';
          }
        }
      }
    };
    fit(table.clientWidth);
    const observer = new ResizeObserver(([entry]) => fit(entry.contentRect.width));
    observer.observe(table);
    return () => observer.disconnect();
  }, [children]);

  return (
    <table {...props} ref={ref} className={`nx-fit ${className}`} style={{ ...style, tableLayout: 'fixed', minWidth: 0, width: '100%' }}>
      {children}
    </table>
  );
}
