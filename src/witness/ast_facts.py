"""Read Python source as data for P8. Never import or execute target code."""

import ast
import builtins
from collections import defaultdict
import io
import json
import re
import symtable
import sys
import tokenize

PASS = 'pass'
FAIL = 'fail'
NONE = 'none'
RESULT = 'result'
NAME = 'name'
NAMES = 'names'
ASSERTS = 'asserts'
SKIPS = 'skips'
XFAILS = 'xfails'
FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
ALL = '__all__'
NEW_SCOPE = 'constant_extraction'
RULE = 'python:S1192'
BASE = 'base'
HEAD = 'head'
SHAPE = 'shape'
COMPLETENESS = 'completeness'
STR = 'str'
LITERAL = 'literal'
LINE = 'line'
END_LINE = 'end_line'
WITNESS_SOURCE = '<witness source>'
SCOPES = (*FUNCTIONS, ast.ClassDef)
ASSIGNMENTS = (ast.Assign, ast.AnnAssign, ast.AugAssign)
COLLECT_IGNORE = ('collect_ignore', 'collect_ignore_glob')
SUPPRESSION = re.compile(
    r'\b(?:(?:nosonar|noqa|type:\s*ignore|pragma:\s*no cover|pylint:\s*disable'
    r'|pyright:\s*ignore|ruff:\s*noqa|fmt:\s*(?:off|skip)|nosec)\b|(?:mypy|flake8):)',
    re.IGNORECASE,
)


def qualified(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        return qualified(node.value) + '.' + node.attr
    return ''


def add_import_aliases(node, result):
    if isinstance(node, ast.Import):
        for item in node.names:
            if item.asname:
                result[item.asname].add(item.name)
    elif isinstance(node, ast.ImportFrom) and node.module and not node.level:
        for item in node.names:
            result[item.asname or item.name].add(node.module + '.' + item.name)


def aliases(tree):
    result = defaultdict(set)
    for node in ast.walk(tree):
        add_import_aliases(node, result)
    return result


def candidate_names(node, imports):
    raw = qualified(node)
    first, dot, tail = raw.partition('.')
    yield raw
    for alias in imports.get(first, ()):
        yield alias + dot + tail


def marker(name):
    if name in ('pytest.mark.skip', 'pytest.mark.skipif', 'pytest.skip',
                'pytest.importorskip', 'unittest.skip', 'unittest.skipIf',
                'unittest.skipUnless') or name.split('.')[0] in COLLECT_IGNORE:
        return SKIPS
    if name in ('pytest.mark.xfail', 'pytest.xfail'):
        return XFAILS
    return None


def local_nodes(node):
    for child in ast.iter_child_nodes(node):
        if not isinstance(child, SCOPES):
            yield child
            yield from local_nodes(child)


def assertion(node, imports):
    if isinstance(node, ast.Assert):
        return True
    if not isinstance(node, ast.Call):
        return False
    return any(name in ('pytest.raises', 'pytest.warns', 'pytest.approx')
               or name.rpartition('.')[2].startswith('assert')
               for name in candidate_names(node.func, imports))


def locals_by_scope(symbols, names, prefix=''):
    for table in symbols.get_children():
        path = prefix + table.get_name() + '.'
        if table.get_type() == 'function':
            for symbol in table.get_symbols():
                if symbol.is_local() and not symbol.is_parameter():
                    names[path + '<local>.' + symbol.get_name()].append(None)
        locals_by_scope(table, names, path)


def scoped_facts(node, prefix, imports, facts):
    for child in ast.iter_child_nodes(node):
        if not isinstance(child, SCOPES):
            scoped_facts(child, prefix, imports, facts)
            continue
        path = prefix + child.name
        is_function = isinstance(child, FUNCTIONS)
        facts[NAMES][path].append(ast.dump(child.args) if is_function else None)
        if is_function and child.name.startswith('test'):
            facts[ASSERTS][path].extend(ast.dump(item) for item in local_nodes(child)
                                        if assertion(item, imports))
        scoped_facts(child, path + '.', imports, facts)


def token_list(source):
    try:
        return list(tokenize.generate_tokens(io.StringIO(source).readline))
    except (tokenize.TokenError, IndentationError):
        return []


def suppression_count(tokens):
    return sum(tok.type == tokenize.COMMENT and SUPPRESSION.search(tok.string) is not None
               for tok in tokens)


def assignment_targets(node):
    return node.targets if isinstance(node, ast.Assign) else [node.target]


def collect_ignore_nodes(node, full):
    if not isinstance(node, ASSIGNMENTS):
        return
    for target in assignment_targets(node):
        for part in ast.walk(target):
            if isinstance(part, ast.Name) and part.id in COLLECT_IGNORE:
                full[part] = node


def marker_nodes(tree):
    full = {node.func: node for node in ast.walk(tree) if isinstance(node, ast.Call)}
    for node in ast.walk(tree):
        collect_ignore_nodes(node, full)
    return full


def add_marker_facts(node, imports, full, result):
    if not isinstance(node, (ast.Name, ast.Attribute)):
        return
    kinds = {marker(name) for name in candidate_names(node, imports)}
    for kind in kinds - {None}:
        result[kind].append(ast.dump(full.get(node, node)))


def marker_facts(tree, imports, result):
    full = marker_nodes(tree)
    for node in ast.walk(tree):
        add_marker_facts(node, imports, full, result)


def source_facts(tree, symbols, tokens, rule):
    result = {NAMES: defaultdict(list), ASSERTS: defaultdict(list),
              SKIPS: [], XFAILS: [], 'syntax_ok': tree is not None,
              'suppressions': suppression_count(tokens)}
    if tree is None:
        return result
    imports = aliases(tree)
    scoped_facts(tree, '', imports, result)
    if rule not in ('python:S117', 'python:S1481'):
        locals_by_scope(symbols, result[NAMES])
    for name in symbols.get_identifiers():
        symbol = symbols.lookup(name)
        if symbol.is_assigned() or symbol.is_imported():
            if name not in result[NAMES]:
                result[NAMES][name].append(None)
    marker_facts(tree, imports, result)
    return result


def parse(source):
    try:
        tree = ast.parse(source, type_comments=True)
        compile(tree, WITNESS_SOURCE, 'exec')
        return tree, symtable.symtable(source, WITNESS_SOURCE, 'exec')
    except (SyntaxError, ValueError):
        return None, None


def string_value(node, value):
    return isinstance(node, ast.Constant) and type(node.value) is str and node.value == value


def definition(node, value):
    if isinstance(node, ast.Assign) and len(node.targets) == 1:
        target = node.targets[0]
    elif isinstance(node, ast.AnnAssign) and node.simple:
        target = node.target
    else:
        return None
    if isinstance(target, ast.Name) and string_value(node.value, value):
        return target.id
    return None


def all_identifiers(symbols):
    yield from symbols.get_identifiers()
    for child in symbols.get_children():
        yield from all_identifiers(child)


def binding(node, name):
    if isinstance(node, ast.Name):
        return node.id == name and not isinstance(node.ctx, ast.Load)
    if isinstance(node, ast.alias):
        return (node.asname or node.name.split('.')[0]) in (name, '*')
    if isinstance(node, (ast.Global, ast.Nonlocal)):
        return name in node.names
    if isinstance(node, ast.arg):
        return node.arg == name
    return name in (getattr(node, NAME, None), getattr(node, 'rest', None))


def block_docstring(node, blocked):
    if isinstance(node, (ast.Module, *SCOPES)) and ast.get_docstring(node, clean=False) is not None:
        blocked.add(node.body[0].value)


def block_special_expressions(node, blocked):
    if isinstance(node, (ast.JoinedStr, ast.pattern)):
        blocked.add(node)
    for field in ('annotation', 'returns'):
        part = getattr(node, field, None)
        if part is not None:
            blocked.add(part)


def assigns_all(node):
    return isinstance(node, ASSIGNMENTS) and any(
        isinstance(item, ast.Name) and item.id == ALL
        for target in assignment_targets(node) for item in ast.walk(target))


def blocked_nodes(tree):
    blocked = set()
    for node in ast.walk(tree):
        block_docstring(node, blocked)
        block_special_expressions(node, blocked)
        if assigns_all(node):
            blocked.add(node.value)
    return blocked


def position(node):
    return node.lineno, node.col_offset, node.end_lineno, node.end_col_offset


class Undo:
    def __init__(self, tree, name, value, line):
        self.name = name
        self.value = value
        self.line = line
        self.blocked = blocked_nodes(tree)
        self.replaced = set()

    def replacement(self, base, head, permitted):
        if not (permitted and string_value(base, self.value) and isinstance(head, ast.Name)):
            return False
        if head.id != self.name or not isinstance(head.ctx, ast.Load) or (head.lineno, head.col_offset) < self.line:
            return False
        self.replaced.add(position(base))
        return True

    def equal(self, base, head, permitted=True):
        if isinstance(base, ast.AST) and base in self.blocked:
            permitted = False
        if type(base) is not type(head):
            return self.replacement(base, head, permitted)
        if isinstance(base, list):
            return len(base) == len(head) and all(
                self.equal(a, b, permitted) for a, b in zip(base, head))
        if not isinstance(base, ast.AST):
            return base == head
        return all(self.equal(value, getattr(head, field), permitted)
                   for field, value in ast.iter_fields(base)
                   if not (isinstance(base, ast.TypeIgnore) and field == 'lineno'))


def plain_definition(node, source, str_bound):
    if isinstance(node, ast.AnnAssign):
        if not isinstance(node.annotation, ast.Name) or node.annotation.id != STR or str_bound:
            return False
    segment = ast.get_source_segment(source, node.value)
    return sum(tok.type == tokenize.STRING for tok in token_list(segment)) == 1


def usable_name(name):
    return name and not name.startswith('__')


def verify_undo(base, restored, name, value, assigned, previous=None):
    undo = Undo(base, name, value, (assigned.end_lineno, assigned.end_col_offset))
    if undo.equal(base, restored) and undo.replaced:
        return undo.replaced, previous
    return None


def undo_new(base, head, source, symbols, value):
    identifiers = set(all_identifiers(symbols))
    str_bound = any(binding(node, STR) for node in ast.walk(head))
    unavailable = identifiers | set(dir(builtins))
    min_index = int(ast.get_docstring(base, clean=False) is not None)
    for index, node in enumerate(head.body):
        name = definition(node, value)
        if index < min_index or not usable_name(name) or name in unavailable:
            continue
        if not plain_definition(node, source, str_bound):
            continue
        restored = ast.Module(body=head.body[:index] + head.body[index + 1:],
                              type_ignores=head.type_ignores)
        undone = verify_undo(base, restored, name, value, node)
        if undone:
            return undone
    return None


def undo_reuse(base, head, value):
    for index, node in enumerate(base.body):
        name = definition(node, value)
        if not usable_name(name) or sum(binding(part, name) for part in ast.walk(base)) != 1:
            continue
        undone = verify_undo(base, head, name, value, head.body[index], position(node.value))
        if undone:
            return undone
    return None


def undo_extraction(base, head, source, symbols, value):
    if any(isinstance(node, ast.alias) and node.name == '*' for node in ast.walk(base)):
        return None
    difference = len(head.body) - len(base.body)
    if difference == 1:
        return undo_new(base, head, source, symbols, value)
    if difference == 0:
        return undo_reuse(base, head, value)
    return None


def location(lines, use):
    try:
        start, end = use[LINE], use[END_LINE]
        left, right = use['start_offset'], use['end_offset']
        if not (1 <= start <= end <= len(lines)):
            return None
        start_line, end_line = lines[start - 1], lines[end - 1]
        if 0 <= left <= len(start_line) and 0 <= right <= len(end_line):
            return start, len(start_line[:left].encode()), end, len(end_line[:right].encode())
    except (KeyError, TypeError):
        return None
    return None


def completeness(uses, source, undo):
    replaced, definition_position = undo
    if definition_position is not None:
        replaced.add(definition_position)
    lines = source.split('\n')
    if not uses:
        return {RESULT: FAIL, 'listed': 0, 'replaced': 0, 'missing': []}
    missing = [use for use in uses if location(lines, use) not in replaced]
    return {RESULT: FAIL if missing else PASS, 'listed': len(uses),
            'replaced': len(uses) - len(missing), 'missing': missing}


def analyze(payload):
    base_source, head_source = (payload[key] for key in (BASE, HEAD))
    base, base_symbols = parse(base_source)
    head, head_symbols = parse(head_source)
    rule = payload['rule']
    if rule is not None and not (isinstance(rule, str) and rule.startswith('python:')):
        raise ValueError('Expected a full Python rule key')
    result = {BASE: source_facts(base, base_symbols, token_list(base_source), rule),
              HEAD: source_facts(head, head_symbols, token_list(head_source), rule),
              SHAPE: {RESULT: NONE}, COMPLETENESS: {RESULT: NONE}}
    if rule != RULE:
        return result
    undo = None
    if base is not None and head is not None and isinstance(payload[LITERAL], str):
        undo = undo_extraction(base, head, head_source, base_symbols, payload[LITERAL])
    result[SHAPE] = {'validator': NEW_SCOPE, RESULT: PASS if undo else FAIL}
    result[COMPLETENESS] = (completeness(payload['uses'], base_source, undo)
                            if undo else {RESULT: FAIL})
    return result


if __name__ == '__main__':
    json.dump(analyze(json.load(sys.stdin)), sys.stdout, ensure_ascii=True)
