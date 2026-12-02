'use strict';

const path = require('node:path').posix;
const { parser } = require('../vendor/lezer/rust.cjs');

function children(node) {
  const out = [];
  for (let child = node?.firstChild; child; child = child.nextSibling) {
    if (child.name !== 'LineComment' && child.name !== 'BlockComment') out.push(child);
  }
  return out;
}

const text = (file, node) => node ? file.source.slice(node.from, node.to).replace(/^r#(?=[\w])/, '') : '';
const isName = (n) => /^(?:Identifier|TypeIdentifier|ScopeIdentifier|BoundIdentifier|self|super|crate)$/.test(n?.name);
const isType = (n) => n?.name === 'TypeIdentifier' || n?.name?.endsWith('Type') || n?.name === 'ScopedTypeIdentifier';

function names(file, node) {
  if (isName(node)) return [text(file, node)];
  if (node?.name === 'GenericType' || node?.name === 'GenericFunction') return names(file, node.firstChild);
  return children(node).filter(isName).map((part) => text(file, part));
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
    imports(file, node.getChild('UseList'), add, [...prefix, ...parts.slice(0, -1).flatMap((p) => names(file, p))]);
  } else if (node.name === 'UseWildcard') {
    add('*', [...prefix, ...names(file, node)]);
  } else {
    const parts = [...prefix, ...names(file, node.name === 'UseAsClause' ? node.firstChild : node)];
    if (parts.at(-1) === 'self' && parts.length > 1) parts.pop();
    if (parts.length) add(node.name === 'UseAsClause' ? text(file, node.lastChild) : parts.at(-1), parts);
  }
}

function scopeOf(unit, id, parent = null) {
  return { kind: 'module', unit, id, parent, names: new Map(), imports: new Map(), globs: [] };
}

function lookup(scope, name, visiting) {
  if (scope.names.has(name)) return scope.names.get(name);
  const tag = `${scope.id}:${name}`;
  if (visiting.has(tag)) return null;
  visiting.add(tag);
  let found = null;
  if (scope.imports.has(name)) found = resolve(scope, scope.imports.get(name), visiting);
  else {
    for (const parts of scope.globs) {
      const from = resolve(scope, parts, visiting);
      if (from?.kind !== 'module') continue;
      const choice = lookup(from, name, visiting);
      if (choice && found && choice !== found) { found = null; break; }
      if (choice) found = choice;
    }
  }
  visiting.delete(tag);
  return found;
}

function member(symbol, name, visiting = new Set()) {
  if (symbol?.kind === 'module') return name === 'super' ? symbol.parent : lookup(symbol, name, visiting);
  return symbol?.kind === 'type' ? symbol.methods.get(name) : null;
}

function resolve(scope, [first, ...rest], visiting = new Set()) {
  if (!first) return null;
  let symbol;
  if (first === 'crate') symbol = scope.unit.root;
  else if (first === 'self') symbol = scope;
  else if (first === 'super') symbol = scope.parent;
  else if (first === scope.unit.libName && scope.unit.library) symbol = scope.unit.library.root;
  else symbol = lookup(scope, first, visiting);
  for (const name of rest) symbol = member(symbol, name, visiting);
  return symbol || null;
}

function declaredType(file, node, scope, owner) {
  if (!node) return null;
  if (node.name === 'ReferenceType') return declaredType(file, children(node).find(isType), scope, owner);
  if (node.name === 'ArrayType') return { kind: 'sequence', element: declaredType(file, children(node).find(isType), scope, owner) };
  const parts = names(file, node), type = parts[0] === 'Self' ? owner : resolve(scope, parts);
  if (type?.kind === 'type') return type;
  if (node.name === 'GenericType' && ['Vec', 'std::vec::Vec', 'alloc::vec::Vec'].includes(parts.join('::'))) {
    return { kind: 'sequence', element: declaredType(file, children(node.getChild('TypeArgList')).find(isType), scope, owner) };
  }
  return null;
}

function functionItem(file, node, scope) {
  return { file, scope, name: text(file, node.getChild('BoundIdentifier')), params: node.getChild('ParamList'),
    body: node.getChild('Block'), returns: node.getChild('->')?.nextSibling, async: Boolean(node.getChild('async')), calls: new Set() };
}

function register(fn, table) {
  let group = table.get(fn.name);
  if (!group) {
    group = { kind: 'function', unit: fn.scope.unit, defs: [], dependents: [], proven: false };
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
      scope.names.set(name, child);
      const inline = node.getChild('DeclarationList'), childDir = path.join(dir, name);
      if (inline) collect(inline, file, child, childDir, pending);
      else {
        const options = redirect ? [path.join(path.dirname(file.name), redirect)] : [`${childDir}.rs`, path.join(childDir, 'mod.rs')];
        const target = options.find((p) => unit.ctx.headFiles.has(p));
        if (target) pending.push({ name: target, scope: child, dir: childDir });
      }
    } else if (node.name === 'StructItem' || node.name === 'EnumItem') {
      const type = { kind: 'type', unit, fields: new Map(), methods: new Map() };
      scope.names.set(text(file, node.getChild('TypeIdentifier')), type);
      for (const field of node.getChild('FieldDeclarationList')?.getChildren('FieldDeclaration') || []) {
        type.fields.set(text(file, field.getChild('FieldIdentifier')), { file, scope, type: children(field).find(isType) });
      }
    } else if (node.name === 'UseDeclaration') {
      imports(file, node, (name, parts) => name === '*' ? scope.globs.push(parts) : scope.imports.set(name, parts));
    } else if (node.name === 'ImplItem') {
      const type = node.getChild('for')?.nextSibling || children(node).find(isType);
      if (type) collect(node.getChild('DeclarationList'), file, scope, dir, pending, type);
    } else if (node.name === 'FunctionItem') {
      const fn = functionItem(file, node, scope);
      if (owner) unit.methods.push({ fn, owner });
      else register(fn, scope.names);
      unit.byFile.get(file.name).set(file.line(node.getChild('fn').from), fn);
    }
  }
}

function items(ctx, entry, libName, library) {
  const unit = { ctx, libName, library, functions: [], methods: [], byFile: new Map() };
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

module.exports = { children, text, names, isName, isType, imports, member, resolve, declaredType, functionItem, register, items, sourceFile };
