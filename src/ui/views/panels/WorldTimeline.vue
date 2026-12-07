<script setup>
import { computed, onBeforeUnmount, onMounted, shallowRef, watch } from 'vue';
import { storeToRefs } from 'pinia';
import { formatDate, formatNumber, t } from '../../../i18n/index.js';
import { useWorldTimeStore, WORLD_TIME_SPEEDS } from '../../stores/worldTime.js';
import { useEntityCardStore } from '../../stores/entityCard.js';
import { useOmnibarStore } from '../../stores/omnibar.js';
import { shownLayerName } from '../../layerNames.js';
import { translateFeedError } from '../../statusText.js';
import UiButton from '../../kit/UiButton.vue';
import UiIcon from '../../kit/UiIcon.vue';
import { vRootClass } from '../../rail/rootClass.js';
import { FLIGHT_REPLAY_ID } from '../../../time/worldClock.js';

const store = useWorldTimeStore();
const { time, speed } = storeToRefs(store);
const rateLabels = {
  real: () => t('Real-time'),
  minute: () => t('1 min/s'),
  hour: () => t('1 h/s'),
  day: () => t('1 d/s'),
  week: () => t('1 wk/s'),
};
const speeds = computed(() => Object.entries(WORLD_TIME_SPEEDS).map(([value, rate]) => ({
  value,
  label: rateLabels[value]?.() ??
    `${formatNumber(rate < 60 ? rate : rate / 60, { style: 'unit', unit: rate < 60 ? 'second' : 'minute', unitDisplay: 'narrow' })}/s`,
})));
const speedIndex = computed(() => speeds.value.findIndex((option) => option.value === speed.value));
function stepSpeed(direction) {
  const option = speeds.value[speedIndex.value + direction];
  if (option) store.setSpeed(option.value);
}

const trackElement = shallowRef(null);
const trackWidth = shallowRef(0);
const trackHeight = shallowRef(0);
const COVERAGE_ROW_PITCH = 4;
const coverageHeight = computed(() => Math.max(0, trackHeight.value * 0.75 - 26));
watch(trackElement, (element, _, onCleanup) => {
  trackWidth.value = element?.clientWidth ?? 0;
  trackHeight.value = element?.clientHeight ?? 0;
  if (!element || typeof ResizeObserver === 'undefined') return;
  const observer = new ResizeObserver(([entry]) => {
    trackWidth.value = entry.contentRect.width;
    trackHeight.value = entry.contentRect.height;
  });
  observer.observe(element);
  onCleanup(() => observer.disconnect());
}, { flush: 'post' });
const density = shallowRef(1);
const collapsed = computed(() => density.value === 0);
const knobHovered = shallowRef(false);
const scrubbing = shallowRef(false);
function stepDensity(direction) {
  density.value = Math.max(0, Math.min(2, density.value + direction));
}

const timelineLayerStyles = {
  flights: { icon: 'flight', color: '#54d7f4' },
  'weather-satellite': { icon: 'cloud', color: '#9cbae8' },
  'weather-radar': { icon: 'radar', color: '#60daca' },
  'weather-lightning': { icon: 'thunderstorm', color: '#ffd477' },
  earthquakes: { icon: 'earthquake', color: '#ff929e' },
  satellites: { icon: 'satellite_alt', color: '#c4a8ff' },
  'rocket-launches': { icon: 'rocket_launch', color: '#ffad77' },
  'air-quality': { icon: 'air', color: '#c2e581' },
};
const layerActions = useOmnibarStore();
const layerState = useEntityCardStore();
const layersOpen = shallowRef(false);
const timelineLayers = computed(() => {
  void layerState.layerRevision;
  return (layerActions.controls?.layers() ?? [])
    .filter(({ id, enabled, showInTogglePanel }) => enabled && Object.hasOwn(timelineLayerStyles, id) && showInTogglePanel !== false)
    .map((layer) => ({
      ...layer,
      ...timelineLayerStyles[layer.id],
      label: shownLayerName(layer.name, layer.id),
      error: translateFeedError(layer.stats?.error || layer.stats?.lastError || ''),
    }));
});
watch(() => timelineLayers.value.length, (count) => {
  if (!count) layersOpen.value = false;
});
function disableTimelineLayer(layer, event) {
  event.currentTarget.closest('.world-timeline-layers')?.querySelector('.world-timeline-layer-trigger')?.focus();
  void layerActions.controls?.setLayer(layer.id, false);
}
function closeLayers(event) {
  if (event.type === 'focusout' &&
    (!event.relatedTarget || event.currentTarget.contains(event.relatedTarget))) return;
  layersOpen.value = false;
  if (event.type === 'keydown') event.currentTarget.querySelector('button')?.focus();
}

const DATE_TIME = Object.freeze({
  dateStyle: 'medium',
  timeStyle: 'medium',
  hourCycle: 'h23',
  timeZone: 'UTC',
});
const READOUT_DATE = Object.freeze({ dateStyle: 'medium', timeZone: 'UTC' });
const READOUT_TIME = Object.freeze({
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
  timeZone: 'UTC',
});
const MARK_FALLBACK_STEP = 0.01;
const PAGE_STEP = 0.1;
const MIN_VIEW_MS = 60_000;
const DOUBLE_TAP_MS = 500;
const DOUBLE_TAP_PX = 24;
// A tap or a hover this near a tick, in pixels, is on its mark.
const MARK_HIT_PX = 6;

const panPreview = shallowRef(null);
const selectedTime = computed(() => panPreview.value?.time ?? time.value.timeMs);
const displaySecond = computed(() => Math.floor(selectedTime.value / 1000) * 1000);
const readout = computed(() =>
  Number.isFinite(displaySecond.value)
    ? `${formatDate(displaySecond.value, DATE_TIME)} UTC`
    : '',
);
const utcClock = computed(() => `${formatDate(displaySecond.value, READOUT_TIME)} UTC`);
// Play held while a layer loads the time's data shows a spinner by the time,
// once the hold lasts long enough to notice, so a quick frame does not flash
// it, and until play has run a while, so a run of slow frames keeps it still.
const WAIT_SHOWN_MS = 300;
const WAIT_HIDDEN_MS = 500;
const waiting = shallowRef(false);
let waitTimer = null;
watch(
  () => time.value.buffering,
  (buffering) => {
    clearTimeout(waitTimer);
    waitTimer = null;
    if (buffering === waiting.value) return;
    waitTimer = setTimeout(
      () => {
        waitTimer = null;
        waiting.value = buffering;
      },
      buffering ? WAIT_SHOWN_MS : WAIT_HIDDEN_MS,
    );
  },
);
onBeforeUnmount(() => clearTimeout(waitTimer));
const span = computed(() => time.value.span);
// Whether the bar shows. The template reads this rather than `time`, which is
// a new value at every clock tick: hidden, the bar is not drawn again for one.
const visible = computed(() => Boolean(time.value.supported && span.value));
// Where the handle is, or null with no track.
const at = computed(() => {
  if (!span.value) return null;
  const { start, end } = span.value;
  return Math.min(end, Math.max(start, selectedTime.value));
});

// State 1 shows the selected time across the full range. The detailed ruler
// moves under a centered thumb during both panning and playback.
const centeredWindow = (ms, length) => ({ start: ms - length / 2, end: ms + length / 2 });
const playbackInterval = computed(() => WORLD_TIME_SPEEDS[speed.value] * 1000);
const minColumnWidth = computed(() => 24 + 2 * speedIndex.value);
const detailedLength = computed(() => {
  const { start, end } = span.value;
  const length = Math.max(1, end - start);
  if (span.value.flightEnd !== undefined && time.value.live) return length * 2;
  if (time.value.live || !trackWidth.value) return length;
  // Keep the rate-based replay scale on both sides of the Play/Pause toggle.
  const replayLength = trackWidth.value * playbackInterval.value * 6 / minColumnWidth.value;
  return Math.min(length, Math.max(MIN_VIEW_MS, replayLength));
});
const view = computed(() => {
  if (!span.value) return null;
  const { start, end } = span.value;
  if (collapsed.value) return { start, end };
  return centeredWindow(at.value, panPreview.value?.length ?? detailedLength.value);
});
const viewLength = () => view.value.end - view.value.start;
const coveragePlayStart = shallowRef(null);
watch(
  [() => time.value.playing, () => time.value.stepping, () => time.value.jumps, () => time.value.live, visible],
  ([playing, stepping, jumps, live, shown], [, , previousJumps]) => {
    if (!shown || live || stepping || jumps !== previousJumps) coveragePlayStart.value = null;
    if (shown && playing && !live && !stepping && coveragePlayStart.value === null) {
      coveragePlayStart.value = at.value;
    }
  },
  { immediate: true, flush: 'sync' },
);
const coverageColumns = computed(() => {
  const interval = playbackInterval.value;
  const length = Math.max(1, viewLength());
  // Keep speed changes visible even when the intervals are smaller than a pixel.
  const minWidth = minColumnWidth.value;
  const pixelsPerMs = trackWidth.value / length;
  const period = pixelsPerMs ? Math.max(interval, minWidth / pixelsPerMs) : interval;
  // Start a fresh playback column at the chosen time. Its grid and cells
  // then move together with the same time window as the key events.
  const gridStart = view.value.start - (coveragePlayStart.value ?? 0);
  const offset = (every) => -(gridStart % (period * every)) * pixelsPerMs;
  const columnOffset = offset(1);
  const columnWidth = period * pixelsPerMs;
  const style = {
    '--coverage-column-width': `max(${minWidth}px, ${(interval / length) * 100}%)`,
    '--coverage-column-offset': `${columnOffset}px`,
    '--coverage-major-offset': `${offset(5)}px`,
    '--coverage-live-edge': `${Math.max(0, Math.min(100, place(span.value.liveEdge)))}%`,
    '--coverage-band-height': `${coverageHeight.value}px`,
    '--coverage-row-pitch': `${COVERAGE_ROW_PITCH}px`,
  };
  const grouped = period > interval;
  const columns = { columnWidth, columnOffset, grouped };
  if (collapsed.value || coveragePlayStart.value === null || !columnWidth || !coverageHeight.value)
    return { style, columns, rowFill: {} };

  const cursorX = trackWidth.value / 2;
  const elapsed = at.value - coveragePlayStart.value;
  const fraction = (elapsed % period) / period;
  const columnLeft = cursorX - fraction * columnWidth;
  const innerWidth = columnWidth * 0.75;
  style['--coverage-played-edge'] = `${Math.min(cursorX, columnLeft)}px`;
  style['--coverage-sweep-left'] = `${columnLeft + columnWidth / 8}px`;
  style['--coverage-sweep-width'] = `${innerWidth}px`;

  const laneCounts = new Set(coverageCells.value.map((cell) => cell.lanes));
  const rowFill = Object.fromEntries([...laneCounts].map((lanes) => {
    const rowCount = Math.ceil(coverageHeight.value / lanes / COVERAGE_ROW_PITCH);
    const rowProgress = fraction * rowCount;
    const completed = Math.floor(rowProgress);
    return [lanes, {
      '--coverage-complete-height': `${completed * COVERAGE_ROW_PITCH}px`,
      '--coverage-current-width': `${(rowProgress - completed) * innerWidth}px`,
    }];
  }));
  return { style, columns, rowFill };
});
watch(collapsed, () => {
  knobHovered.value = false;
  scrubbing.value = false;
  if (gesture?.kind === 'pan') {
    finishPan(gesture);
    gesture = null;
  }
  lastTouchTap = null;
}, { flush: 'sync' });

function seekRuler(ms, length, snapLive = true) {
  const { start, end } = span.value;
  store.scrub(Math.max(start, Math.min(end, ms)), length, { snapLive, replayFlight: true });
}
function goToStart() {
  hovered.value = null;
  seekRuler(span.value.start, viewLength(), false);
}
// A wheel's lines and pages, in pixels.
const WHEEL_UNITS = [1, 16, 400];
const onWheel = (event) => {
  // Modified scroll and trackpad pinch have no action on the ruler.
  if (event.ctrlKey || event.altKey) {
    event.preventDefault();
    return;
  }
  const unit = WHEEL_UNITS[event.deltaMode] ?? 1;
  const sideways = Math.abs(event.deltaX) > Math.abs(event.deltaY);
  const delta = (sideways ? event.deltaX : event.deltaY) * unit;
  if (!delta) return;

  event.preventDefault();
  lastTouchTap = null;
  const width = event.currentTarget.clientWidth;
  if (!width) return;
  hovered.value = null;
  const length = viewLength();
  seekRuler(at.value + (delta / width) * length, length, false);
};
let lastTouchTap = null;
function isDoubleTap(event) {
  const previous = lastTouchTap;
  const tap = { time: event.timeStamp, x: event.clientX, y: event.clientY };
  lastTouchTap = tap;
  return previous !== null &&
    tap.time - previous.time <= DOUBLE_TAP_MS &&
    Math.hypot(tap.x - previous.x, tap.y - previous.y) <= DOUBLE_TAP_PX;
}
function goLive() {
  lastTouchTap = null;
  hovered.value = null;
  store.goLive();
}
function returnToRealTime() {
  goLive();
  store.setSpeed('real');
}

// The collapsed handle scrubs time. In the taller views, dragging pans the track.
// A vertical drag changes density.
const DRAG_PX = 4;
const pointers = new Set();
let gesture = null;
let rulerHovered = false;
watch(visible, (shown) => {
  if (shown) return;
  pointers.clear();
  rulerHovered = false;
  lastTouchTap = null;
  knobHovered.value = false;
  scrubbing.value = false;
  if (gesture?.kind === 'pan') clearPan(gesture);
  gesture = null;
  hovered.value = null;
  layersOpen.value = false;
});
const timeAt = (clientX, track) => {
  const { left, width } = track.getBoundingClientRect();
  const share = width > 0 ? Math.min(1, Math.max(0, (clientX - left) / width)) : 1;
  return view.value.start + share * viewLength();
};
const onPointerDown = (event) => {
  // Only the main button: a right-click is for the menu.
  if (event.button > 0) return;
  hovered.value = null;
  const nativeHandle = event.target instanceof HTMLInputElement;
  const playhead = collapsed.value ? event.target.closest('.world-timeline-playhead') : null;
  const handleBounds = playhead?.getBoundingClientRect();
  const grabOffset = handleBounds ? event.clientX - handleBounds.left - handleBounds.width / 2 : 0;
  pointers.add(event.pointerId);
  if (pointers.size > 1) {
    // A two-finger gesture cancels the drag until both fingers are lifted.
    lastTouchTap = null;
    scrubbing.value = false;
    if (gesture?.kind === 'pan') clearPan(gesture);
    gesture = null;
    return;
  }
  if (nativeHandle) return;
  // The keys can step the track as soon as it is touched.
  event.currentTarget.querySelector('input')?.focus({ preventScroll: true });
  // The drag goes on past the track's ends; without the capture, to them.
  try {
    event.currentTarget.setPointerCapture?.(event.pointerId);
  } catch {
    // A pointer the page no longer knows of drags no further than the track.
  }
  gesture = {
    kind: 'press', x: event.clientX, y: event.clientY,
    playhead: Boolean(playhead), grabOffset,
  };
};
const onPointerMove = (event) => {
  // A pointer hovering, none pressed, shows the label of the tick under it.
  hovered.value = pointers.size
    ? null
    : (markNear(event.clientX, event.currentTarget)?.time ?? null);
  if (!pointers.has(event.pointerId) || !gesture) return;
  const track = event.currentTarget;
  if (gesture.kind === 'press') {
    const dx = Math.abs(event.clientX - gesture.x);
    const dy = event.clientY - gesture.y;
    if ((gesture.playhead ? dx : Math.max(dx, Math.abs(dy))) < DRAG_PX) return;
    lastTouchTap = null;
    if (!gesture.playhead && Math.abs(dy) > dx) {
      if (Math.abs(dy) < 16) return;
      gesture.kind = 'resize';
      stepDensity(dy < 0 ? 1 : -1);
      return;
    }
    gesture.kind = collapsed.value ? 'scrub' : 'pan';
    scrubbing.value = gesture.kind === 'scrub';
    if (gesture.kind === 'pan') {
      gesture.time = at.value;
      gesture.length = viewLength();
      gesture.width = track.getBoundingClientRect().width;
      gesture.frame = null;
      gesture.lastSeek = -Infinity;
    }
  }
  if (gesture.kind === 'resize') return;
  if (gesture.kind === 'pan') panTo(event.clientX);
  else seekRuler(timeAt(event.clientX - gesture.grabOffset, track), viewLength());
};
// Paint the ruler at frame speed. Refresh the globe less often while
// dragging, then commit the exact selection on release.
const PAN_SEEK_INTERVAL_MS = 100;
function panTo(clientX, finish = false) {
  const pan = gesture;
  if (pan.width > 0 && clientX !== null) {
    const { start, end } = span.value;
    const offset = ((pan.x - clientX) / pan.width) * pan.length;
    pan.pending = Math.max(start, Math.min(end, pan.time + offset));
  }
  if (finish) {
    finishPan(pan);
    return;
  }
  if (pan.frame !== null || pan.pending === undefined) return;
  pan.frame = requestAnimationFrame((now) => {
    pan.frame = null;
    panPreview.value = { time: pan.pending, length: pan.length };
    if (now - pan.lastSeek >= PAN_SEEK_INTERVAL_MS) {
      seekRuler(pan.pending, pan.length, false);
      pan.lastSeek = now;
    }
  });
}
function clearPan(pan) {
  if (pan.frame !== null) cancelAnimationFrame(pan.frame);
  pan.frame = null;
  panPreview.value = null;
}
function finishPan(pan) {
  if (pan.pending !== undefined && span.value)
    seekRuler(pan.pending, pan.length, false);
  clearPan(pan);
}
onBeforeUnmount(() => {
  if (gesture?.kind === 'pan') clearPan(gesture);
});

const onPointerUp = (event) => {
  if (!pointers.delete(event.pointerId)) return;
  scrubbing.value = false;
  if (event.type === 'pointerup') {
    const track = event.currentTarget;
    if (gesture?.kind === 'press') {
      if (event.pointerType === 'touch' && isDoubleTap(event)) {
        returnToRealTime();
      } else if (!gesture.playhead) {
        const tick = markNear(event.clientX, track);
        seekRuler(tick?.time ?? timeAt(event.clientX, track), viewLength(), !tick);
      }
    }
    if (gesture?.kind === 'scrub')
      seekRuler(timeAt(event.clientX - gesture.grabOffset, track), viewLength());
  } else {
    lastTouchTap = null;
  }
  if (gesture?.kind === 'pan')
    panTo(event.type === 'pointerup' ? event.clientX : null, true);
  gesture = null;
};

const place = (ms) => {
  const { start, end } = view.value;
  return end > start ? ((ms - start) / (end - start)) * 100 : 100;
};
const coverageRows = computed(() => {
  const current = view.value;
  if (!current) return [];
  return (span.value.sourceSpans ?? []).flatMap(({ id, start, end }, index) => {
    if (end < current.start || start > current.end) return [];
    const from = Math.max(start, current.start);
    const to = Math.min(end, current.end);
    const midpoint = start + (end - start) / 2;
    return [{
      key: `${id}-${index}`,
      flight: id === FLIGHT_REPLAY_ID,
      ...timelineLayerStyles[id === FLIGHT_REPLAY_ID ? 'flights' : id],
      start: place(from),
      end: place(to),
      // Anchor the icon to the source span before clipping coverage to the viewport.
      center: place(midpoint),
      future: midpoint > span.value.liveEdge,
    }];
  });
});
const coverageCells = computed(() => {
  const rows = coverageRows.value;
  const bounds = [...new Set(rows.flatMap(({ start, end }) => [start, end]))].sort((a, b) => a - b);
  // Between coverage boundaries, divide the available height among the layers present.
  return bounds.slice(0, -1).flatMap((start, segment) => {
    const end = bounds[segment + 1];
    const layers = rows.filter((row) => row.start <= start && row.end >= end);
    const joined = rows.some((row) => row.start < start && row.end >= start);
    return layers.map((layer, lane) => ({
      key: `${layer.key}-${segment}`,
      start,
      startLimit: joined || layer.flight ? start : bounds[segment - 1] ?? 0,
      lanes: layers.length,
      style: {
        '--timeline-layer-color': layer.color,
        '--coverage-start': `${start}%`,
        '--coverage-width': `${end - start}%`,
        '--coverage-top': `${100 * lane / layers.length}%`,
        '--coverage-bottom': `${100 * (layers.length - lane - 1) / layers.length}%`,
      },
    }));
  });
});
const paintedCoverage = computed(() => {
  const cells = coverageCells.value;
  if (!cells.length || collapsed.value) return cells;
  const { grouped, columnWidth, columnOffset } = coverageColumns.value.columns;
  if (!grouped || !columnWidth) return cells;

  // Round into empty space, unless coverage begins exactly at the knob.
  const width = trackWidth.value;
  const playhead = place(at.value);
  return cells.map((cell) => {
    if (cell.start <= cell.startLimit || cell.start === playhead) return cell;
    const startX = cell.start * width / 100;
    const column = (startX - columnOffset) / columnWidth;
    // A grid-aligned start can land just below an integer as the ruler moves.
    const left = Math.min(startX, columnOffset + Math.floor(column + 1e-6) * columnWidth);
    const style = {
      ...cell.style,
      '--coverage-aligned-start': `${Math.max(cell.startLimit, left * 100 / width)}%`,
    };
    return { ...cell, style };
  });
});
const coverageIcons = computed(() => {
  let last = -Infinity;
  return coverageRows.value.filter(({ icon, center }) => icon && center >= 0 && center <= 100)
    .sort((a, b) => a.center - b.center)
    .filter(({ center }) => {
      if (center - last < 6) return false;
      last = center;
      return true;
    });
});
// The labels of the marks at each time marked; a time may have none.
const markLabels = computed(() => {
  const labels = new Map();
  for (const mark of span.value?.markDetails ?? []) {
    if (!labels.has(mark.time)) labels.set(mark.time, []);
    if (mark.label) labels.get(mark.time).push(mark.label);
  }
  return labels;
});
const markerTypes = {
  incident: { id: 'incident', priority: 3 },
  warning: { id: 'warning', priority: 2 },
  event: { id: 'event', priority: 1 },
};
const markKinds = computed(() => {
  const kinds = new Map();
  for (const { time: markTime, kind } of span.value?.markDetails ?? []) {
    const type = kind === 'earthquake' || kind === 'incident' ? markerTypes.incident :
      kind === 'warning' || kind === 'advisory' ? markerTypes.warning : markerTypes.event;
    if ((kinds.get(markTime)?.priority ?? 0) < type.priority) kinds.set(markTime, type);
  }
  return kinds;
});
// A tick for each time marked in view: where it sits, as a share of the
// track, and its marks' labels.
const ticks = computed(() => {
  const { start, end } = view.value;
  return span.value.marks
    .filter((mark) => mark >= start && mark <= end)
    .map((mark) => ({
      time: mark,
      share: place(mark) / 100,
      labels: markLabels.value.get(mark) ?? [],
      kind: markKinds.value.get(mark) ?? markerTypes.event,
    }));
});
// The tick nearest `clientX` within MARK_HIT_PX of it, or null.
function markNear(clientX, track) {
  if (!view.value) return null;
  const { left, width } = track.getBoundingClientRect();
  if (!(width > 0)) return null;
  let near = null;
  let nearest = MARK_HIT_PX;
  for (const tick of ticks.value) {
    const off = Math.abs(left + tick.share * width - clientX);
    if (off <= nearest) {
      near = tick;
      nearest = off;
    }
  }
  return near;
}
const hovered = shallowRef(null);
const hoveredEvent = computed(() => {
  if (hovered.value === null || panPreview.value !== null) return null;
  return ticks.value.find((tick) => tick.time === hovered.value && tick.labels.length) ?? null;
});
watch(() => time.value.playing, (playing) => {
  if (playing) hovered.value = null;
});
const eventReadout = computed(() => {
  if (panPreview.value !== null) return null;
  const state = time.value;
  if (state.live) return null;
  if (state.playing) {
    return ticks.value.findLast((tick) => tick.labels.length && tick.time <= state.timeMs &&
      state.timeMs - tick.time <= WORLD_TIME_SPEEDS[speed.value] * 2500) ?? null;
  }
  const selectedLabels = markLabels.value.get(state.timeMs);
  return selectedLabels?.length
    ? { time: state.timeMs, labels: selectedLabels, kind: markKinds.value.get(state.timeMs) }
    : null;
});
const inspectedEvent = computed(() => hoveredEvent.value ?? eventReadout.value);
// Keep overlapping marks legible at broad zooms. Each shown mark stays at
// its actual timestamp, and keyboard navigation still visits every mark.
const displayedTicks = computed(() => {
  const width = trackWidth.value;
  if (!width) return ticks.value;
  const spacing = (collapsed.value ? 8 : 12) / width;
  const drawn = [];
  for (const tick of ticks.value) {
    const previous = drawn.at(-1);
    const priority = (mark) => mark.time === inspectedEvent.value?.time ? 4 : mark.kind.priority;
    if (!previous || tick.share - previous.share >= spacing) drawn.push(tick);
    else if (priority(tick) > priority(previous)) drawn[drawn.length - 1] = tick;
  }
  return drawn;
});
// The time as the handle tells it, with the labels of the mark it is on.
const valueText = computed(() => {
  const labels = time.value.live
    ? null
    : markLabels.value.get(selectedTime.value);
  return labels?.length
    ? `${readout.value} · ${labels.join('; ')}`
    : readout.value;
});
const progress = computed(() => collapsed.value ? place(at.value) : 50);
const scrub = (event) => {
  seekRuler(Number(event.target.value), viewLength());
};
function onStepKey(event) {
  const direction = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
  if (!direction || event.defaultPrevented || event.isComposing ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || pointers.size) return false;
  event.preventDefault();
  hovered.value = null;
  seekRuler(at.value + direction * playbackInterval.value, viewLength(), false);
  return true;
}
function onHoverKey(event) {
  if (rulerHovered && visible.value &&
      !event.target?.closest?.('input, textarea, select, [contenteditable]')) onStepKey(event);
}
onMounted(() => document.addEventListener('keydown', onHoverKey));
onBeforeUnmount(() => document.removeEventListener('keydown', onHoverKey));

// Up/Down navigate marks. Page keys move by a tenth of the view. Home and End go to start and Live.
const onKey = (event) => {
  if (onStepKey(event)) return;
  if (event.key === 'Home' || event.key === 'End') {
    event.preventDefault();
    if (event.key === 'Home') goToStart();
    else goLive();
    return;
  }
  if (event.key === 'Escape' && hovered.value !== null) {
    event.preventDefault();
    hovered.value = null;
    return;
  }
  const { marks } = span.value;
  const now = at.value;
  const length = viewLength();
  let to = null;
  if (event.key === 'ArrowDown')
    to = marks.findLast((mark) => mark < now) ?? now - length * MARK_FALLBACK_STEP;
  else if (event.key === 'ArrowUp')
    to = marks.find((mark) => mark > now) ?? now + length * MARK_FALLBACK_STEP;
  else if (event.key === 'PageDown') to = now - length * PAGE_STEP;
  else if (event.key === 'PageUp') to = now + length * PAGE_STEP;
  if (to === null) return;
  event.preventDefault();
  hovered.value = null;
  seekRuler(to, length);
};
</script>

<template>
  <div
    v-if="visible"
    id="world-timeline"
    v-root-class="{ 'has-world-timeline': true, 'has-world-timeline-collapsed': collapsed, 'has-world-timeline-expanded': density === 2 }"
    :data-density="density"
    role="group"
    :aria-label="t('World time')"
  >
    <div
      id="world-timeline-track"
      ref="trackElement"
      class="world-timeline-track"
      :class="{ 'is-playing': time.playing, 'is-knob-active': knobHovered || scrubbing }"
      :style="[coverageColumns.style, { '--timeline-progress': `${progress}%` }]"
      :title="hoveredEvent ? undefined : t('Scroll or drag to move through time · double-click or double-tap to return to live')"
      @wheel="onWheel"
      @gesturestart.prevent
      @gesturechange.prevent
      @dblclick.prevent="returnToRealTime"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerUp"
      @lostpointercapture="onPointerUp"
      @pointerenter="rulerHovered = $event.pointerType !== 'touch'"
      @pointerleave="rulerHovered = false; hovered = null"
    >
      <div
        class="world-timeline-readout"
        @pointerdown.stop
        @pointermove.stop
        @dblclick.stop
      >
        <time class="world-timeline-time" :class="{ 'is-waiting': waiting }" :datetime="new Date(selectedTime).toISOString()">
          <span v-if="waiting" class="world-timeline-spinner" aria-hidden="true"></span>
          <span class="world-timeline-time-parts">
            <span>{{ formatDate(displaySecond, READOUT_DATE) }}</span>{{ ' ' }}<span>{{ utcClock }}</span>
          </span>
        </time>
      </div>
      <div v-if="!collapsed" class="world-timeline-grid" aria-hidden="true"></div>
      <span class="world-timeline-fill" aria-hidden="true"></span>
      <template v-if="collapsed">
        <span
          v-for="row in coverageRows.filter(({ flight }) => flight)"
          :key="row.key"
          class="world-timeline-flight-range"
          :style="{ left: `${row.start}%`, width: `${row.end - row.start}%` }"
          aria-hidden="true"
        ></span>
      </template>
      <span v-if="span.flightLabel && !eventReadout" class="world-timeline-event-title">{{ span.flightLabel }}</span>
      <div v-if="!collapsed && coverageCells.length" class="world-timeline-coverage" aria-hidden="true">
        <div v-for="cell in paintedCoverage" :key="cell.key" class="world-timeline-cells" :style="[cell.style, coverageColumns.rowFill[cell.lanes]]"></div>
      </div>
      <div class="world-timeline-icon-line" aria-hidden="true">
        <UiIcon v-for="row in coverageIcons" :key="row.key" :name="row.icon" :size="14" :data-future="row.future || undefined" :style="{ left: `${row.center}%`, '--timeline-layer-color': row.color }" />
      </div>
      <div class="world-timeline-markers" aria-hidden="true">
        <span v-for="tick in displayedTicks" :key="tick.time" class="world-timeline-tick" :data-kind="tick.kind.id" :data-future="tick.time > span.liveEdge || undefined" :data-inspected="inspectedEvent?.time === tick.time || undefined" :style="{ left: `${tick.share * 100}%` }"></span>
      </div>
      <span v-if="eventReadout" class="world-timeline-event-title" :data-kind="eventReadout.kind.id" :data-future="eventReadout.time > span.liveEdge || undefined">{{ eventReadout.labels.join(' · ') }}</span>
      <span
        v-if="hoveredEvent"
        class="world-timeline-event-tooltip"
        :data-kind="hoveredEvent.kind.id"
        :data-future="hoveredEvent.time > span.liveEdge || undefined"
        :style="{ '--event-x': `${hoveredEvent.share * 100}%` }"
        aria-hidden="true"
      >{{ hoveredEvent.labels.join(' · ') }}</span>
      <span
        class="world-timeline-playhead"
        aria-hidden="true"
        @pointerenter="knobHovered = collapsed && $event.pointerType !== 'touch'"
        @pointerleave="knobHovered = false"
      ></span>
      <input
        class="world-timeline-scrub"
        type="range"
        :aria-label="t('World time')"
        :aria-valuetext="valueText"
        :min="view.start"
        :max="view.end"
        step="any"
        :value="at"
        @input="scrub"
        @keydown="onKey"
      />
    </div>
    <div class="world-timeline-toolbar">
      <div class="world-timeline-transport">
        <UiButton class="world-timeline-jump" :label="t('Go to start')" @click="goToStart">
          <UiIcon name="skip_previous" :size="16" />
        </UiButton>
        <UiButton class="world-timeline-play" :label="time.playing ? t('Pause') : t('Play')" @click="store.togglePlay({ restartAtEnd: false })">
          <UiIcon :name="time.playing ? 'pause' : 'play_arrow'" :size="18" />
        </UiButton>
        <UiButton class="world-timeline-jump" :label="time.live ? t('Live') : t('Back to live')" :pressed="time.live" @click="goLive">
          <UiIcon name="skip_next" :size="16" />
        </UiButton>
        <div class="world-timeline-speed" role="group" :aria-label="t('Play speed')">
          <UiButton :label="t('Previous')" :disabled="speedIndex <= 0" data-speed="slower" @click="stepSpeed(-1)">‹</UiButton>
          <output>{{ speeds[speedIndex]?.label }}</output>
          <UiButton :label="t('Next')" :disabled="speedIndex >= speeds.length - 1" data-speed="faster" @click="stepSpeed(1)">›</UiButton>
        </div>
      </div>
      <div class="world-timeline-actions">
        <div v-if="timelineLayers.length" class="world-timeline-layers" @focusout="closeLayers" @keydown.esc.stop="closeLayers">
          <UiButton class="world-timeline-layer-trigger" :label="t('Layers')" :aria-expanded="layersOpen" aria-controls="world-timeline-layer-tray" @click="layersOpen = !layersOpen">
            <UiIcon name="layers" :size="18" />
            <span class="world-timeline-layer-count" aria-hidden="true">{{ timelineLayers.length }}</span>
          </UiButton>
          <div v-if="layersOpen" id="world-timeline-layer-tray" role="group" :aria-label="t('Layers')">
            <UiButton
              v-for="layer in timelineLayers"
              :key="layer.id"
              :label="layer.label"
              :title="[layer.label, layer.error].filter(Boolean).join(' · ')"
              :pressed="true"
              :style="{ '--timeline-layer-color': layer.color }"
              :disabled="layer.lifecycleState === 'enabling' || layer.lifecycleState === 'disabling'"
              @click="disableTimelineLayer(layer, $event)"
            >
              <UiIcon :name="layer.icon" :size="17" />
            </UiButton>
          </div>
        </div>
        <UiButton
          class="world-timeline-density"
          :label="collapsed ? t('Expand {name}', { name: t('World time') }) : t('Collapse {name}', { name: t('World time') })"
          :aria-expanded="!collapsed"
          aria-controls="world-timeline-track"
          @click="density = collapsed ? 1 : 0"
        >
          <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
            <path :d="collapsed ? 'm4 10 4-4 4 4' : 'm4 6 4 4 4-4'" />
          </svg>
        </UiButton>
      </div>
    </div>
  </div>
</template>
