import {
  curvePieceAt,
  fixCurveCached,
  straightSegment,
} from '../../data/fixCurve.js';
import {
  motionCourse,
  motionPosition,
} from '../../render/motion/iconMotion.js';
import { clone, copyInto } from '../../geo/vector.js';
import { FLIGHT_REPLAY_ID, worldClock } from '../../time/worldClock.js';

function recordedFlightRanges(fixes) {
  const ranges = [];
  let points = [];
  for (const fix of fixes) {
    if (!fix.position || fix.nullAltitude || fix.breakBefore) {
      if (points.length) ranges.push(points);
      points = [];
    }
    if (fix.position && !fix.estimated && !fix.nullAltitude) points.push(fix);
  }
  if (points.length) ranges.push(points);
  return ranges;
}

/** Hold the last recorded fix in a gap. Interpolate only within a connected trail. */
function recordedFlightPose(ranges, timeMs, out) {
  let previous = ranges[0][0];
  for (const points of ranges) {
    if (timeMs < points[0].timeMs) break;
    previous = points.at(-1);
    if (timeMs >= previous.timeMs) continue;
    let low = 0;
    let high = points.length - 1;
    while (high - low > 1) {
      const mid = (low + high) >> 1;
      if (points[mid].timeMs <= timeMs) low = mid;
      else high = mid;
    }
    const from = points[low];
    const to = points[high];
    const curve = fixCurveCached(
      from.position,
      from.timeMs,
      from.track,
      to.position,
      to.timeMs,
      to.track,
    );
    const segment = curve
      ? curvePieceAt(curve, timeMs).segment
      : straightSegment(from.position, from.timeMs, to.timeMs, to.position);
    motionPosition(segment, from.position, timeMs, out);
    return motionCourse(segment, from.track ?? to.track ?? 0, timeMs);
  }
  copyInto(previous.position, out);
  return previous.track ?? 0;
}

export function createFlightReplay({ onChange, clock = worldClock }) {
  let ranges = [];
  let coverage = null;
  let unregister = null;
  let release = null;
  let unsubscribe = null;
  let active = false;
  let replayRanges = [];
  let replayFixes = null;
  let lastJump;

  function sync(state) {
    const jumped = lastJump !== state.jumps;
    const flightSeek = jumped && clock.lastSeekSource() === FLIGHT_REPLAY_ID;
    const next = Boolean(
      coverage &&
      !state.live &&
      !state.stepping &&
      state.timeMs >= coverage.start &&
      ((active && !jumped) || (flightSeek && state.timeMs <= coverage.end)),
    );
    const started = next && !active;
    const changedMode = next !== active;
    active = next;
    if (started) {
      replayRanges = ranges.map((points) =>
        points.map((point, index) => ({
          ...point,
          position: clone(point.position),
          breakBefore: index === 0,
        })),
      );
      replayFixes = replayRanges.flat();
    } else if (changedMode && !next) {
      replayRanges = [];
      replayFixes = null;
    }
    lastJump = state.jumps;
    if (changedMode || (next && jumped)) onChange(started);
    if (changedMode) clock.coverageChanged();
  }

  return {
    update(fixes, label) {
      if (active) return;
      const next = recordedFlightRanges(fixes);
      if (!next.some((points) => points.length > 1)) return;
      ranges = next;
      const spans = ranges.map((points) => ({
        start: points[0].timeMs,
        end: points.at(-1).timeMs,
      }));
      coverage = { start: spans[0].start, end: spans.at(-1).end, spans, label };
      if (!unregister) {
        unregister = clock.register({
          id: FLIGHT_REPLAY_ID,
          coverage: () => coverage && { ...coverage, replaying: active },
        });
        release = clock.hold(FLIGHT_REPLAY_ID);
        lastJump = clock.getState().jumps;
        unsubscribe = clock.subscribe(sync);
      } else {
        clock.coverageChanged();
      }
    },
    active: () => active,
    fixes: () => replayFixes,
    time: () => (active ? Math.min(clock.now(), coverage.end) : null),
    pose(out) {
      return recordedFlightPose(
        replayRanges,
        Math.min(clock.now(), coverage.end),
        out,
      );
    },
    clear() {
      const wasActive = active;
      active = false;
      coverage = null;
      ranges = [];
      replayRanges = [];
      replayFixes = null;
      unsubscribe?.();
      unregister?.();
      release?.();
      unsubscribe = unregister = release = null;
      if (wasActive) clock.goLive();
    },
  };
}
