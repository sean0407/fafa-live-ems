import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

/**
 * 「?」說明（盤點 #10）：滑鼠移上去、鍵盤 focus、點一下（手機也是點一下）都會顯示；
 * Esc、點別處、焦點離開會收起來；點一下打開的，再點一下關。畫面上只留不看會做錯的那一句，其他說明收在這裡。
 * 說明一直在頁面裡（收起來時隱藏），螢幕閱讀器 focus 到「?」時就讀得到。
 */
export function Help({ children, label = '說明' }: { children: ReactNode; label?: string }) {
  const [open, setOpen] = useState(false);
  // 怎麼打開的：點一下打開的，再點一下才關。滑鼠移上去或 focus 先打開了，接著那一下點擊是「要看」，不是「要關」
  const by = useRef<'click' | 'hover' | null>(null);
  const show = (how: 'click' | 'hover') => { if (!open) by.current = how; setOpen(true); };
  const id = useId();
  const box = useRef<HTMLSpanElement>(null);
  const tip = useRef<HTMLSpanElement>(null);
  // 放在「?」正下方置中；靠近畫面左右邊放不下時往內推，整塊都在畫面裡
  useLayoutEffect(() => {
    const el = tip.current, host = box.current;
    if (!open || !el || !host) return;
    const place = () => {
      const h = host.getBoundingClientRect();
      const w = el.offsetWidth;
      const x = Math.min(Math.max(8, h.left + h.width / 2 - w / 2), Math.max(8, document.documentElement.clientWidth - 8 - w));
      el.style.left = `${x - h.left}px`;
    };
    place();
    addEventListener('resize', place);
    return () => removeEventListener('resize', place);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    // Esc 只收這個說明，不連外面的彈出視窗一起關
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); } };
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', esc, true);
    return () => { document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', esc, true); };
  }, [open]);
  return (
    <span className="help" ref={box} onMouseEnter={() => show('hover')} onMouseLeave={() => { if (by.current !== 'click') setOpen(false); }}>
      <button type="button" className="help-btn" aria-label={label} aria-expanded={open} aria-controls={id} aria-describedby={id}
        onClick={() => { if (open && by.current === 'click') setOpen(false); else { by.current = 'click'; setOpen(true); } }}
        onFocus={() => show('hover')}
        // 焦點移到說明裡面（例如要選取文字）不算離開
        onBlur={(e) => { if (!box.current?.contains(e.relatedTarget as Node | null)) setOpen(false); }}>?</button>
      <span role="tooltip" id={id} ref={tip} className="help-tip" data-testid="help-tip" hidden={!open}>{children}</span>
    </span>
  );
}
