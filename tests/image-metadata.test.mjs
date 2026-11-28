import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeImageMetadata } from '../worker/image-metadata.js';

test('image metadata defaults safely for historical screenshots and supports clearing', () => {
  assert.deepEqual(normalizeImageMetadata(), {stage:'other', caption:'', annotations:[], annotations_json:'[]'});
  const previous = {stage:'before', caption:'Setup', annotations_json:'[{"x":0.25,"y":0.5,"text":"Entry"}]'};
  const changed = normalizeImageMetadata({caption:'  Initial setup  '}, previous);
  assert.equal(changed.stage, 'before'); assert.equal(changed.caption, 'Initial setup');
  assert.deepEqual(changed.annotations, [{x:0.25,y:0.5,text:'Entry'}]);
  assert.deepEqual(normalizeImageMetadata({caption:null, annotations:null}, previous).annotations, []);
  assert.equal(normalizeImageMetadata({caption:''}, previous).caption, '');
});

test('image stages and bounded text reject malformed metadata before storage', () => {
  for (const stage of ['entry', '', null, {}, 1]) assert.throws(() => normalizeImageMetadata({stage}), /Choose/);
  for (const caption of ['a'.repeat(241), 'hidden\u0000value', 'two\nlines', {}])
    assert.throws(() => normalizeImageMetadata({caption}), /Caption/);
  assert.equal(normalizeImageMetadata({caption:'a'.repeat(240)}).caption.length, 240);
  assert.throws(() => normalizeImageMetadata([]), /object/);
});

test('annotations use image-relative coordinates and discard unrecognized properties', () => {
  const input = {x:0, y:1, text:'  TP 2 reached  ', html:'<script>', object_key:'private'};
  const result = normalizeImageMetadata({stage:'tp', annotations:[input]});
  assert.deepEqual(result.annotations, [{x:0,y:1,text:'TP 2 reached'}]);
  assert.deepEqual(JSON.parse(result.annotations_json), result.annotations);
  result.annotations[0].text = 'Changed';
  assert.equal(input.text, '  TP 2 reached  ');
});

test('annotation limits, coordinates, and text are validated without coercion', () => {
  const valid = {x:0.2,y:0.8,text:'Fib 1.618'};
  assert.equal(normalizeImageMetadata({annotations:Array.from({length:20}, () => ({...valid}))}).annotations.length, 20);
  assert.throws(() => normalizeImageMetadata({annotations:Array(21).fill(valid)}), /20/);
  for (const patch of [{x:-0.01},{x:1.01},{x:NaN},{x:Infinity},{x:'0.5'},{y:null},{text:''},{text:'  '},{text:'a'.repeat(121)},{text:'x\ny'}])
    assert.throws(() => normalizeImageMetadata({annotations:[{...valid,...patch}]}));
  for (const annotations of ['[]', {}, [null], [[0.2,0.8,'text']]])
    assert.throws(() => normalizeImageMetadata({annotations}));
});
