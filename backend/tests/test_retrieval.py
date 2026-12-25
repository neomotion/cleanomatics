import pytest

from app.assistant.retrieval import score_docs, search, tokenize
from scripts.calibrate_threshold import CALIBRATION


@pytest.mark.parametrize(("question", "expected"), [item for item in CALIBRATION if item[1]])
def test_finds_the_right_guide(question, expected):
    assert search(question)["results"][0]["docId"] == expected


@pytest.mark.parametrize("question", [question for question, expected in CALIBRATION if not expected])
def test_rejects_questions_the_guides_do_not_cover(question):
    found = search(question)
    assert found["results"] == []
    assert found["topScore"] < found["threshold"]


def test_a_rejected_score_stays_visible():
    assert search("What is our refund policy?")["topScore"] > 0


def test_an_unknown_word_lowers_the_score():
    assert score_docs("refund deletion policy")[0][1] < score_docs("deletion policy")[0][1]


@pytest.mark.parametrize("query", ["", "the of and", "???", "task task task task", "high medium low priority"])
def test_scores_stay_between_0_and_1(query):
    assert all(0 <= score <= 1 for _, score in score_docs(query))


def test_an_empty_query_finds_nothing_even_without_a_threshold():
    assert search("", 0)["results"] == []


def test_at_most_3_guides_each_at_least_60_percent_of_the_best():
    results = search("task", 0)["results"]
    assert 0 < len(results) <= 3
    assert all(item["score"] >= results[0]["score"] * 0.6 for item in results)


def test_the_threshold_decides_what_counts_as_evidence():
    query = "What is the default priority?"
    top_score = search(query)["topScore"]
    assert search(query, top_score)["results"]
    assert not search(query, top_score + 0.001)["results"]


def test_word_forms_and_synonyms_match_each_other():
    assert tokenize("deleting deleted deletes deletion removed") == ["delet"] * 5
    assert tokenize("priorities priority urgent") == ["priority"] * 3
    assert tokenize("status statuses state") == ["statu"] * 3
    assert tokenize("sign in, log in, login, signing in") == ["login"] * 4
