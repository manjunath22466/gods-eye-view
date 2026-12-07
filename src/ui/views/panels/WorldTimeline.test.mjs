// The world timeline shows the world time while a layer with time to show is
// on, with play and pause on the left and the way back to live on the right.
import '../../../testSupport/registerDom.mjs';
import { installFakeResizeObserver } from '../../../testSupport/fakeResizeObserver.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp, nextTick, reactive } from 'vue';
import { createPinia } from 'pinia';
import { FLIGHT_REPLAY_ID, worldClock } from '../../../time/worldClock.js';
import { createFlightReplay } from '../../../layers/flights/trackReplay.js';
import { fromDegrees, toLonLatH } from '../../../geo/ellipsoid.js';
import { vec } from '../../../geo/vector.js';
import WorldTimeline from './WorldTimeline.vue';
import { useWorldTimeStore, WORLD_TIME_SPEEDS } from '../../stores/worldTime.js';
import { useOmnibarStore } from '../../stores/omnibar.js';

function mount(t, controls) {
  document.body.replaceChildren();
  const pinia = createPinia();
  if (controls) useOmnibarStore(pinia).connect(controls);
  const app = createApp(WorldTimeline).use(pinia);
  app.mount(document.body.appendChild(document.createElement('div')));
  t.after(() => {
    app.unmount();
    // The store outlives the view; dispose it with its clock subscription.
    useWorldTimeStore(pinia).$dispose();
    worldClock.goLive();
    // The clock keeps its rate; the next test starts at real time.
    worldClock.setRate(1);
  });
  return () => document.getElementById('world-timeline');
}

const speedLabel = (bar) => bar().querySelector('.world-timeline-speed output').textContent;
async function stepSpeed(bar, direction, count = 1) {
  for (let index = 0; index < count; index += 1) {
    bar().querySelector(`[data-speed="${direction}"]`).click();
    await nextTick();
  }
}

// A layer that moves with the clock and has an hour of frames.
function supportingLayer(t, at) {
  const release = worldClock.hold('test-radar');
  const unregister = worldClock.register({
    id: 'test-radar',
    coverage: () => ({ start: at - 3_600_000, end: at }),
  });
  t.after(() => {
    unregister();
    release();
  });
  return () => {
    unregister();
    release();
  };
}

test('selected flight shows connected coverage, scrubs its recorded pose and returns to live', async (t) => {
  const sizes = installFakeResizeObserver();
  t.after(sizes.restore);
  const bar = mount(t);
  const now = Date.now();
  const start = now - 600_000;
  const unregister = worldClock.register({
    id: 'rocket-launches',
    coverage: () => ({
      start: start - 60_000,
      end: now,
      marks: [
        { time: start + 30_000, label: 'Launch during flight' },
        { time: start + 300_000, label: 'Launch after flight' },
      ],
    }),
  });
  t.after(unregister);
  const changes = [];
  const replay = createFlightReplay({ onChange: (started) => changes.push(started) });
  t.after(() => replay.clear());
  const point = (offset, lon, breakBefore) => ({
    timeMs: start + offset,
    position: fromDegrees(lon, 0, 3_000),
    track: 90,
    breakBefore,
  });
  replay.update([
    point(0, 0),
    point(60_000, 0.1),
    point(180_000, 0.3, true),
    point(240_000, 0.4),
  ], 'TEST123');
  await nextTick();
  const track = bar().querySelector('.world-timeline-track');
  sizes.report(track, 1000, 62);
  const coverageColors = [...bar().querySelectorAll('.world-timeline-cells')]
    .map((cell) => cell.style.getPropertyValue('--timeline-layer-color'));
  assert.equal(coverageColors.filter((color) => color === '#54d7f4').length, 2);
  assert.ok(coverageColors.includes('#ffad77'), 'space mission coverage stays visible alongside the flight');
  assert.equal(bar().querySelectorAll('.world-timeline-tick').length, 1);
  assert.ok(bar().querySelector('.world-timeline-icon-line').textContent.includes('flight'));
  assert.equal(bar().querySelector('.world-timeline-event-title').textContent, 'TEST123');
  bar().querySelector('.world-timeline-density').click();
  await nextTick();
  assert.equal(bar().querySelectorAll('.world-timeline-flight-range').length, 2);
  bar().querySelector('.world-timeline-density').click();
  await nextTick();
  bar().querySelector('button[aria-label="Go to start"]').click();
  assert.equal(worldClock.now(), start);
  assert.deepEqual(changes, [true], 'entering replay asks the camera to follow once');

  const input = bar().querySelector('input[type=range]');
  const scrub = (offset) => {
    input.value = String(start + offset);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  await nextTick();
  scrub(30_000);
  const position = vec();
  replay.pose(position);
  assert.equal(worldClock.now(), start + 30_000);
  assert.ok(Math.abs(toLonLatH(position).lon - 0.05) < 0.002, JSON.stringify(toLonLatH(position)));
  scrub(120_000);
  replay.pose(position);
  assert.ok(Math.abs(toLonLatH(position).lon - 0.1) < 0.002, 'holds the last recorded point through a gap');
  await nextTick();
  bar().querySelector('button[aria-label="Play"]').click();
  assert.equal(worldClock.isPlaying(), true);
  await nextTick();
  assert.notEqual(track.style.getPropertyValue('--coverage-sweep-width'), '');
  worldClock.seek(start + 300_000, { source: FLIGHT_REPLAY_ID });
  assert.equal(worldClock.isPlaying(), false);
  assert.equal(worldClock.now(), start + 240_000, 'playback stops at the final fix');
  bar().querySelector('button[aria-label="Back to live"]').click();
  assert.equal(worldClock.isLive(), true);
  assert.equal(replay.active(), false);
});

test('selecting a flight does not interrupt a later world replay', async (t) => {
  const bar = mount(t);
  const now = Date.now();
  supportingLayer(t, now);
  const selectedAt = now - 10000;
  worldClock.seek(selectedAt);
  worldClock.play({ continuous: true });
  const before = worldClock.getState();
  const changes = [];
  const replay = createFlightReplay({ onChange: (started) => changes.push(started) });
  t.after(replay.clear);
  replay.update([
    { timeMs: now - 180000, position: fromDegrees(0, 0, 3000) },
    { timeMs: now - 120000, position: fromDegrees(0.1, 0, 3000) },
  ], 'TEST123');
  await nextTick();
  const after = worldClock.getState();
  assert.equal(after.playing, true);
  assert.equal(after.jumps, before.jumps);
  assert.ok(after.timeMs >= selectedAt);
  assert.deepEqual(changes, []);
  assert.equal(bar().querySelector('button[aria-label="Pause"]').disabled, false);
  worldClock.seek(now - 150000);
  assert.deepEqual(changes, [], 'another consumer seeking inside the flight does not acquire it');
  worldClock.seek(now - 150000, { source: FLIGHT_REPLAY_ID });
  assert.deepEqual(changes, [true]);
  worldClock.seek(now - 5000);
  assert.equal(replay.active(), false);
  replay.clear();
  assert.equal(worldClock.isLive(), false);
  assert.ok(worldClock.now() >= now - 5000);
});

test('future coverage starts at wall time in both replay and simulation', async (t) => {
  const bar = mount(t);
  const now = Date.now();
  const hour = 3_600_000;
  t.mock.method(worldClock, 'wallNow', () => now);
  const unregister = ['satellites', 'rocket-launches'].map((id) => worldClock.register({
    id,
    coverage: () => ({
      start: now - hour, end: now + hour,
      marks: [now - hour / 4, now, now + hour / 4],
    }),
  }));
  t.after(() => unregister.forEach((remove) => remove()));

  const boundary = () => bar().querySelector('.world-timeline-track').style.getPropertyValue('--coverage-live-edge');
  const futureTicks = () => [...bar().querySelectorAll('.world-timeline-tick')].map((tick) =>
    tick.hasAttribute('data-future'));
  worldClock.seek(now - hour / 2);
  await nextTick();
  assert.equal(boundary(), '75%');
  assert.equal(bar().querySelectorAll('.world-timeline-cells').length, 2);

  worldClock.seek(now + hour / 2);
  await nextTick();
  assert.equal(boundary(), '25%');
  assert.deepEqual(futureTicks(), [false, false, true]);

  bar().querySelector('.world-timeline-density').click();
  await nextTick();
  assert.equal(boundary(), '50%');
  assert.equal(bar().querySelector('.world-timeline-cells'), null);
  assert.deepEqual(futureTicks(), [false, false, true]);
});

test('layer icons pan with the coverage midpoint even when the cells fill the window', async (t) => {
  const sizes = installFakeResizeObserver();
  t.after(sizes.restore);
  const bar = mount(t);
  const midpoint = Date.now() - 86_400_000;
  const unregister = worldClock.register({
    id: 'rocket-launches',
    coverage: () => ({ start: midpoint - 3_600_000, end: midpoint + 3_600_000 }),
  });
  t.after(unregister);
  worldClock.seek(midpoint);
  await nextTick();
  const track = bar().querySelector('.world-timeline-track');
  const slider = track.querySelector('input');
  sizes.report(track, 1_000, 62);
  await nextTick();
  const icon = () => track.querySelector('.world-timeline-icon-line .ui-icon');
  assert.equal(icon().style.left, '50%');
  const visibleDuration = Number(slider.max) - Number(slider.min);
  worldClock.seek(midpoint + visibleDuration / 4);
  await nextTick();
  assert.equal(icon().style.left, '25%');
  worldClock.seek(midpoint + visibleDuration);
  await nextTick();
  assert.equal(icon(), null);
  assert.ok(track.querySelector('.world-timeline-cells'), 'the in-view cells remain visible');
});

test('the timeline shows live, and plays, pauses and goes back', async (t) => {
  const bar = mount(t);
  const at = Date.UTC(2026, 9, 30, 6, 15, 42);
  supportingLayer(t, at);
  await nextTick();
  assert.ok(bar(), 'shown while live');
  assert.equal(worldClock.isLive(), true);

  worldClock.seek(at);
  await nextTick();
  assert.ok(bar());
  const time = bar().querySelector('time');
  assert.equal(time.getAttribute('datetime'), new Date(at).toISOString());
  assert.match(time.textContent, /UTC$/);
  const play = bar().querySelector('.world-timeline-play');
  assert.equal(play.getAttribute('aria-label'), 'Play');

  play.click();
  await nextTick();
  assert.equal(worldClock.isPlaying(), true);
  assert.equal(play.getAttribute('aria-label'), 'Pause');
  play.click();
  await nextTick();
  assert.equal(worldClock.isPlaying(), false);

  bar().querySelector('button[aria-label="Back to live"]').click();
  await nextTick();
  assert.equal(worldClock.isLive(), true);
  assert.ok(bar(), 'still shown, live');
});

test('coverage cells follow registered time and the layer tray uses the shared controls', async (t) => {
  const on = reactive(new Set(['weather-satellite', 'flights']));
  const toggled = [];
  const bar = mount(t, {
    layers: () => [
      { id: 'weather-satellite', name: 'Satellite clouds', enabled: on.has('weather-satellite') },
      { id: 'weather-radar', name: 'Rain radar', enabled: on.has('weather-radar') },
      { id: 'flights', name: 'Live Flights', enabled: on.has('flights') },
    ],
    setLayer(id, enabled) {
      toggled.push({ id, enabled });
      if (!enabled) on.delete(id);
    },
  });
  const now = Date.now();
  const start = now - 60 * 60_000;
  const end = now - 30 * 60_000;
  const release = worldClock.hold('weather-satellite');
  const unregister = worldClock.register({ id: 'weather-satellite', coverage: () => ({ start, end }) });
  t.after(() => { unregister(); release(); });
  worldClock.seek(start + 15 * 60_000);
  await nextTick();
  const track = bar().querySelector('.world-timeline-track');
  const coverage = track.querySelector('.world-timeline-cells');
  assert.ok(coverage);
  assert.ok(Math.abs(Number.parseFloat(coverage.style.getPropertyValue('--coverage-start')) - 25) < 0.1);
  assert.ok(Math.abs(Number.parseFloat(coverage.style.getPropertyValue('--coverage-width')) - 50) < 0.1);
  assert.equal(track.style.getPropertyValue('--timeline-progress'), '50%');

  const layerButton = bar().querySelector('.world-timeline-layer-trigger');
  assert.equal(layerButton.textContent.trim().slice(-1), '2');
  layerButton.click();
  await nextTick();
  const buttons = () => [...bar().querySelectorAll('#world-timeline-layer-tray button')];
  const layerNames = () => buttons().map((button) => button.getAttribute('aria-label'));
  assert.deepEqual(layerNames(), ['Satellite clouds', 'Live Flights']);
  const colorOf = (element) => element.style.getPropertyValue('--timeline-layer-color');
  const layerColor = colorOf(buttons()[0]);
  assert.ok(layerColor);
  assert.equal(colorOf(coverage), layerColor);
  assert.equal(coverage.style.getPropertyValue('--coverage-top'), '0%');
  assert.equal(coverage.style.getPropertyValue('--coverage-bottom'), '0%');
  assert.equal(colorOf(track.querySelector('.world-timeline-icon-line .material-symbols-outlined')), layerColor);
  const unregisterRadar = worldClock.register({
    id: 'weather-radar',
    coverage: () => ({ start: start + 15 * 60_000, end }),
  });
  t.after(unregisterRadar);
  on.add('weather-radar');
  await nextTick();
  assert.deepEqual(layerNames(), ['Satellite clouds', 'Rain radar', 'Live Flights']);
  assert.notEqual(colorOf(buttons()[1]), layerColor);
  const cells = [...track.querySelectorAll('.world-timeline-cells')];
  assert.deepEqual(
    cells.map(({ style }) => [
      style.getPropertyValue('--coverage-top'),
      style.getPropertyValue('--coverage-bottom'),
    ]),
    [['0%', '0%'], ['0%', '50%'], ['50%', '0%']],
  );
  assert.equal(colorOf(cells[1]), layerColor);
  assert.equal(colorOf(cells[2]), colorOf(buttons()[1]));

  buttons()[1].click();
  assert.deepEqual(toggled, [{ id: 'weather-radar', enabled: false }]);
  await nextTick();
  assert.deepEqual(layerNames(), ['Satellite clouds', 'Live Flights']);
  assert.equal(layerButton.textContent.trim().slice(-1), '2');
  buttons()[1].click();
  assert.deepEqual(toggled, [
    { id: 'weather-radar', enabled: false },
    { id: 'flights', enabled: false },
  ]);
  await nextTick();
  assert.deepEqual(layerNames(), ['Satellite clouds']);
  buttons()[0].dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));
  await nextTick();
  assert.equal(layerButton.getAttribute('aria-expanded'), 'false');
  bar().querySelector('.world-timeline-density').click();
  await nextTick();
  assert.equal(track.querySelector('.world-timeline-cells'), null);
});

test('the timeline hides while no layer with time to show is on', async (t) => {
  const bar = mount(t);
  const at = Date.UTC(2026, 9, 30, 6, 15, 42);
  await nextTick();
  assert.equal(bar() === null, true, 'live, nothing to play');
  worldClock.seek(at);
  await nextTick();
  assert.equal(bar() === null, true, 'away from live, but nothing to play');
  const remove = supportingLayer(t, at);
  await nextTick();
  assert.ok(bar());
  remove();
  await nextTick();
  assert.equal(bar() === null, true, 'the layer went off');
});

test('the hidden timeline does not redraw as the world time moves', async (t) => {
  const bar = mount(t);
  await nextTick();
  assert.equal(bar(), null, 'hidden with no layer that has time to show');
  // Count the view's renders from here on.
  const view = document.body.querySelector('div').__vue_app__._instance;
  let renders = 0;
  const run = view.effect.run;
  view.effect.run = function (...args) {
    renders += 1;
    return run.apply(this, args);
  };
  const at = Date.UTC(2026, 9, 30, 6, 15, 42);
  for (let i = 0; i < 5; i += 1) {
    worldClock.seek(at + i * 60_000);
    await nextTick();
  }
  assert.equal(bar(), null);
  assert.equal(renders, 0, 'nothing drawn, nothing redrawn');
});

test('the track runs over the time the layers show, to now, and scrubs', async (t) => {
  const bar = mount(t);
  const now = Date.now();
  const at = now - 2 * 86_400_000;
  const release = worldClock.hold('test-launches');
  const unregister = worldClock.register({
    id: 'test-launches',
    coverage: () => ({ start: at - 86_400_000, end: at, marks: [at - 86_400_000, at] }),
  });
  t.after(() => {
    unregister();
    release();
  });
  await nextTick();
  bar().querySelector('.world-timeline-density').click();
  await nextTick();
  bar().querySelector('button[aria-label="Go to start"]').click();
  await nextTick();
  const input = bar().querySelector('input[type=range]');
  assert.equal(Number(input.min), at - 86_400_000);
  assert.ok(Number(input.max) >= now, 'reaches to now');
  assert.equal(bar().querySelectorAll('.world-timeline-tick').length, 2);

  worldClock.play();
  input.value = String(at);
  input.dispatchEvent(new Event('input'));
  await nextTick();
  assert.equal(worldClock.isPlaying(), false, 'a scrub stops playback');
  assert.equal(worldClock.now(), at);
  assert.equal(bar().querySelector('time').getAttribute('datetime'), new Date(at).toISOString());

  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
  await nextTick();
  assert.equal(worldClock.now(), at - 86_400_000, 'the arrow goes to the previous mark');
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp' }));
  await nextTick();
  assert.equal(worldClock.now(), at, 'and back to the next');

  input.value = String(Date.now() + 2_000);
  input.dispatchEvent(new Event('input'));
  await nextTick();
  assert.equal(worldClock.isLive(), true, 'a scrub to now goes live');

  // A layer that reaches ahead of now, as satellites do.
  const holdAhead = worldClock.hold('test-ahead');
  const unregisterAhead = worldClock.register({
    id: 'test-ahead',
    coverage: () => ({ start: now, end: now + 3 * 86_400_000 }),
  });
  t.after(() => {
    unregisterAhead();
    holdAhead();
  });
  await nextTick();
  const ahead = Date.now() + 86_400_000;
  input.value = String(ahead);
  input.dispatchEvent(new Event('input'));
  await nextTick();
  assert.equal(worldClock.isLive(), false, 'a scrub past now stays there');
  assert.equal(worldClock.now(), ahead);
});

test('on a track that runs over years, only the last minutes are near now', async (t) => {
  const bar = mount(t);
  const now = Date.now();
  // A layer whose source covers fourteen years, up to now.
  const start = now - 14 * 365 * 86_400_000;
  const release = worldClock.hold('test-years');
  const unregister = worldClock.register({
    id: 'test-years',
    coverage: () => ({ start, end: now }),
  });
  t.after(() => {
    unregister();
    release();
  });
  await nextTick();
  const input = bar().querySelector('input[type=range]');

  // A day back is a day back, though it is well within a share of the track.
  input.value = String(now - 86_400_000);
  input.dispatchEvent(new Event('input'));
  await nextTick();
  assert.equal(worldClock.isLive(), false, 'a day back stays off live');
  assert.equal(worldClock.now(), now - 86_400_000);

  input.value = String(now - 10 * 60_000);
  input.dispatchEvent(new Event('input'));
  await nextTick();
  assert.equal(worldClock.isLive(), false, 'ten minutes back stays off live');

  input.value = String(Date.now() - 60_000);
  input.dispatchEvent(new Event('input'));
  await nextTick();
  assert.equal(worldClock.isLive(), true, 'a minute back goes live');
});

test('play does nothing at live, and runs in real time from a time in the past', async (t) => {
  const bar = mount(t);
  const now = Date.now();
  const start = now - 10 * 86_400_000;
  const release = worldClock.hold('test-launches');
  const unregister = worldClock.register({
    id: 'test-launches',
    coverage: () => ({ start, end: now - 86_400_000 }),
  });
  t.after(() => {
    unregister();
    release();
  });
  await nextTick();
  // Weather's replay stepping its own frames does not take the track's play.
  const stepped = [];
  const driver = worldClock.attachDriver({
    play: () => stepped.push('play'),
    pause: () => stepped.push('pause'),
  });
  t.after(() => driver.detach());
  assert.equal(worldClock.isLive(), true);
  bar().querySelector('.world-timeline-play').click();
  await nextTick();
  assert.equal(worldClock.isLive(), true, 'play at live stays live');
  assert.equal(worldClock.isPlaying(), false, 'and plays nothing');
  assert.ok(Math.abs(worldClock.now() - Date.now()) < 60_000, 'still at now');

  // Paused in the past, play runs from there.
  const from = start + 86_400_000;
  worldClock.seek(from);
  await nextTick();
  bar().querySelector('.world-timeline-play').click();
  worldClock.pause();
  await nextTick();
  assert.deepEqual(stepped, []);
  const rate = worldClock.getRate();
  assert.ok(Math.abs(worldClock.now() - from) < rate * 1_000, 'from where it was');
  assert.equal(rate, 1, 'real time to start with');
  worldClock.play({ continuous: true });

  // Playing on to now goes live.
  worldClock.seek(Date.now() + 1_000);
  await nextTick();
  assert.equal(worldClock.isLive(), true);
  assert.equal(worldClock.isPlaying(), false);
  assert.equal(worldClock.getRate(), 1, 'live plays at the rate of the world');
});

test('play holds at the end of a track that reaches past now', async (t) => {
  const bar = mount(t);
  const now = Date.now();
  // An hour ahead is within the track's share of now, but still ahead of it.
  const end = now + 3_600_000;
  const release = worldClock.hold('test-ahead');
  const unregister = worldClock.register({
    id: 'test-ahead',
    coverage: () => ({ start: now - 10 * 86_400_000, end }),
  });
  t.after(() => {
    unregister();
    release();
  });
  await nextTick();
  // Paused just past now, play plays on rather than from the top.
  worldClock.seek(Date.now() + 1_000);
  await nextTick();
  const from = worldClock.now();
  bar().querySelector('.world-timeline-play').click();
  worldClock.pause();
  assert.ok(worldClock.now() >= from, 'plays on from where it was');
  worldClock.play();
  worldClock.seek(end + 60_000);
  await nextTick();
  assert.equal(worldClock.isPlaying(), false);
  assert.equal(worldClock.isLive(), false);
  assert.equal(worldClock.now(), end);
  bar().querySelector('.world-timeline-play').click();
  assert.equal(worldClock.now(), end, 'Play at the boundary does not rewind');
  assert.equal(worldClock.isPlaying(), false);

  bar().querySelector('button[aria-label="Go to start"]').click();
  assert.equal(worldClock.now(), now - 10 * 86_400_000);
  await nextTick();
  bar().querySelector('button[aria-label="Back to live"]').click();
  assert.equal(worldClock.isLive(), true, 'the end button returns to live even with future coverage');
  worldClock.seek(end);
  await nextTick();
  bar().querySelector('input[type=range]').dispatchEvent(new KeyboardEvent('keydown', { key: 'End' }));
  assert.equal(worldClock.isLive(), true, 'the End key also returns to live');
});

test('Go to start puts the collapsed thumb at the left edge', async (t) => {
  const sizes = installFakeResizeObserver();
  t.after(sizes.restore);
  const bar = mount(t);
  const now = Date.now();
  const start = now - 3_600_000;
  supportingLayer(t, now);
  worldClock.seek(now - 1_800_000);
  await nextTick();
  const track = bar().querySelector('.world-timeline-track');
  const slider = track.querySelector('input[type=range]');
  sizes.report(track, 1_000, 62);
  await nextTick();
  bar().querySelector('.world-timeline-density').click();
  await nextTick();
  assert.equal(Number(slider.min), start, 'the collapsed bar shows the full timeline range');
  bar().querySelector('button[aria-label="Go to start"]').click();
  await nextTick();
  assert.equal(worldClock.now(), start);
  assert.equal(Number(slider.min), start);
  assert.equal(track.style.getPropertyValue('--timeline-progress'), '0%');
});

test('the speed chosen sets how fast play runs, at once while playing', async (t) => {
  const sizes = installFakeResizeObserver();
  t.after(sizes.restore);
  const bar = mount(t);
  const now = Date.now();
  const blockTime = Math.floor((now - 5 * 86_400_000) / 6000) * 6000 + 1700;
  const release = worldClock.hold('test-launches');
  const unregister = worldClock.register({
    id: 'test-launches',
    coverage: () => ({
      start: now - 10 * 86_400_000,
      end: now - 86_400_000,
      marks: [blockTime + 20_000],
    }),
  });
  t.after(() => {
    unregister();
    release();
  });
  await nextTick();
  assert.equal(speedLabel(bar), 'Real-time');
  assert.equal(bar().querySelector('[data-speed="slower"]').disabled, true);
  const track = bar().querySelector('.world-timeline-track');
  sizes.report(track, 1_000, 62);
  const columnWidth = () =>
    track.style.getPropertyValue('--coverage-column-width').match(/[\d.]+(?:e[+-]?\d+)?/gi).map(Number);
  const [realMin, realWidth] = columnWidth();
  await stepSpeed(bar, 'faster');
  const [fastMin, fastWidth] = columnWidth();
  assert.ok(fastMin > realMin, 'the column widens even on a broad window');
  assert.ok(Math.abs(fastWidth / realWidth - 10) < 0.01, 'the column represents ten seconds');
  await stepSpeed(bar, 'faster', 5);
  assert.equal(worldClock.getRate(), 600);
  const nearStart = now - 10 * 86_400_000 + 3_600_000;
  worldClock.seek(nearStart);
  await nextTick();
  const firstCoverage = track.querySelector('.world-timeline-cells');
  const recordedStart = parseFloat(firstCoverage.style.getPropertyValue('--coverage-start'));
  const paintedStart = parseFloat(firstCoverage.style.getPropertyValue('--coverage-aligned-start'));
  assert.ok(recordedStart > 0 && recordedStart < 50, 'coverage starts before the selected time');
  assert.ok(paintedStart < recordedStart, 'the initial grouped column starts on a tick');
  const initialColumnOffset = parseFloat(track.style.getPropertyValue('--coverage-column-offset'));
  const columnsFromOrigin = (paintedStart * 10 - initialColumnOffset) / 36;
  assert.ok(Math.abs(columnsFromOrigin - Math.round(columnsFromOrigin)) < 0.0001);
  assert.equal(worldClock.now(), nearStart, 'the initial replay time stays exact');
  await stepSpeed(bar, 'faster');
  assert.equal(worldClock.getRate(), 1800);
  worldClock.seek(now - 5 * 86_400_000);
  await nextTick();
  const slider = track.querySelector('input');
  const windowLength = () => Number(slider.max) - Number(slider.min);
  const replayLength = windowLength();
  bar().querySelector('.world-timeline-play').click();
  await nextTick();
  assert.ok(Math.abs(windowLength() - replayLength) < 1, 'starting at 30 min/s keeps the replay scale');
  worldClock.pause();
  await nextTick();
  assert.ok(Math.abs(windowLength() - replayLength) < 1, 'pausing at 30 min/s keeps the replay scale');
  await stepSpeed(bar, 'faster', 3);
  assert.equal(bar().querySelector('[data-speed="faster"]').disabled, true);
  bar().querySelector('.world-timeline-play').click();
  assert.equal(worldClock.getRate(), 604_800, 'a week a second');
  await stepSpeed(bar, 'slower', 2);
  assert.equal(worldClock.isPlaying(), true);
  assert.equal(worldClock.getRate(), 3_600, 'changed while playing');
  await stepSpeed(bar, 'slower', 5);
  assert.equal(worldClock.getRate(), 60, 'a minute a second');
  await stepSpeed(bar, 'slower', 3);
  assert.equal(worldClock.getRate(), 1, 'the world as it goes');

  // The replay window keeps events and cells on the same scale.
  const activeCell = () => track.querySelector('.world-timeline-cells');
  const fillWidth = () => parseFloat(activeCell().style.getPropertyValue('--coverage-current-width'));
  const completedHeight = () => parseFloat(activeCell().style.getPropertyValue('--coverage-complete-height'));
  const playhead = () => parseFloat(track.style.getPropertyValue('--timeline-progress'));
  const gridOffset = () => parseFloat(track.style.getPropertyValue('--coverage-major-offset'));
  const markerX = () => parseFloat(track.querySelector('.world-timeline-tick').style.left) * 10;
  let monotonicTime = performance.now();
  t.mock.method(performance, 'now', () => monotonicTime);
  const advancePlayback = async (elapsed) => {
    monotonicTime += elapsed;
    worldClock.coverageChanged();
    await nextTick();
  };
  worldClock.seek(blockTime);
  await nextTick();
  const initialWindowStart = Number(slider.min);
  const initialMarker = markerX();
  const initialGrid = gridOffset();
  const sweepLeft = () => parseFloat(track.style.getPropertyValue('--coverage-sweep-left'));
  assert.ok(Math.abs(sweepLeft() - 503) < 0.01, 'the first active cell sits to the right of the knob');
  await advancePlayback(100);
  const initialFill = fillWidth();
  assert.equal(completedHeight(), 0);
  await advancePlayback(450);
  assert.ok(initialFill > 0 && fillWidth() > initialFill);
  assert.equal(completedHeight(), 0);
  await advancePlayback(550);
  assert.equal(completedHeight(), 4, 'the second row starts after the first is full');
  await advancePlayback(5100);
  assert.equal(completedHeight(), 0, 'the new column starts on its first row');
  const markerTravel = initialMarker - markerX();
  const cellTravel = (initialGrid - gridOffset() + 120) % 120;
  assert.ok(Math.abs(markerTravel - cellTravel) < 0.01, 'cells and events move together');
  assert.ok(Math.abs(cellTravel - 24.8) < 0.01, 'the whole ruler moves across the handoff');
  assert.equal(playhead(), 50);
  assert.ok(Number(slider.min) > initialWindowStart);
  const pausedAt = worldClock.now();
  const beforePause = [sweepLeft(), completedHeight(), fillWidth(), gridOffset()];
  worldClock.pause();
  await nextTick();
  assert.deepEqual([sweepLeft(), completedHeight(), fillWidth(), gridOffset()], beforePause);
  assert.equal(worldClock.now(), pausedAt, 'pausing preserves the selected time');
  assert.equal(playhead(), 50, 'pausing keeps the knob centered');
  bar().querySelector('.world-timeline-play').click();
  await nextTick();
  assert.deepEqual([sweepLeft(), completedHeight(), fillWidth(), gridOffset()], beforePause,
    'resuming continues the grid and partial fill');
  worldClock.pause();
  Object.defineProperty(track, 'clientWidth', { value: 1_000 });
  track.dispatchEvent(new WheelEvent('wheel', { deltaX: 50, cancelable: true }));
  await nextTick();
  assert.equal(playhead(), 50, 'manual panning goes back to a centered playhead');
});

test('each speed advances and resumes from the selected time', async (t) => {
  const sizes = installFakeResizeObserver();
  t.after(sizes.restore);
  const bar = mount(t);
  const now = Date.now();
  const day = 86_400_000;
  const unregister = worldClock.register({
    id: 'satellites',
    coverage: () => ({ start: now - 14 * day, end: now + 14 * day }),
  });
  t.after(unregister);
  let monotonic = performance.now();
  t.mock.method(performance, 'now', () => monotonic);
  let cursor = now - 2 * day;
  worldClock.seek(cursor);
  await nextTick();
  const track = bar().querySelector('.world-timeline-track');
  const slider = track.querySelector('input');
  sizes.report(track, 1_000, 62);
  await nextTick();
  const scale = () => Number(slider.max) - Number(slider.min);
  const rates = Object.values(WORLD_TIME_SPEEDS);
  for (const [index, rate] of rates.entries()) {
    if (index) await stepSpeed(bar, 'faster');
    assert.equal(worldClock.getRate(), rate);
    assert.equal(worldClock.now(), cursor, 'changing speed keeps the paused position');
    const pausedScale = scale();
    bar().querySelector('.world-timeline-play').click();
    await nextTick();
    assert.equal(worldClock.isPlaying(), true);
    assert.equal(worldClock.now(), cursor, 'Play resumes at the selected time');
    assert.ok(Math.abs(scale() - pausedScale) < 1, 'Play keeps the scale at the chosen speed');
    monotonic += 250;
    cursor += 250 * rate;
    bar().querySelector('.world-timeline-play').click();
    await nextTick();
    assert.equal(worldClock.isPlaying(), false);
    assert.equal(worldClock.now(), cursor, 'the clock advances by the chosen rate');
  }
});

test('the first coverage cell starts at or after the knob at every speed', async (t) => {
  const sizes = installFakeResizeObserver();
  t.after(sizes.restore);
  const bar = mount(t);
  const start = Date.UTC(2026, 10, 8, 20, 24);
  const unregister = worldClock.register({
    id: 'rocket-launches',
    coverage: () => ({ start, end: start + 28 * 86_400_000, marks: [start] }),
  });
  t.after(unregister);
  worldClock.seek(start);
  await nextTick();
  const track = bar().querySelector('.world-timeline-track');
  sizes.report(track, 1_000, 62);
  await nextTick();
  const rates = Object.values(WORLD_TIME_SPEEDS);
  for (const [index, rate] of rates.entries()) {
    if (index) await stepSpeed(bar, 'faster');
    const { style } = track.querySelector('.world-timeline-cells');
    const left = style.getPropertyValue('--coverage-aligned-start') || style.getPropertyValue('--coverage-start');
    assert.ok(Math.abs(parseFloat(left) - 50) < 0.001, `coverage starts at the knob at ${rate}×`);
  }

  sizes.report(track, 1_286, 62);
  worldClock.setRate(1);
  let monotonic = performance.now();
  t.mock.method(performance, 'now', () => monotonic);
  worldClock.play({ continuous: true });
  for (const step of [3704 / 37, 173.237, 488.161, 1_000, 2_000, 8_000, 18_000]) {
    monotonic += step;
    worldClock.coverageChanged();
    await nextTick();
    const { style } = track.querySelector('.world-timeline-cells');
    const startEdge = parseFloat(style.getPropertyValue('--coverage-start'));
    const drawnEdge = parseFloat(style.getPropertyValue('--coverage-aligned-start'));
    assert.ok(Math.abs(drawnEdge - startEdge) < 0.001, 'the first column does not jump to the preceding tick');
  }
});

test('a speed chosen while weather replay steps takes playback over', async (t) => {
  const bar = mount(t);
  const at = Date.now() - 3_600_000;
  supportingLayer(t, at);
  const calls = [];
  const driver = worldClock.attachDriver({
    play() {
      calls.push('play');
      driver.driven(true, at - 600_000);
    },
    pause() {
      calls.push('pause');
      driver.driven(false);
    },
  });
  t.after(() => driver.detach());
  worldClock.play();
  await nextTick();
  assert.equal(worldClock.getState().stepping, true);
  await stepSpeed(bar, 'faster', 8);
  assert.deepEqual(calls, ['play', 'pause']);
  assert.equal(worldClock.getState().stepping, false);
  assert.equal(worldClock.isPlaying(), true);
  assert.equal(worldClock.getRate(), 3_600);
  assert.ok(worldClock.now() - (at - 600_000) < 3_600 * 1_000, 'on from where it was');
  worldClock.pause();
});

test('resuming after a scrub preserves the chosen time even if coverage moves', async (t) => {
  const bar = mount(t);
  const end = Date.now();
  let start = end - 3_600_000;
  const unregister = worldClock.register({
    id: 'satellites',
    coverage: () => ({ start, end }),
  });
  t.after(unregister);
  let monotonic = performance.now();
  t.mock.method(performance, 'now', () => monotonic);
  worldClock.seek(start + 1_800_000);
  worldClock.play({ continuous: true });
  await nextTick();
  const selected = start + 60_000;
  const input = bar().querySelector('input[type=range]');
  input.value = String(selected);
  input.dispatchEvent(new Event('input'));
  await nextTick();
  assert.equal(worldClock.isPlaying(), false);
  assert.equal(worldClock.now(), selected);

  start += 120_000;
  worldClock.coverageChanged();
  await nextTick();
  bar().querySelector('.world-timeline-play').click();
  await nextTick();
  assert.equal(worldClock.isPlaying(), true);
  assert.equal(worldClock.now(), selected);
  monotonic += 1_000;
  assert.equal(worldClock.now(), selected + 1_000);
});

test('paused just before the end, play carries on rather than restarting', async (t) => {
  const bar = mount(t);
  const now = Date.now();
  const end = now + 86_400_000;
  const release = worldClock.hold('test-ahead');
  const unregister = worldClock.register({
    id: 'test-ahead',
    coverage: () => ({ start: now - 86_400_000, end }),
  });
  t.after(() => {
    unregister();
    release();
  });
  await nextTick();
  worldClock.seek(end - 4_000);
  await nextTick();
  bar().querySelector('.world-timeline-play').click();
  worldClock.pause();
  assert.ok(worldClock.now() >= end - 4_000, 'not back to the start');
});

test('modified scroll leaves the ruler alone and double-click returns to real time', async (t) => {
  const bar = mount(t);
  const now = Date.now();
  supportingLayer(t, now);
  const selected = now - 20 * 60_000;
  worldClock.seek(selected);
  await nextTick();
  await stepSpeed(bar, 'faster', 2);
  const track = bar().querySelector('.world-timeline-track');
  const input = track.querySelector('input');
  Object.defineProperty(track, 'clientWidth', { value: 1_000 });
  const length = () => Number(input.max) - Number(input.min);
  const before = length();

  // Happy DOM omits the wheel event modifier keys.
  for (const modifier of ['altKey', 'ctrlKey']) {
    const wheel = new WheelEvent('wheel', { deltaY: -200, cancelable: true });
    Object.defineProperty(wheel, modifier, { value: true });
    track.dispatchEvent(wheel);
    assert.equal(wheel.defaultPrevented, true);
  }
  input.dispatchEvent(new KeyboardEvent('keydown', { key: '+' }));
  await nextTick();
  assert.equal(worldClock.now(), selected);
  assert.ok(Math.abs(length() - before) < 1_000);

  track.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  await nextTick();
  assert.equal(worldClock.isLive(), true);
  assert.equal(speedLabel(bar), 'Real-time');
});

test('horizontal arrows step by playback speed while hovering any ruler density', async (t) => {
  const bar = mount(t);
  const now = Date.now();
  supportingLayer(t, now);
  const selected = now - 20 * 60_000;
  worldClock.seek(selected);
  await nextTick();
  const track = bar().querySelector('.world-timeline-track');
  const input = track.querySelector('input');
  const pointer = (type, clientY = 40) => track.dispatchEvent(new PointerEvent(type, {
    pointerId: 1, pointerType: 'mouse', clientY,
  }));
  const key = (name, target = document.body) => target.dispatchEvent(new KeyboardEvent('keydown', {
    key: name, bubbles: true, cancelable: true,
  }));
  key('ArrowRight');
  assert.equal(worldClock.now(), selected, 'outside the ruler, arrows are untouched');
  pointer('pointerenter');
  key('ArrowRight');
  assert.equal(worldClock.now(), selected + 1_000);

  bar().querySelector('.world-timeline-density').click();
  await nextTick();
  assert.equal(bar().dataset.density, '0');
  await stepSpeed(bar, 'faster', 3);
  key('ArrowLeft');
  assert.equal(worldClock.now(), selected - 59_000, 'collapsed ruler uses one minute at 1 min/s');

  bar().querySelector('.world-timeline-density').click();
  await nextTick();
  pointer('pointerdown');
  pointer('pointermove', 20);
  pointer('pointerup', 20);
  await nextTick();
  assert.equal(bar().dataset.density, '2');
  key('ArrowRight');
  assert.equal(worldClock.now(), selected + 1_000, 'expanded ruler also reads the selected speed');
  const textField = document.body.appendChild(document.createElement('input'));
  key('ArrowRight', textField);
  assert.equal(worldClock.now(), selected + 1_000, 'a focused field keeps its arrow keys');
  pointer('pointerleave');
  key('ArrowRight');
  assert.equal(worldClock.now(), selected + 1_000);
  key('ArrowRight', input);
  assert.equal(worldClock.now(), selected + 61_000, 'the focused slider works without hovering');
});

test('two nearby touch taps return to real time, while separate taps seek', async (t) => {
  const bar = mount(t);
  const now = Date.now();
  supportingLayer(t, now);
  worldClock.seek(now - 20 * 60_000);
  await nextTick();
  await stepSpeed(bar, 'faster');
  const track = bar().querySelector('.world-timeline-track');
  track.getBoundingClientRect = () => ({ left: 0, width: 1_000, top: 0, height: 24 });
  const tap = (clientX, pointerId) => {
    for (const type of ['pointerdown', 'pointerup']) {
      track.dispatchEvent(new PointerEvent(type, {
        bubbles: true, pointerType: 'touch', clientX, pointerId,
      }));
    }
  };
  tap(200, 1);
  tap(300, 2);
  await nextTick();
  assert.equal(worldClock.isLive(), false, 'distant taps do not reset playback');
  assert.equal(worldClock.getRate(), 10);
  tap(304, 3);
  await nextTick();
  assert.equal(worldClock.isLive(), true);
  assert.equal(speedLabel(bar), 'Real-time');
});

test('the detailed ruler pans its selected time and the collapsed thumb scrubs', async (t) => {
  const sizes = installFakeResizeObserver();
  t.after(sizes.restore);
  const bar = mount(t);
  const now = Date.now();
  const start = now - 26 * 86_400_000;
  const release = worldClock.hold('test-launches');
  const unregister = worldClock.register({
    id: 'test-launches',
    coverage: () => ({ start, end: now, marks: [start] }),
  });
  t.after(() => {
    unregister();
    release();
  });
  await nextTick();
  const track = bar().querySelector('.world-timeline-track');
  const input = bar().querySelector('input[type=range]');
  sizes.report(track, 1_000, 62);
  // A 1000 px track from x = 0.
  Object.defineProperty(track, 'clientWidth', { value: 1_000 });
  track.getBoundingClientRect = () => ({ left: 0, width: 1_000, top: 0, height: 24 });
  const press = (type, clientX, pointerId = 1) =>
    track.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX, pointerId }));
  const view = () => ({ min: Number(input.min), max: Number(input.max) });

  const middle = start + (now - start) / 2;
  worldClock.seek(middle);
  await nextTick();

  // Dragging right moves to an earlier selection.
  const initial = view();
  const length = initial.max - initial.min;
  const majorPosition = track.style.getPropertyValue('--coverage-major-offset');
  const columnOffset = () => parseFloat(track.style.getPropertyValue('--coverage-column-offset'));
  const initialOffset = columnOffset();
  const columnMovement = () => (columnOffset() - initialOffset + 24) % 24;
  let frame;
  t.mock.method(globalThis, 'requestAnimationFrame', (callback) => {
    assert.equal(frame, undefined, 'only one paint is queued');
    frame = callback;
    return 1;
  });
  t.mock.method(globalThis, 'cancelAnimationFrame', () => { frame = undefined; });
  const paint = (now) => {
    const callback = frame;
    frame = undefined;
    callback(now);
  };
  press('pointerdown', 600, 2);
  press('pointermove', 700, 2);
  press('pointermove', 727, 2);
  paint(0);
  await nextTick();
  const firstSeek = worldClock.now();
  assert.ok(Math.abs(firstSeek - (middle - length * 0.127)) < 1_000);
  press('pointermove', 750, 2);
  paint(16);
  await nextTick();
  const previewTime = (view().min + view().max) / 2;
  assert.ok(Math.abs(previewTime - (middle - length * 0.15)) < 1_000);
  assert.equal(worldClock.now(), firstSeek, 'the ruler updates before the next globe seek');
  assert.ok(Math.abs(columnMovement() - (150 % 24)) < 0.01, 'cells move during the preview frame');
  press('pointermove', 755, 2);
  press('pointerup', 755, 2);
  await nextTick();
  assert.equal(frame, undefined, 'the release cancels the pending paint');
  const expected = middle - length * 0.155;
  assert.ok(Math.abs(worldClock.now() - expected) < 1_000);
  assert.ok(Math.abs((view().min + view().max) / 2 - expected) < 1_000);
  assert.ok(Math.abs((view().max - view().min) - length) < 1_000, 'no zoom on drag');
  assert.equal(track.style.getPropertyValue('--timeline-progress'), '50%');
  assert.notEqual(track.style.getPropertyValue('--coverage-major-offset'), majorPosition);
  assert.ok(Math.abs(columnMovement() - (155 % 24)) < 0.01, 'cells stay aligned on release');

  // A drag over the glass knob also pans; it can never move off center.
  track.querySelector('.world-timeline-playhead').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 500, pointerId: 5 }));
  press('pointermove', 450, 5);
  press('pointerup', 450, 5);
  await nextTick();
  assert.ok(Math.abs(worldClock.now() - (expected + length * 0.05)) < 1_000);
  assert.equal(track.style.getPropertyValue('--timeline-progress'), '50%');

  const scroll = new WheelEvent('wheel', { deltaY: 50, cancelable: true });
  track.dispatchEvent(scroll);
  assert.equal(scroll.defaultPrevented, true);
  await nextTick();
  assert.ok(Math.abs(worldClock.now() - (expected + length * 0.1)) < 1_000);
  assert.equal(track.style.getPropertyValue('--timeline-progress'), '50%');

  worldClock.goLive();
  await nextTick();
  const liveWindow = view();
  press('pointerdown', 500, 6);
  press('pointermove', 520, 6);
  paint(32);
  await nextTick();
  assert.equal(worldClock.isLive(), false);
  assert.equal(view().max - view().min, liveWindow.max - liveWindow.min,
    'a pan started at Live keeps the same ruler scale while dragging');
  press('pointerup', 520, 6);
  await nextTick();

  // Panning close to live keeps the exact time beneath the center line.
  worldClock.goLive();
  await nextTick();
  const live = worldClock.now();
  const twoSecondsInPixels = 2_000 / (view().max - view().min) * track.clientWidth;
  track.dispatchEvent(new WheelEvent('wheel', { deltaX: -twoSecondsInPixels, cancelable: true }));
  await nextTick();
  assert.equal(worldClock.isLive(), false);
  assert.ok(Math.abs(worldClock.now() - (live - 2_000)) < 1_000);
  worldClock.seek(middle);
  await nextTick();

  // Collapse keeps the selected time and shows it on the full history bar.
  bar().querySelector('.world-timeline-density').click();
  await nextTick();
  const compact = view();
  assert.equal(compact.min, start);
  assert.ok(compact.max >= now);
  assert.equal(worldClock.now(), middle);
  assert.ok(Math.abs(parseFloat(track.style.getPropertyValue('--timeline-progress')) - 50) < 0.01);
  press('pointerdown', 200, 3);
  press('pointermove', 700, 3);
  await nextTick();
  assert.equal(view().min, compact.min);
  assert.ok(Math.abs(view().max - compact.max) < 1_000, 'the right edge only advances with live time');
  let target = compact.min + (compact.max - compact.min) * 0.7;
  assert.ok(Math.abs(worldClock.now() - target) < 1_000);
  press('pointerup', 700, 3);
  await nextTick();

  const thumb = track.querySelector('.world-timeline-playhead');
  thumb.getBoundingClientRect = () => ({ left: 692, width: 16 });
  assert.equal(track.classList.contains('is-knob-active'), false);
  thumb.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' }));
  await nextTick();
  assert.equal(track.classList.contains('is-knob-active'), true, 'hover shows the timestamp');
  thumb.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse' }));
  await nextTick();
  assert.equal(track.classList.contains('is-knob-active'), false);

  thumb.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 703, pointerId: 6 }));
  press('pointermove', 803, 6);
  await nextTick();
  assert.equal(track.classList.contains('is-knob-active'), true, 'dragging shows the timestamp');
  press('pointerup', 803, 6);
  await nextTick();
  assert.equal(track.classList.contains('is-knob-active'), false);
  target = compact.min + (compact.max - compact.min) * 0.8;
  assert.equal(view().min, compact.min);
  assert.ok(Math.abs(worldClock.now() - target) < 1_000, 'the collapsed thumb follows the drag');

  track.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, cancelable: true }));
  await nextTick();
  assert.equal(view().min, compact.min);
  assert.ok(Math.abs(view().max - compact.max) < 1_000);
  assert.ok(Math.abs(worldClock.now() - (target - (compact.max - compact.min) * 0.1)) < 1_000);
  assert.ok(Math.abs(parseFloat(track.style.getPropertyValue('--timeline-progress')) - 70) < 0.01);

  const beforeExpand = worldClock.now();
  track.dispatchEvent(new PointerEvent('pointerdown', { clientX: 400, clientY: 100, pointerId: 4 }));
  track.dispatchEvent(new PointerEvent('pointermove', { clientX: 401, clientY: 70, pointerId: 4 }));
  track.dispatchEvent(new PointerEvent('pointerup', { clientX: 401, clientY: 70, pointerId: 4 }));
  await nextTick();
  assert.equal(bar().dataset.density, '1');
  assert.equal(worldClock.now(), beforeExpand, 'vertical drag preserves the exact time');
  assert.equal(track.style.getPropertyValue('--timeline-progress'), '50%');

  await stepSpeed(bar, 'faster', 7);
  track.dispatchEvent(new WheelEvent('wheel', { deltaX: -1_000, cancelable: true }));
  await nextTick();
  const scrubbed = worldClock.now();
  assert.ok(scrubbed < beforeExpand);
  bar().querySelector('.world-timeline-density').click();
  await nextTick();
  assert.equal(bar().dataset.density, '0');
  assert.equal(view().min, start);
  assert.equal(worldClock.now(), scrubbed);
  const progress = parseFloat(track.style.getPropertyValue('--timeline-progress'));
  const expectedProgress = 100 * (scrubbed - start) / (view().max - start);
  assert.ok(Math.abs(progress - expectedProgress) < 0.01);
  assert.ok(progress < 69, 'the thumb reflects the scrubbed time instead of its previous position');
});

test('pinching the ruler leaves time and zoom unchanged', async (t) => {
  const bar = mount(t);
  const now = Date.now();
  const start = now - 26 * 86_400_000;
  const release = worldClock.hold('test-launches');
  const unregister = worldClock.register({
    id: 'test-launches',
    coverage: () => ({ start, end: now, marks: [start] }),
  });
  t.after(() => {
    unregister();
    release();
  });
  await nextTick();
  const track = bar().querySelector('.world-timeline-track');
  const input = bar().querySelector('input[type=range]');
  Object.defineProperty(track, 'clientWidth', { value: 1_000 });
  track.getBoundingClientRect = () => ({ left: 0, width: 1_000, top: 0, height: 24 });
  const on = (target, type, clientX, pointerId) =>
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX, pointerId }));
  const length = () => Number(input.max) - Number(input.min);
  const before = length();
  worldClock.seek(now - 3_600_000);
  await nextTick();
  const selected = worldClock.now();
  on(track, 'pointerdown', 300, 1);
  on(track, 'pointerdown', 700, 2);
  on(track, 'pointermove', 100, 1);
  on(track, 'pointermove', 900, 2);
  on(track, 'pointerup', 900, 2);
  on(track, 'pointermove', 200, 1);
  on(track, 'pointerup', 200, 1);

  const trackpadPinch = new WheelEvent('wheel', { deltaY: -200, cancelable: true });
  Object.defineProperty(trackpadPinch, 'ctrlKey', { value: true });
  track.dispatchEvent(trackpadPinch);
  await nextTick();
  assert.equal(trackpadPinch.defaultPrevented, true);
  assert.ok(Math.abs(length() - before) < 1_000);
  assert.equal(worldClock.now(), selected);
});

test('a tick shows its label on hover, and a tap by it goes to its mark', async (t) => {
  const bar = mount(t);
  const now = Date.now();
  const start = now - 10 * 86_400_000;
  // Ticks a fifth and seven tenths along a 1000 px track.
  const launch = start + (now - start) * 0.2;
  const quake = start + (now - start) * 0.7;
  const release = worldClock.hold('test-launches');
  const unregister = worldClock.register({
    id: 'test-launches',
    coverage: () => ({
      start,
      end: now,
      marks: [
        start,
        { time: launch, label: 'GAUNTLET PAYLOAD', id: 'l1', kind: 'launch' },
        { time: quake, label: 'M6.4 · Fiji', kind: 'earthquake' },
      ],
    }),
  });
  t.after(() => {
    unregister();
    release();
  });
  const middle = start + (now - start) / 2;
  worldClock.seek(middle);
  await nextTick();
  const track = bar().querySelector('.world-timeline-track');
  const input = bar().querySelector('input[type=range]');
  Object.defineProperty(track, 'clientWidth', { value: 1_000 });
  track.getBoundingClientRect = () => ({ left: 0, width: 1_000, top: 0, height: 24 });
  const press = (type, clientX, pointerId = 1) =>
    track.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX, pointerId }));
  const tip = () => track.querySelector('.world-timeline-event-tooltip');
  const eventPill = () => track.querySelector('.world-timeline-event-title');
  assert.equal(bar().querySelectorAll('.world-timeline-tick').length, 3, 'ticks stay ticks');
  assert.equal(tip()?.textContent ?? null, null);

  // Hovering within 6 px of a tick shows its label, in place of the track's hint.
  press('pointermove', 205);
  await nextTick();
  assert.equal(tip()?.textContent, 'GAUNTLET PAYLOAD');
  assert.equal(eventPill(), null, 'hover alone does not select the event');
  assert.equal(tip().style.getPropertyValue('--event-x'), track.querySelector('[data-inspected]').style.left);
  assert.equal(track.hasAttribute('title'), false);
  press('pointermove', 698);
  await nextTick();
  assert.equal(tip()?.textContent, 'M6.4 · Fiji');
  // Further off, or on a tick with no label, nothing shows.
  press('pointermove', 690);
  await nextTick();
  assert.equal(tip()?.textContent ?? null, null);
  assert.equal(track.hasAttribute('title'), true);
  press('pointermove', 2);
  await nextTick();
  assert.equal(tip()?.textContent ?? null, null, 'an unlabelled mark has no label');
  press('pointermove', 205);
  track.dispatchEvent(new PointerEvent('pointerleave', { clientX: 1_100, pointerId: 1 }));
  await nextTick();
  assert.equal(tip()?.textContent ?? null, null, 'leaving the track hides it');

  // A tap by a tick goes to its mark exactly; elsewhere, to the time there.
  press('pointerdown', 704);
  press('pointerup', 704);
  await nextTick();
  assert.equal(worldClock.now(), quake);
  assert.match(input.getAttribute('aria-valuetext'), / · M6\.4 · Fiji$/);
  assert.equal(eventPill().dataset.kind, 'incident');
  assert.equal(eventPill().textContent, 'M6.4 · Fiji');
  assert.equal(track.querySelector('.world-timeline-event-card'), null);
  track.dispatchEvent(new PointerEvent('pointerleave', { clientX: 1_100, pointerId: 1 }));
  await nextTick();
  assert.equal(tip(), null);
  assert.equal(eventPill().textContent, 'M6.4 · Fiji');
  press('pointerdown', 300);
  press('pointerup', 300);
  await nextTick();
  assert.ok(Math.abs(worldClock.now() - middle) < 60_000, 'went to the middle');
  assert.notEqual(worldClock.now(), quake);
  assert.match(input.getAttribute('aria-valuetext'), /UTC$/, 'off a mark, the time alone');

  // The arrows go to the marks and tell their labels along the bottom rail.
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
  await nextTick();
  assert.equal(worldClock.now(), launch);
  assert.match(input.getAttribute('aria-valuetext'), / · GAUNTLET PAYLOAD$/);
  assert.equal(eventPill().textContent, 'GAUNTLET PAYLOAD');
  assert.equal(tip(), null);
});

test('the pointer shows the nearer of two ticks within 6 px, and panning clears it', async (t) => {
  const bar = mount(t);
  const now = Date.now();
  const start = now - 10 * 86_400_000;
  // Two ticks 8 px apart on a 1000 px track, at 200 and 208 px.
  const first = start + (now - start) * 0.2;
  const second = start + (now - start) * 0.208;
  const release = worldClock.hold('test-launches');
  const unregister = worldClock.register({
    id: 'test-launches',
    coverage: () => ({
      start,
      end: now,
      marks: [
        { time: first, label: 'FIRST', kind: 'launch' },
        { time: second, label: 'SECOND', kind: 'launch' },
      ],
    }),
  });
  t.after(() => {
    unregister();
    release();
  });
  await nextTick();
  const track = bar().querySelector('.world-timeline-track');
  Object.defineProperty(track, 'clientWidth', { value: 1_000 });
  track.getBoundingClientRect = () => ({ left: 0, width: 1_000, top: 0, height: 24 });
  const pointer = (type, clientX) =>
    track.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX, pointerId: 1 }));
  const tip = () => track.querySelector('.world-timeline-event-tooltip');
  // Where the first tick sits now, in px along the track.
  const firstAt = () =>
    Number.parseFloat(bar().querySelector('.world-timeline-tick').style.left) * 10;
  // Center the handle between the marks.
  worldClock.seek((first + second) / 2);
  await nextTick();
  pointer('pointermove', firstAt() + 3);
  await nextTick();
  assert.equal(tip()?.textContent, 'FIRST');
  pointer('pointermove', firstAt() + 5);
  await nextTick();
  assert.equal(tip()?.textContent, 'SECOND', 'the nearer of the two');

  track.dispatchEvent(
    new WheelEvent('wheel', { deltaY: 40, cancelable: true }),
  );
  await nextTick();
  assert.equal(tip()?.textContent ?? null, null, 'a pan clears the label');

  // A tap between them goes to the nearer mark.
  const nearerSecond = firstAt() + 5;
  pointer('pointerdown', nearerSecond);
  pointer('pointerup', nearerSecond);
  await nextTick();
  assert.equal(worldClock.now(), second, 'a tap goes to the nearer mark');
});

test('the speed shown follows the world clock, and Play runs at its rate', async (t) => {
  const bar = mount(t);
  const now = Date.now();
  const release = worldClock.hold('test-launches');
  const unregister = worldClock.register({
    id: 'test-launches',
    coverage: () => ({ start: now - 10 * 86_400_000, end: now - 86_400_000 }),
  });
  t.after(() => {
    unregister();
    release();
  });
  await nextTick();
  assert.equal(speedLabel(bar), 'Real-time');
  // A host sets the rate: the selector shows it.
  worldClock.setRate(86_400);
  await nextTick();
  assert.equal(speedLabel(bar), '1 d/s');
  // A rate not offered shows as the nearest offered speed, and Play keeps it.
  worldClock.setRate(5_000);
  await nextTick();
  assert.equal(speedLabel(bar), '1 h/s');
  // Play runs from a time in the past (at live it does nothing).
  worldClock.seek(now - 5 * 86_400_000);
  await nextTick();
  bar().querySelector('.world-timeline-play').click();
  assert.equal(worldClock.isPlaying(), true);
  assert.equal(worldClock.getRate(), 5_000, 'Play runs at the clock\'s own rate');
  worldClock.pause();
  // Chosen on the selector while paused, the clock takes it at once.
  await stepSpeed(bar, 'faster', 2);
  assert.equal(worldClock.getRate(), 604_800);
  assert.equal(speedLabel(bar), '1 wk/s');
});
