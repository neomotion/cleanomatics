import { readFileSync, readdirSync } from 'node:fs';
import { config } from '../config.js';

const KB_DIR = new URL('../../kb/', import.meta.url);
const K1 = 1.2;
const B = 0.5;
const TITLE_WEIGHT = 2; // a title word counts as this many body words
const MAX_RESULTS = 3;
const RELATIVE_CUTOFF = 0.6; // drop documents far behind the best one
const MAX_PASSAGE = 800; // quoted in answers written by code
const MAX_SNIPPET = 200; // shown as evidence

// Function words plus the words people use to phrase any question.
const STOPWORDS = new Set(
  `a an the and or but if then so of to in on at by for from with as into about than that this these those it its
  is are was were be been being am do does did done can could should would will shall may might must have has had
  i me my we us our you your he she they them their what which who whom when where why how long often much many there here
  tell explain describe mean means meaning difference between please show give say want need know let get
  happen happens count counts allow allowed make makes made use used using like look
  something anything everything someone anyone thing things possible every also just back
  s t re ve ll d m not no`.split(/\s+/),
);

// Different words for the same idea in this app. Written as stems, applied to documents and questions alike.
const SYNONYMS = {
  remov: 'delet', eras: 'delet',
  finish: 'complet', done: 'complet', clos: 'complet',
  stat: 'statu', status: 'statu', lat: 'overdu', deadlin: 'due', urgent: 'priority', nam: 'titl',
  pick: 'choos', decid: 'choos', unsur: 'sur', recover: 'restor',
};

const stem = (word) => {
  const base = word.replace(/ies$/, 'y');
  if (base.length <= 3) return base;
  return base
    .replace(/(?<!s)s$/, '')
    .replace(/(?<=\w{3})(ing|ed|ition|ion|ly)$/, '')
    .replace(/([bdgmnprt])\1$/, '$1') // stopped -> stop
    .replace(/(?<=\w{2})e$/, '');
};

export function tokenize(text) {
  const normalised = text.toLowerCase().replace(/\b(log|sign)(ged|ging|ed|ing)?[ -]?in\b/g, 'login');
  return (normalised.match(/[a-z0-9]+/g) ?? []).filter((word) => !STOPWORDS.has(word)).map(stem).map((word) => SYNONYMS[word] ?? word);
}

function loadDocs() {
  return readdirSync(KB_DIR)
    .filter((file) => file.endsWith('.md'))
    .sort()
    .map((file) => {
      const raw = readFileSync(new URL(file, KB_DIR), 'utf8').replace(/\r\n/g, '\n');
      const [, id, title, text] = raw.match(/^---\nid: (.+)\ntitle: (.+)\n---\n([\s\S]+)$/);
      const terms = [...tokenize(text), ...Array(TITLE_WEIGHT).fill(tokenize(title)).flat()];
      const counts = new Map();
      for (const term of terms) counts.set(term, (counts.get(term) ?? 0) + 1);
      return { id, title, text: text.trim(), counts, length: terms.length };
    });
}

const docs = loadDocs();
const averageLength = docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length;

// A word that is in no document gets the highest idf, so it still counts in the maximum score below.
function idf(term) {
  const containing = docs.filter((doc) => doc.counts.has(term)).length;
  return Math.log(1 + (docs.length - containing + 0.5) / (containing + 0.5));
}

/** Scores every document from 0 to 1, best first. 1 = every query word matched as strongly as BM25 allows. */
export function scoreDocs(query) {
  const terms = [...new Set(tokenize(query))].map((term) => ({ term, weight: idf(term) }));
  // As the term count grows, tf * (K1 + 1) / (tf + norm) approaches K1 + 1.
  const maximum = terms.reduce((sum, { weight }) => sum + weight * (K1 + 1), 0);
  return docs
    .map((doc) => {
      const norm = K1 * (1 - B + (B * doc.length) / averageLength);
      const score = terms.reduce((sum, { term, weight }) => {
        const tf = doc.counts.get(term) ?? 0;
        return sum + (weight * tf * (K1 + 1)) / (tf + norm);
      }, 0);
      return { doc, score: maximum ? Number((score / maximum).toFixed(3)) : 0 };
    })
    .sort((a, b) => b.score - a.score);
}

/** The lines (paragraphs and bullets) that share the most query words, in document order. */
function makePassages(text, query) {
  const wanted = [...new Set(tokenize(query))].map((term) => ({ term, weight: idf(term) }));
  const ranked = text
    .split(/\n+/)
    .map((line, position) => {
      const words = new Set(tokenize(line));
      const score = wanted.reduce((sum, { term, weight }) => sum + (words.has(term) ? weight : 0), 0);
      return { line, position, score };
    })
    .sort((a, b) => b.score - a.score || a.position - b.position);
  const chosen = [];
  let length = 0;
  for (const item of ranked) {
    length += item.line.length + 1;
    if (item.score < ranked[0].score * 0.3 || (chosen.length && length > MAX_PASSAGE)) break;
    chosen.push(item);
  }
  const best = chosen[0].line.replace(/^- /, '');
  return {
    snippet: best.length > MAX_SNIPPET ? `${best.slice(0, MAX_SNIPPET).replace(/\s+\S*$/, '')}...` : best,
    passage: chosen
      .sort((a, b) => a.position - b.position)
      .map((item) => item.line)
      .join('\n'),
  };
}

/** Returns the documents good enough to be evidence, and the best score even when it was rejected. */
export function searchKnowledgeBase(query, threshold = config.relevanceThreshold) {
  const scored = scoreDocs(query);
  const topScore = scored[0].score;
  const results = scored
    .filter(({ score }) => score >= threshold && score >= topScore * RELATIVE_CUTOFF && score > 0)
    .slice(0, MAX_RESULTS)
    .map(({ doc, score }) => ({
      docId: doc.id,
      title: doc.title,
      score,
      ...makePassages(doc.text, query),
      text: doc.text,
    }));
  return { query, topScore, threshold, results };
}
