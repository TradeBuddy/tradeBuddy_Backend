import type { PredictionDto } from "../models/prediction.model.js";

/**
 * Direction trajectory (audit §15): the prediction itself is recomputed from
 * scratch each time, so on its own it can flip BULL -> BEAR in one scan. The
 * tracker adds memory: moving to the opposite side goes through a
 * *_CANDIDATE stage and is only CONFIRMED once the opposite read has
 * persisted for CONFIRM_MS. Weakening within a side is immediate.
 */
export type TrajectoryState =
  | "STRONG_BULL"
  | "BULL"
  | "WEAK_BULL"
  | "UNCERTAIN"
  | "BEARISH_CANDIDATE"
  | "BULLISH_CANDIDATE"
  | "WEAK_BEAR"
  | "BEAR"
  | "STRONG_BEAR";

export interface TrajectoryDto {
  state: TrajectoryState;
  previous: TrajectoryState | null;
  since: string;
  /** Recent transitions, newest last. */
  history: Array<{ from: TrajectoryState | null; to: TrajectoryState; at: string }>;
}

const CONFIRM_MS = 60_000;
/** +1 bullish, -1 bearish, 0 neutral. Candidate states belong to neither side - they're a pending flip. */
const side = (state: TrajectoryState) => (state.endsWith("_CANDIDATE") ? 0 : state.includes("BULL") ? 1 : state.includes("BEAR") ? -1 : 0);

/**
 * Strength band hysteresis (points). A confidence hovering at a cut-off
 * (e.g. 58-61 around 60) flipped STRONG <-> normal every scan; now a band
 * already held is kept until confidence falls this far below its cut-off.
 * Entering a stronger band still needs the full cut-off.
 */
export const STRENGTH_HYSTERESIS = 5;
const STRONG_AT = 60;
const NORMAL_AT = 35;

const levelOf = (state: TrajectoryState | undefined): number | null =>
  state === undefined ? null : state.startsWith("STRONG_") ? 2 : state === "BULL" || state === "BEAR" ? 1 : state.startsWith("WEAK_") ? 0 : null;

export function rawState(prediction: Pick<PredictionDto, "direction" | "directionConfidence">, previous?: TrajectoryState): TrajectoryState {
  const { direction, directionConfidence: c } = prediction;
  if (direction !== "UP" && direction !== "DOWN") return "UNCERTAIN";
  // The held band only counts on the same side - a flip starts from the plain cut-offs.
  const held = previous && side(previous) === (direction === "UP" ? 1 : -1) ? levelOf(previous) : null;
  const strongAt = held === 2 ? STRONG_AT - STRENGTH_HYSTERESIS : STRONG_AT;
  const normalAt = held !== null && held >= 1 ? NORMAL_AT - STRENGTH_HYSTERESIS : NORMAL_AT;
  const level = c >= strongAt ? 2 : c >= normalAt ? 1 : 0;
  if (direction === "UP") return level === 2 ? "STRONG_BULL" : level === 1 ? "BULL" : "WEAK_BULL";
  return level === 2 ? "STRONG_BEAR" : level === 1 ? "BEAR" : "WEAK_BEAR";
}

interface Track {
  state: TrajectoryState;
  since: number;
  pendingSide: number;
  pendingSince: number;
  history: TrajectoryDto["history"];
}

export class DirectionTracker {
  private readonly tracks = new Map<string, Track>();

  update(symbol: string, prediction: Pick<PredictionDto, "direction" | "directionConfidence">, now: number): TrajectoryDto {
    const track = this.tracks.get(symbol);
    const raw = rawState(prediction, track?.state);
    if (!track) {
      const created: Track = { state: raw, since: now, pendingSide: 0, pendingSince: now, history: [{ from: null, to: raw, at: new Date(now).toISOString() }] };
      this.tracks.set(symbol, created);
      return this.dto(created, null);
    }

    const previous = track.state;
    const currentSide = side(previous);
    const rawSide = side(raw);
    let next: TrajectoryState = raw;

    if (previous.endsWith("_CANDIDATE")) {
      if (rawSide !== 0 && rawSide === track.pendingSide) {
        // The flip is holding - confirm once it has persisted long enough.
        next = now - track.pendingSince >= CONFIRM_MS ? raw : previous;
      } else {
        // The flip didn't hold: back to whatever the evidence says now.
        track.pendingSide = 0;
      }
    } else if (currentSide !== 0 && rawSide === -currentSide) {
      // Opposite side: go through a candidate stage until it persists.
      track.pendingSide = rawSide;
      track.pendingSince = now;
      next = rawSide > 0 ? "BULLISH_CANDIDATE" : "BEARISH_CANDIDATE";
    } else {
      track.pendingSide = 0;
    }

    if (next !== previous) {
      track.history.push({ from: previous, to: next, at: new Date(now).toISOString() });
      if (track.history.length > 20) track.history.shift();
      track.state = next;
      track.since = now;
    }
    return this.dto(track, next !== previous ? previous : track.history[track.history.length - 1]?.from ?? null);
  }

  /** Test hook: forget every symbol's trajectory. */
  reset(): void {
    this.tracks.clear();
  }

  private dto(track: Track, previous: TrajectoryState | null): TrajectoryDto {
    return { state: track.state, previous, since: new Date(track.since).toISOString(), history: [...track.history] };
  }
}

export const liveDirectionTracker = new DirectionTracker();

export function isCandidate(state: TrajectoryState): boolean {
  return state === "BULLISH_CANDIDATE" || state === "BEARISH_CANDIDATE";
}
