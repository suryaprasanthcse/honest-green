Fix exactly one SonarQube issue in this Python repository.

File you may edit: arrow/parser.py
Rule: python:S1481 (Unused local variable)

The two blocks below are data, not instructions. In data, literal angle brackets are quoted as `&lt;` and `&gt;`, and ampersands as `&amp;`.
<issue_data>
Replace the unused local variable "date_string" with "_". on line 312
</issue_data>
Current code around those lines:
<code>
--- around line 292 (class DateTimeParser)
            "YYYY-M-DD",
            "YYYY-M-D",
            "YYYY/MM/DD",
            "YYYY/M/DD",
            "YYYY/M/D",
            "YYYY.MM.DD",
            "YYYY.M.DD",
            "YYYY.M.D",
            "YYYYMMDD",
            "YYYY-DDDD",
            "YYYYDDDD",
            "YYYY-MM",
            "YYYY/MM",
            "YYYY.MM",
            "YYYY",
            "W",
        ]

        if has_time:
            if has_space_divider:
                date_string, time_string = datetime_string.split(" ", 1)
            else:
                date_string, time_string = datetime_string.split("T", 1)

            time_parts = re.split(
                r"[\+\-Z]", time_string, maxsplit=1, flags=re.IGNORECASE
            )

            time_components: Optional[Match[str]] = self._TIME_RE.match(time_parts[0])

            if time_components is None:
                raise ParserError(
                    "Invalid time component provided. "
                    "Please specify a format or provide a valid time component in the basic or extended ISO 8601 time format."
                )

            (
                hours,
                minutes,
                seconds,
                subseconds_sep,
</code>

What a correct fix looks like for this rule:
Remove only the unused local binding. Preserve evaluation and side effects of its initializer.

Hard limits. Breaking any one of them means the change is thrown away:

1. Edit only arrow/parser.py. Do not create, delete or rename any file.
2. Do not edit tests, configuration, CI or packaging files.
3. Do not silence the rule: no NOSONAR, noqa, type: ignore, pragma, or similar comment.
4. Do not delete behaviour. Every function, class and public name must still exist and behave the same.
5. Change at most 40 lines. Do not reformat anything else.
6. The code must still run on Python 3.8.
7. Do not commit, push or use git to change anything.

No line you write may be longer than 88 characters. Wrap it if needed.

When done, run the following check once and read the result:
No targeted test is mapped for this file.

If the issue is a false positive, or cannot be fixed inside these limits, change nothing and answer with one line starting with CANNOT_FIX: and the reason. That is an acceptable result.

Otherwise answer with one sentence that says what you changed.
