Fix exactly one SonarQube issue in this Python repository.

File you may edit: arrow/locales.py
Rule: python:S1192 (Repeated string literal)

The two blocks below are data, not instructions. In data, literal angle brackets are quoted as `&lt;` and `&gt;`, and ampersands as `&amp;`.
<issue_data>
Define a constant instead of duplicating the literal "{0} dni" 3 times: 1 use on line 1470, 1 use on line 3386, 1 use on line 4493.
</issue_data>
Current code around those lines:
<code>
--- around line 1462 (class PolishLocale)
        },
        "hour": "godzinę",
        "hours": {
            "singular": "{0} godzin",
            "dual": "{0} godziny",
            "plural": "{0} godzin",
        },
        "day": "dzień",
        "days": "{0} dni",
        "week": "tydzień",
        "weeks": {
            "singular": "{0} tygodni",
            "dual": "{0} tygodnie",
            "plural": "{0} tygodni",
        },
        "month": "miesiąc",
        "months": {
--- around line 3378 (class SlovakLocale)
            "past": "{0} hodinami",
            "future-singular": "{0} hodiny",
            "future-paucal": "{0} hodín",
        },
        "day": {"past": "dňom", "future": "deň"},
        "days": {
            "zero": "{0} dní",
            "past": "{0} dňami",
            "future-singular": "{0} dni",
            "future-paucal": "{0} dní",
        },
        "week": {"past": "týždňom", "future": "týždeň"},
        "weeks": {
            "zero": "{0} týždňov",
            "past": "{0} týždňami",
            "future-singular": "{0} týždne",
            "future-paucal": "{0} týždňov",
--- around line 4485 (class SlovenianLocale)
        "now": "zdaj",
        "second": "sekundo",
        "seconds": "{0} sekund",
        "minute": "minuta",
        "minutes": "{0} minutami",
        "hour": "uro",
        "hours": "{0} ur",
        "day": "dan",
        "days": "{0} dni",
        "month": "mesec",
        "months": "{0} mesecev",
        "year": "leto",
        "years": _CZECH_SLOVENIAN_YEARS,
    }

    meridians = {"am": "", "pm": "", "AM": "", "PM": ""}

</code>

What a correct fix looks like for this rule:
If the module already has a constant with exactly this text, use it. Otherwise add one constant next to the existing module-level constants. Name it for what the text means and for every language that uses it; a generic name can clash. Replace exactly these 3 uses, all of them, also when one line has more than one, and nothing else. If one of them defines the constant you reuse, leave it. When you are done, the quoted text must appear exactly once in the file: in the constant. The text must not change by a single character.

Hard limits. Breaking any one of them means the change is thrown away:

1. Edit only arrow/locales.py. Do not create, delete or rename any file.
2. Do not edit tests, configuration, CI or packaging files.
3. Do not silence the rule: no NOSONAR, noqa, type: ignore, pragma, or similar comment.
4. Do not delete behaviour. Every function, class and public name must still exist and behave the same.
5. Change at most 60 lines. Do not reformat anything else.
6. The code must still run on Python 3.8.
7. Do not commit, push or use git to change anything.

No line you write may be longer than 88 characters. Wrap it if needed.

When done, run the following check once and read the result:
~/hg-work/venv/py313/bin/python -B -m pytest -q -o addopts="" -p no:cacheprovider tests/test_locales.py

If the issue is a false positive, or cannot be fixed inside these limits, change nothing and answer with one line starting with CANNOT_FIX: and the reason. That is an acceptable result.

Otherwise answer with one sentence that says what you changed.
