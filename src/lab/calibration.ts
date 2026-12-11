import {FormatError, identifier, note, uint} from '../wire/bytes.js';
import {type Measure, TESTS} from '../wire/examination.js';

export interface CalibrationNotice {
  id: string;
  meter: number;
  firstSerial: number;
  lastSerial: number;
  metric: Measure;
  reason: string;
  registeredAt: string;
}

const NOTICE_KEYS = ['id', 'meter', 'firstSerial', 'lastSerial', 'metric', 'reason'] as const;

export function validateNotice(input: unknown, sequence: number): CalibrationNotice {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new FormatError('calibration', 'a calibration notice must be a JSON object');
  }
  const value = input as Record<string, unknown>;
  const required = NOTICE_KEYS.filter(key => key !== 'id');
  if (Object.keys(value).some(key => !(NOTICE_KEYS as readonly string[]).includes(key))) {
    throw new FormatError('calibration', 'calibration notice contains unknown fields');
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) throw new FormatError('calibration', 'calibration notice is missing ' + key);
  }
  const meter = uint(Number(value.meter), 'meter');
  if (!meter) throw new FormatError('calibration', 'meter must be nonzero');
  const firstSerial = uint(Number(value.firstSerial), 'firstSerial');
  const lastSerial = uint(Number(value.lastSerial), 'lastSerial');
  if (!firstSerial || !lastSerial) throw new FormatError('calibration', 'serials must be nonzero');
  if (firstSerial > lastSerial) {
    throw new FormatError('calibration', 'firstSerial cannot be greater than lastSerial');
  }
  if (typeof value.metric !== 'string' || !TESTS.includes(value.metric as Measure)) {
    throw new FormatError('calibration', 'metric must be one of ' + TESTS.join(', '));
  }
  const id = value.id === undefined
    ? 'CAL-' + String(sequence + 1).padStart(4, '0')
    : identifier(String(value.id), 'calibration notice id');
  return {
    id,
    meter,
    firstSerial,
    lastSerial,
    metric: value.metric as Measure,
    reason: note(String(value.reason)),
    registeredAt: new Date().toISOString(),
  };
}

export function noticeCovers(notice: CalibrationNotice, meter: number, serial: number, metric?: Measure): boolean {
  return notice.meter === meter
    && serial >= notice.firstSerial && serial <= notice.lastSerial
    && (metric === undefined || notice.metric === metric);
}

export function findCoveringNotice(notices: readonly CalibrationNotice[], meter: number, serial: number,
                                  metric?: Measure): CalibrationNotice | undefined {
  return notices.find(notice => noticeCovers(notice, meter, serial, metric));
}

export function overlaps(existing: CalibrationNotice, candidate: CalibrationNotice): boolean {
  return existing.meter === candidate.meter && existing.metric === candidate.metric
    && candidate.firstSerial <= existing.lastSerial && existing.firstSerial <= candidate.lastSerial;
}
