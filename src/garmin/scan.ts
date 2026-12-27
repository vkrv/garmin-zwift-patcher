import { normalizeStartTime, type ActivitySummary } from './api';

/**
 * Scan classification.
 *
 * `isZwiftCandidate` decides which scanned activities can be patched. Everything else used to be
 * dropped silently; `classifyScannedActivities` keeps those activities and explains, from the
 * activity-list metadata only, why each one does not need patching.
 */

/** Why a scanned activity is not offered for patching. */
export type SkipReasonCode =
  /** Garmin Connect lists it with manufacturer GARMIN (native Garmin recording or an already patched copy — the list cannot tell these apart). */
  | 'already-garmin'
  /** A Zwift / virtual ride that Garmin lists as a Garmin device, and another activity with the same start time is still a patch candidate. */
  | 'garmin-copy-of-candidate'
  /** Garmin Connect lists it with manufacturer GARMIN, and a Zwift / virtual ride with the same start time is still a patch candidate. */
  | 'garmin-activity-same-time'
  /** Entered by hand in Garmin Connect (manualActivity), so there is no device recording to patch. */
  | 'manual-activity'
  /** A cycling activity that is not a virtual ride and not from Zwift. */
  | 'not-virtual-ride'
  /** Not a cycling activity. */
  | 'not-cycling'
  /** Not a Zwift / virtual ride, and Garmin did not report the sport. */
  | 'not-zwift-virtual';

export interface SkippedActivity {
  activity: ActivitySummary;
  reasonCode: SkipReasonCode;
  /** Short human-readable reason, e.g. "Already Garmin" or "Not cycling · Running". */
  reason: string;
  /** Related activity id, present for the "same start time" reasons. */
  relatedActivityId?: number;
}

export interface ScanClassification {
  /** Rides offered for patching — exactly the activities `isZwiftCandidate` accepts, in scan order. */
  needsPatching: ActivitySummary[];
  /** Every other scanned activity, in scan order, each with the reason it is not offered. */
  skipped: SkippedActivity[];
}

function manufacturerOf(a: ActivitySummary): string {
  return String(a.manufacturer ?? '').trim().toUpperCase();
}

function typeKeyOf(a: ActivitySummary): string {
  return String(a.activityType?.typeKey ?? '').trim().toLowerCase();
}

function nameOf(a: ActivitySummary): string {
  return String(a.activityName ?? '');
}

/** Garmin Connect's parent activity type id for cycling (road, indoor, virtual, mountain, gravel, …). */
const CYCLING_PARENT_TYPE_ID = 2;

const NON_CYCLING_HINT = /(^|_)(motor|snowmobile)/;

/** True when the list item's activity type is a cycling sport. */
export function isCyclingType(a: ActivitySummary): boolean {
  const key = typeKeyOf(a);
  if (!key) return false;
  if (NON_CYCLING_HINT.test(key)) return false;
  if (key === 'virtual_ride' || key.includes('cycling') || key.includes('biking') || key === 'bmx' || key === 'cyclocross') return true;
  return Number(a.activityType?.parentTypeId) === CYCLING_PARENT_TYPE_ID;
}

/** "trail_running" → "Trail running". */
export function sportLabel(typeKey: string): string {
  const words = typeKey.replace(/[_-]+/g, ' ').trim();
  if (!words) return '';
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function looksLikeZwiftOrVirtual(a: ActivitySummary): boolean {
  return /zwift/i.test(nameOf(a)) || manufacturerOf(a) === 'ZWIFT' || typeKeyOf(a) === 'virtual_ride';
}

function sameStartTime(a: ActivitySummary, b: ActivitySummary): boolean {
  const x = normalizeStartTime(a.startTimeLocal);
  const y = normalizeStartTime(b.startTimeLocal);
  return !!x && !!y && x === y;
}

function validId(id: unknown): number | undefined {
  const n = Number(id);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** Explain why one non-candidate activity is not offered for patching. */
export function skipReasonFor(a: ActivitySummary, candidates: ActivitySummary[]): SkippedActivity {
  const manufacturer = manufacturerOf(a);
  const id = validId(a.activityId);

  if (manufacturer === 'GARMIN') {
    const twin = candidates.find((c) => validId(c.activityId) !== id && sameStartTime(a, c));
    const twinId = twin ? validId(twin.activityId) : undefined;
    if (twinId !== undefined) {
      return looksLikeZwiftOrVirtual(a)
        ? {
            activity: a,
            reasonCode: 'garmin-copy-of-candidate',
            reason: `Already Garmin · same start time as #${twinId}, which still needs patching`,
            relatedActivityId: twinId,
          }
        : {
            activity: a,
            reasonCode: 'garmin-activity-same-time',
            reason: `Already Garmin · same start time as #${twinId}`,
            relatedActivityId: twinId,
          };
    }
    return { activity: a, reasonCode: 'already-garmin', reason: 'Already Garmin' };
  }

  if (a.manualActivity === true) {
    return { activity: a, reasonCode: 'manual-activity', reason: 'Manual activity · no device file' };
  }

  const key = typeKeyOf(a);
  if (isCyclingType(a)) {
    const sport = sportLabel(key);
    return {
      activity: a,
      reasonCode: 'not-virtual-ride',
      reason: key === 'cycling' || !sport ? 'Not a virtual ride' : `Not a virtual ride · ${sport}`,
    };
  }
  if (key) {
    return { activity: a, reasonCode: 'not-cycling', reason: `Not cycling · ${sportLabel(key)}` };
  }
  return { activity: a, reasonCode: 'not-zwift-virtual', reason: 'Not a Zwift / virtual ride' };
}

/**
 * Split a scan into rides that need patching and rides that do not.
 * `isCandidate` must be the same predicate the scan used before (isZwiftCandidate),
 * so the patchable list is unchanged.
 */
export function classifyScannedActivities(
  all: ActivitySummary[],
  isCandidate: (a: ActivitySummary) => boolean,
): ScanClassification {
  const needsPatching: ActivitySummary[] = [];
  const rest: ActivitySummary[] = [];
  for (const a of all) (isCandidate(a) ? needsPatching : rest).push(a);
  return { needsPatching, skipped: rest.map((a) => skipReasonFor(a, needsPatching)) };
}
