import {FormatError} from '../wire/bytes.js';
import {type InstrumentRecord, TESTS} from '../wire/examination.js';
import {type CalibrationNotice, findCoveringNotice, overlaps, validateNotice} from './calibration.js';
import {activeRound, applyExamination, type Lot, lotPhase, nextExpected, type Rejection} from './lots.js';

export type RegisterResult =
  | {state: 'accepted'; lot: string}
  | {state: 'rejected'; lot: string; code: Rejection | 'calibration-invalid'; message: string}
  | {state: 'duplicate'; lot: string; original: 'accepted' | 'rejected'}
  | {state: 'conflict'; lot: string; code: 'serial-conflict'; message: string};

export type RecordedResult = Extract<RegisterResult, {state: 'accepted' | 'rejected'}>;

export interface SerialEntry {
  digest: string;
  outcome: RecordedResult;
}

function serialKey(meter: number, serial: number): string {
  return meter + ':' + serial;
}

export interface RegistrySummary {
  lots: number;
  collecting: number;
  failed: number;
  qualified: number;
  void: number;
  acceptedSerials: number;
  rejectedSerials: number;
  calibrationNotices: number;
}

export interface AffectedEvidence {
  noticeId: string;
  meter: number;
  serial: number;
  metric: (typeof TESTS)[number];
  basisPoints: number;
  round: number;
  digest: string;
}

export class Registry {
  private readonly lots = new Map<string, Lot>();
  private readonly serials = new Map<string, SerialEntry>();
  private readonly calibrationNotices: CalibrationNotice[] = [];

  /** Frames whose reading metric falls inside a registered failed interval can never become evidence. */
  admit(record: InstrumentRecord): RegisterResult {
    const key = serialKey(record.meter, record.serial);
    const previous = this.serials.get(key);
    if (previous) {
      if (previous.digest === record.digest) {
        return {state: 'duplicate', lot: previous.outcome.lot, original: previous.outcome.state};
      }
      return {state: 'conflict', lot: record.event.lot, code: 'serial-conflict',
              message: 'same meter and serial identify a different frame'};
    }

    const lotId = record.event.lot;
    if (record.event.action === 'reading') {
      const notice = findCoveringNotice(this.calibrationNotices, record.meter, record.serial,
                                        record.event.metric);
      if (notice) {
        const outcome: RecordedResult = {
          state: 'rejected', lot: lotId, code: 'calibration-invalid',
          message: 'serial ' + record.serial + ' for ' + record.event.metric
            + ' is covered by failed calibration notice ' + notice.id,
        };
        this.serials.set(key, {digest: record.digest, outcome});
        return outcome;
      }
    }

    const decision = applyExamination(this.lots.get(lotId), record);
    let outcome: RecordedResult;
    if (decision.accepted) {
      this.lots.set(lotId, decision.lot);
      outcome = {state: 'accepted', lot: lotId};
    } else {
      outcome = {state: 'rejected', lot: lotId, code: decision.code, message: decision.message};
    }
    this.serials.set(key, {digest: record.digest, outcome});
    return outcome;
  }

  registerNotice(input: unknown): CalibrationNotice {
    const notice = validateNotice(input, this.calibrationNotices.length);
    if (this.calibrationNotices.some(existing => existing.id === notice.id)) {
      throw new FormatError('calibration', 'calibration notice id ' + notice.id + ' already exists');
    }
    if (this.calibrationNotices.some(existing => overlaps(existing, notice))) {
      throw new FormatError('calibration',
        'the failed serial interval overlaps an existing calibration notice for the same meter and metric');
    }
    this.calibrationNotices.push(notice);
    return structuredClone(notice);
  }

  /** Re-register a complete notice replayed from the journal without re-running input validation. */
  replayNotice(notice: CalibrationNotice): CalibrationNotice {
    if (this.calibrationNotices.some(existing => existing.id === notice.id)) {
      throw new FormatError('calibration', 'calibration notice id ' + notice.id + ' already exists');
    }
    if (this.calibrationNotices.some(existing => overlaps(existing, notice))) {
      throw new FormatError('calibration',
        'the failed serial interval overlaps an existing calibration notice for the same meter and metric');
    }
    this.calibrationNotices.push(structuredClone(notice));
    return structuredClone(notice);
  }

  notices(): CalibrationNotice[] {
    return this.calibrationNotices.map(notice => structuredClone(notice));
  }

  /** Evidence across every round of a lot that is currently covered by a calibration notice. */
  affectedEvidence(lot: Lot): AffectedEvidence[] {
    const findings: AffectedEvidence[] = [];
    for (const round of lot.history) {
      for (const metric of TESTS) {
        const reading = round.readings[metric];
        if (!reading) continue;
        const notice = findCoveringNotice(this.calibrationNotices, reading.meter, reading.serial, metric);
        if (notice) {
          findings.push({noticeId: notice.id, meter: reading.meter, serial: reading.serial,
                         metric, basisPoints: reading.basisPoints, round: round.number,
                         digest: reading.digest});
        }
      }
    }
    return findings;
  }

  lot(id: string): Lot {
    const lot = this.lots.get(id);
    if (!lot) throw new FormatError('not-found', 'sample ID is not in the ledger');
    return structuredClone(lot);
  }

  serial(meter: number, sequence: number): SerialEntry | undefined {
    const value = this.serials.get(serialKey(meter, sequence));
    return value && structuredClone(value);
  }

  summaries(): readonly ReturnType<typeof lotView>[] {
    return [...this.lots.values()].sort((a, b) => a.id.localeCompare(b.id, 'en'))
      .map(lot => lotView(lot, this.affectedEvidence(lot)));
  }

  totals(): RegistrySummary {
    const stats: RegistrySummary = {lots: this.lots.size, collecting: 0, failed: 0, qualified: 0,
                                   void: 0, acceptedSerials: 0, rejectedSerials: 0,
                                   calibrationNotices: this.calibrationNotices.length};
    for (const lot of this.lots.values()) stats[lotPhase(lot)]++;
    for (const entry of this.serials.values()) {
      if (entry.outcome.state === 'accepted') stats.acceptedSerials++;
      else stats.rejectedSerials++;
    }
    return stats;
  }

  /** Only evidence still supporting the active conclusion; clean retest rounds leave this empty. */
  activeAffectedEvidence(lot: Lot): AffectedEvidence[] {
    return this.affectedEvidence(lot).filter(finding => finding.round === activeRound(lot).number);
  }
}

export function lotView(lot: Lot, calibration: AffectedEvidence[] = []) {
  const round = activeRound(lot);
  const phase = lotPhase(lot);
  const activeCalibration = calibration.filter(finding => finding.round === round.number);
  return {
    id: lot.id,
    crop: lot.crop,
    grams: lot.grams,
    meter: lot.intake.meter,
    phase,
    round: round.number,
    readings: TESTS.filter(metric => round.readings[metric]).map(metric => ({
      metric,
      basisPoints: round.readings[metric]!.basisPoints,
      sourceSerial: round.readings[metric]!.serial,
    })),
    ...(round.close ? {verdict: structuredClone(round.close.verdict)} : {}),
    ...(lot.void ? {voidReason: lot.void.reason} : {}),
    ...(activeCalibration.length ? {calibration: activeCalibration} : {}),
    next: nextExpected(lot),
  };
}
