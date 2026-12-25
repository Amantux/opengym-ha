// answer.js: the JSON in a Coach answer, its shape, and whether it was cut off (contract §6.3).
// Checked against upstream's own parser and schemas, from the api the add-on runs (/app).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { endsMidStructure, extractJson, judge, unsupportedIn, validate } from '../src/answer.js';

const UPSTREAM_API_DIR = process.env.UPSTREAM_API_DIR || '/app';
const up = p => import(pathToFileURL(path.join(UPSTREAM_API_DIR, 'coach', 'core', p)).href);
const [{ extractJSON }, { SCHEMAS }, { strictSchema }] = await Promise.all([up('parse.js'), up('schemas.js'), up('adapters/openai.js')]);

const SAMPLES = [
  '{"a":1}',
  '  {"a":1}\n',
  '```json\n{"a":1}\n```',
  '```\n{"a":[1,2]}\n```',
  'Here you go:\n```json\n{"a":1}\n```\nAnything else?',
  'Sure! {"a":{"b":2}} Hope that helps.',
  '<think>maybe {"x":1}</think>{"a":1}',
  'stray </think> {"a":2}',
  '[1,2,3]',
  '"just a string"',
  '{"a":1} and {"b":2}',
  '{"a":',
  'no json here',
  '',
  '```json\n{"a":\n```',
  '{"a":"}"}',
];

test('extractJson finds exactly what upstream\'s parser finds, no more', () => {
  for (const s of SAMPLES) {
    const mine = extractJson(s), theirs = extractJSON(s);
    assert.equal('value' in mine, 'value' in theirs, `found or not: ${JSON.stringify(s)}`);
    if ('value' in theirs) assert.deepEqual(mine.value, theirs.value, JSON.stringify(s));
  }
});

test('every schema upstream sends, and its strict copy, is one this validator can judge', () => {
  for (const [task, schema] of Object.entries(SCHEMAS)) {
    assert.equal(unsupportedIn(schema), null, task);
    assert.equal(unsupportedIn(strictSchema(schema)), null, `${task} (strict)`);
  }
});

test('a keyword it does not know means it does not claim to judge the schema', () => {
  assert.equal(unsupportedIn({ type: 'object', properties: { a: { type: 'string', minLength: 2 } } }), '$.properties.a.minLength');
  assert.equal(unsupportedIn({ anyOf: [] }), '$.anyOf');
  assert.equal(unsupportedIn({ type: 'date' }), '$.type');
  assert.equal(unsupportedIn({ type: 'object', additionalProperties: { type: 'string' } }), '$.additionalProperties');
  assert.equal(unsupportedIn({ type: 'array', items: [{ type: 'string' }] }), '$.items is not a schema');
});

test('the review schema: what it requires, types, enums, maxItems, closed objects', () => {
  const review = SCHEMAS.review;
  assert.deepEqual(validate({ coach_contract: 1, changes: [{ type: 'swap', why: 'x', before: null, after: { a: 1 } }] }, review), []);
  assert.deepEqual(validate({ changes: [] }, review), ['$.coach_contract is required']);
  assert.deepEqual(validate({ coach_contract: 1.5 }, review), ['$.coach_contract must be integer, not number']);
  assert.deepEqual(validate({ coach_contract: 1, changes: [{ type: 'swap' }] }, review), ['$.changes[0].why is required']);
  assert.deepEqual(validate({ coach_contract: 1, notes: ['a', 2] }, review), ['$.notes[1] must be string, not number']);
  assert.deepEqual(validate([], review), ['$ must be object, not array']);
  // Not in the flat schema, so allowed; the strict copy closes every object.
  assert.deepEqual(validate({ coach_contract: 1, extra: true }, review), []);
  assert.deepEqual(validate({ coach_contract: 1, extra: true }, strictSchema(review)), ['$.extra is not allowed']);

  const ask = SCHEMAS.ask;
  assert.deepEqual(validate({ coach_contract: 1, answer: 'hi', actions: [{ type: 'dance' }] }, ask), ['$.actions[0].type must be one of "routine", "schedule", "swap", "target", "workout", "start", "note", "exercise", "show", "import"']);
  const nine = Array.from({ length: 9 }, () => ({ type: 'note' }));
  assert.deepEqual(validate({ coach_contract: 1, answer: 'hi', actions: nine }, ask), ['$.actions must have at most 8 items']);

  // The week: every day named, nothing else.
  const week = { 0: 'r1', 1: 'rest', 2: 'r2', 3: 'rest', 4: 'r1', 5: 'rest', 6: 'rest' };
  const plan = { coach_contract: 1, week, routines: [{ id: 'r1', name: 'A', ex: [{ id: 'squat', sets: 3 }] }] };
  assert.deepEqual(validate(plan, SCHEMAS.create), []);
  assert.deepEqual(validate({ ...plan, week: { ...week, 7: 'r1' } }, SCHEMAS.create), ['$.week.7 is not allowed']);
  const { 6: _sun, ...short } = week;
  assert.deepEqual(validate({ ...plan, week: short }, SCHEMAS.create), ['$.week.6 is required']);
});

test('cut off mid-structure is told from an answer that is merely wrong', () => {
  assert.equal(endsMidStructure('{"coach_contract":1,"summary":"Three days a we'), true, 'inside a string');
  assert.equal(endsMidStructure('```json\n{"a":[1,2'), true, 'open array');
  assert.equal(endsMidStructure('Here: {"a":{"b":1}'), true, 'one brace short');
  assert.equal(endsMidStructure('{"a":"\\"}"'), true, 'an escaped quote does not close the string');
  assert.equal(endsMidStructure('{"a":1}} oops'), false);
  assert.equal(endsMidStructure('{"a":1,}'), false, 'closed, just not JSON');
  assert.equal(endsMidStructure('I cannot help with that.'), false);
  assert.equal(endsMidStructure('<think>{"draft":</think>no json'), false, 'a thought is not the answer');
});

test('judge: valid, wrong, cut off, and no shape asked for', () => {
  const schema = SCHEMAS.debrief;
  assert.equal(judge('```json\n{"coach_contract":1,"summary":"ok","score":7}\n```', { wantsJson: true, schema }).valid, true);
  const wrong = judge('{"coach_contract":1,"summary":"ok"}', { wantsJson: true, schema });
  assert.deepEqual([wrong.valid, wrong.extracted, wrong.truncated, wrong.errors], [false, true, false, ['$.score is required']]);
  const cut = judge('{"coach_contract":1,"summary":"o', { wantsJson: true, schema });
  assert.deepEqual([cut.valid, cut.extracted, cut.truncated], [false, false, true]);
  assert.equal(judge('{"anything":true}', { wantsJson: true, schema: null }).valid, true, 'JSON asked for, no schema to judge');
  assert.equal(judge('plain words', { wantsJson: false, schema: null }).valid, true);
});
