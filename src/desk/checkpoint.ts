import {FormatError, sha256} from '../wire/bytes.js';
import {type InstrumentRecord} from '../wire/examination.js';
import {type CalibrationNotice} from '../lab/calibration.js';
import type {Lot} from '../lab/lots.js';
import {Registry, type AffectedEvidence, type RegisterResult} from '../lab/registry.js';

const MAX_ENTRIES = 25_000;

interface RecordEntry {
  record: InstrumentRecord;
  result: RegisterResult;
}

type JournalEntry = RecordEntry | {kind: 'calibration'; notice: CalibrationNotice};

export interface JournalBody {
  version: 1;
  entries: JournalEntry[];
}

function isRecordEntry(entry: unknown): entry is RecordEntry {
  return !!entry && typeof entry === 'object' && 'record' in entry && 'result' in entry;
}

function isCalibrationEntry(entry: unknown): entry is {kind: 'calibration'; notice: CalibrationNotice} {
  return !!entry && typeof entry === 'object' && (entry as {kind?: unknown}).kind === 'calibration'
    && !!(entry as {notice?: unknown}).notice;
}

function validRecord(value: InstrumentRecord): boolean {
  return value && Number.isInteger(value.meter) && value.meter > 0
    && Number.isInteger(value.serial) && value.serial > 0
    && typeof value.digest === 'string' && /^[a-f0-9]{64}$/.test(value.digest)
    && typeof value.event === 'object' && value.event !== null;
}

export class Checkpoint {
  private readonly registry = new Registry();
  private readonly entries: JournalEntry[] = [];
  private readonly sourceRows = new Map<string, RecordEntry[]>();

  append(record: InstrumentRecord): RegisterResult {
    if (!validRecord(record)) throw new FormatError('checkpoint-record', 'invalid evidence record');
    if (this.entries.length >= MAX_ENTRIES) {
      throw new FormatError('journal-limit', 'intake ledger reached its evidence capacity');
    }
    const result = this.registry.admit(record);
    const entry: RecordEntry = {record: structuredClone(record), result: structuredClone(result)};
    this.entries.push(entry);
    const rows = this.sourceRows.get(record.event.lot) || [];
    rows.push(entry);
    this.sourceRows.set(record.event.lot, rows);
    return result;
  }

  registerCalibration(input: unknown): CalibrationNotice {
    if (this.entries.length >= MAX_ENTRIES) {
      throw new FormatError('journal-limit', 'intake ledger reached its evidence capacity');
    }
    const notice = this.registry.registerNotice(input);
    this.entries.push({kind: 'calibration', notice: structuredClone(notice)});
    return notice;
  }

  lot(id: string) {
    return this.registry.lot(id);
  }

  serial(meter: number, serial: number) {
    return this.registry.serial(meter, serial);
  }

  lots() {
    return this.registry.summaries();
  }

  totals() {
    return this.registry.totals();
  }

  notices() {
    return this.registry.notices();
  }

  affectedFor(lot: Lot) {
    return this.registry.affectedEvidence(lot);
  }

  activeAffectedFor(lot: Lot) {
    return this.registry.activeAffectedEvidence(lot);
  }

  reviewCalibration(noticeId?: string) {
    const notices = this.registry.notices();
    const selected = noticeId
      ? notices.filter(notice => notice.id === noticeId)
      : notices;
    return selected.map(notice => this.reviewOne(notice));
  }

  private reviewOne(notice: CalibrationNotice) {
    const lots: {lot: string; round: number; phase: string; blocked: boolean;
                 affected: AffectedEvidence[]}[] = [];
    for (const view of this.registry.summaries()) {
      const lot = this.registry.lot(view.id);
      const affected = this.registry.affectedEvidence(lot)
        .filter(finding => finding.noticeId === notice.id);
      if (!affected.length) continue;
      const blocked = affected.some(finding => finding.round === lot.history.at(-1)!.number);
      lots.push({lot: view.id, round: view.round, phase: view.phase, blocked, affected});
    }
    return {notice, affectedLots: lots};
  }

  evidenceFor(lot: string): RecordEntry[] {
    return structuredClone(this.sourceRows.get(lot) || []);
  }

  get size(): number {
    return this.entries.length;
  }

  serialize(): string {
    const body: JournalBody = {version: 1, entries: this.entries};
    return JSON.stringify({body, digest: sha256(JSON.stringify(body))});
  }

  static parse(raw: string): Checkpoint {
    let journal;
    try {
      journal = JSON.parse(raw) as {body: JournalBody; digest: string};
    } catch {
      throw new FormatError('journal-json', 'the intake ledger is not valid JSON');
    }
    if (journal?.body?.version !== 1 || !Array.isArray(journal.body.entries)) {
      throw new FormatError('journal-version', 'the intake ledger has an unsupported format');
    }
    if (journal.body.entries.length > MAX_ENTRIES) {
      throw new FormatError('journal-limit', 'the stored intake ledger is over capacity');
    }
    if (sha256(JSON.stringify(journal.body)) !== journal.digest) {
      throw new FormatError('journal-digest', 'the intake ledger does not match its stored digest');
    }
    const checkpoint = new Checkpoint();
    for (const entry of journal.body.entries) {
      if (isCalibrationEntry(entry)) {
        const replayed = checkpoint.registry.replayNotice(structuredClone(entry.notice));
        if (JSON.stringify(replayed) !== JSON.stringify(entry.notice)) {
          throw new FormatError('journal-replay', 'stored calibration notice differs from replay');
        }
        checkpoint.entries.push(structuredClone(entry));
        continue;
      }
      if (!isRecordEntry(entry) || !entry || JSON.stringify(checkpoint.append(entry.record)) !== JSON.stringify(entry.result)) {
        throw new FormatError('journal-replay', 'stored outcome differs from replay');
      }
    }
    return checkpoint;
  }
}
