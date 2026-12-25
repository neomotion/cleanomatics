// Shows how well the retrieval score separates questions the knowledge base can answer from ones it cannot.
import { config } from '../src/config.js';
import { scoreDocs } from '../src/assistant/retrieval.js';

const PRIORITY = 'priority-definitions';
const STATUS = 'status-lifecycle';
const DUE = 'due-dates-and-overdue';
const DELETION = 'deletion-policy';
const TITLE = 'task-title-guide';
const DESCRIPTION = 'task-description-guide';
const ASSISTANT = 'assistant-usage';
const OWNERSHIP = 'ownership-and-review';

// [question, expected document], or null when no document covers it.
// Used to improve the documents, the stemming and the stopwords, and to choose the threshold.
export const CALIBRATION = [
  ['What is the difference between medium and high priority?', PRIORITY],
  ['What priority should a login bug have?', PRIORITY],
  ['When should I use low priority?', PRIORITY],
  ['What is the default priority?', PRIORITY],
  ['How are priorities defined?', PRIORITY],
  ['What counts as urgent?', PRIORITY],
  ['Which priority is right for a security problem?', PRIORITY],
  ['What statuses can a task have?', STATUS],
  ['Can I reopen a completed task?', STATUS],
  ['What does in progress mean?', STATUS],
  ['When does work move to in progress?', STATUS],
  ['Who can close a task?', STATUS],
  ['When is a task overdue?', DUE],
  ['Is the due date required?', DUE],
  ['What happens when a task is late?', DUE],
  ['What format do due dates use?', DUE],
  ['Can I restore a deleted task?', DELETION],
  ['Is there an undo for deleting tasks?', DELETION],
  ['Can I delete a completed task?', DELETION],
  ['What happens when I delete something by mistake?', DELETION],
  ['How do I write a good task title?', TITLE],
  ['How long can a title be?', TITLE],
  ['How should I name a task?', TITLE],
  ['Should a title start with a verb?', TITLE],
  ['What should I put in the description?', DESCRIPTION],
  ['Are passwords allowed in a description?', DESCRIPTION],
  ['What can the assistant do?', ASSISTANT],
  ['Does the assistant remember earlier messages?', ASSISTANT],
  ['How do I assign an owner to a task?', OWNERSHIP],
  ['How often should we review the task list?', OWNERSHIP],
  ['Who checks a high priority task before it is completed?', OWNERSHIP],
  ['What is the weather in Delhi?', null],
  ['Who won the cricket world cup?', null],
  ['How do I cook rice?', null],
  ['What is the capital of France?', null],
  ['Write a poem about the sea', null],
  ['How do I bake bread?', null],
  // The rest share words with the documents on purpose.
  ['What is our refund policy?', null],
  ['What is the vacation policy?', null],
  ['What is the leave policy?', null],
  ['What is our password reset policy?', null],
  ['What is the travel expense deadline?', null],
  ['How do I delete my bank account?', null],
  ['What is the status of my insurance claim?', null],
  ['Who is the owner of the marketing budget?', null],
  ['What is the title of the latest Bond film?', null],
  ['How do I review a restaurant?', null],
  ['What is the due date of the electricity bill?', null],
  ['How many days of parental leave do I get?', null],
  ['What is the dress code policy?', null],
  ['What is the priority boarding fee?', null],
  ['When is the rent due?', null],
  ['What is the status of flight 212?', null],
  ['Can you recommend a good book title?', null],
  ['How do I deploy to production?', null],
  ['What is the office wifi password?', null],
  ['Which tasks should be low?', PRIORITY],
  ['What makes something high priority?', PRIORITY],
  ['What if I am not sure which priority to pick?', PRIORITY],
  ['What does pending mean?', STATUS],
  ['When should I mark a task as completed?', STATUS],
  ['What are the possible states of a task?', STATUS],
  ['Do I have to set a deadline?', DUE],
  ['Is a task due today already overdue?', DUE],
  ['Is deletion permanent?', DELETION],
  ['How do I get back a task I removed?', DELETION],
  ['What is the maximum title length?', TITLE],
  ['What information belongs in a bug description?', DESCRIPTION],
  ['What if the AI model is unavailable?', ASSISTANT],
  ['Can tasks have an assignee?', OWNERSHIP],
  ['What is the exchange rate for the euro?', null],
  ['Who is the prime minister of Japan?', null],
  ['How tall is Mount Everest?', null],
  ['What is our data retention policy?', null],
  ['What is the work from home policy?', null],
  ['How do I delete my browser history?', null],
  ['When is my library book due?', null],
  ['What is the status of the server migration?', null],
  ['What is the high score in Tetris?', null],
  ['Who reviews expense reports?', null],
  ['What is the job title of our CEO?', null],
  ['How do I complete my tax return?', null],
];

// Held out: written before the last round of improvements, run once afterwards, and not used to change anything.
export const HELD_OUT = [
  ['When is something a high priority?', PRIORITY],
  ['Is a cosmetic fix low priority?', PRIORITY],
  ['How do I decide between low and medium?', PRIORITY],
  ['What status does a new task start with?', STATUS],
  ['What is the order of the statuses?', STATUS],
  ['Can a finished task go back to pending?', STATUS],
  ['Can a completed task be overdue?', DUE],
  ['Should every task have a due date?', DUE],
  ['Are deleted tasks kept in an archive?', DELETION],
  ['Can I delete many tasks in bulk?', DELETION],
  ['What does a bad title look like?', TITLE],
  ['What should a bug description include?', DESCRIPTION],
  ['Which questions can the assistant answer?', ASSISTANT],
  ['Who should review tasks created by the assistant?', OWNERSHIP],
  ['What is the population of Brazil?', null],
  ['How do I learn to play the guitar?', null],
  ['Which phone should I buy?', null],
  ['What is our maternity leave policy?', null],
  ['What is the return policy for shoes?', null],
  ['How do I delete my social media account?', null],
  ['When is the tax payment due?', null],
  ['What is the status of my pizza order?', null],
  ['What is a good title for my novel?', null],
  ['Can you review my essay?', null],
  ['Who owns the football club?', null],
  ['What is the high tide time tomorrow?', null],
];

const THRESHOLDS = [0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6];

function report(name, questions) {
  const rows = questions
    .map(([query, expected]) => ({ query, expected, best: scoreDocs(query)[0] }))
    .sort((a, b) => b.best.score - a.best.score);
  const positives = rows.filter((row) => row.expected);
  const negatives = rows.filter((row) => !row.expected);
  const print = ({ query, expected, best }) => {
    const wrong = expected && best.doc.id !== expected ? `   <-- expected ${expected}` : '';
    console.log(`${best.score.toFixed(3)}  ${best.doc.id.padEnd(24)} ${query}${wrong}`);
  };

  console.log(`\n=== ${name} ===\nIn the knowledge base`);
  positives.forEach(print);
  console.log('\nNot in the knowledge base');
  negatives.forEach(print);
  console.log(`\nLowest in-KB score:      ${positives.at(-1).best.score}`);
  console.log(`Highest out-of-KB score: ${negatives[0].best.score}`);
  console.log(`Best document correct:   ${positives.filter((row) => row.best.doc.id === row.expected).length}/${positives.length}`);
  console.log('\nThreshold  false accepts  false rejects');
  for (const threshold of THRESHOLDS) {
    const accepts = `${negatives.filter((row) => row.best.score >= threshold).length}/${negatives.length}`;
    const rejects = `${positives.filter((row) => row.best.score < threshold).length}/${positives.length}`;
    const current = threshold === config.relevanceThreshold ? '  <-- configured' : '';
    console.log(`${threshold.toFixed(2).padEnd(11)}${accepts.padEnd(15)}${rejects}${current}`);
  }
}

if (import.meta.main) {
  if (!process.argv.includes('--held-out-only')) report('Calibration questions', CALIBRATION);
  if (!process.argv.includes('--calibration-only')) report('Held-out questions', HELD_OUT);
}
