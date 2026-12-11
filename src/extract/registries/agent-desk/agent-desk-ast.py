"""Extract agent-desk's Python registries with ast and print them as JSON.

Standard library only. The adapter passes the export root as argv[1] and
reads one JSON object from stdout: {"files": [...]}, one entry per file that
holds facts, or {"path", "error", "line"} for a file that cannot be parsed.
Every path is relative to the export root, with forward slashes. The walk
skips VCS data, caches and dead code, so only live source is read.
"""

import ast
import json
import os
import sys

SKIP_DIRS = {
    '__pycache__',
    'node_modules',
    'venv',
    '.venv',
    'build',
    'dist',
    'archive',
    '.pytest_cache',
}


def iter_python_files(root):
    """Every .py file under root, in a stable order, skipping noise dirs."""
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(
            name for name in dirnames
            if name not in SKIP_DIRS and not name.startswith('.')
        )
        for name in sorted(filenames):
            if name.endswith('.py'):
                yield os.path.join(dirpath, name)


def relative(path, root):
    """The path as the adapter sees it: relative, forward slashes."""
    return os.path.relpath(path, root).replace(os.sep, '/')


def json_safe(value):
    """Whether value survives a JSON round trip unchanged in kind."""
    if value is None or isinstance(value, (bool, int, float, str)):
        return True
    if isinstance(value, (list, tuple)):
        return all(json_safe(item) for item in value)
    if isinstance(value, dict):
        return all(isinstance(key, str) and json_safe(item) for key, item in value.items())
    return False


def literal(node, constants):
    """(value, True) for a JSON-safe literal or a known module constant, else (None, False)."""
    try:
        value = ast.literal_eval(node)
    except (ValueError, SyntaxError):
        value = None
    else:
        if json_safe(value):
            return value, True
    if isinstance(node, ast.Name) and node.id in constants:
        return constants[node.id], True
    return None, False


def assigned(statement):
    """(name, value) for a module-level NAME = value statement, else (None, None)."""
    if isinstance(statement, ast.Assign) and len(statement.targets) == 1:
        target, value = statement.targets[0], statement.value
    elif isinstance(statement, ast.AnnAssign):
        target, value = statement.target, statement.value
    else:
        return None, None
    if isinstance(target, ast.Name) and value is not None:
        return target.id, value
    return None, None


def module_constants(tree):
    """Module-level NAME = literal assignments, so `order=STEP_ORDER_X` resolves."""
    constants = {}
    for statement in tree.body:
        name, value = assigned(statement)
        if name is None:
            continue
        resolved, ok = literal(value, {})
        if ok:
            constants[name] = resolved
    return constants


def mapping_entries(node, constants):
    """The key/value rows of a dict literal, with each key's line."""
    rows = []
    if not isinstance(node, ast.Dict):
        return rows
    for key_node, value_node in zip(node.keys, node.values):
        if key_node is None:  # a **spread has no key of its own
            continue
        key, key_ok = literal(key_node, constants)
        if not key_ok or not isinstance(key, str):
            continue
        row = {'key': key, 'line': key_node.lineno}
        value, value_ok = literal(value_node, constants)
        if value_ok:
            row['value'] = value
        else:
            row['expr'] = ast.unparse(value_node)
        rows.append(row)
    return rows


def route_rows(node, constants):
    """The Route(...) rows of one GET_ROUTES or POST_ROUTES tuple."""
    rows = []
    if not isinstance(node, (ast.Tuple, ast.List)):
        return rows
    for element in node.elts:
        if not isinstance(element, ast.Call):
            continue
        if not isinstance(element.func, ast.Name) or element.func.id != 'Route':
            continue
        values = {}
        for index, arg in enumerate(element.args):
            if index >= 3:
                break
            value, ok = literal(arg, constants)
            if ok:
                values[('method', 'path', 'handler')[index]] = value
        for keyword in element.keywords:
            if keyword.arg is None:
                continue
            value, ok = literal(keyword.value, constants)
            if ok:
                values[keyword.arg] = value
        if not {'method', 'path', 'handler'} <= values.keys():
            continue
        row = {
            'method': values['method'],
            'path': values['path'],
            'handler': values['handler'],
            'line': element.lineno,
        }
        for key in ('prefix', 'arg', 'suffix'):
            if key in values:
                row[key] = values[key]
        rows.append(row)
    return rows


def step_rows(statement, constants):
    """The register_step(Step(...)) registration of one top-level statement."""
    if not isinstance(statement, ast.Expr):
        return None
    call = statement.value
    if not isinstance(call, ast.Call):
        return None
    if not isinstance(call.func, ast.Name) or call.func.id != 'register_step':
        return None
    if not call.args or not isinstance(call.args[0], ast.Call):
        return None
    step = call.args[0]
    if not isinstance(step.func, ast.Name) or step.func.id != 'Step':
        return None
    values = {}
    for index, arg in enumerate(step.args):
        if index >= 2:
            break
        values[('name', 'order')[index]] = arg
    for keyword in step.keywords:
        if keyword.arg in ('name', 'order'):
            values[keyword.arg] = keyword.value
    if 'name' not in values:
        return None
    name, name_ok = literal(values['name'], constants)
    if not name_ok:
        return None
    row = {'name': name, 'line': statement.lineno}
    if 'order' in values:
        order, order_ok = literal(values['order'], constants)
        if order_ok:
            row['order'] = order
        else:
            row['orderExpr'] = ast.unparse(values['order'])
    return row


def file_facts(path, root):
    """The registry facts of one Python file and its definition lines.

    Returns (facts, defs): facts is None when the file holds no registry,
    defs maps each function name to its first line in the file.
    """
    with open(path, 'rb') as handle:
        tree = ast.parse(handle.read(), filename=path)
    defs = {}
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            defs.setdefault(node.name, node.lineno)
    constants = module_constants(tree)
    routes = []
    toggles = []
    choices = []
    text_keys = []
    steps = []
    for statement in tree.body:
        name, value = assigned(statement)
        if name in ('GET_ROUTES', 'POST_ROUTES'):
            routes.extend(route_rows(value, constants))
        elif name == 'TOGGLES':
            toggles.extend(mapping_entries(value, constants))
        elif name == 'CHOICES':
            choices.extend(mapping_entries(value, constants))
        elif name == 'TEXT_KEYS':
            text_keys.extend(mapping_entries(value, constants))
        step = step_rows(statement, constants)
        if step is not None:
            steps.append(step)
    facts = {'path': relative(path, root)}
    if routes:
        facts['routes'] = routes
    if toggles:
        facts['toggles'] = toggles
    if choices:
        facts['choices'] = choices
    if text_keys:
        facts['textKeys'] = text_keys
    if steps:
        facts['steps'] = steps
    return (facts if len(facts) > 1 else None), defs


def main(argv):
    """Walk the export and print one JSON object; 2 on a usage error."""
    if len(argv) != 2:
        print('usage: agent-desk-ast.py <export-dir>', file=sys.stderr)
        return 2
    root = argv[1]
    files = []
    definitions = {}
    handler_names = set()
    for path in iter_python_files(root):
        name = relative(path, root)
        try:
            facts, defs = file_facts(path, root)
        except SyntaxError as error:
            # error.msg, not str(error): the latter embeds the checkout path.
            files.append({'path': name, 'error': error.msg, 'line': error.lineno})
            continue
        except OSError as error:
            files.append({'path': name, 'error': error.strerror or type(error).__name__})
            continue
        except ValueError as error:
            files.append({'path': name, 'error': str(error)})
            continue
        for def_name, line in defs.items():
            definitions.setdefault(def_name, (name, line))
        if facts is not None:
            files.append(facts)
            for route in facts.get('routes', []):
                handler_names.add(route['handler'])
    handlers = [
        {'name': handler, 'path': definitions[handler][0], 'line': definitions[handler][1]}
        for handler in sorted(handler_names)
        if handler in definitions
    ]
    json.dump({'files': files, 'handlers': handlers}, sys.stdout)
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
