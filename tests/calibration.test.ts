import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {encode, decode, type Examination} from '../src/wire/examination.js';
import {FrameReader} from '../src/wire/frame.js';
import {IntakeService} from '../src/desk/service.js';
import {Checkpoint} from '../src/desk/checkpoint.js';
import {readDesk, updateDesk} from '../src/desk/files.js';
import {run} from '../src/desk/cli.js';
import {Registry} from '../src/lab/registry.js';

const METER = 20;

function frames(events: Examination[], start: number, meter = METER) {
  return events.map((event, index) => encode(event, meter, start + index));
}

function record(event: Examination, serial: number, meter = METER) {
  const item = new FrameReader().push(encode(event, meter, serial))[0]!;
  assert.ok('frame' in item);
  return decode(item.frame);
}

/** Open a wheat lot and close a round starting at `start`. Returns the next free serial. */
async function buildRound(service: IntakeService, lot: string, start: number, moisture: number,
                         round = 1, crop: 'wheat' | 'rice' | 'maize' = 'wheat') {
  const events: Examination[] = round === 1
    ? [{action: 'open', lot, crop, grams: 800},
       {action: 'reading', lot, round, metric: 'moisture', basisPoints: moisture},
       {action: 'reading', lot, round, metric: 'foreignMatter', basisPoints: 50},
       {action: 'reading', lot, round, metric: 'damaged', basisPoints: 400},
       {action: 'close', lot, round}]
    : [{action: 'reading', lot, round, metric: 'moisture', basisPoints: moisture},
       {action: 'reading', lot, round, metric: 'foreignMatter', basisPoints: 50},
       {action: 'reading', lot, round, metric: 'damaged', basisPoints: 400},
       {action: 'close', lot, round}];
  await service.ingest(frames(events, start));
  return start + events.length;
}

const notice = (over: Partial<{id: string; firstSerial: number; lastSerial: number; metric: string}> = {}) => ({
  meter: METER, firstSerial: 60, lastSerial: 65, metric: 'moisture',
  reason: '化验员确认湿度刻度失效', ...over,
});

test('a failed interval names the exact readings and only blocks conclusions that still rely on them', async () => {
  const service = new IntakeService();
  const lotA = 'AFFECTED-01';
  const lotB = 'CLEAR-02';
  await service.ingest(frames([{action: 'open', lot: lotA, crop: 'wheat', grams: 800}], 1));
  // Moisture of A at serial 61 (inside 60..65); the other two metrics sit outside the band.
  await service.ingest(frames([
    {action: 'reading', lot: lotA, round: 1, metric: 'moisture', basisPoints: 1200}], 61));
  await service.ingest(frames([
    {action: 'reading', lot: lotA, round: 1, metric: 'foreignMatter', basisPoints: 50},
    {action: 'reading', lot: lotA, round: 1, metric: 'damaged', basisPoints: 400},
    {action: 'close', lot: lotA, round: 1},
  ], 70));
  await buildRound(service, lotB, 80, 1200);
  const receiptA = service.receipt(lotA);
  const receiptB = service.receipt(lotB);
  assert.equal(service.verify(receiptA), 'current');

  const registered = service.registerCalibration(notice());
  assert.equal(registered.notice.id, 'CAL-0001');
  const review = registered.review;
  assert.equal(review.affectedLots.length, 1);
  assert.equal(review.affectedLots[0]!.lot, lotA);
  assert.equal(review.affectedLots[0]!.blocked, true);
  assert.deepEqual(review.affectedLots[0]!.affected.map(x => x.serial), [61]);
  assert.deepEqual(review.affectedLots[0]!.affected.map(x => x.metric), ['moisture']);

  // The current conclusion of A depends on the failed reading; no new receipt may be issued.
  assert.throws(() => service.receipt(lotA), {code: 'calibration-hold'});
  // The already issued receipt stays traceable to the failure cause and its basis.
  const check = service.verifyDetailed(receiptA);
  assert.equal(check.state, 'calibration-void');
  assert.equal(check.notices![0]!.id, 'CAL-0001');
  assert.equal(check.notices![0]!.reason, '化验员确认湿度刻度失效');

  // Lot B never depended on the interval: its old receipt is independently checkable and stays current.
  assert.equal(service.verify(receiptB), 'current');
  assert.equal(service.receipt(lotB).digest, receiptB.digest);
});

test('only the named metric and serial band are covered, and late band frames never become evidence', () => {
  const registry = new Registry();
  registry.admit(record({action: 'open', lot: 'M-1', crop: 'wheat', grams: 800}, 1));
  registry.registerNotice(notice());

  // A moisture reading inside the band can never become valid evidence, even if it arrives late.
  const blocked = registry.admit(record(
    {action: 'reading', lot: 'M-1', round: 1, metric: 'moisture', basisPoints: 1200}, 62));
  assert.equal(blocked.state, 'rejected');
  assert.equal((blocked as {code: string}).code, 'calibration-invalid');
  assert.deepEqual(Object.keys(registry.lot('M-1').history[0]!.readings), []);

  // A different metric on a covered serial is unaffected.
  const otherMetric = registry.admit(record(
    {action: 'reading', lot: 'M-1', round: 1, metric: 'foreignMatter', basisPoints: 50}, 63));
  assert.equal(otherMetric.state, 'accepted');
  // Moisture on a serial outside the band is unaffected.
  const outside = registry.admit(record(
    {action: 'reading', lot: 'M-1', round: 1, metric: 'moisture', basisPoints: 1200}, 66));
  assert.equal(outside.state, 'accepted');

  // Replaying the identical blocked frame reports a duplicate rather than re-admitting it.
  const again = registry.admit(record(
    {action: 'reading', lot: 'M-1', round: 1, metric: 'moisture', basisPoints: 1200}, 62));
  assert.equal(again.state, 'duplicate');
  assert.equal((again as {original: string}).original, 'rejected');
});

test('a late frame inside the failed interval cannot invalidate a clean retest or reopen a void', async () => {
  const service = new IntakeService();
  const lot = 'RETEST-03';
  await service.ingest(frames([{action: 'open', lot, crop: 'wheat', grams: 800}], 1));
  // Round 1 fails on moisture; its moisture frame sits inside the failed band.
  await service.ingest(frames([
    {action: 'reading', lot, round: 1, metric: 'moisture', basisPoints: 1380}], 60));
  await service.ingest(frames([
    {action: 'reading', lot, round: 1, metric: 'foreignMatter', basisPoints: 50},
    {action: 'reading', lot, round: 1, metric: 'damaged', basisPoints: 400},
    {action: 'close', lot, round: 1},
  ], 70));
  assert.equal(service.status(lot).phase, 'failed');
  // An independent new retest round uses fresh serials outside the band and qualifies.
  await service.ingest(frames([{action: 'retest', lot, round: 1, reason: '独立新一轮复验'}], 90));
  await buildRound(service, lot, 91, 1200, 2);
  assert.equal(service.status(lot).phase, 'qualified');
  const goodReceipt = service.receipt(lot);

  // The technician later files the failure interval covering only the historical round-1 reading.
  const result = service.registerCalibration(notice());
  const entry = result.review.affectedLots.find(row => row.lot === lot)!;
  assert.equal(entry.blocked, false); // only round 1 is affected; round 2 evidence is clean
  assert.deepEqual(entry.affected.map(x => x.round), [1]);

  // The retest-qualified material stays qualified and its receipt remains valid.
  assert.equal(service.status(lot).phase, 'qualified');
  assert.equal(service.verify(goodReceipt), 'current');
  assert.equal(service.receipt(lot).digest, goodReceipt.digest);

  // A moisture frame arriving late inside the failed band is refused and changes nothing.
  const late = await service.ingest(frames([
    {action: 'reading', lot, round: 2, metric: 'moisture', basisPoints: 1}], 63));
  assert.equal(late.counts.rejected, 1);
  assert.equal(late.findings[0]!.code, 'calibration-invalid');
  assert.equal(service.verify(goodReceipt), 'current');
  assert.equal(service.receipt(lot).digest, goodReceipt.digest);
});

test('overlapping notices for the same meter and metric are rejected; disjoint bands or metrics may register', () => {
  const service = new IntakeService();
  service.registerCalibration(notice());
  assert.throws(() => service.registerCalibration(notice({firstSerial: 65, lastSerial: 70})),
    {code: 'calibration'});
  assert.throws(() => service.registerCalibration(notice({id: 'CAL-0001', firstSerial: 100, lastSerial: 101})),
    {code: 'calibration'});
  // A disjoint band or a different metric may still be registered.
  assert.doesNotThrow(() => service.registerCalibration(notice({firstSerial: 66, lastSerial: 70})));
  assert.doesNotThrow(() => service.registerCalibration(
    notice({id: 'CAL-0003', firstSerial: 60, lastSerial: 65, metric: 'damaged'})));
  assert.equal(service.calibrationNotices().length, 3);
});

test('a consignment holds only the interval-dependent lot while the other nine clear independently', async () => {
  const service = new IntakeService();
  const lots = Array.from({length: 10}, (_, index) => 'BATCH-' + String(index + 1).padStart(2, '0'));
  // First lot carries a moisture reading inside the failed band; remaining nine use clean serials.
  await service.ingest(frames([{action: 'open', lot: lots[0]!, crop: 'wheat', grams: 800}], 1));
  await service.ingest(frames([
    {action: 'reading', lot: lots[0]!, round: 1, metric: 'moisture', basisPoints: 1200}], 64));
  await service.ingest(frames([
    {action: 'reading', lot: lots[0]!, round: 1, metric: 'foreignMatter', basisPoints: 50},
    {action: 'reading', lot: lots[0]!, round: 1, metric: 'damaged', basisPoints: 400},
    {action: 'close', lot: lots[0]!, round: 1},
  ], 200));
  let serial = 300;
  for (const lot of lots.slice(1)) {
    serial = await buildRound(service, lot, serial, 1200);
  }
  service.registerCalibration(notice());

  const manifest = {name: 'DELIVERY-CAL', lots, includeReceipts: true};
  const handoff = service.handoff(manifest) as {
    qualified: number; holds: {lot: string; reason: string; round?: number; detail?: string}[]};
  assert.equal(handoff.qualified, 9);
  assert.deepEqual(handoff.holds, [{lot: lots[0], round: 1, reason: 'calibration-hold',
                                    detail: 'failed calibration notice CAL-0001'}]);
});

test('calibration notices survive persistence and replay, and a corrupt journal is still rejected', async () => {
  const path = await mkdtemp(join(tmpdir(), 'grain-desk-'));
  try {
    const ledger = join(path, 'state.json');
    const noticePath = join(path, 'notice.json');
    await writeFile(noticePath, JSON.stringify(notice()));
    await updateDesk(ledger, service => service.ingest(frames([
      {action: 'open', lot: 'PERSIST-1', crop: 'wheat', grams: 800},
      {action: 'reading', lot: 'PERSIST-1', round: 1, metric: 'moisture', basisPoints: 1200},
    ], 60)));
    await run(['calibrate', ledger, noticePath]);
    const reopened = await readDesk(ledger);
    assert.equal(reopened.calibrationNotices()[0]!.id, 'CAL-0001');
    const review = await run(['calibration', ledger, 'CAL-0001']);
    assert.equal((review as unknown[]).length, 1);
    // Post-reload, a frame inside the failed interval is still refused.
    const report = await reopened.ingest(frames([
      {action: 'reading', lot: 'PERSIST-1', round: 1, metric: 'moisture', basisPoints: 9}], 63));
    assert.equal(report.findings[0]!.code, 'calibration-invalid');

    const raw = JSON.parse(await readFile(ledger, 'utf8'));
    assert.equal(raw.body.entries.at(-1).kind, 'calibration');
    raw.digest = '0'.repeat(64);
    assert.throws(() => Checkpoint.parse(JSON.stringify(raw)), {code: 'journal-digest'});
  } finally {
    await rm(path, {recursive: true, force: true});
  }
});
