import { useLanguage } from '@/i18n/LanguageProvider';
import React from 'react';
import { Field, groupOptions, useFieldProps } from './Input';
import { matchesSearch, searchWords } from '@/utils/optionSearch';

/** One choice of a SearchSelect. */
export interface SearchOption {
  value: string;
  label: string;
  /** Options with the same group, next to each other, are listed under that heading. */
  group?: string;
  /** Also found by these words (a person's role and organization), besides the label. */
  keywords?: string[];
  /** Always listed, whatever is typed ("Not named yet", "Someone else…"). */
  pinned?: boolean;
}

interface SearchSelectProps {
  value: string;
  /** `typed`: what was typed when the choice was made, for a choice that takes it further ("Someone else…"). */
  onChange: (value: string, typed: string) => void;
  options: ReadonlyArray<SearchOption>;
  label?: React.ReactNode;
  hint?: React.ReactNode;
  'aria-label'?: string;
  placeholder?: string;
  disabled?: boolean;
  size?: 'sm' | 'md';
  style?: React.CSSProperties;
}

/** Whether a key belongs to an input method still composing (Japanese conversion): it is left to that method. */
const composing = (e: React.KeyboardEvent) => e.nativeEvent.isComposing || e.keyCode === 229;

/**
 * A choice from a long list that is found by typing (a person to name a speaker with). See docs/design-system.md,
 * "Forms". An ARIA combobox: the field shows the current choice; clicking it or Down lists every choice, typing
 * narrows the list (every typed word, in any order, in the label or the keywords). Up and Down move, Enter takes the
 * highlighted choice, Escape closes the list and keeps the choice, and leaving the field cancels what was typed. The
 * list is part of the page, not a layer above it, so it stays inside a popover or dialog. Keys of a Japanese input
 * method are left to it while it composes.
 */
export default function SearchSelect({ value, onChange, options, label, hint, 'aria-label': ariaLabel, placeholder, disabled, size = 'md', style }: SearchSelectProps) {
  const { t } = useLanguage();
  const a11y = useFieldProps(undefined, { hint });
  const listId = `${a11y.id}-list`;
  const optionId = (i: number) => `${a11y.id}-option-${i}`;
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState('');
  // The highlighted choice, by value: a list that changes under it (people read again) never moves Enter to another.
  const [activeValue, setActiveValue] = React.useState<string | null>(null);
  const listRef = React.useRef<HTMLDivElement>(null);
  const inputRef = React.useRef<HTMLInputElement>(null);

  const words = searchWords(query);
  const shown = options.filter((o) => o.pinned || matchesSearch(words, o.label, o.keywords));
  const matches = shown.filter((o) => !o.pinned).length;
  const current = options.find((o) => o.value === value);
  const active = activeValue === null ? -1 : shown.findIndex((o) => o.value === activeValue);

  // Typed words highlight the first person found, never a pinned "Not named yet": with no one found, nothing is
  // highlighted and Enter does nothing, so it never clears a name. Nothing typed: the current choice.
  const firstFor = (q: string): string | null => {
    const w = searchWords(q);
    if (w.length === 0) return current ? current.value : null;
    return options.find((o) => !o.pinned && matchesSearch(w, o.label, o.keywords))?.value ?? null;
  };
  const openList = () => {
    if (disabled) return;
    setOpen(true);
    setActiveValue(current ? current.value : null);
  };
  const close = () => { setOpen(false); setQuery(''); setActiveValue(null); };
  const choose = (o: SearchOption) => { if (disabled) return; const typed = query.trim(); close(); onChange(o.value, typed); };

  // A field that becomes disabled (a save is running) closes its list.
  React.useEffect(() => { if (disabled) close(); }, [disabled]);
  // Back to showing the choice with the field still focused: all of it selected, so typing starts a new search.
  React.useEffect(() => {
    if (!open && document.activeElement === inputRef.current) inputRef.current?.select();
  }, [open, value]);

  // The highlighted choice stays in view as Up and Down move through a long list.
  React.useEffect(() => {
    if (!open || active < 0) return;
    const el = listRef.current?.querySelector<HTMLElement>(`#${CSS.escape(optionId(active))}`);
    el?.scrollIntoView?.({ block: 'nearest' });
    // optionId only depends on the field's id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, active]);

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (composing(e)) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) { openList(); return; }
      if (shown.length === 0) return;
      const down = e.key === 'ArrowDown';
      const next = active < 0 ? (down ? 0 : shown.length - 1) : (active + (down ? 1 : shown.length - 1)) % shown.length;
      setActiveValue(shown[next]!.value);
    } else if (e.key === 'Enter') {
      if (!open) return;
      e.preventDefault();
      const o = shown[active];
      if (o) choose(o);
    } else if (e.key === 'Escape') {
      // Only the list closes: a dialog around it stays open (useDialogFocus leaves an open combobox's Escape alone).
      if (open) { e.preventDefault(); e.stopPropagation(); close(); }
    }
  };

  const onType = (raw: string) => {
    // Typed into the closed field after the choice shown there (its text was not selected): only the new letters.
    const q = !open && current && raw.startsWith(current.label) ? raw.slice(current.label.length) : raw;
    setQuery(q);
    setOpen(true);
    setActiveValue(firstFor(q));
  };

  let index = -1;
  return (
    <Field label={label} hint={hint} htmlFor={a11y.id} style={style}>
      <div className="gtd-search-select">
        <input
          {...a11y}
          ref={inputRef}
          type="text"
          role="combobox"
          aria-label={ariaLabel}
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-autocomplete="list"
          aria-activedescendant={open && active >= 0 && shown[active] ? optionId(active) : undefined}
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          className={['gtd-control', 'gtd-search-select__input', size === 'sm' && 'gtd-control--sm'].filter(Boolean).join(' ')}
          // Closed, it shows the choice; open, what is typed, with the choice as the placeholder.
          value={open ? query : current?.label ?? ''}
          placeholder={open ? current?.label ?? placeholder : placeholder}
          onFocus={(e) => e.currentTarget.select()}
          onClick={() => { if (!open) openList(); }}
          onChange={(e) => onType(e.target.value)}
          onKeyDown={onKeyDown}
          onBlur={close}
        />
        {open && (
          // A press on the list keeps the focus in the field, so the choice is made before the field closes it.
          <div ref={listRef} id={listId} role="listbox" aria-label={ariaLabel ?? (typeof label === 'string' ? label : undefined)} className="gtd-search-select__list" onMouseDown={(e) => e.preventDefault()}>
            {groupOptions(shown).map((g, gi) => {
              const items = g.options.map((o) => {
                index += 1;
                const i = index;
                return (
                  <div key={o.value} id={optionId(i)} role="option" aria-selected={o.value === value}
                    className={['gtd-search-select__option', i === active && 'gtd-search-select__option--active', o.value === value && 'gtd-search-select__option--selected'].filter(Boolean).join(' ')}
                    onMouseMove={() => { if (activeValue !== o.value) setActiveValue(o.value); }} onClick={() => choose(o)}>
                    {o.label}
                  </div>
                );
              });
              if (!g.group) return <React.Fragment key={`none-${gi}`}>{items}</React.Fragment>;
              const headingId = `${a11y.id}-group-${gi}`;
              return (
                <div key={`${g.group}-${gi}`} role="group" aria-labelledby={headingId}>
                  <div id={headingId} role="presentation" className="gtd-search-select__group">{g.group}</div>
                  {items}
                </div>
              );
            })}
          </div>
        )}
        {/* Outside the list (a listbox holds only choices), and there while open so a screen reader hears it change. */}
        {open && <div role="status" className="gtd-search-select__empty">{words.length > 0 && matches === 0 ? t('searchSelect.noMatches', { query: query.trim() }) : ''}</div>}
      </div>
    </Field>
  );
}
