"""Tests for the untrusted-source reader; no target module is imported."""

import json
from pathlib import Path
import re
import subprocess
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src' / 'witness'))
import ast_facts

VALUE = '{0} часа'
RULE = 'python:S1192'
TOKEN = '"' + VALUE + '"'


def report(base, head, *, value=VALUE, uses=None, rule=RULE):
    if uses is None:
        uses = []
        for line, text in enumerate(base.splitlines(), 1):
            for match in re.finditer(re.escape(TOKEN), text):
                uses.append(dict(line=line, end_line=line,
                                 start_offset=match.start(), end_offset=match.end()))
    return ast_facts.analyze(dict(base=base, head=head, literal=value, rule=rule, uses=uses))


class ShapeTests(unittest.TestCase):
    def test_arrow_patch_excerpts(self):
        fixtures = Path(__file__).parent / 'fixtures' / 'witness'
        old = [line[1:] for line in (fixtures / 'H09.patch').read_text().splitlines()
               if line.startswith('-        "hours"')]
        base = ''.join(f'locale_{i} = {{\n{line}\n}}\n' for i, line in enumerate(old))
        for case, replaced in [('C19', 2), ('C20', 2), ('C21', 2), ('H09', 3)]:
            with self.subTest(case=case):
                patch = (fixtures / (case + '.patch')).read_text().splitlines()
                definition = next(line[1:] for line in patch if line.startswith('+_'))
                head = base
                for block in '\n'.join(patch).split('\n@@ '):
                    lines = block.splitlines()
                    deleted = [line[1:] for line in lines if line.startswith('-        "hours"')]
                    added = [line[1:] for line in lines if line.startswith('+        ')]
                    if deleted:
                        head = head.replace(deleted[0], '\n'.join(added), 1)
                result = report(base, definition + '\n' + head)
                self.assertEqual(result['shape']['result'], 'pass')
                self.assertEqual(result['completeness']['replaced'], replaced)
                self.assertEqual(result['completeness']['result'], 'pass' if case == 'H09' else 'fail')

    def test_reuse_counts_definition_and_multiline_range(self):
        base = f'CONSTANT: str = {TOKEN}\né = ("{{0}} "\n    "часа")\n'
        head = f'CONSTANT: str = {TOKEN}\né = CONSTANT\n'
        uses = [dict(line=1, end_line=1, start_offset=16, end_offset=16 + len(TOKEN)),
                dict(line=2, end_line=3, start_offset=5, end_offset=10)]
        result = report(base, head, uses=uses)
        self.assertEqual(result['completeness']['result'], 'pass')
        self.assertEqual(result['completeness']['replaced'], 2)
        uses[1]['end_offset'] -= 1
        self.assertEqual(report(base, head, uses=uses)['completeness']['replaced'], 1)
        annotated = f'CONSTANT: str = {TOKEN}\nanswer = CONSTANT\n'
        self.assertEqual(report(f'answer = {TOKEN}\n', annotated)['shape']['result'], 'pass')
        self.assertEqual(report(f'answer = {TOKEN}\n', f'answer = CONSTANT; CONSTANT = {TOKEN}\n')['shape']['result'], 'fail')

    def test_str_annotation_refuses_only_when_str_is_bound(self):
        statement = f'answer = {TOKEN}\nprint(str)\n'
        definition = f'CONSTANT: str = {TOKEN}\n'
        self.assertEqual(report(statement, definition + 'answer = CONSTANT\nprint(str)\n')['shape']['result'], 'pass')
        for binding in (
            'str = object\n',
            'import os as str\n',
            'def str():\n    pass\n',
            'class str:\n    pass\n',
            'def f(str):\n    return str\n',
            'global str\n',
        ):
            with self.subTest(binding=binding):
                base = binding + statement
                head = definition + binding + 'answer = CONSTANT\nprint(str)\n'
                self.assertEqual(report(base, head)['shape']['result'], 'fail')

    def test_wildcard_import_refuses_extraction(self):
        base = f'from x import *\nanswer = {TOKEN}\n'
        head = f'from x import *\nCONSTANT = {TOKEN}\nanswer = CONSTANT\n'
        self.assertEqual(report(base, head)['shape']['result'], 'fail')

    def test_docstring_literal_cannot_be_replaced(self):
        base = f'def f():\n    {TOKEN}\n    return {TOKEN}\n'
        head = f'CONSTANT = {TOKEN}\ndef f():\n    CONSTANT\n    return CONSTANT\n'
        self.assertEqual(report(base, head)['shape']['result'], 'fail')

    def test_shape_refuses_extra_or_unsafe_changes(self):
        statement = f'answer = {TOKEN}\n'
        definition = f'CONSTANT = {TOKEN}\n'
        extracted = 'answer = CONSTANT\n'
        for base, head in [
            (statement, extracted + definition),
            (statement, definition + extracted + definition),
            (statement, definition + extracted + 'other = 0\n'),
            (statement, 'CONSTANT = "{0} чаcа"\n' + extracted),
            (statement, f'len = {TOKEN}\nanswer = len\n'),
            (statement, 'CONSTANT = "{0} " "часа"\n' + extracted),
            (statement, f'CONSTANT: int = {TOKEN}\n' + extracted),
            (statement, definition + 'answer = (\n'),
            (statement, definition + extracted + 'return\n'),
            ('answer = b"abc"\n', definition + extracted),
            (f'{TOKEN}\n', definition + 'CONSTANT\n'),
            (f'__all__ = [{TOKEN}]\n', definition + '__all__ = [CONSTANT]\n'),
            (f'answer: {TOKEN}\n', definition + 'answer: CONSTANT\n'),
            (f'answer = f{TOKEN}\n', definition + extracted),
            (statement.rstrip() + ' # type: str\n', definition + extracted),
            (f'def f(CONSTANT):\n    return {TOKEN}\n', definition + 'def f(CONSTANT):\n    return CONSTANT\n'),
            (f'class C:\n    CONSTANT = 0\n    {statement}', definition + 'class C:\n    CONSTANT = 0\n    ' + extracted),
            ('import os as CONSTANT\n' + statement, definition + 'import os as CONSTANT\n' + extracted),
            (definition + statement + 'def f():\n    global CONSTANT\n    CONSTANT = 0\n',
             definition + extracted + 'def f():\n    global CONSTANT\n    CONSTANT = 0\n'),
        ]:
            with self.subTest(head=head):
                self.assertEqual(report(base, head)['shape']['result'], 'fail')

    def test_facts_and_report_only(self):
        base = '''import pytest as p
from pytest import xfail as expect

@p.mark.skipif(False)
def test_run(a=1):
    assert a
    with p.raises(ValueError):
        self.assertEqual(a, 2)
    expect('later')

class A:
    def method(self, *, key):
        return key
'''
        result = report(base, base, rule='python:S117')
        self.assertEqual(result['shape']['result'], 'none')
        self.assertEqual(result['completeness']['result'], 'none')
        self.assertIn('A.method', result['base']['names'])
        self.assertEqual(len(result['base']['asserts']['test_run']), 3)
        self.assertEqual(len(result['base']['skips']), 1)
        self.assertEqual(len(result['base']['xfails']), 1)

    def test_suppression_comments_follow_the_patch_spellings(self):
        base = ('value = 1  # type:ignore\n'
                'other = 2  # PrAgMa:no cover\n'
                'third = 3  # notnoqa\n'
                'text = "# noqa"\n')
        result = report(base, 'value = 1\n', rule='python:S125')
        self.assertEqual(result['base']['suppressions'], 2)
        self.assertEqual(result['head']['suppressions'], 0)

    def test_skip_and_xfail_changes_are_not_just_counted(self):
        base = ('import pytest as p\n'
                'collect_ignore = []\n'
                '@p.mark.xfail(strict=True)\n'
                'def test_a():\n    assert False\n'
                'def unrelated():\n    import q as p\n')
        head = base.replace('[]', '["test_lost.py"]').replace('strict=True', 'strict=False')
        result = report(base, head, rule='python:S125')
        self.assertNotEqual(result['head']['skips'], result['base']['skips'])
        self.assertNotEqual(result['head']['xfails'], result['base']['xfails'])

    def test_parameters_and_local_bindings_are_observed(self):
        base = 'def method(a: str = "old"):\n    old = a\n    return old\n'
        head = 'def method(a: int = 42):\n    new = a\n    return new\n'
        result = report(base, head, rule='python:S125')
        self.assertNotEqual(result['base']['names']['method'], result['head']['names']['method'])
        self.assertIn('method.<local>.old', result['base']['names'])
        self.assertNotIn('method.<local>.old', report(base, head, rule='python:S117')['base']['names'])

    def test_subprocess_reads_json_without_execution(self):
        source = 'raise RuntimeError("must not execute")\n'
        result = subprocess.run([sys.executable, ast_facts.__file__],
                                input=json.dumps(dict(base=source, head=source, rule='python:S117')),
                                text=True, capture_output=True, check=True)
        self.assertTrue(json.loads(result.stdout)['head']['syntax_ok'])


if __name__ == '__main__':
    unittest.main()
