// Checks on the user's own words. They decide what the model is allowed to change, whatever the model says.

const POLITE =
  /^(?:(?:please|hey|hi|hello|ok|okay|also|so|can you|could you|would you|will you|i want to|i want you to|i need to|i need you to|i'd like to|i would like to|let's)\b[\s,]*)+/i;
export const withoutPoliteWords = (text) =>
  text.trim().replace(POLITE, '').replace(/[\s,]*\b(?:please|thanks|thank you)[.!]*$/i, '').trim();

const STARTS_LIKE_A_READ =
  /^\W*(?:show|list|display|view|find|search|get(?! rid\b)(?!.*\bout\b)|give me|see|know|read|open(?! an?\b)|summari[sz]e|count|compare|tell|explain|describe|what|what's|whats|which|who|whose|when|where|why|how|is|are|was|were|do(?! not\b)|does|did|has|should|would|will|may|(?:can|could)(?! task #?\d)|any|anything|there)\b/i;
export const looksLikeRead = (text) => STARTS_LIKE_A_READ.test(withoutPoliteWords(text));

const FIELD = String.raw`(?:due date|priority|description|title|deadline)`;
const CHANGE_WORDS = {
  create_task:
    /\b(creat(e|ing)|add|make|new|another|need|want|remind|forget|set up|start an?|open an?|note|log|track|schedule|to-?do)\b|\btask\s*:/i,
  update_task: new RegExp(
    String.raw`\b(?:(?:updat|chang|modif|adjust|alter|edit|renam|rewrit|correct|replac|mark|mov|shift|push|postpon|delay|reschedul|extend|rais|increas|decreas|lower|bump|escalat|upgrad|downgrad|complet|finish|clos|resolv|fix|start|begin|resum|paus|reopen|re-open|tick|swap|switch|turn|assign|prioriti[sz]|clear|unset|wrap)\w*|set|make|add|put|give|need(?:s|ed)?|done|did|ready|should be|check off)\b|\b(?:delet|remov|drop|rid)\w*\b.*\b${FIELD}`,
    'i',
  ),
  delete_task:
    /\b((?:delet|remov|eras|discard|scrap|cancel)\w*|trash|get rid|drop|bin|clear|kill|throw|duplicate|out of|no longer|(?:don't|do not) need)\b/i,
};

/** True when some part of the message is a request for this kind of change, not a question or a lookup. */
function requestsChange(toolName, message) {
  const parts = message.split(/[,;.!?\n]|\b(?:and|then|but)\b/i).filter((part) => part.trim());
  return parts.some((part) => {
    // "completed tasks" describes tasks, it does not ask to complete them.
    const words = part.replace(/\b(?:completed|finished|done|closed|resolved)\s+(?:(?!the\b|my\b)[\w-]+\s+)?(?:tasks?|ones|items)\b(?!\s*#?\d)/gi, '');
    return !looksLikeRead(part) && CHANGE_WORDS[toolName].test(words);
  });
}

export const asksForChange = (message) => Object.keys(CHANGE_WORDS).some((name) => requestsChange(name, message));

/**
 * A question or a lookup never writes. Any other message may, but once the model has read task text, which can hold
 * hidden instructions, the user's own words must also ask for this kind of change.
 */
export const mayWrite = (toolName, message, sawTaskText) =>
  (!sawTaskText && !looksLikeRead(message)) || requestsChange(toolName, message);

const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
export const digitsForWords = (text) => (text.toLowerCase().match(/[a-z]+/g) ?? []).map((word) => NUMBER_WORDS.indexOf(word)).filter((n) => n >= 0).map(String);

/** Task ids in a text: "task 3", "task three", "tasks 3 and 4", "#3", "id 3", "delete 3". Not dates, decimals or counts. */
export function idsInMessage(message) {
  const text = message.replace(new RegExp(String.raw`\b(task\s+)(${NUMBER_WORDS.join('|')})\b`, 'gi'), (_, task, word) => task + NUMBER_WORDS.indexOf(word.toLowerCase()));
  const number = String.raw`#?\d+(?!\d|[.\-/:]\d|\s*(?:days?|weeks?|months?|hours?|minutes?|others?|more|in total|%)(?!\w))`;
  const list = String.raw`(${number}(?:\s*(?:,|and|&|or)\s*(?:task\s*)?${number})*)`;
  const patterns = [
    // "tasks: 4" is a count, "task: 4" and "tasks 4" are ids.
    new RegExp(String.raw`\b(?:tasks[ \t]+|(?:task|ids?|number)[ \t]*:?[ \t]*)${list}`, 'gi'),
    /(#\d+)\b/g,
    new RegExp(String.raw`\b(?:delete|remove|update|change|complete|finish|close|mark|show|get|open|start|reopen|edit|move|set|rename|make|raise|lower)\s+${list}(?!\s+(?:\w+\s+)?tasks?\b)`, 'gi'),
  ];
  const ids = patterns.flatMap((pattern) =>
    [...text.matchAll(pattern)].flatMap((match) => match[1].match(/\d+/g).map(Number)),
  );
  return [...new Set(ids)];
}

/** The part of a lookup that comes from the user's words. Anything else is the model narrowing the search by itself. */
export function userFilters(args, message) {
  const text = message.toLowerCase();
  const has = (word) => new RegExp(String.raw`(?<!\w)${word.replace(/[^\w\s-]/g, '\\$&')}`).test(text);
  const q = String(args.q ?? '').toLowerCase().split(/\s+/).filter((word) => word && has(word)).join(' ');
  return {
    ...(q && { q }),
    ...(args.status && has(args.status.replace('_', ' ')) && { status: args.status }),
    ...(args.priority && has(args.priority) && { priority: args.priority }),
    ...(args.dueBefore && /\b(due|overdue|late|before|by)\b/.test(text) && { dueBefore: args.dueBefore }),
  };
}
