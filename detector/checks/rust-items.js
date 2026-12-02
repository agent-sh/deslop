'use strict';

const path = require('node:path').posix;
const { parser } = require('../vendor/lezer/rust.cjs');
const STD_VEC = { kind: 'vec-type' };
const RUNTIME = { kind: 'runtime' };
const external = new Map();
// Resolve a small set of library contracts through Rust's ordinary imports and shadowing.
function intrinsic(paths, symbol) {
  for (const path of paths) {
    const parts = path.split('::');
    for (let i = 1; i < parts.length; i++) {
      const prefix = parts.slice(0, i).join('::');
      if (!external.has(prefix)) external.set(prefix, { kind: 'external', path: prefix });
    }
    external.set(path, symbol);
  }
}
intrinsic(['std::vec::Vec', 'alloc::vec::Vec'], STD_VEC);
intrinsic(['std::iter::once', 'core::iter::once'], { kind: 'once' });
intrinsic(['std::mem::drop', 'core::mem::drop'], { kind: 'discard' });
intrinsic(['futures::executor::block_on', 'futures_executor::block_on'], { kind: 'block-on' });
intrinsic(['std::thread::scope'], { kind: 'thread-scope' });
intrinsic(['tokio::runtime::Runtime', 'tokio::runtime::Handle'], RUNTIME);
intrinsic(['tokio::join', 'futures::join'], { kind: 'join-macro' });
intrinsic(['tokio::select'], { kind: 'select-macro' });
intrinsic(['std::assert_matches::assert_matches', 'core::assert_matches::assert_matches',
  'pretty_assertions::assert_eq', 'pretty_assertions::assert_ne',
  'assert_matches::assert_matches', 'insta::assert_snapshot', 'insta::assert_debug_snapshot',
  'insta::assert_json_snapshot', 'insta::assert_yaml_snapshot', 'insta::assert_ron_snapshot',
  'approx::assert_relative_eq', 'approx::assert_abs_diff_eq', 'approx::assert_ulps_eq'], { kind: 'assert-macro' });

function children(node) {
  const out = [];
  for (let child = node?.firstChild; child; child = child.nextSibling) {
    if (child.name !== 'LineComment' && child.name !== 'BlockComment') out.push(child);
  }
  return out;
}

const text = (file, node) => node ? file.source.slice(node.from, node.to).replace(/^r#(?=[\w])/, '') : '';
function macroDefinition(node) {
  const rules = node.getChildren('MacroRule');
  const discards = rules.length > 0 && rules.every((rule) => {
    const body = children(rule).at(-1);
    const parts = children(body).slice(1, -1);
    return !parts.length || (parts.length === 1 && parts[0].name === 'ParenthesizedTokens' && children(parts[0]).length === 2);
  });
  return { kind: discards ? 'discard-macro' : 'opaque-macro' };
}
const isName = (n) => /^(?:Identifier|TypeIdentifier|ScopeIdentifier|BoundIdentifier|self|super|crate)$/.test(n?.name);
const isType = (n) => n?.name === 'TypeIdentifier' || n?.name?.endsWith('Type') || n?.name === 'ScopedTypeIdentifier';

function names(file, node) {
  if (isName(node)) return [text(file, node)];
  if (node?.name === 'GenericType' || node?.name === 'GenericFunction') return names(file, node.firstChild);
  const parts = children(node).filter(isName).map((part) => text(file, part));
  if (node?.firstChild?.name === '::') parts.unshift('');
  return parts;
}

function sourceFile(name, source) {
  const starts = [0];
  for (let i = source.indexOf('\n'); i !== -1; i = source.indexOf('\n', i + 1)) starts.push(i + 1);
  return { name, source, tree: parser.parse(source).topNode, line(offset) {
    let lo = 0, hi = starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (starts[mid] <= offset) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  } };
}

function imports(file, node, add, prefix = []) {
  const parts = children(node);
  if (node.name === 'UseDeclaration' || node.name === 'UseList') {
    for (const p of parts) if (isName(p) || p.name.includes('Use') || p.name === 'ScopedIdentifier') imports(file, p, add, prefix);
  } else if (node.name === 'ScopedUseList') {
    imports(file, node.getChild('UseList'), add, [...prefix, ...names(file, node)]);
  } else if (node.name === 'UseWildcard') {
    add('*', [...prefix, ...names(file, node)]);
  } else {
    const parts = [...prefix, ...names(file, node.name === 'UseAsClause' ? node.firstChild : node)];
    if (parts.at(-1) === 'self' && parts.length > 1) parts.pop();
    if (parts.length) add(node.name === 'UseAsClause' ? text(file, node.lastChild) : parts.at(-1), parts);
  }
}

function scopeOf(unit, id, parent = null) {
  return { kind: 'module', unit, id, parent, types: new Map(), values: new Map(), macros: new Map(parent?.macros), imports: new Map(), globs: [] };
}

function lookup(scope, name, namespace, visiting) {
  const table = scope[namespace];
  if (table.has(name)) return table.get(name);
  if (namespace === 'values' && scope.types.get(name)?.kind === 'type') return scope.types.get(name);
  const tag = `${scope.id}:${namespace}:${name}`;
  if (visiting.has(tag)) return null;
  visiting.add(tag);
  let found = null;
  if (scope.imports.has(name)) found = resolve(scope, scope.imports.get(name), namespace, visiting);
  else {
    for (const parts of scope.globs) {
      const from = resolve(scope, parts, 'types', visiting);
      if (from?.kind !== 'module') continue;
      const choice = lookup(from, name, namespace, visiting);
      if (choice && found && choice !== found) { found = null; break; }
      if (choice) found = choice;
    }
  }
  visiting.delete(tag);
  return found;
}

function member(symbol, name, namespace = 'values', visiting = new Set()) {
  if (symbol?.kind === 'external') return external.get(`${symbol.path}::${name}`) || null;
  if (symbol?.kind === 'module') return name === 'super' ? symbol.parent : lookup(symbol, name, namespace, visiting);
  return symbol?.kind === 'type' ? symbol.methods.get(name) : null;
}

function resolve(scope, [first, ...rest], namespace = 'values', visiting = new Set()) {
  let symbol;
  if (first === '') {
    const crate = rest.shift();
    symbol = crate === scope.unit.libName ? scope.unit.library?.root : external.get(crate);
  } else if (first === 'crate') symbol = scope.unit.unknownRoot ? null : scope.unit.root;
  else if (first === 'self') symbol = scope;
  else if (first === 'super') symbol = scope.parent;
  else {
    const space = rest.length ? 'types' : namespace;
    symbol = lookup(scope, first, space, visiting);
    if (!symbol && !scope[space].has(first) && !scope.imports.has(first)) {
      if (first === 'Vec' && space === 'types') return STD_VEC;
      if (first === 'drop' && space === 'values') return external.get('std::mem::drop');
      symbol = first === scope.unit.libName ? scope.unit.library?.root : external.get(first);
    }
  }
  rest.forEach((name, i) => { symbol = member(symbol, name, i === rest.length - 1 ? namespace : 'types', visiting); });
  return symbol || null;
}

function declaredType(file, node, scope, owner, resolveName = (parts) => resolve(scope, parts, 'types')) {
  if (!node) return null;
  const inner = (n) => declaredType(file, n, scope, owner, resolveName);
  if (node.name === 'ReferenceType') return inner(children(node).find(isType));
  if (node.name === 'ArrayType') return { kind: 'sequence', container: 'array', element: inner(children(node).find(isType)) };
  const parts = names(file, node), type = parts[0] === 'Self' ? owner : resolveName(parts);
  if (type?.kind === 'type' || type === RUNTIME) return type;
  if (node.name === 'GenericType' && type === STD_VEC) {
    return { kind: 'sequence', container: 'vec', element: inner(children(node.getChild('TypeArgList')).find(isType)) };
  }
  return null;
}

function functionItem(file, node, scope) {
  return { file, scope, macros: scope.macros, name: text(file, node.getChild('BoundIdentifier')), params: node.getChild('ParamList'),
    body: node.getChild('Block'), returns: node.getChild('->')?.nextSibling, async: Boolean(node.getChild('async')),
    calls: new Set(), uses: new Set() };
}

// Some item macros keep literal #[test] bodies but accept their own parameter grammar.
// Reparse just the body as Rust, preserving the original declaration's source line.
function wrappedTests(file, tokens, scope) {
  const parts = children(tokens);
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p.name === 'BracedTokens') { wrappedTests(file, p, scope); continue; }
    if (p.name !== 'BracketedTokens' || !/^\[\s*(?:tokio::)?test\s*(?:\([^]*\))?\s*\]$/.test(text(file, p))) continue;
    let j = i + 1;
    while (parts[j]?.name === 'BracketedTokens' || text(file, parts[j]) === 'async') j++;
    if (text(file, parts[j]) !== 'fn' || parts[j + 1]?.name !== 'Identifier' || parts[j + 2]?.name !== 'ParenthesizedTokens') continue;
    const body = parts.slice(j + 3).find((p) => p.name === 'BracedTokens');
    if (!body) continue;
    const source = sourceFile(file.name, `fn _test() ${text(file, body)}`);
    const fn = functionItem(source, source.tree.getChild('FunctionItem'), scope);
    fn.name = text(file, parts[j + 1]);
    // A macro can rewrite or discard its input. Never expose its virtual functions to other callers.
    register(fn, new Map());
    scope.unit.byFile.get(file.name).set(file.line(parts[j].from), fn);
    i = parts.indexOf(body, j + 3);
  }
}

function register(fn, table) {
  let group = table.get(fn.name);
  if (!group) {
    group = { kind: 'function', unit: fn.scope.unit, defs: [], dependents: [], uses: new Map(), proven: false };
    table.set(fn.name, group);
  }
  if (group.kind !== 'function') return;
  fn.group = group;
  group.defs.push(fn);
  group.async ||= fn.async;
  fn.scope.unit.functions.push(fn);
}

function collect(list, file, scope, dir, pending, owner = null) {
  const unit = scope.unit;
  for (let node of children(list)) {
    let redirect;
    while (node.name === 'AttributeItem') {
      const meta = node.getChild('Attribute')?.getChild('MetaItem');
      if (text(file, meta?.getChild('Identifier')) === 'path') redirect = text(file, meta.getChild('String')).slice(1, -1);
      node = node.lastChild;
    }
    if (node.name === 'ModItem') {
      const name = text(file, node.getChild('BoundIdentifier')), child = scopeOf(unit, `${scope.id}::${name}`, scope);
      scope.types.set(name, child);
      const inline = node.getChild('DeclarationList'), childDir = path.join(dir, name);
      if (inline) collect(inline, file, child, childDir, pending);
      else {
        const options = redirect ? [path.join(path.dirname(file.name), redirect)] : [`${childDir}.rs`, path.join(childDir, 'mod.rs')];
        const target = options.find((p) => unit.ctx.headFiles.has(p));
        if (target) pending.push({ name: target, scope: child, dir: childDir });
      }
    } else if (node.name === 'StructItem' || node.name === 'EnumItem') {
      const type = { kind: 'type', unit, fields: new Map(), methods: new Map() };
      scope.types.set(text(file, node.getChild('TypeIdentifier')), type);
      for (const field of node.getChild('FieldDeclarationList')?.getChildren('FieldDeclaration') || []) {
        type.fields.set(text(file, field.getChild('FieldIdentifier')), { file, scope, type: children(field).find(isType) });
      }
    } else if (node.name === 'UseDeclaration') {
      imports(file, node, (name, parts) => name === '*' ? scope.globs.push(parts) : scope.imports.set(name, parts));
    } else if (node.name === 'MacroDefinition') {
      scope.macros = new Map(scope.macros).set(text(file, node.getChild('Identifier')), macroDefinition(node));
    } else if (node.name === 'MacroInvocation') {
      const wrapper = names(file, node.firstChild).join('::');
      if (['proptest', 'proptest::proptest', 'cfg_if', 'cfg_if::cfg_if', 'paste', 'paste::paste'].includes(wrapper)
        && !scope.macros.has(wrapper) && !(wrapper.includes('::') && scope.types.has(wrapper.split('::')[0]))) {
        wrappedTests(file, children(node).find((n) => n.name.endsWith('Tokens')), scope);
      }
    } else if (node.name === 'ImplItem') {
      const type = node.getChild('for')?.nextSibling || children(node).find(isType);
      if (type) collect(node.getChild('DeclarationList'), file, scope, dir, pending, type);
    } else if (node.name === 'FunctionItem') {
      const fn = functionItem(file, node, scope);
      if (owner) unit.methods.push({ fn, owner });
      else register(fn, scope.values);
      unit.byFile.get(file.name).set(file.line(node.getChild('fn').from), fn);
    }
  }
}

function items(ctx, entry, libName, library, unknownRoot = false) {
  const unit = { ctx, libName, library, unknownRoot, functions: [], methods: [], byFile: new Map() };
  unit.root = scopeOf(unit, entry);
  let pending = [{ name: entry, scope: unit.root, dir: path.dirname(entry) }];
  while (pending.length) {
    const batch = pending.filter(({ name }) => !unit.byFile.has(name) && ctx.kindOf(name) !== 'vendor');
    pending = [];
    const texts = ctx.headReader.readMany(batch.map(({ name }) => name));
    batch.forEach(({ name, scope, dir }, i) => {
      if (unit.byFile.has(name) || texts[i] === null) return;
      unit.byFile.set(name, new Map());
      const file = sourceFile(name, texts[i]);
      collect(file.tree, file, scope, dir, pending);
    });
  }
  for (const { fn, owner } of unit.methods) {
    fn.owner = declaredType(fn.file, owner, fn.scope);
    if (fn.owner?.unit === unit) register(fn, fn.owner.methods);
  }
  return unit;
}

module.exports = { children, text, names, isName, isType, imports, member, resolve, declaredType, functionItem, register, items, sourceFile, macroDefinition };
