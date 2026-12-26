'use client';

import { boxLooksWrong, boxNote } from '@/lib/boxWeight';

// Shown wherever a seller enters or books a box size: says when the box, not the real weight, sets the price. Amber when the box looks wrong
// (over 3x the weight), plain blue when it is just bigger. Nothing when the real weight sets the price.
export default function BoxWeightNote({ action, ...props }) {
  const text = boxNote(props);
  if (!text) return null;
  const warn = boxLooksWrong(props.deadG, props.billedG);
  const tone = warn ? { background: '#FFF8E6', border: '1px solid #EBC46A', color: '#6B4A00', dot: '#C98A00' } : { background: '#EEF4FF', border: '1px solid #C7D8FF', color: '#1E3A8A', dot: '#3877fc' };
  return (
    <div role="note" style={{ marginTop: 16, padding: '14px 16px', borderRadius: 12, background: tone.background, border: tone.border, color: tone.color, display: 'flex', gap: 14, alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}>
      <span style={{ display: 'flex', gap: 12, alignItems: 'flex-start', flex: '1 1 320px', minWidth: 0 }}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={tone.dot} strokeWidth="2" aria-hidden="true" style={{ flex: 'none', marginTop: 1 }}><path d="M21 8l-9-5-9 5 9 5 9-5z" /><path d="M3 8v8l9 5 9-5V8" /><path d="M12 13v8" /></svg>
        <span style={{ fontSize: 13, lineHeight: 1.55 }}><b style={{ display: 'block', fontSize: 13.5, marginBottom: 2 }}>{warn ? 'Check the box size' : 'The box size sets the price'}</b>{text}</span>
      </span>
      {action}
    </div>
  );
}
