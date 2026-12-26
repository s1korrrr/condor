import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {newerSnapshot, paperSafetyReads} from '../src/v5/paper-safety.ts';
import {paperJournalReads} from '../src/v5/paper-journal.ts';

const fixture = section => JSON.parse(readFileSync(new URL(`../../tests/fixtures/paper-api-final3/${section}.json`, import.meta.url)));
const time = fixture('status').generated_at_ms;

function snapshot(boot_id, sequence, generated_at_ms, held = false) {
  const status = fixture('status'), risk = fixture('risk');
  for (const read of [status, risk]) {
    read.snapshot_id = `${boot_id}:${sequence}`;
    read.source = {...read.source, boot_id, sequence};
    read.generated_at_ms = generated_at_ms;
    read.data.boot_id = boot_id;
  }
  if (held) {
    Object.values(risk.data.controllers)[0].operator.emergency = true;
    status.reason = 'OWNER_JOURNAL_EXCEEDED';
    status.data.journal_budget = {state:'exceeded', journal_evidence_held:true};
  }
  return {status, risk};
}

for (const [signal, section, retain] of [
  ['emergency', 'risk', paperSafetyReads],
  ['journal hold', 'status', paperJournalReads],
]) {
  const receive = (prior, read) => retain(prior, [read.status, read.risk]);
  const b = snapshot('B', 1, time, true);
  const retained = receive([], b);

  test(`late A:100 clear cannot remove B:1 ${signal}`, () => {
    const late = snapshot('A', 100, time - 1);
    late[section].read_at_ms = b[section].read_at_ms + 1;
    assert.deepEqual(retained, [b[section]]);
    assert.deepEqual(retain(retained, [], late[section]), retained);
  });

  test(`a later B:1 clear removes A:100 ${signal}`, () => {
    const previous = receive([], snapshot('A', 100, time - 1, true));
    assert.equal(previous.length, 1);
    assert.deepEqual(retain(previous, [], snapshot('B', 1, time)[section]), []);
  });

  test(`only a later boot can replace the retained ${signal}`, () => {
    const a = snapshot('A', 100, time - 1, true);
    assert.deepEqual(receive(retained, a), retained);
    assert.deepEqual(receive(receive([], a), b), retained);
  });

  test(`equal boot times leave the ${signal} in place across boots`, () => {
    assert.deepEqual(retain(retained, [], snapshot('A', 100, time)[section]), retained);
    assert.deepEqual(receive(retained, snapshot('A', 100, time, true)), retained);
  });

  test(`same-boot ${signal} still follows sequence alone`, () => {
    const previous = receive([], snapshot('B', 2, time, true));
    for (const sequence of [1, 2]) {
      assert.deepEqual(retain(previous, [], snapshot('B', sequence, time + 1)[section]), previous);
    }
    assert.deepEqual(retain(previous, [], snapshot('B', 3, time)[section]), []);
  });
}

test('both boots need valid generation times', () => {
  const prior = snapshot('A', 100, time).risk, next = snapshot('B', 1, time + 1).risk;
  for (const generated_at_ms of [null, undefined, -1, 0.1, '1', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(newerSnapshot(next, {...prior, generated_at_ms}), false);
    assert.equal(newerSnapshot({...next, generated_at_ms}, prior), false);
  }
});
