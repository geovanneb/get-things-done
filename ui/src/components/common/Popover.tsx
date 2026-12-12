import { useLanguage } from '@/i18n/LanguageProvider';
import React, { useId } from 'react';
import ReactDOM from 'react-dom';
import { useDialogFocus } from '@/hooks/useDialogFocus';
import IconButton, { icons } from './IconButton';

/** Space between the anchor and the popover, and from the edges of the window. */
const GAP = 6;
const EDGE = 8;

export interface Placement { top: number; left: number; maxHeight: number }

/**
 * Where a popover of `size` goes by an anchor: under it when it fits, else above it when that fits, else on the side
 * with more room, as tall as that room allows (its body scrolls). Never past an edge of the window.
 */
export function placeBy(anchor: { top: number; bottom: number; left: number }, size: { width: number; height: number }, view: { width: number; height: number }): Placement {
  const below = view.height - EDGE - (anchor.bottom + GAP);
  const above = anchor.top - GAP - EDGE;
  const under = size.height <= below || (size.height > above && below >= above);
  const room = Math.max(0, under ? below : above);
  const height = Math.min(size.height, room);
  const top = under ? anchor.bottom + GAP : anchor.top - GAP - height;
  const left = Math.max(EDGE, Math.min(anchor.left, view.width - size.width - EDGE));
  return { top, left, maxHeight: room };
}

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
  const [place, setPlace] = React.useState<Placement | null>(null);

  React.useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel) return undefined;
    const measure = () => {
      const a = anchor.getBoundingClientRect();
      // The height it wants (its title and all of its body), not the height it was given last time.
      const header = panel.firstElementChild as HTMLElement | null;
      const body = panel.lastElementChild as HTMLElement | null;
      const height = (header?.offsetHeight ?? 0) + (body?.scrollHeight ?? 0) + panel.offsetHeight - panel.clientHeight;
      const next = placeBy(a, { width: panel.offsetWidth, height }, { width: window.innerWidth, height: window.innerHeight });
      setPlace((p) => (p && p.top === next.top && p.left === next.left && p.maxHeight === next.maxHeight ? p : next));
    };
    measure();
    window.addEventListener('resize', measure);
    // Scrolling the transcript (or the dialog it is in) moves the anchor: follow it.
    window.addEventListener('scroll', measure, true);
    // Typing a new name, an error or a suggestion changes its height: place it again.
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(panel.lastElementChild?.firstElementChild ?? panel);
    return () => { window.removeEventListener('resize', measure); window.removeEventListener('scroll', measure, true); observer?.disconnect(); };
  }, [anchor, panelRef]);

  // Focus moves in once it is placed and visible (it is hidden for the first measure).
  const shown = place !== null;
  React.useEffect(() => {
    const panel = panelRef.current;
    if (shown && panel && !panel.contains(document.activeElement)) panel.focus();
  }, [shown, panelRef]);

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
      style={{ '--popover-top': `${place?.top ?? 0}px`, '--popover-left': `${place?.left ?? 0}px`, '--popover-max-height': `${place?.maxHeight ?? 0}px`, visibility: place ? undefined : 'hidden' } as React.CSSProperties}>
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
