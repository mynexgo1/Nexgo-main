'use client';

import { boxLooksWrong, boxNote } from '@/lib/boxWeight';

// Shown wherever a seller enters or books a box size: says when the box, not the real weight, sets the price. Amber when the box looks wrong
// (over 3x the weight), plain blue when it is just bigger. Nothing when the real weight sets the price.
export default function BoxWeightNote({ action, ...props }) {
  const text = boxNote(props);
  if (!text) return null;
  const warn = boxLooksWrong(props.deadG, props.billedG);
  return (
    <div role="note" style={{ marginTop: 12, padding: '10px 12px', borderRadius: 9, fontSize: 13, lineHeight: 1.5, display: 'flex', gap: 12, alignItems: 'center', justifyContent: 'space-between', ...(warn ? { background: '#FFF7E0', border: '1px solid #E0B24A', color: '#6B4A00' } : { background: '#EAF1FF', border: '1px solid #BBD0FF', color: '#1E3A8A' }) }}>
      <span>{text}</span>{action}
    </div>
  );
}
