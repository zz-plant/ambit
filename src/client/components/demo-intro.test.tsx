/**
 * What a first visit to the demo reads before anything else. It opened on a
 * step of the tour, about a sample setup, and never said what Ambit was.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import DemoIntro from './DemoIntro';

const noop = () => {};

test('the card names Ambit and what it does first, with the tour and Map yours a press away', () => {
  const html = renderToStaticMarkup(<DemoIntro onTour={noop} onMapYours={noop} onDone={noop} />);
  const title = html.match(/<h2[^>]*>(.*?)<\/h2>/)?.[1] ?? '';
  expect(title).toMatch(/^Ambit /);
  expect(html.indexOf('<h2')).toBeLessThan(html.indexOf('<button'));
  expect(html).toMatch(/<button[^>]*>Take the tour<\/button>/);
  expect(html).toMatch(/<button[^>]*>Map yours<\/button>/);
  expect(html).not.toContain('1 of ');
});

test('it steps out of sight, and keeps its place, while something else is open there', () => {
  const html = renderToStaticMarkup(
    <DemoIntro onTour={noop} onMapYours={noop} onDone={noop} covered />
  );
  expect(html).toMatch(/<section[^>]* hidden/);
});
