'use strict';

const path = require('node:path').posix;
const { children, text, names, isName, isType, imports, member, resolve, declaredType, functionItem, register, items, sourceFile } = require('./rust-items');

const ASSERT = /^(?:assert(?:_eq|_ne)?|debug_assert(?:_eq|_ne)?|panic|unreachable)$/;
const CHECKER = /^(?:check|verify|expect|assert|ensure|validate|fail)/i;
const EAGER = new Set(['BinaryExpression', 'UnaryExpression', 'CastExpression', 'AssignmentExpression', 'CompoundAssignmentExpression', 'IndexExpression']);
const EXIT = { kind: 'exit' };
const expr = (n) => isName(n) || /(?:Expression|Block)$/.test(n.name) ||
  ['MacroInvocation', 'GenericFunction', 'Boolean', 'Integer', 'String', 'RawString', 'ScopedIdentifier', 'FieldInitializer'].includes(n.name);
const pattern = (n) => n?.name === 'BoundIdentifier' || n?.name === '_' || n?.name?.endsWith('Pattern');

function frame(outer, bindings = new Map(), itemFrame = false) { return { outer, bindings, itemFrame }; }

function fieldType(type, name) {
  const field = type?.fields?.get(name);
  return field ? declaredType(field.file, field.type, field.scope, type) : null;
}

// Every pattern binding shadows the outer name, even when its type is unknown.
function bind(file, node, val, env) {
  if (!node) return;
  if (node.name === 'BoundIdentifier') { env.bindings.set(text(file, node), val || null); return; }
  if (node.name === 'StructPattern') {
    for (const field of node.getChild('FieldPatternList')?.getChildren('FieldPattern') || []) {
      const key = field.getChild('FieldIdentifier') || field.getChild('BoundIdentifier');
      bind(file, children(field).find(pattern), fieldType(val, text(file, key)), env);
    }
    return;
  }
  const parts = children(node).filter(pattern);
  parts.forEach((part, i) => {
    const inner = node.name === 'TuplePattern' ? val?.elements?.[i] :
      ['ReferencePattern', 'RefPattern', 'MutPattern'].includes(node.name) ? val : null;
    bind(file, part, inner, env);
  });
}

function onlyItems(env) {
  if (!env) return null;
  const outer = onlyItems(env.outer);
  return env.itemFrame ? frame(outer, env.bindings, true) : outer;
}

function analyze(fn) {
  const scope = fn.scope;
  function binding(parts, env) {
    if (!parts.length) return null;
    for (let at = env; at; at = at.outer) {
      if (!at.bindings.has(parts[0])) continue;
      return parts.slice(1).reduce((sym, name) => member(sym, name), at.bindings.get(parts[0]));
    }
    if (parts[0] === 'Self' && fn.owner) return parts.slice(1).reduce((sym, name) => member(sym, name), fn.owner);
    return resolve(scope, parts);
  }
  function params(file, list, env, args) {
    for (const [i, p] of (list?.getChildren('Parameter') || []).entries()) {
      const type = p.getChild(':')?.nextSibling;
      bind(file, children(p).find(pattern), type ? declaredType(file, type, scope, fn.owner) : args[i], env);
    }
  }
  function call(callee, args) {
    if (callee?.kind === 'closure') {
      const env = frame(callee.env);
      params(callee.file, callee.node.getChild('ParamList'), env, args);
      const body = callee.node.lastChild;
      if (callee.node.getChild('async')) return { kind: 'future', body, env, file: callee.file };
      return value(body, env, callee.file);
    }
    if (callee?.kind !== 'function') return callee?.kind === 'type' ? callee : null;
    if (callee.async) return { kind: 'future', callee };
    fn.calls.add(callee);
    return resultType(callee);
  }
  function resultType(group) {
    const types = group.defs.map((d) => declaredType(d.file, d.returns, d.scope, d.owner));
    return types[0] && types.every((t) => t === types[0]) ? types[0] : null;
  }
  function block(node, outer, file) {
    const statements = children(node).map((n) => n.name === 'AttributeItem' ? n.lastChild : n);
    const declarations = frame(outer, new Map(), true);
    for (const item of statements) {
      if (item.name === 'FunctionItem') {
        const local = functionItem(file, item, scope);
        local.env = onlyItems(declarations);
        register(local, declarations.bindings); // Rust items are visible throughout their declaring block.
      } else if (item.name === 'UseDeclaration') {
        imports(file, item, (name, parts) => { if (name !== '*') declarations.bindings.set(name, binding(parts, outer)); });
      }
    }
    let env = declarations, last = null;
    for (const statement of statements) {
      if (statement.name === 'LetDeclaration') {
        const next = frame(env);
        const typed = statement.getChild(':')?.nextSibling;
        const initial = value(statement.getChild('=')?.nextSibling, env, file);
        bind(file, children(statement).find(pattern), typed ? declaredType(file, typed, scope, fn.owner) : initial, next);
        env = next; // closures retain the bindings from their point of declaration
      } else if (statement.name === 'ExpressionStatement' || expr(statement)) {
        last = value(statement, env, file);
        if (last === EXIT) break;
      }
    }
    return last;
  }
  function macro(node, env, file) {
    const name = names(file, node.firstChild).at(-1);
    if (ASSERT.test(name)) { fn.direct = true; return null; }
    if (name === 'bail' || name === 'ensure') { fn.handlesError = true; return null; }
    if (!['vec', 'dbg', 'format', 'print', 'println', 'eprint', 'eprintln'].includes(name)) return null;
    // Rust macros take opaque tokens. Only these known macros evaluate them as expressions.
    const tokens = children(node).find((p) => p.name.endsWith('Tokens'));
    if (!tokens) return null;
    const inner = file.source.slice(tokens.from + 1, tokens.to - 1);
    const source = sourceFile(file.name, `fn _m() { let _ = ${name === 'vec' ? `[${inner}]` : `(${inner})`}; }`);
    const parsed = source.tree.getChild('FunctionItem')?.getChild('Block')?.getChild('LetDeclaration')?.getChild('=')?.nextSibling;
    return value(parsed, env, source);
  }
  function invocation(node, env, file) {
    const args = children(node.getChild('ArgList')).filter(expr);
    let target = node.firstChild;
    if (target.name === 'GenericFunction') target = target.firstChild;
    if (target.name === 'FieldExpression') {
      const recv = value(target.firstChild, env, file), name = text(file, target.lastChild);
      const values = args.map((a) => value(a, env, file));
      if (recv?.methods?.has(name)) return call(recv.methods.get(name), values);
      if (recv?.kind === 'sequence' && ['iter', 'iter_mut', 'into_iter'].includes(name)) return { ...recv, kind: 'iterator' };
      if (recv?.kind === 'iterator') {
        if (name === 'into_iter') return recv;
        if (name === 'map') return { ...recv, maps: [...(recv.maps || []), values[0]] };
        if (name === 'for_each' && !recv.empty) {
          const element = (recv.maps || []).reduce((v, f) => call(f, [v]), recv.element);
          call(values[0], [element]);
        }
      }
      if (name === 'expect' || name === 'unwrap') fn.direct = true;
      else if (!recv && CHECKER.test(name)) fn.namedChecker = true;
      return null;
    }
    const callee = value(target, env, file), parts = names(file, target);
    const values = args.map((a) => value(a, env, file));
    if (!callee && ['std::iter::once', 'core::iter::once'].includes(parts.join('::'))) return { kind: 'iterator', element: values[0] };
    if (!callee && CHECKER.test(parts.at(-1) || '')) fn.namedChecker = true;
    return call(callee, values);
  }
  function condition(node, env, file) {
    if (node?.name !== 'LetDeclaration') { value(node, env, file); return env; }
    const child = frame(env);
    bind(file, children(node).find(pattern), value(node.getChild('=')?.nextSibling, env, file), child);
    return child;
  }
  function value(node, env, file) {
    if (!node || node.type.isError) return null;
    if (isName(node) || node.name === 'ScopedIdentifier') return binding(names(file, node), env);
    const parts = children(node), expressions = () => parts.filter(expr);
    switch (node.name) {
      case 'Block': return block(node, env, file);
      case 'ExpressionStatement': case 'ParenthesizedExpression': case 'ReferenceExpression':
        return value(expressions()[0], env, file);
      case 'CallExpression': return invocation(node, env, file);
      case 'FieldExpression': return fieldType(value(node.firstChild, env, file), text(file, node.lastChild));
      case 'StructExpression': {
        for (const field of node.getChild('FieldInitializerList')?.getChildren('FieldInitializer') || []) {
          value(field.getChild(':')?.nextSibling, env, file);
        }
        return binding(names(file, node.firstChild), env);
      }
      case 'MacroInvocation': return macro(node, env, file);
      case 'ClosureExpression': return { kind: 'closure', node, env, file };
      case 'AsyncBlock': return { kind: 'future', body: node.getChild('Block'), env, file };
      case 'AwaitExpression': {
        const future = value(node.firstChild, env, file);
        if (future?.kind !== 'future') return null;
        if (!future.callee) return value(future.body, future.env, future.file);
        fn.calls.add(future.callee);
        return resultType(future.callee);
      }
      case 'TryExpression': fn.handlesError = true; return value(node.firstChild, env, file);
      case 'TupleExpression': return { kind: 'tuple', elements: expressions().map((n) => value(n, env, file)) };
      case 'ArrayExpression': {
        const entries = expressions(), values = entries.map((e) => value(e, env, file));
        const repeat = node.getChild(';')?.nextSibling;
        return { kind: 'sequence', element: repeat || values.every((v) => v === values[0]) ? values[0] : null,
          empty: repeat ? text(file, repeat) === '0' : entries.length === 0 };
      }
      case 'RangeExpression': {
        const ends = expressions();
        ends.forEach((n) => value(n, env, file));
        const integers = ends.length === 2 && ends.every((n) => n.name === 'Integer');
        return { kind: 'iterator', empty: integers && (node.getChild('..=') ? Number(text(file, ends[0])) > Number(text(file, ends[1])) :
          Number(text(file, ends[0])) >= Number(text(file, ends[1]))) };
      }
      case 'ForExpression': {
        const iterable = value(node.getChild('in')?.nextSibling, env, file), inner = frame(env);
        bind(file, parts.find(pattern), iterable?.element, inner);
        if (!iterable?.empty) value(node.getChild('Block'), inner, file);
        return null;
      }
      case 'MatchExpression': {
        const subject = value(node.getChild('match')?.nextSibling, env, file);
        for (const arm of node.getChild('MatchBlock')?.getChildren('MatchArm') || []) {
          const inner = frame(env);
          bind(file, children(arm).find(pattern), subject, inner);
          value(children(arm.getChild('Guard')).find(expr), inner, file);
          value(arm.getChild('=>')?.nextSibling, inner, file);
        }
        return null;
      }
      case 'WhileExpression': case 'IfExpression': {
        const test = node.firstChild.nextSibling, inner = condition(test, env, file);
        if (text(file, test) !== 'false') value(node.getChild('Block'), inner, file);
        if (text(file, test) !== 'true') value(node.getChild('else')?.nextSibling, env, file);
        return null;
      }
      case 'LoopExpression': return value(node.getChild('Block'), env, file);
      case 'ReturnExpression': case 'BreakExpression': case 'ContinueExpression':
        expressions().forEach((n) => value(n, env, file));
        return EXIT;
      default:
        if (EAGER.has(node.name)) expressions().forEach((n) => value(n, env, file));
        return null;
    }
  }
  const env = frame(fn.env);
  if (fn.owner) env.bindings.set('self', fn.owner);
  params(fn.file, fn.params, env, []);
  value(fn.body, env, fn.file);
}

// An unresolved or ambiguous symbol supplies no proof until every matching definition
// can fail. Each proven symbol wakes its callers once, independent of declaration order.
function prove(unit) {
  const queue = [];
  function mark(fn) {
    if (fn.proven) return;
    fn.proven = true;
    if (--fn.group.remaining === 0) { fn.group.proven = true; queue.push(fn.group); }
  }
  for (const fn of unit.functions) analyze(fn); // includes the local items collected from function blocks
  for (const fn of unit.functions) {
    fn.group.remaining = fn.group.defs.length;
    for (const callee of fn.calls) if (callee.unit === unit) callee.dependents.push(fn);
  }
  for (const fn of unit.functions) if (fn.direct || [...fn.calls].some((c) => c.proven)) mark(fn);
  for (let i = 0; i < queue.length; i++) for (const caller of queue[i].dependents) mark(caller);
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
  return { name, unit: ctx.headFiles.has(entry) ? prove(items(ctx, entry, name, null)) : null };
}

function rustTestHelpers(ctx) {
  const libraries = new Map(), targets = new Map();
  return (file, line) => {
    if (!targets.has(file)) {
      const manifest = manifestOf(file, ctx.headFiles);
      if (manifest && !libraries.has(manifest)) libraries.set(manifest, libraryTarget(ctx, manifest));
      const lib = libraries.get(manifest);
      targets.set(file, lib?.unit?.byFile.has(file) ? lib.unit : prove(items(ctx, file, lib?.name, lib?.unit)));
    }
    const fn = targets.get(file).byFile.get(file)?.get(line);
    return Boolean(fn?.proven || fn?.handlesError || fn?.namedChecker);
  };
}

module.exports = { rustTestHelpers };
