import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scoreDocs, searchKnowledgeBase, tokenize } from '../src/assistant/retrieval.js';
import { CALIBRATION } from '../scripts/calibrate-threshold.js';

test('finds the right document for every calibration question', () => {
  for (const [query, expected] of CALIBRATION.filter(([, doc]) => doc)) {
    assert.equal(searchKnowledgeBase(query).results[0]?.docId, expected, query);
  }
});

test('returns no document for questions the guides do not cover, but still reports the best score', () => {
  for (const [query] of CALIBRATION.filter(([, doc]) => !doc)) {
    const { results, topScore, threshold } = searchKnowledgeBase(query);
    assert.deepEqual(results, [], query);
    assert.ok(topScore < threshold);
  }
  assert.ok(searchKnowledgeBase('What is our refund policy?').topScore > 0, 'the rejected score is visible');
});

test('an unknown word lowers the score of an otherwise good question', () => {
  assert.ok(scoreDocs('refund deletion policy')[0].score < scoreDocs('deletion policy')[0].score);
});

test('scores stay between 0 and 1 and an empty query finds nothing', () => {
  for (const query of ['', 'the of and', '???', 'task task task task', 'high medium low priority']) {
    for (const { score } of scoreDocs(query)) assert.ok(score >= 0 && score <= 1, query);
  }
  assert.deepEqual(searchKnowledgeBase('').results, []);
  assert.deepEqual(searchKnowledgeBase('', 0).results, [], 'even with no threshold');
});

test('returns at most 3 documents, each at least 60% of the best score', () => {
  const { results } = searchKnowledgeBase('task', 0);
  assert.ok(results.length > 0 && results.length <= 3);
  for (const item of results) assert.ok(item.score >= results[0].score * 0.6);
});

test('the threshold decides what counts as evidence', () => {
  const query = 'What is the default priority?';
  const { topScore } = searchKnowledgeBase(query);
  assert.ok(searchKnowledgeBase(query, topScore).results.length > 0);
  assert.equal(searchKnowledgeBase(query, topScore + 0.001).results.length, 0);
});

test('word forms and synonyms match each other', () => {
  assert.deepEqual(tokenize('deleting deleted deletes deletion removed'), Array(5).fill('delet'));
  assert.deepEqual(tokenize('priorities priority urgent'), Array(3).fill('priority'));
  assert.deepEqual(tokenize('status statuses state'), Array(3).fill('statu'));
  assert.deepEqual(tokenize('sign in, log in, login, signing in'), Array(4).fill('login'));
});
