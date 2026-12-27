import { describe, expect, it } from 'vitest';
import { isZwiftCandidate, type ActivitySummary } from '../src/garmin/api';
import { classifyScannedActivities, isCyclingType, skipReasonFor, sportLabel } from '../src/garmin/scan';

const zwiftRide: ActivitySummary = {
  activityId: 101,
  activityName: 'Zwift - Watopia Figure 8 in Watopia',
  manufacturer: 'ZWIFT',
  activityType: { typeKey: 'virtual_ride', parentTypeId: 2 },
  startTimeLocal: '2026-11-15 18:00:00',
  distance: 20000,
  duration: 2400,
};

describe('scan classification', () => {
  it('keeps exactly the existing candidate filter for needsPatching', () => {
    const all: ActivitySummary[] = [
      zwiftRide,
      { activityId: 102, activityName: 'Virtual Ride', activityType: { typeKey: 'virtual_ride' } },
      { activityId: 103, activityName: 'Zwift - Already patched', manufacturer: 'GARMIN', activityType: { typeKey: 'virtual_ride' } },
      { activityId: 104, activityName: 'Morning Run', manufacturer: 'GARMIN', activityType: { typeKey: 'running', parentTypeId: 1 } },
      { activityId: 105, activityName: 'Indoor Cycling', manufacturer: 'GARMIN', activityType: { typeKey: 'indoor_cycling', parentTypeId: 2 } },
      { activityId: 106, activityName: 'Lunch Ride', activityType: { typeKey: 'road_cycling', parentTypeId: 2 } },
    ];
    const c = classifyScannedActivities(all, isZwiftCandidate);
    expect(c.needsPatching).toEqual(all.filter(isZwiftCandidate));
    expect(c.needsPatching.map((a) => a.activityId)).toEqual([101, 102]);
    expect(c.skipped.map((s) => s.activity.activityId)).toEqual([103, 104, 105, 106]);
    expect(c.needsPatching.length + c.skipped.length).toBe(all.length);
  });

  it('labels Garmin-listed rides "Already Garmin" without claiming native vs patched', () => {
    const patchedCopy: ActivitySummary = {
      activityId: 201,
      activityName: 'Zwift - Sacre Bleu in France',
      manufacturer: 'GARMIN',
      activityType: { typeKey: 'virtual_ride' },
      startTimeLocal: '2026-12-26 10:00:00',
    };
    const native: ActivitySummary = {
      activityId: 202,
      activityName: 'Evening Ride',
      manufacturer: 'garmin',
      activityType: { typeKey: 'road_cycling' },
    };
    const c = classifyScannedActivities([patchedCopy, native], isZwiftCandidate);
    expect(c.needsPatching).toEqual([]);
    expect(c.skipped.map((s) => [s.reasonCode, s.reason])).toEqual([
      ['already-garmin', 'Already Garmin'],
      ['already-garmin', 'Already Garmin'],
    ]);
    for (const s of c.skipped) {
      expect(s.reason.toLowerCase()).not.toMatch(/patched|native/);
    }
  });

  it('keeps an unpatched Zwift ride in needsPatching even when a Garmin copy shares its start time', () => {
    const copy: ActivitySummary = {
      activityId: 302,
      activityName: 'Virtual Cycling',
      manufacturer: 'GARMIN',
      activityType: { typeKey: 'virtual_ride' },
      startTimeLocal: '2026-11-15 18:00:00.0',
    };
    const c = classifyScannedActivities([copy, zwiftRide], isZwiftCandidate);
    expect(c.needsPatching.map((a) => a.activityId)).toEqual([101]);
    expect(c.skipped).toHaveLength(1);
    expect(c.skipped[0].reasonCode).toBe('garmin-copy-of-candidate');
    expect(c.skipped[0].relatedActivityId).toBe(101);
    expect(c.skipped[0].reason).toBe('Already Garmin · same start time as #101, which still needs patching');
  });

  it('calls a Garmin-listed Zwift ride a copy only when the list shows the Zwift name or virtual type', () => {
    const copy: ActivitySummary = {
      activityId: 312,
      activityName: 'Zwift - Loopin Lava in Watopia',
      manufacturer: 'GARMIN',
      activityType: { typeKey: 'virtual_ride' },
      startTimeLocal: '2026-11-15T18:00:00',
    };
    const original = { ...zwiftRide, activityId: 311 };
    const s = skipReasonFor(copy, [original]);
    expect(s.reasonCode).toBe('garmin-copy-of-candidate');
    expect(s.reason).toBe('Already Garmin · same start time as #311, which still needs patching');
  });

  it('notes a native-looking Garmin ride that shares a start time with a candidate, without calling it a copy', () => {
    const native: ActivitySummary = {
      activityId: 332,
      activityName: 'Evening Cycling',
      manufacturer: 'GARMIN',
      activityType: { typeKey: 'indoor_cycling' },
      startTimeLocal: '2026-11-15 18:00:00',
    };
    const s = skipReasonFor(native, [zwiftRide]);
    expect(s.reasonCode).toBe('garmin-activity-same-time');
    expect(s.reason).toBe('Already Garmin · same start time as #101');
  });

  it('does not link Garmin activities with a different start time', () => {
    const other: ActivitySummary = {
      activityId: 322,
      activityName: 'Zwift - Other',
      manufacturer: 'GARMIN',
      activityType: { typeKey: 'virtual_ride' },
      startTimeLocal: '2026-11-15 19:00:00',
    };
    expect(skipReasonFor(other, [zwiftRide]).reasonCode).toBe('already-garmin');
  });

  it('labels non-cycling activities with their sport', () => {
    const run: ActivitySummary = { activityId: 401, activityName: 'Morning Run', manufacturer: 'GARMIN', activityType: { typeKey: 'running' } };
    const runOther: ActivitySummary = { activityId: 402, activityName: 'Trail', manufacturer: 'COROS', activityType: { typeKey: 'trail_running' } };
    const swim: ActivitySummary = { activityId: 403, activityName: 'Pool', activityType: { typeKey: 'lap_swimming' } };
    const c = classifyScannedActivities([run, runOther, swim], isZwiftCandidate);
    expect(c.skipped.map((s) => [s.reasonCode, s.reason])).toEqual([
      ['already-garmin', 'Already Garmin'],
      ['not-cycling', 'Not cycling · Trail running'],
      ['not-cycling', 'Not cycling · Lap swimming'],
    ]);
  });

  it('labels non-virtual cycling rides that are not from Zwift', () => {
    const road: ActivitySummary = { activityId: 501, activityName: 'Lunch Ride', manufacturer: 'WAHOO', activityType: { typeKey: 'road_cycling', parentTypeId: 2 } };
    const generic: ActivitySummary = { activityId: 502, activityName: 'Ride', activityType: { typeKey: 'cycling' } };
    const byParent: ActivitySummary = { activityId: 503, activityName: 'Spin', activityType: { typeKey: 'custom_spin', parentTypeId: 2 } };
    const c = classifyScannedActivities([road, generic, byParent], isZwiftCandidate);
    expect(c.needsPatching).toEqual([]);
    expect(c.skipped.map((s) => [s.reasonCode, s.reason])).toEqual([
      ['not-virtual-ride', 'Not a virtual ride · Road cycling'],
      ['not-virtual-ride', 'Not a virtual ride'],
      ['not-virtual-ride', 'Not a virtual ride · Custom spin'],
    ]);
  });

  it('labels manual activities and activities without a sport', () => {
    const manual: ActivitySummary = { activityId: 601, activityName: 'Manual Ride', manualActivity: true, activityType: { typeKey: 'cycling' } };
    const unknown: ActivitySummary = { activityId: 602, activityName: 'Imported' };
    const c = classifyScannedActivities([manual, unknown], isZwiftCandidate);
    expect(c.skipped.map((s) => [s.reasonCode, s.reason])).toEqual([
      ['manual-activity', 'Manual activity · no device file'],
      ['not-zwift-virtual', 'Not a Zwift / virtual ride'],
    ]);
  });

  it('treats a manual activity named Zwift as a candidate, same as before', () => {
    const manualZwift: ActivitySummary = { activityId: 611, activityName: 'Zwift - Manual', manualActivity: true };
    const c = classifyScannedActivities([manualZwift], isZwiftCandidate);
    expect(c.needsPatching).toEqual([manualZwift]);
    expect(c.skipped).toEqual([]);
  });

  it('handles empty scans and scans where everything needs patching', () => {
    expect(classifyScannedActivities([], isZwiftCandidate)).toEqual({ needsPatching: [], skipped: [] });
    const c = classifyScannedActivities([zwiftRide], isZwiftCandidate);
    expect(c.needsPatching).toEqual([zwiftRide]);
    expect(c.skipped).toEqual([]);
  });

  it('never puts device ids or serial-like numbers into reasons', () => {
    const a: ActivitySummary = { activityId: 701, activityName: 'Ride', manufacturer: 'GARMIN', deviceId: 1234567890, activityType: { typeKey: 'cycling' } };
    const s = skipReasonFor(a, []);
    expect(s.reason).toBe('Already Garmin');
    expect(s.reason).not.toContain('1234567890');
  });

  it('recognises cycling sports and formats sport labels', () => {
    expect(isCyclingType({ activityId: 1, activityName: '', activityType: { typeKey: 'indoor_cycling' } })).toBe(true);
    expect(isCyclingType({ activityId: 1, activityName: '', activityType: { typeKey: 'mountain_biking' } })).toBe(true);
    expect(isCyclingType({ activityId: 1, activityName: '', activityType: { typeKey: 'virtual_ride' } })).toBe(true);
    expect(isCyclingType({ activityId: 1, activityName: '', activityType: { typeKey: 'running' } })).toBe(false);
    expect(isCyclingType({ activityId: 1, activityName: '', activityType: { typeKey: 'snowmobiling_ws' } })).toBe(false);
    expect(sportLabel('gravel_cycling')).toBe('Gravel cycling');
  });
});
