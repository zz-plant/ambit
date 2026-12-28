/**
 * Popover for overlaying a second machine's snapshot onto the capability map.
 *
 * Reads the file wholly inside the browser tab via FileReader / File.text();
 * nothing is uploaded anywhere.
 */
import { type DragEvent, type KeyboardEvent, useEffect, useRef, useState } from 'react';
import { usePressAway } from '../../hooks/usePressAway';
import type { Item } from '../../utils/configImporter';
import { Command } from '../Command';
import {
  COMPARE_FILL,
  COMPARE_LABEL,
  COMPARE_SYM,
  type ComparedMachine,
  compareSummary,
  parseCompareSnapshot,
} from './compare';

interface CompareMenuProps {
  items: Item[];
  compared: ComparedMachine | null;
  onLoad: (machine: ComparedMachine) => void;
  onClear: () => void;
  onClose: () => void;
}

const COMPARE_KEY_ORDER = ['both', 'only-here', 'only-there', 'broken-here'] as const;

export function CompareMenu({ items, compared, onLoad, onClear, onClose }: CompareMenuProps) {
  const box = useRef<HTMLElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);

  usePressAway(box, onClose, '[data-compare-toggle]');
  useEffect(() => {
    box.current?.querySelector('button')?.focus();
  }, []);

  const closeOnEscape = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    onClose();
    document.querySelector<HTMLElement>('[data-compare-toggle]')?.focus();
  };

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = parseCompareSnapshot(text);
      if (!parsed.ok) {
        setError(parsed.error);
        return;
      }
      setError(null);
      onLoad(parsed.machine);
    } catch {
      setError('Could not read that file.');
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    void handleFile(e.dataTransfer.files?.[0]);
  };

  const summary = compared ? compareSummary(items, compared) : null;

  return (
    <section className="civ-key civ-compare-menu" aria-label="Compare machines" ref={box}>
      <input
        ref={inputRef}
        type="file"
        accept=".json,application/json"
        className="visually-hidden"
        onChange={e => {
          void handleFile(e.target.files?.[0]);
          e.target.value = '';
        }}
      />

      {compared && summary ? (
        <>
          <p className="civ-key-lead">
            Compared against <strong>{compared.name}</strong>
          </p>
          <p className="civ-compare-counts">
            {summary.both} both · {summary.onlyHere} only here · {summary.onlyThere} only there ·{' '}
            {summary.brokenHere} failing here
          </p>
          <ul className="civ-key-list">
            {COMPARE_KEY_ORDER.map(status => (
              <li key={status} className="civ-key-row">
                <span
                  className="civ-compare-swatch"
                  style={{
                    background: COMPARE_FILL[status],
                    color: status === 'broken-here' ? 'var(--text-primary)' : 'var(--on-accent)',
                  }}
                  aria-hidden="true"
                >
                  {COMPARE_SYM[status]}
                </span>
                <span>{COMPARE_LABEL[status]}</span>
              </li>
            ))}
          </ul>
          <div className="civ-compare-actions">
            <button
              type="button"
              className="civ-key-row civ-key-row--button"
              onKeyDown={closeOnEscape}
              onClick={() => inputRef.current?.click()}
            >
              Load another file…
            </button>
            <button
              type="button"
              className="civ-key-row civ-key-row--button"
              onKeyDown={closeOnEscape}
              onClick={() => {
                setError(null);
                onClear();
                onClose();
              }}
            >
              Clear comparison
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="civ-key-lead">
            Overlay another machine&apos;s snapshot in this tab. Nothing leaves your browser.
          </p>
          {/* biome-ignore lint/a11y/noStaticElementInteractions: file drop zone wraps a keyboard-operable button */}
          <div
            className={`civ-compare-drop${dragOver ? ' is-over' : ''}`}
            onDragOver={e => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={handleDrop}
          >
            <button
              type="button"
              className="civ-key-row civ-key-row--button"
              onKeyDown={closeOnEscape}
              onClick={() => inputRef.current?.click()}
            >
              Choose snapshot JSON…
            </button>
          </div>
          <p className="civ-compare-cmd">
            <Command text="ambit drift --snapshot other-mac.json" />
          </p>
        </>
      )}

      {error && (
        <p className="civ-compare-err" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
