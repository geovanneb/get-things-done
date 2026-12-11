import { useLanguage } from '@/i18n/LanguageProvider';
import React, { useId } from 'react';
import ReactDOM from 'react-dom';
import { useDialogFocus } from '@/hooks/useDialogFocus';
import IconButton, { icons } from './IconButton';

/** Space between the anchor and the popover, and from the edges of the window. */
const GAP = 6;
const EDGE = 8;

/**
 * A small dialog anchored to the control that opened it, for a few controls about one thing on the page (naming a
 * speaker from the transcript). See docs/design-system.md, "Dialogs".
 *
 * Focus moves into it, Tab stays inside, Escape or a click outside closes it, and focus goes back to the anchor. It
 * sits under the anchor (above it when there is no room) and never leaves the window; on a phone it is a sheet at the
 * bottom of the screen. Open one at a time, and close it before opening a Modal from it.
 */
export default function Popover({ anchor, title, onClose, children }: {
  /** The control it belongs to: it is placed by it and focus returns to it. */
  anchor: HTMLElement;
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const { t } = useLanguage();
  const titleId = useId();
  const panelRef = useDialogFocus(true, onClose);
  const [place, setPlace] = React.useState<{ top: number; left: number } | null>(null);

  React.useLayoutEffect(() => {
    const measure = () => {
      const panel = panelRef.current;
      if (!panel) return;
      const a = anchor.getBoundingClientRect();
      const { width, height } = panel.getBoundingClientRect();
      const below = a.bottom + GAP;
      const top = below + height <= window.innerHeight - EDGE || a.top - GAP - height < EDGE ? below : a.top - GAP - height;
      const left = Math.max(EDGE, Math.min(a.left, window.innerWidth - width - EDGE));
      setPlace((p) => (p && p.top === top && p.left === left ? p : { top, left }));
    };
    measure();
    window.addEventListener('resize', measure);
    // Scrolling the transcript (or the dialog it is in) moves the anchor: follow it.
    window.addEventListener('scroll', measure, true);
    return () => { window.removeEventListener('resize', measure); window.removeEventListener('scroll', measure, true); };
  }, [anchor, panelRef]);

  // Focus goes back to the anchor when it closes, also where a click does not focus the button it lands on.
  React.useEffect(() => () => { if (document.contains(anchor)) anchor.focus({ preventScroll: true }); }, [anchor]);

  // A click outside closes it; a click on the anchor is left to the anchor, which toggles it.
  React.useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (panelRef.current?.contains(target) || anchor.contains(target)) return;
      onClose();
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [anchor, onClose, panelRef]);

  return ReactDOM.createPortal(
    <div ref={panelRef} role="dialog" aria-labelledby={titleId} tabIndex={-1} className="gtd-popover"
      style={{ '--popover-top': `${place?.top ?? 0}px`, '--popover-left': `${place?.left ?? 0}px`, visibility: place ? undefined : 'hidden' } as React.CSSProperties}>
      <div className="gtd-popover__header">
        <h2 id={titleId} className="gtd-popover__title">{title}</h2>
        <IconButton label={t('closeDialog')} icon={icons.close} size="sm" onClick={onClose} />
      </div>
      <div className="gtd-popover__body">{children}</div>
    </div>,
    // Inside the modal dialog the anchor is in, if any: assistive technology reads only what is inside an open modal.
    anchor.closest<HTMLElement>('.gtd-modal') ?? document.body,
  );
}
