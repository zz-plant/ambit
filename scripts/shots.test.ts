import { expect, test } from 'vitest';
import { contactSheet, pageUrl, parseShotArgs, selectShots, SHOTS, SIZES } from './shots.ts';

test('every shot is named once, is a page under the base, and is taken at a size there is', () => {
  const names = SHOTS.map(s => s.name);
  expect(new Set(names).size).toBe(names.length);
  for (const shot of SHOTS) {
    expect(shot.path.startsWith('/')).toBe(true);
    expect(shot.path.startsWith('/ambit/')).toBe(false);
    for (const size of shot.sizes) expect(Object.keys(SIZES)).toContain(size);
  }
});

test('the sheet marks a shot a check flagged, and says what it found', () => {
  const html = contactSheet([
    { name: 'map-rest', size: 'desk', file: 'map-rest--desk.png', found: [], revision: null },
    {
      name: 'map-rest',
      size: 'wide',
      file: 'map-rest--wide.png',
      revision: null,
      found: ['the status pill wraps onto a second line'],
    },
  ]);
  expect(html).toContain('<figure class="desk"><img src="map-rest--desk.png"');
  expect(html).toContain('<figure class="wide flagged">');
  expect(html).toContain('<b>the status pill wraps onto a second line</b>');
});

test('a running site can be checked at one size without building or taking offline shots', () => {
  const options = parseShotArgs(['--url', 'https://ambit.kanav.net/', '--size=phone', '--strict']);
  expect(options).toMatchObject({
    origin: 'https://ambit.kanav.net',
    base: '/',
    size: 'phone',
    strict: true,
  });
  const shots = selectShots(options);
  expect(shots.map(s => s.name)).toContain('map-rest');
  expect(shots.every(s => !s.live && !s.offline && s.sizes.includes('phone'))).toBe(true);
  expect(pageUrl(options.origin!, options.base, '/?demo=1')).toBe(
    'https://ambit.kanav.net/?demo=1'
  );
});

test('a site under a path prefix keeps that prefix', () => {
  const options = parseShotArgs(['--url', 'https://zz-plant.github.io/ambit/']);
  expect(options).toMatchObject({ origin: 'https://zz-plant.github.io', base: '/ambit/' });
  expect(pageUrl(options.origin!, options.base, '/?demo=1')).toBe(
    'https://zz-plant.github.io/ambit/?demo=1'
  );
});

test('the sheet reports navigation failures without linking to a missing PNG', () => {
  const html = contactSheet([
    {
      name: 'map-rest',
      size: 'phone',
      file: null,
      found: ['net::ERR_CONNECTION_REFUSED'],
      revision: null,
    },
  ]);
  expect(html).toContain('net::ERR_CONNECTION_REFUSED');
  expect(html).not.toContain('<img');
});

test('bad shot names, incompatible sizes and ambiguous URLs fail before starting Chrome', () => {
  expect(() => selectShots(parseShotArgs(['--only', 'map-rets']))).toThrow('map-rets');
  expect(() => selectShots(parseShotArgs(['--only', 'map-selected', '--size', 'wide']))).toThrow(
    'wide'
  );
  expect(() =>
    selectShots(parseShotArgs(['--url', 'http://localhost:3000', '--only', 'welcome']))
  ).toThrow('welcome');
  expect(() => parseShotArgs(['--url', 'https://zz-plant.github.io/ambit/?demo=1'])).toThrow(
    '--url'
  );
  expect(() => parseShotArgs(['--url', 'http://localhost:3000', '--home', '/tmp/fixture'])).toThrow(
    '--home'
  );
});

test('an expected revision is a full commit SHA and makes stale captures fail', () => {
  const revision = 'a'.repeat(40);
  expect(parseShotArgs(['--expect-revision', revision])).toMatchObject({ revision, strict: true });
  expect(() => parseShotArgs(['--expect-revision', 'deadbeef'])).toThrow('commit SHA');
});
