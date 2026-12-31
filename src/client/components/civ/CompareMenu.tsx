/**
 * Popover for overlaying a second machine's snapshot onto the capability map.
 *
 * Reads the file wholly inside the browser tab via File.text();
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
  type CompareStatus,
  compareSummary,
  parseCompareSnapshot,
} from './compare';

interface CompareMenuProps {
  items: Item[];
  compared: ComparedMachine | null;
  /** `url(#...)` of the diagonal stripe pattern defined by the map SVG. */
  hazard: string;
  onLoad: (machine: ComparedMachine) => void;
  onClear: () => void;
  onClose: () => void;
}

const BASE_KEY_ORDER: CompareStatus[] = ['both', 'only-here', 'only-there', 'broken-here'];

function CompareSwatch({ status, hazard }: { status: CompareStatus; hazard: string }) {
  const striped = status === 'broken-here' || status === 'broken-both';
  const fill = striped ? hazard : COMPARE_FILL[status];
  const stroke = striped ? 'var(--error)' : 'var(--on-accent)';
  const textFill = striped ? 'var(--text-primary)' : 'var(--on-accent)';
  return (
    <svg width={20} height={20} viewBox="-10 -10 20 20" aria-hidden="true">
      <circle r={7.5} fill={fill} stroke={stroke} strokeWidth={striped ? 1.75 : 1.5} />
      <text
        y={3.5}
        textAnchor="middle"
        fontSize={10}
        fontWeight={700}
        fill={textFill}
        style={{ fontFamily: 'var(--font-sans)' }}
      >
        {COMPARE_SYM[status]}
      </text>
    </svg>
  );
}

export function CompareMenu({
  items,
  compared,
  hazard,
  onLoad,
  onClear,
  onClose,
}: CompareMenuProps) {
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
  const keyOrder: CompareStatus[] = summary
    ? [
        ...BASE_KEY_ORDER,
        ...(summary.brokenThere > 0 ? (['broken-there'] as const) : []),
        ...(summary.brokenBoth > 0 ? (['broken-both'] as const) : []),
      ]
    : BASE_KEY_ORDER;
  const countParts = summary
    ? [
        `${summary.both} both`,
        `${summary.onlyHere} only here`,
        `${summary.onlyThere} only there`,
        `${summary.brokenHere} failing here`,
        ...(summary.brokenThere > 0 ? [`${summary.brokenThere} failing there`] : []),
        ...(summary.brokenBoth > 0 ? [`${summary.brokenBoth} failing both`] : []),
      ]
    : [];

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
            {compared.serverCount !== undefined ? ` (${compared.serverCount} servers)` : ''}
          </p>
          {compared.stale && (
            <p className="civ-compare-warn" role="status">
              Snapshot is over 14 days old.
            </p>
          )}
          <p className="civ-compare-counts">{countParts.join(' · ')}</p>
          <ul className="civ-key-list">
            {keyOrder.map(status => (
              <li key={status} className="civ-key-row">
                <CompareSwatch status={status} hazard={hazard} />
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
