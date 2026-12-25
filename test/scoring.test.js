// Unit tests for the pure scoring helpers (no I/O, fast, deterministic).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  bucketIndex, parseBucket, predictionPoints, oversText, runRate, BUCKET_LABELS,
} from '../src/scoring.js';

test('bucketIndex maps runs to the three buckets', () => {
  assert.equal(bucketIndex(0), 0);
  assert.equal(bucketIndex(5), 0);
  assert.equal(bucketIndex(6), 1);
  assert.equal(bucketIndex(10), 1);
  assert.equal(bucketIndex(11), 2);
  assert.equal(bucketIndex(30), 2);
});

test('parseBucket accepts labels and indices, rejects junk', () => {
  assert.equal(parseBucket('0-5'), 0);
  assert.equal(parseBucket('6-10'), 1);
  assert.equal(parseBucket('11+'), 2);
  assert.equal(parseBucket(0), 0);
  assert.equal(parseBucket(2), 2);
  assert.equal(parseBucket('nonsense'), null);
  assert.equal(parseBucket('7'), null);
  assert.equal(BUCKET_LABELS.length, 3);
});

test('predictionPoints: 10 exact, 3 adjacent, 0 otherwise', () => {
  assert.equal(predictionPoints(1, 1), 10);
  assert.equal(predictionPoints(1, 0), 3);
  assert.equal(predictionPoints(1, 2), 3);
  assert.equal(predictionPoints(0, 2), 0);
  assert.equal(predictionPoints(2, 0), 0);
});

test('oversText counts legal balls only', () => {
  assert.equal(oversText(0), '0.0');
  assert.equal(oversText(5), '0.5');
  assert.equal(oversText(6), '1.0');
  assert.equal(oversText(19), '3.1');
  assert.equal(oversText(120), '20.0');
});

test('runRate = runs per over, 2 dp, safe at zero balls', () => {
  assert.equal(runRate(0, 0), 0);
  assert.equal(runRate(6, 6), 6);
  assert.equal(runRate(20, 19), 6.32);
  assert.equal(runRate(45, 30), 9);
});
