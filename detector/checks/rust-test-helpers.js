'use strict';

const path = require('node:path').posix;
const { IDENT, rustTokens, afterAngles, pathAt, typeAt, itemEnd, functionAt, imports } = require('./rust-items');

const ASSERT_MACRO = /^(?:assert(?:_eq|_ne)?|debug_assert(?:_eq|_ne)?|panic|unreachable)$/;
const CHECKER = /^(?:check|verify|expect|assert|ensure|validate|fail)/i;

function moduleScope(unit, parent = null) {
  return { kind: 'module', unit, parent, names: new Map(), imports: new Map(), globs: [] };
}

// A name is visible through its module, an explicit import/re-export or a glob. Unknown
// external paths have no local definition. Keep glob collisions unresolved.
function lookup(scope, name, visiting) {
  const direct = scope.names.get(name);
  if (direct) return direct;
  const key = `${scope.id}:${name}`;
  if (visiting.has(key)) return null;
  visiting.add(key);
  let found = null;
  const alias = scope.imports.get(name);
  if (alias) found = resolve(scope, alias, visiting);
  else {
    for (const glob of scope.globs) {
      const from = resolve(scope, glob, visiting);
      if (from?.kind !== 'module') continue;
      const choice = lookup(from, name, visiting);
      if (choice && found && choice !== found) { found = null; break; }
      if (choice) found = choice;
    }
  }
  visiting.delete(key);
  return found;
}

function resolve(scope, names, visiting = new Set()) {
  if (!names.length) return null;
  const [first, ...rest] = names;
  let symbol;
  if (first === 'crate') symbol = scope.unit.root;
  else if (first === 'self') symbol = scope;
  else if (first === 'super') symbol = scope.parent;
  else if (first === scope.unit.libName && scope.unit.library) symbol = scope.unit.library.root;
  else symbol = lookup(scope, first, visiting);
  for (const name of rest) {
    if (symbol?.kind === 'module') symbol = name === 'super' ? symbol.parent : lookup(symbol, name, visiting);
    else if (symbol?.kind === 'type') symbol = symbol.methods.get(name);
    else return null;
  }
  return symbol || null;
}

function register(fn, names, unit) {
  let group = names.get(fn.name);
  if (!group) {
    group = { kind: 'function', unit, defs: [], dependents: [], proven: false };
    names.set(fn.name, group);
  }
  if (group.kind !== 'function') return;
  fn.group = group;
  fn.locals = new Map();
  fn.nested = new Map();
  fn.closures = new Map();
  group.defs.push(fn);
  unit.functions.push(fn);
}

function collect(src, start, end, scope, dir, file, pending, owner = null) {
  const { words, pairs } = src;
  const unit = scope.unit;
  let pathAttribute = null;
  for (let i = start; i < end; i++) {
    const word = words[i], name = words[i + 1];
    if (word === '#' && name === '[' && pairs[i + 1] !== undefined) {
      if (words[i + 2] === 'path' && words[i + 3] === '=' && /^"[^"]+"$/.test(words[i + 4])) {
        pathAttribute = words[i + 4].slice(1, -1);
      }
      i = pairs[i + 1];
      continue;
    }
    if (word === 'mod' && IDENT.test(name || '')) {
      const child = moduleScope(unit, scope);
      child.id = `${scope.id}::${name}`;
      scope.names.set(name, child);
      if (words[i + 2] === '{' && pairs[i + 2] !== undefined) {
        collect(src, i + 3, pairs[i + 2], child, path.join(dir, name), file, pending);
        i = pairs[i + 2];
      } else if (words[i + 2] === ';') {
        const candidates = pathAttribute ? [path.join(path.dirname(file), pathAttribute)] :
          [path.join(dir, `${name}.rs`), path.join(dir, name, 'mod.rs')];
        const target = candidates.find((candidate) => unit.ctx.headFiles.has(candidate));
        if (target) pending.push({ file: target, scope: child, dir: path.join(dir, name) });
      }
      pathAttribute = null;
    } else if (word === 'struct' || word === 'enum') {
      if (IDENT.test(name || '')) scope.names.set(name, { kind: 'type', unit, methods: new Map() });
    } else if (word === 'use') {
      const stop = words.indexOf(';', i + 1);
      if (stop < 0 || stop >= end) continue;
      imports(words, i + 1, stop, (alias, parts) => {
        if (alias === '*') scope.globs.push(parts.slice(0, -1));
        else scope.imports.set(alias, parts);
      });
      i = stop;
    } else if (word === 'impl') {
      const body = itemEnd(src, i + 1, end);
      if (words[body] !== '{' || pairs[body] === undefined) continue;
      let target = afterAngles(src, i + 1, body);
      // impl Trait for Type. A where-clause's higher-ranked for<'a> names no target.
      for (let j = target; j < body && words[j] !== 'where'; j++) {
        if (words[j] === '<') j = afterAngles(src, j, body) - 1;
        else if (words[j] === 'for') { target = j + 1; break; }
      }
      collect(src, body + 1, pairs[body], scope, dir, file, pending, typeAt(words, target));
      i = pairs[body];
    } else if (word === 'fn') {
      const fn = functionAt(src, i, end);
      if (!fn) continue;
      fn.scope = scope;
      fn.file = file;
      if (owner) unit.methods.push({ fn, owner });
      else register(fn, scope.names, unit);
      unit.byFile.get(file).set(fn.line, fn);
      i = fn.end;
    } else if (pairs[i] > i) i = pairs[i];
  }
}

function localType(fn, names) {
  const type = names[0] === 'Self' ? fn.owner : resolve(fn.scope, names);
  return type?.kind === 'type' ? type : null;
}

function resultType(symbol) {
  if (symbol?.kind === 'type') return symbol;
  if (symbol?.kind !== 'function') return null;
  let result = null;
  for (const fn of symbol.defs) {
    const type = localType(fn, fn.returns);
    if (!type || (result && result !== type)) return null;
    result = type;
  }
  return result;
}

function nameStart(words, i) {
  while (i >= 2 && words[i - 1] === '::' && IDENT.test(words[i - 2])) i -= 2;
  return i;
}

function analyze(fn) {
  const { words, pairs } = fn.src;
  const scopes = [...(fn.captured || []), new Map()];
  const callResults = new Map();
  fn.calls = new Set();
  const variable = (name) => {
    for (let i = scopes.length - 1; i >= 0; i--) if (scopes[i].has(name)) return scopes[i].get(name);
    return undefined;
  };
  function binding(names) {
    if (names.length === 1) {
      const value = variable(names[0]);
      if (value !== undefined) return value;
      for (let outer = fn; outer; outer = outer.parent) {
        if (outer.locals.has(names[0])) return outer.locals.get(names[0]);
      }
    }
    if (names[0] === 'Self' && fn.owner) return names.length === 1 ? fn.owner : fn.owner.methods.get(names[1]);
    return resolve(fn.scope, names);
  }
  function receiver(i) {
    if (words[i] === ')') return callResults.get(i) || null;
    if (!IDENT.test(words[i] || '')) return null;
    return binding(pathAt(words, nameStart(words, i)).names);
  }
  function initializer(i) {
    if (words[i] === '&') i++;
    if (words[i] === 'mut' || words[i] === 'move') i++;
    if (fn.closures.has(i)) return fn.closures.get(i).group;
    const first = pathAt(words, i);
    let value = binding(first.names);
    i = first.end;
    if (words[i] === '::' && words[i + 1] === '<') i = afterAngles(fn.src, i + 1, fn.end);
    if (words[i] === '(' && pairs[i] !== undefined) { value = resultType(value); i = pairs[i] + 1; }
    else if (words[i] === '{' && pairs[i] !== undefined) i = pairs[i] + 1;
    while (words[i] === '.' && words[i + 2] === '(' && pairs[i + 2] !== undefined) {
      value = value?.kind === 'type' ? resultType(value.methods.get(words[i + 1])) : null;
      i = pairs[i + 2] + 1;
    }
    // An unknown continuation can change the type of the entire expression.
    return words[i] === ';' ? value : null;
  }
  if (fn.owner) scopes.at(-1).set('self', fn.owner);
  for (let i = fn.args + 1; i < (fn.argsEnd ?? pairs[fn.args]); i++) {
    if (IDENT.test(words[i]) && words[i + 1] === ':') scopes.at(-1).set(words[i], localType(fn, typeAt(words, i + 2)));
  }
  for (let i = fn.body + 1; i < fn.end; i++) {
    const word = words[i];
    if (fn.nested.has(i)) {
      const closure = fn.closures.get(i);
      if (closure) closure.captured = scopes.map((scope) => new Map(scope));
      i = fn.nested.get(i);
      continue;
    }
    if (word === '{') { scopes.push(new Map()); continue; }
    if (word === '}') { scopes.pop(); continue; }
    if (word === 'use') {
      const stop = words.indexOf(';', i + 1);
      if (stop > i && stop < fn.end) {
        imports(words, i + 1, stop, (alias, names) => {
          if (alias !== '*') scopes.at(-1).set(alias, binding(names));
        });
        i = stop;
      }
      continue;
    }
    if (word === 'let') {
      const pos = words[i + 1] === 'mut' ? i + 2 : i + 1;
      if (!IDENT.test(words[pos] || '')) continue;
      let type = null;
      if (words[pos + 1] === ':') type = localType(fn, typeAt(words, pos + 2));
      if (words[pos + 1] === '=') type = initializer(pos + 2);
      scopes.at(-1).set(words[pos], type);
      continue;
    }
    if (ASSERT_MACRO.test(word) && words[i + 1] === '!') fn.direct = true;
    if (word === '?' || (['bail', 'ensure'].includes(word) && words[i + 1] === '!')) fn.handlesError = true;
    if (!IDENT.test(word)) continue;
    let args = i + 1;
    if (words[args] === '::' && words[args + 1] === '<') args = afterAngles(fn.src, args + 1, fn.end);
    if (words[args] !== '(') continue;
    const first = nameStart(words, i);
    let called;
    if (words[first - 1] === '.') {
      if (word === 'expect' || word === 'unwrap') fn.direct = true;
      const type = receiver(first - 2);
      called = type?.kind === 'type' ? type.methods.get(word) : null;
    } else called = binding(pathAt(words, first).names);
    if (called?.kind === 'function') fn.calls.add(called);
    else if (!called && CHECKER.test(word)) fn.namedChecker = true;
    if (pairs[args] !== undefined) callResults.set(pairs[args], resultType(called));
  }
}

// Propagate each proof along its callers once. Multiple definitions of the same symbol
// (cfg choices or competing trait implementations) must all be able to fail.
function prove(unit) {
  const queue = [];
  function mark(fn) {
    if (fn.proven) return;
    fn.proven = true;
    if (--fn.group.remaining === 0) {
      fn.group.proven = true;
      queue.push(fn.group);
    }
  }
  for (const fn of unit.functions) {
    fn.group.remaining = fn.group.defs.length;
    analyze(fn);
    for (const callee of fn.calls) if (callee.unit === unit) callee.dependents.push(fn);
  }
  for (const fn of unit.functions) {
    if (fn.direct || [...fn.calls].some((callee) => callee.proven)) mark(fn);
  }
  for (let i = 0; i < queue.length; i++) for (const caller of queue[i].dependents) mark(caller);
}

function localItems(fn, unit) {
  const { words, pairs } = fn.src;
  for (let i = fn.body + 1; i < fn.end; i++) {
    if (words[i] === 'fn') {
      const child = functionAt(fn.src, i, fn.end);
      if (!child) continue;
      child.scope = fn.scope;
      child.parent = fn;
      fn.nested.set(i, child.end);
      register(child, fn.locals, unit);
      i = child.end;
    } else if ((words[i] === '||' || words[i] === '|') && words[words[i - 1] === 'move' ? i - 2 : i - 1] === '=') {
      const argsEnd = words[i] === '||' ? i : words.indexOf('|', i + 1);
      if (argsEnd < i || argsEnd >= fn.end) continue;
      const start = argsEnd + 1;
      let end = start;
      while (end < fn.end && words[end] !== ';') end = pairs[end] > end ? pairs[end] + 1 : end + 1;
      const braced = words[start] === '{';
      const child = { src: fn.src, scope: fn.scope, parent: fn, owner: fn.owner, name: '<closure>', returns: [],
        args: i, argsEnd, body: braced ? start : argsEnd, end: braced ? pairs[start] : end };
      register(child, new Map(), unit);
      fn.closures.set(i, child);
      fn.nested.set(i, braced ? child.end : end - 1);
      i = fn.nested.get(i);
    }
  }
}

function readUnit(ctx, entry, libName, library) {
  const unit = { ctx, libName, library, functions: [], methods: [], byFile: new Map() };
  unit.root = moduleScope(unit);
  unit.root.id = entry;
  let pending = [{ file: entry, scope: unit.root, dir: path.dirname(entry) }];
  while (pending.length) {
    const batch = pending.filter(({ file }) => !unit.byFile.has(file) && ctx.kindOf(file) !== 'vendor');
    pending = [];
    const texts = ctx.headReader.readMany(batch.map((item) => item.file));
    batch.forEach(({ file, scope, dir }, index) => {
      if (unit.byFile.has(file) || texts[index] === null) return;
      unit.byFile.set(file, new Map());
      const src = rustTokens(texts[index]);
      collect(src, 0, src.words.length, scope, dir, file, pending);
    });
  }
  for (const { fn, owner } of unit.methods) {
    fn.owner = localType(fn, owner);
    if (fn.owner?.unit === unit) register(fn, fn.owner.methods, unit);
  }
  // Declaring a local function or assigning a closure doesn't execute its body.
  for (const fn of unit.functions) localItems(fn, unit);
  prove(unit);
  return unit;
}

function manifestOf(file, files) {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    const manifest = path.join(dir, 'Cargo.toml');
    if (files.has(manifest)) return manifest;
    if (dir === '.') return null;
  }
}

function libraryTarget(ctx, manifest) {
  const fields = new Map();
  let section = '';
  for (const line of (ctx.headReader.read(manifest) || '').split('\n')) {
    const header = /^\s*\[([^\]]+)\]/.exec(line);
    if (header) section = header[1];
    else if (section === 'lib' || section === 'package') {
      const field = /^\s*(name|path)\s*=\s*["']([^"']+)["']/.exec(line);
      if (field) fields.set(`${section}.${field[1]}`, field[2]);
    }
  }
  const name = (fields.get('lib.name') || fields.get('package.name') || '').replace(/-/g, '_');
  const entry = path.join(path.dirname(manifest), fields.get('lib.path') || 'src/lib.rs');
  return { name, unit: ctx.headFiles.has(entry) ? readUnit(ctx, entry, name, null) : null };
}

function rustTestHelpers(ctx) {
  const libraries = new Map(), targets = new Map();
  return (file, line) => {
    if (!targets.has(file)) {
      const manifest = manifestOf(file, ctx.headFiles);
      if (manifest && !libraries.has(manifest)) libraries.set(manifest, libraryTarget(ctx, manifest));
      const library = libraries.get(manifest);
      targets.set(file, library?.unit?.byFile.has(file) ? library.unit : readUnit(ctx, file, library?.name, library?.unit));
    }
    const fn = targets.get(file).byFile.get(file)?.get(line);
    return Boolean(fn?.proven || fn?.namedChecker || fn?.handlesError);
  };
}

module.exports = { rustTestHelpers };
