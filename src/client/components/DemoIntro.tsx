import type { CSSProperties } from 'react';

interface DemoIntroProps {
  /** Undefined on narrow screens, where the card is not inset by the panels. */
  style?: CSSProperties;
  onTour: () => void;
  onMapYours: () => void;
  /** Closed without either; it counts as the first-run card seen. */
  onDone: () => void;
  /** Something else is open where the card sits. It keeps its place. */
  covered?: boolean;
}

/**
 * What a first visit to the demo reads: what Ambit does, in one sentence, and
 * how to read the map behind it. The tour used to open by itself on "One step
 * would open 2 more", which answers a question about a sample setup before the
 * page had said what it was a sample of. On a phone it also covered the map.
 */
export default function DemoIntro({
  style,
  onTour,
  onMapYours,
  onDone,
  covered = false,
}: DemoIntroProps) {
  return (
    <section
      className="app-guide app-tour app-intro"
      style={style}
      aria-label="What Ambit does"
      data-occludes-map
      hidden={covered}
    >
      <h2 className="app-tour-title">
        Ambit shows what your AI coding agents can do, and what to set up next
      </h2>
      <p className="app-tour-body">
        This is a sample setup. A filled circle works today. A ring is something you could set up
        next.
      </p>
      <div className="app-tour-nav">
        <button type="button" className="app-tour-back" onClick={onDone}>
          Look around
        </button>
        <button type="button" className="app-tour-back" onClick={onTour}>
          Take the tour
        </button>
        <button type="button" className="app-tour-next" onClick={onMapYours}>
          Map yours
        </button>
      </div>
    </section>
  );
}
