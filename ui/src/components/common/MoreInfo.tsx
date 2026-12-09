import React from 'react';

/**
 * Explanation or settings that most people can skip, one click away. See docs/design-system.md, "Components".
 *
 * A native disclosure (`details`/`summary`): keyboard, touch and screen readers get open/closed for free, and the
 * content stays in reading order right under its question, so the control it explains stays in view.
 *
 * `summary` names the question the text answers ("Where are these saved?", "Compare transcription models"), never
 * just "More": people scanning the page decide by it whether to open it. Keep what someone needs to choose, and any
 * warning about privacy or losing data, visible outside it.
 *
 *  variant="inline"   a line of help under a setting (default)
 *  variant="section"  a group of cards a page keeps closed, such as Advanced settings; `description` says what is in it
 *
 * `openSignal` opens it from code each time it changes to a new value: pass one per visit of a link that points inside
 * it, so following the link again reopens what the person closed. It never closes it. `onToggle` tells the page when
 * the person opens or closes it, for a page that shows more while it is open.
 */
export default function MoreInfo({
  summary,
  description,
  children,
  variant = 'inline',
  defaultOpen = false,
  openSignal,
  onToggle,
  id,
  className,
  style,
}: {
  summary: React.ReactNode;
  description?: React.ReactNode;
  children: React.ReactNode;
  variant?: 'inline' | 'section';
  defaultOpen?: boolean;
  openSignal?: string | number | null;
  onToggle?: (open: boolean) => void;
  id?: string;
  className?: string;
  style?: React.CSSProperties;
}) {
  const ref = React.useRef<HTMLDetailsElement>(null);
  // Opening from code, never closing: whatever the person opened stays open, and what they closed stays closed until
  // the next new signal.
  React.useEffect(() => {
    if (openSignal != null && openSignal !== '' && ref.current && !ref.current.open) ref.current.open = true;
  }, [openSignal]);
  const classes = ['gtd-more', variant === 'section' && 'gtd-more--section', className].filter(Boolean).join(' ');
  return (
    <details ref={ref} id={id} className={classes} open={defaultOpen || undefined} style={style}
      onToggle={onToggle ? (e) => onToggle(e.currentTarget.open) : undefined}>
      <summary className="gtd-more__summary">
        {variant === 'inline' && (
          <svg className="gtd-more__icon" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <circle cx="8" cy="8" r="6.4" stroke="currentColor" strokeWidth="1.3" />
            <path d="M8 7.2v4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
            <circle cx="8" cy="4.9" r="0.85" fill="currentColor" />
          </svg>
        )}
        <span className="gtd-more__label">
          <span className="gtd-more__title">{summary}</span>
          {description && <span className="gtd-more__description">{description}</span>}
        </span>
        <svg className="gtd-more__chevron" width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
          <path d="M3 2l3 3-3 3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </summary>
      <div className="gtd-more__body">{children}</div>
    </details>
  );
}
