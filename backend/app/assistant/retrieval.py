"""BM25 search over the guides in backend/kb, with scores from 0 to 1."""

import math
import re
from collections import Counter
from dataclasses import dataclass
from pathlib import Path

from app import config

KB_DIR = Path(__file__).parents[2] / "kb"
K1 = 1.2
B = 0.5
TITLE_WEIGHT = 2  # a title word counts as this many body words
MAX_RESULTS = 3
RELATIVE_CUTOFF = 0.6  # drop documents far behind the best one
MAX_PASSAGE = 800  # quoted in answers written by code
MAX_SNIPPET = 200  # shown as evidence

# Function words plus the words people use to phrase any question.
STOPWORDS = set(
    """a an the and or but if then so of to in on at by for from with as into about than that this these those it its
    is are was were be been being am do does did done can could should would will shall may might must have has had
    i me my we us our you your he she they them their what which who whom when where why how long often much many there here
    tell explain describe mean means meaning difference between please show give say want need know let get
    happen happens count counts allow allowed make makes made use used using like look
    something anything everything someone anyone thing things possible every also just back
    s t re ve ll d m not no""".split()
)

# Different words for the same idea in this app. Written as stems, applied to documents and questions alike.
SYNONYMS = {
    "remov": "delet", "eras": "delet",
    "finish": "complet", "done": "complet", "clos": "complet",
    "stat": "statu", "status": "statu", "lat": "overdu", "deadlin": "due", "urgent": "priority", "nam": "titl",
    "pick": "choos", "decid": "choos", "unsur": "sur", "recover": "restor",
}  # fmt: skip


def _stem(word: str) -> str:
    word = re.sub(r"ies$", "y", word)
    if len(word) <= 3:
        return word
    word = re.sub(r"(?<!s)s$", "", word)
    word = re.sub(r"(?<=\w{3})(ing|ed|ition|ion|ly)$", "", word)
    word = re.sub(r"([bdgmnprt])\1$", r"\1", word)  # stopped -> stop
    return re.sub(r"(?<=\w{2})e$", "", word)


def tokenize(text: str) -> list[str]:
    text = re.sub(r"\b(log|sign)(ged|ging|ed|ing)?[ -]?in\b", "login", text.lower())
    stems = [_stem(word) for word in re.findall(r"[a-z0-9]+", text) if word not in STOPWORDS]
    return [SYNONYMS.get(stem, stem) for stem in stems]


@dataclass
class Doc:
    id: str
    title: str
    text: str
    counts: Counter
    length: int


def _load_docs() -> list[Doc]:
    docs = []
    for path in sorted(KB_DIR.glob("*.md")):
        header = re.match(r"---\nid: (.+)\ntitle: (.+)\n---\n(.+)", path.read_text(encoding="utf-8"), re.DOTALL)
        doc_id, title, text = header.groups()
        terms = tokenize(text) + tokenize(title) * TITLE_WEIGHT
        docs.append(Doc(doc_id, title, text.strip(), Counter(terms), len(terms)))
    return docs


_docs = _load_docs()
_average_length = sum(doc.length for doc in _docs) / len(_docs)


def _idf(term: str) -> float:
    # A word that is in no document gets the highest idf, so it still counts in the maximum score below.
    containing = sum(term in doc.counts for doc in _docs)
    return math.log(1 + (len(_docs) - containing + 0.5) / (containing + 0.5))


def _weights(query: str) -> dict[str, float]:
    return {term: _idf(term) for term in dict.fromkeys(tokenize(query))}


def score_docs(query: str) -> list[tuple[Doc, float]]:
    """Scores every document from 0 to 1, best first. 1 = every query word matched as strongly as BM25 allows."""
    weights = _weights(query)
    # As the term count grows, tf * (K1 + 1) / (tf + norm) approaches K1 + 1.
    maximum = sum(weights.values()) * (K1 + 1)
    scored = []
    for doc in _docs:
        norm = K1 * (1 - B + B * doc.length / _average_length)
        score = sum(
            weight * doc.counts[term] * (K1 + 1) / (doc.counts[term] + norm) for term, weight in weights.items()
        )
        scored.append((doc, round(score / maximum, 3) if maximum else 0.0))
    return sorted(scored, key=lambda pair: pair[1], reverse=True)


def _passages(text: str, query: str) -> tuple[str, str]:
    """The lines that share the most query words: the best one as a snippet, all good ones as a passage."""
    weights = _weights(query)
    lines = []
    for position, line in enumerate(re.split(r"\n+", text)):
        words = set(tokenize(line))
        lines.append((sum(weight for term, weight in weights.items() if term in words), position, line))
    lines.sort(key=lambda item: (-item[0], item[1]))

    chosen, length = [], 0
    for score, position, line in lines:
        length += len(line) + 1
        if score < lines[0][0] * 0.3 or (chosen and length > MAX_PASSAGE):
            break
        chosen.append((position, line))
    snippet = chosen[0][1].removeprefix("- ")
    if len(snippet) > MAX_SNIPPET:
        snippet = re.sub(r"\s+\S*$", "", snippet[:MAX_SNIPPET]) + "..."
    return snippet, "\n".join(line for _, line in sorted(chosen))


def search(query: str, threshold: float | None = None) -> dict:
    """Returns the documents good enough to be evidence, and the best score even when it was rejected."""
    threshold = config.relevance_threshold() if threshold is None else threshold
    scored = score_docs(query)
    top_score = scored[0][1]
    results = []
    for doc, score in scored[:MAX_RESULTS]:
        if score > 0 and score >= threshold and score >= top_score * RELATIVE_CUTOFF:
            snippet, passage = _passages(doc.text, query)
            results.append(
                {
                    "docId": doc.id,
                    "title": doc.title,
                    "score": score,
                    "snippet": snippet,
                    "passage": passage,
                    "text": doc.text,
                }
            )
    return {"query": query, "topScore": top_score, "threshold": threshold, "results": results}
