"""Reads dates out of text."""

import re
from datetime import date, timedelta

_MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
_MONTH = (
    "(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?"
    "|Nov(?:ember)?|Dec(?:ember)?)"
)
_DAY = r"[0-9]{1,2}(?:st|nd|rd|th)?"

# "24 December", "Dec 24th", "December 24, 2026" as regular expression source.
NAMED_DATE = rf"\b(?:{_DAY}\s+(?:of\s+)?{_MONTH}|{_MONTH}\.?\s+{_DAY})\b(?:,?\s+[0-9]{{4}}\b)?"


def today() -> str:
    """Local calendar date as YYYY-MM-DD."""
    return date.today().isoformat()


def add_days(iso: str, days: int) -> str:
    return (date.fromisoformat(iso) + timedelta(days=days)).isoformat()


def parse_named_date(text: str) -> tuple[str, str]:
    """ "24 Dec 2026" -> ("2026", "-12-24"). The year is empty when it is not written."""
    year = re.search(r"[0-9]{4}", text)
    day = re.search(r"[0-9]{1,2}", text)[0]
    month = _MONTHS.index(re.search("|".join(_MONTHS), text.lower())[0]) + 1
    return year[0] if year else "", f"-{month:02}-{int(day):02}"


def dates_in(text: str, any_case: bool = False) -> list[str]:
    """Every date in a text, as YYYY-MM-DD, or -MM-DD when no year is written."""
    iso = re.findall(r"(?<![0-9])[0-9]{4}-[0-9]{2}-[0-9]{2}(?![0-9])", text)
    # Month names need a capital letter in answers, so that "task 3 may be closed" is not read as 3 May.
    named = re.findall(NAMED_DATE, text, re.IGNORECASE if any_case else 0)
    return iso + ["".join(parse_named_date(item)) for item in named]
