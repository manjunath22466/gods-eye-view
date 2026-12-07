import { defineStore } from 'pinia';
import { onScopeDispose, shallowRef } from 'vue';
import { FLIGHT_REPLAY_ID, worldClock } from '../../time/worldClock.js';

/** How often a shown timeline moves its readout and its end on with now. */
const LIVE_TICK_MS = 1000;
/** A scrub this close to now, as a share of the track, is a scrub to live. */
const LIVE_EDGE = 0.005;
/** The least that counts as at now, past the readout's own second. */
const LIVE_EDGE_MS = 5000;
/**
 * The most that counts as at now, however long the track: on a track that
 * runs over years, a share of it would take whole days back to live.
 */
const LIVE_EDGE_MAX_MS = 2 * 60_000;
/** The speeds play offers, in world ms per real ms. */
export const WORLD_TIME_SPEEDS = Object.freeze({
  real: 1,
  tenSeconds: 10,
  thirtySeconds: 30,
  minute: 60,
  twoMinutes: 120,
  fiveMinutes: 300,
  tenMinutes: 600,
  thirtyMinutes: 1_800,
  hour: 3_600,
  day: 86_400,
  week: 604_800,
});

/**
 * The world clock as the timeline shows it: `{live, playing, stepping,
 * buffering, timeMs, supported, span}`, where `supported` says a layer that moves with the clock
 * has time to show and `span` is the stretch the timeline runs over: the
 * time those layers cover, reaching to now and to the world time, with their
 * marks (`marks`, their times; `markDetails`, each `{time, label?, id?,
 * kind?}`, as the world clock's coverage gives them). It follows the page's world clock, which tells it of every move, and
 * of the time a few times a second while it plays on its own. While a
 * timeline shows, it reads the clock each second itself, so live and the
 * track's end keep up with now.
 */
export const useWorldTimeStore = defineStore('gev-world-time', () => {
  // The time the layers cover, reaching to now.
  const reach = (focusFlight = true) => {
    const coverage = worldClock.coverage({ includeSources: true });
    if (!coverage) return null;
    const now = worldClock.wallNow();
    const flight = coverage.sourceSpans.filter(
      ({ id }) => id === FLIGHT_REPLAY_ID,
    );
    const replayingFlight =
      flight[0]?.replaying && worldClock.lastSeekSource() === FLIGHT_REPLAY_ID;
    if (
      focusFlight &&
      flight.length &&
      (worldClock.isLive() || replayingFlight)
    ) {
      const start = flight[0].start;
      const end = flight.at(-1).end;
      const inTrack = (time) => time >= start && time <= end;
      return {
        start,
        end: Math.max(end, now),
        liveEdge: now,
        marks: coverage.marks.filter(inTrack),
        markDetails: coverage.markDetails.filter(({ time }) => inTrack(time)),
        sourceSpans: coverage.sourceSpans,
        flightEnd: end,
        flightLabel: flight[0].label,
      };
    }
    return {
      start: Math.min(coverage.start, now),
      end: Math.max(coverage.end, now),
      liveEdge: now,
      marks: coverage.marks,
      markDetails: coverage.markDetails,
      sourceSpans: coverage.sourceSpans,
      ...(flight[0]?.label ? { flightLabel: flight[0].label } : {}),
    };
  };
  const spanOf = (state, covered) => {
    if (!covered) return null;
    return Object.freeze({
      ...covered,
      start:
        covered.flightEnd === undefined
          ? Math.min(covered.start, state.timeMs)
          : covered.start,
      end: Math.max(covered.end, state.timeMs),
    });
  };
  const nearNow = (ms, length) =>
    Math.abs(ms - worldClock.wallNow()) <=
    Math.max(LIVE_EDGE_MS, Math.min(LIVE_EDGE_MAX_MS, length * LIVE_EDGE));
  // Whether the track ends at now (and moves on with it), not past it.
  const endsAtNow = (covered) =>
    covered.end - worldClock.wallNow() <= LIVE_EDGE_MS;
  // Play stops at the end of the track: at now it goes live, past now (a
  // satellite's future) it holds there.
  let stopping = false;
  const stopAtEnd = (state, covered) => {
    if (stopping || !state.playing || state.live || !state.supported)
      return false;
    const end = covered?.flightEnd ?? covered?.end;
    if (end === undefined || state.timeMs < end) return false;
    stopping = true;
    try {
      if (covered.flightEnd === undefined && endsAtNow(covered))
        worldClock.goLive();
      else {
        // Back to the end first, so nothing hears the overshoot as paused.
        const source =
          covered.flightEnd === undefined ? null : FLIGHT_REPLAY_ID;
        worldClock.seek(end, { source });
        worldClock.pause();
        worldClock.seek(end, { source });
      }
    } finally {
      stopping = false;
    }
    return true;
  };
  const read = (
    state = worldClock.getState(),
    covered = state.supported ? reach() : null,
  ) =>
    Object.freeze({
      live: state.live,
      playing: state.playing,
      stepping: state.stepping,
      buffering: state.buffering,
      jumps: state.jumps,
      timeMs: state.timeMs,
      supported: state.supported,
      span: spanOf(state, covered),
    });
  const time = shallowRef(read());
  // The speed shown follows the world clock's rate, whoever set it: a rate
  // not among those offered shows as the nearest that is (by ratio), while
  // play still runs at the clock's own rate.
  const speedFor = (clockRate) => {
    let best = 'real';
    for (const key of Object.keys(WORLD_TIME_SPEEDS))
      if (
        Math.abs(Math.log(WORLD_TIME_SPEEDS[key] / clockRate)) <
        Math.abs(Math.log(WORLD_TIME_SPEEDS[best] / clockRate))
      )
        best = key;
    return best;
  };
  const speed = shallowRef(speedFor(worldClock.getRate()));
  let ticker = null;
  const syncTicker = () => {
    // Playing, the clock tells of the time itself.
    const ticking = Boolean(time.value.span) && !time.value.playing;
    if (ticking && ticker === null)
      ticker = setInterval(() => {
        time.value = read();
      }, LIVE_TICK_MS);
    else if (!ticking && ticker !== null) {
      clearInterval(ticker);
      ticker = null;
    }
  };
  const unsubscribe = worldClock.subscribe((state) => {
    if (speed.value !== speedFor(state.rate))
      speed.value = speedFor(state.rate);
    const covered = state.supported ? reach() : null;
    if (stopAtEnd(state, covered)) return;
    time.value = read(state, covered);
    syncTicker();
  });
  syncTicker();
  onScopeDispose(() => {
    unsubscribe();
    if (ticker !== null) clearInterval(ticker);
    ticker = null;
  });

  return {
    time,
    /** Bounds for a world seek, including coverage outside the focused flight. */
    worldSpan() {
      const state = worldClock.getState();
      return state.supported ? spanOf(state, reach(false)) : null;
    },
    /**
     * Play runs the track at the world clock's rate (the speed chosen, which
     * sets it) from where the clock is. At Live the clock is already running.
     * The timeline can opt out of restarting at the end of coverage. Playback
     * runs the clock itself: weather follows the time frame by frame like
     * every other layer the track covers.
     */
    togglePlay({ restartAtEnd = true } = {}) {
      const { playing, live, timeMs } = time.value;
      if (playing) return worldClock.pause();
      if (live) return;
      const covered = reach();
      if (!covered) return;
      if (timeMs >= (covered.flightEnd ?? covered.end)) {
        if (!restartAtEnd) return;
        worldClock.seek(time.value.span.start, {
          source: covered.flightEnd === undefined ? null : FLIGHT_REPLAY_ID,
        });
      }
      // At the clock's rate: the speed chosen, or a host's own.
      worldClock.play({ continuous: true });
    },
    speed,
    /**
     * Choose how fast play runs: the world clock keeps it, so any play runs
     * at it (a layer's own Play too), and playing, it changes at once. A
     * driver steps at its own pace, so a speed chosen while one plays takes
     * playback over from where it is.
     */
    setSpeed(next) {
      if (!Object.hasOwn(WORLD_TIME_SPEEDS, next)) return;
      speed.value = next;
      // The clock's rate first: the speed shown follows it from here on.
      worldClock.setRate(WORLD_TIME_SPEEDS[next]);
      const { playing, stepping } = worldClock.getState();
      if (!playing || !stepping) return;
      worldClock.pause();
      worldClock.play({ continuous: true });
    },
    goLive: () => worldClock.goLive(),
    /**
     * Scrub to `ms`: playback stops where the hand puts it; at now, live.
     * How near now counts as now goes by `length`, the stretch the track
     * shows. A centered pan uses the exact time under its playhead, even
     * near the live edge.
     */
    scrub(ms, length, { snapLive = true, replayFlight = false } = {}) {
      const span = time.value.span;
      length ??= span ? span.end - span.start : 0;
      const flightEnd = replayFlight ? span?.flightEnd : undefined;
      if (
        snapLive &&
        (flightEnd === undefined || ms > flightEnd) &&
        nearNow(ms, length)
      ) {
        worldClock.goLive();
        return;
      }
      const target =
        flightEnd === undefined
          ? ms
          : Math.max(span.start, Math.min(flightEnd, ms));
      const spans = replayFlight ? (span?.sourceSpans ?? []) : [];
      const first = spans.find(({ id }) => id === FLIGHT_REPLAY_ID);
      const last = spans.findLast(({ id }) => id === FLIGHT_REPLAY_ID);
      const source =
        first && last && target >= first.start && target <= last.end
          ? FLIGHT_REPLAY_ID
          : null;
      worldClock.pause();
      worldClock.seek(target, { source });
    },
  };
});
