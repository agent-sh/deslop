'use strict';

const path = require('node:path').posix;
const { children, text, names, isName, isType, imports, member, resolve, declaredType, functionItem, register, items, sourceFile, macroDefinition } = require('./rust-items');

const ASSERT = /^(?:assert(?:_eq|_ne)?|debug_assert(?:_eq|_ne)?|panic|unreachable)$/;
const CHECKER = /^(?:check|verify|expect|assert|ensure|validate|fail)/i;
const RETURN = { kind: 'return' }, BREAK = { kind: 'break' }, CONTINUE = { kind: 'continue' }, HALT = { kind: 'halt' };
const exits = (v) => v === RETURN || v?.kind === 'break' || v?.kind === 'continue' || v === HALT;
const deferred = (v) => ['closure', 'future', 'function', 'argument'].includes(v?.kind);
const TRUE = { kind: 'bool', truth: true }, FALSE = { kind: 'bool', truth: false };
const boolean = (b) => b ? TRUE : FALSE;
// A callback use can depend on a boolean parameter. Substitute that parameter
// at the caller. Branches whose condition cannot be recovered stay under review.
const UNKNOWN_GUARD = { kind: 'unknown-guard' };
function callbackGuard(value, truth) {
  if (value?.kind === 'argument') return { index: value.index, truth };
  if (value?.kind === 'predicate') return { index: value.index, truth: value.truth === truth };
  return UNKNOWN_GUARD;
}
function bothGuards(a, b) {
  if (!a || !b) return a || b;
  return a.index !== undefined && a.index === b.index && a.truth === b.truth ? a : UNKNOWN_GUARD;
}
const variants = new Set(['Some', 'None', 'Ok', 'Err']);
const THREAD_SCOPE = { kind: 'scope-handle' };
const expr = (n) => isName(n) || /(?:Expression|Block)$/.test(n.name) ||
  ['MacroInvocation', 'GenericFunction', 'Boolean', 'Integer', 'Float', 'Char', 'String', 'RawString', 'ScopedIdentifier', 'FieldInitializer'].includes(n.name);
const pattern = (n) => n?.name === 'BoundIdentifier' || n?.name === '_' || n?.name?.endsWith('Pattern');

function frame(outer, bindings = new Map(), itemFrame = false, types = new Map(), macros = new Map()) {
  return { outer, bindings, itemFrame, types, macros };
}
function capture(env) {
  return env ? frame(capture(env.outer), env.itemFrame ? env.bindings : new Map(env.bindings), env.itemFrame, env.types, env.macros) : null;
}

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
  return env.itemFrame ? frame(outer, env.bindings, true, env.types, env.macros) : outer;
}

function patternTruth(file, node, subject) {
  if (node?.name === '_') return true;
  if (node?.name === 'BoundIdentifier') {
    const name = text(file, node);
    return subject?.kind === 'variant' && variants.has(name) ? subject.tag === name : true;
  }
  if (node?.name === 'TuplePattern' && subject?.kind === 'variant') {
    const type = children(node).find(isType), tag = type && names(file, type).at(-1);
    if (tag && variants.has(tag)) {
      if (tag !== subject.tag) return false;
      const parts = children(node).filter(pattern).map((p, i) => patternTruth(file, p, subject.elements[i]));
      return parts.includes(false) ? false : parts.every((p) => p === true) ? true : undefined;
    }
  }
  if (node?.name === 'LiteralPattern' && node.firstChild?.name === 'Boolean' && subject?.kind === 'bool') {
    return subject.truth === (text(file, node.firstChild) === 'true');
  }
  if (node?.name === 'LiteralPattern' && node.firstChild?.name === 'Integer' && subject?.kind === 'integer') {
    const expected = integerValue(text(file, node.firstChild));
    if (expected !== null) return subject.number === expected;
  }
  return undefined;
}

function integerValue(literal) {
  const number = literal.replace(/_/g, '').replace(/(?:u|i)(?:8|16|32|64|128|size)$/, '');
  try { return BigInt(number); } catch { return null; }
}

function commonOutcome(outcomes) {
  if (!outcomes.length) return null;
  const first = outcomes[0];
  if (outcomes.every((v) => v === first || (first?.label && v?.label === first.label && v.kind === first.kind))) return first;
  return outcomes.every(exits) ? HALT : null;
}

function loopExit(result, node, file) {
  if (!result?.label || result.label !== text(file, node.getChild('LoopLabel'))) return result;
  return result.kind === 'break' ? BREAK : CONTINUE;
}

function analyze(fn, useParameter, onUse) {
  const scope = fn.scope;
  let uncertain = 0, evidence = fn, callbackCondition = null;
  function possible(action, credit = true, condition = UNKNOWN_GUARD) {
    const prior = evidence, previous = callbackCondition;
    if (!credit) evidence = { calls: new Set() };
    callbackCondition = bothGuards(previous, condition);
    uncertain++;
    try { return action(); }
    finally { uncertain--; evidence = prior; callbackCondition = previous; }
  }
  function binding(parts, env, namespace = 'values') {
    if (!parts.length) return null;
    const space = parts.length > 1 ? 'types' : namespace;
    const next = (symbol) => parts.slice(1).reduce((sym, name, i) => member(sym, name, i === parts.length - 2 ? namespace : 'types'), symbol);
    for (let at = env; at; at = at.outer) {
      const table = space === 'values' ? at.bindings : at[space];
      if (table.has(parts[0])) return next(table.get(parts[0]));
    }
    if (parts[0] === 'Self' && fn.owner) return next(fn.owner);
    if (namespace === 'macros' && parts.length === 1 && scope.macros.has(parts[0])) {
      return fn.macros.get(parts[0]) || resolve({ ...scope, macros: fn.macros }, parts, namespace);
    }
    const symbol = resolve(scope, parts, namespace);
    if (symbol || namespace !== 'values' || scope[space].has(parts[0]) || scope.imports.has(parts[0])) return symbol;
    const tag = parts.at(-1), qualified = parts.filter(Boolean).join('::');
    const family = tag === 'Some' || tag === 'None' ? 'option::Option' : 'result::Result';
    if (variants.has(tag) && [tag, `${family.split('::')[1]}::${tag}`, `std::${family}::${tag}`, `core::${family}::${tag}`].includes(qualified)) {
      return tag === 'None' ? { kind: 'variant', tag, elements: [] } : { kind: 'constructor', tag };
    }
    return null;
  }
  function params(file, list, env, args, definition = false) {
    for (const [i, p] of (list?.getChildren('Parameter') || []).entries()) {
      const type = p.getChild(':')?.nextSibling;
      const declared = type ? localType(file, type, env) : null;
      bind(file, children(p).find(pattern), declared || args[i] || (definition ? { kind: 'argument', index: i } : null), env);
    }
  }
  function localType(file, type, env) {
    return declaredType(file, type, scope, fn.owner, (parts) => binding(parts, env, 'types'));
  }
  function reached(callee, args) {
    evidence.calls.add(callee);
    if (evidence === fn && args.some(deferred)) {
      // The callee may be analyzed later. Preserve the argument's bindings at this call site.
      const captured = args.map((v) => v?.env ? { ...v, env: capture(v.env) } : v);
      const atCall = callbackCondition;
      onUse(callee, (op, index, guard) => {
        const arg = captured[index];
        let atUse = guard;
        if (guard && guard !== UNKNOWN_GUARD) {
          const supplied = captured[guard.index];
          if (supplied?.kind === 'bool') {
            if (supplied.truth !== guard.truth) return;
            atUse = null;
          } else atUse = callbackGuard(supplied, guard.truth);
        }
        const condition = bothGuards(atCall, atUse);
        if (arg?.kind === 'argument') useParameter(fn, op, arg.index, condition);
        else if (op === 'unverified' || condition) unverified(arg);
        else if (op === 'await') resume(arg);
        else call(arg, []);
      });
    }
    return resultType(callee);
  }
  function unverified(arg) {
    if (arg?.kind === 'argument') {
      if (evidence === fn) useParameter(fn, 'unverified', arg.index, callbackCondition);
    } else if (deferred(arg)) evidence.needsReview = true;
  }
  function resume(future) {
    if (future?.kind === 'argument') {
      if (evidence === fn) useParameter(fn, 'await', future.index, callbackCondition);
      return null;
    }
    if (future?.kind !== 'future') return null;
    if (future.callee) return reached(future.callee, future.args);
    const result = value(future.body, future.env, future.file);
    return result === RETURN ? null : result;
  }
  function call(callee, args) {
    if (callee?.kind === 'argument') {
      if (evidence === fn) useParameter(fn, 'call', callee.index, callbackCondition);
      return null;
    }
    if (!callee) { args.forEach(unverified); return null; }
    if (callee?.kind === 'block-on') return resume(args[0]);
    if (callee?.kind === 'thread-scope') return call(args[0], [THREAD_SCOPE]);
    if (callee?.kind === 'once') return { kind: 'iterator', element: args[0], empty: false };
    if (callee?.kind === 'constructor') return { kind: 'variant', tag: callee.tag, elements: args };
    if (callee?.kind === 'closure') {
      const env = frame(callee.env);
      params(callee.file, callee.node.getChild('ParamList'), env, args);
      const body = callee.node.lastChild;
      if (callee.node.getChild('async')) return { kind: 'future', body, env, file: callee.file };
      const result = value(body, env, callee.file);
      return result === RETURN ? null : result; // return exits the invoked closure
    }
    if (callee?.kind !== 'function') return callee?.kind === 'type' ? callee : null;
    return callee.async ? { kind: 'future', callee, args } : reached(callee, args);
  }
  function resultType(group) {
    const types = group.defs.map((d) => declaredType(d.file, d.returns, d.scope, d.owner));
    return types[0] && types.every((t) => t === types[0]) ? types[0] : null;
  }
  function block(node, outer, file, expected) {
    const statements = children(node).map((n) => n.name === 'AttributeItem' ? n.lastChild : n);
    const declarations = frame(outer, new Map(), true);
    for (const item of statements) {
      if (item.name === 'FunctionItem') {
        const local = functionItem(file, item, scope);
        local.macros = fn.macros;
        local.env = onlyItems(declarations);
        register(local, declarations.bindings); // Rust items are visible throughout their declaring block.
      } else if (item.name === 'UseDeclaration') {
        imports(file, item, (name, parts) => {
          if (name === '*') return;
          declarations.bindings.set(name, binding(parts, outer));
          declarations.types.set(name, binding(parts, outer, 'types'));
          declarations.macros.set(name, binding(parts, outer, 'macros'));
        });
      } else if (['ModItem', 'StructItem', 'EnumItem', 'TypeItem'].includes(item.name)) {
        const name = item.getChild('BoundIdentifier') || item.getChild('TypeIdentifier');
        if (name) {
          declarations.types.set(text(file, name), null);
          if (item.name === 'StructItem') declarations.bindings.set(text(file, name), null);
        }
      }
    }
    let env = declarations, last = null;
    for (const statement of statements) {
      if (statement.name === 'LetDeclaration') {
        const next = frame(env);
        const annotation = statement.getChild(':')?.nextSibling;
        const typed = annotation && localType(file, annotation, env);
        const initial = value(statement.getChild('=')?.nextSibling, env, file, typed);
        if (exits(initial)) return initial;
        const pat = children(statement).find(pattern), otherwise = statement.getChild('else')?.nextSibling;
        if (otherwise && patternTruth(file, pat, initial) === false) return value(otherwise, env, file);
        const bound = typed?.kind === 'sequence' && initial?.kind === 'sequence' ? { ...initial, ...typed, empty: initial.empty } : typed || initial;
        bind(file, pat, bound, next);
        env = next; // closures retain the bindings from their point of declaration
      } else if (statement.name === 'MacroDefinition') {
        env = frame(env);
        env.macros.set(text(file, statement.getChild('Identifier')), macroDefinition(statement));
      } else if (statement.name === 'ExpressionStatement' || expr(statement)) {
        const tail = statement === statements.at(-2) && !statement.getChild(';');
        last = value(statement, env, file, tail ? expected : null);
        if (exits(last)) break;
      }
    }
    return last;
  }
  function macro(node, env, file) {
    const path = names(file, node.firstChild), name = path.at(-1), symbol = binding(path, env, 'macros');
    if (symbol?.kind === 'discard-macro') return null;
    if (symbol?.kind === 'opaque-macro') { evidence.needsReview = true; return null; }
    const primary = path.filter(Boolean)[0], pathLength = path.filter(Boolean).length;
    const standard = path.length === 1 || (['std', 'core', 'alloc'].includes(primary) && binding([primary], env, 'types')?.kind === 'external');
    if ((standard && pathLength <= 2 && (ASSERT.test(name) || name === 'assert_matches')) || symbol?.kind === 'assert-macro') {
      evidence.direct = true;
      return name === 'panic' || name === 'unreachable' ? HALT : null;
    }
    if (name === 'bail' || name === 'ensure') { evidence.handlesError = true; return null; }
    if (!symbol && (CHECKER.test(name) || /^prop_assert(?:_|$)/.test(name))) evidence.needsReview = true;
    const tokens = children(node).find((p) => p.name.endsWith('Tokens'));
    if (!tokens) return null;
    const inner = file.source.slice(tokens.from + 1, tokens.to - 1);
    function evaluated(sourceText, local = env) {
      const parsed = parsedExpression(sourceText);
      return value(parsed.node, local, parsed.file);
    }
    function parsedExpression(sourceText) {
      const parsed = sourceFile(file.name, `fn _m() { let _ = ${sourceText}; }`);
      const node = parsed.tree.getChild('FunctionItem')?.getChild('Block')?.getChild('LetDeclaration')?.getChild('=')?.nextSibling;
      return { file: parsed, node };
    }
    if (symbol?.kind === 'join-macro') {
      const joined = evaluated(`(${inner.replace(/^\s*biased\s*;/, '')})`);
      return { kind: 'tuple', elements: (joined?.kind === 'tuple' ? joined.elements : [joined]).map(resume) };
    }
    if (symbol?.kind === 'select-macro') {
      // One enabled, irrefutable branch reaches its handler. Multiple branches race.
      // A disabled future expression is built but never polled.
      function unresolvedSelection() { evidence.needsReview = true; return null; }
      const parts = children(tokens).slice(1, -1);
      const arrows = parts.filter((p) => p.name === '=>'), first = arrows[0];
      if (!first || (arrows.length > 1 && !(arrows.length === 2 && text(file, arrows[1].prevSibling) === 'else'))) {
        return unresolvedSelection();
      }
      const equal = parts.find((p) => p.name === '='), guard = parts.find((p) => p.from < first.from && text(file, p) === 'if');
      if (!equal) return unresolvedSelection();
      const pat = file.source.slice(tokens.from + 1, equal.from).replace(/^\s*biased\s*;/, '').trim();
      const enabled = guard ? evaluated(file.source.slice(guard.to, first.from)) : TRUE;
      const future = evaluated(file.source.slice(equal.to, guard ? guard.prevSibling.from : first.from));
      if (enabled === FALSE) {
        return arrows[1] ? evaluated(file.source.slice(arrows[1].to, tokens.to - 1).replace(/,\s*$/, '')) : null;
      }
      if (enabled !== TRUE || !/^(?:_|(?:mut\s+)?[a-z][\w]*)$/.test(pat)) return unresolvedSelection();
      const local = frame(env);
      local.bindings.set(pat.replace(/^mut\s+/, ''), resume(future));
      const end = arrows[1]?.prevSibling?.prevSibling?.from ?? tokens.to - 1;
      return evaluated(file.source.slice(first.to, end).replace(/,\s*$/, ''), local);
    }
    if (standard && pathLength <= 2) {
      if (name === 'matches') {
        const parts = children(tokens).slice(1, -1);
        for (const comma of parts.filter((part) => part.name === ',')) {
          const subject = file.source.slice(tokens.from + 1, comma.from);
          const pat = file.source.slice(comma.to, tokens.to - 1).replace(/,\s*$/, '');
          const parsed = parsedExpression(`match ${subject} { ${pat} => true, _ => false }`);
          const cursor = parsed.file.tree.cursor();
          let valid = true;
          do { if (cursor.type.isError) { valid = false; break; } } while (cursor.next());
          if (valid) return value(parsed.node, env, parsed.file);
        }
        evidence.needsReview = true;
        return null;
      }
      if (['vec', 'dbg', 'format', 'format_args', 'print', 'println', 'eprint', 'eprintln', 'write', 'writeln'].includes(name)) {
        return evaluated(name === 'vec' ? `[${inner}]` : `(${inner})`);
      }
      if (['stringify', 'concat', 'cfg', 'env', 'option_env', 'line', 'file', 'column', 'module_path', 'include_str', 'include_bytes'].includes(name)) return null;
    }
    evidence.needsReview = true;
    return null;
  }
  function elementOf(iterable) {
    if (iterable?.empty) return null;
    return (iterable?.maps || []).reduce((v, f) => call(f, [v]), iterable?.element);
  }
  function invocation(node, env, file, expected) {
    const args = children(node.getChild('ArgList')).filter(expr);
    let target = node.firstChild;
    if (target.name === 'GenericFunction') {
      expected = localType(file, children(target.getChild('TypeArgList')).find(isType), env);
      target = target.firstChild;
    }
    if (target.name === 'FieldExpression') {
      const recv = value(target.firstChild, env, file), name = text(file, target.lastChild);
      const values = args.map((a) => value(a, env, file));
      if (recv?.methods?.has(name)) return call(recv.methods.get(name), values);
      if (recv?.kind === 'runtime' && name === 'block_on') return resume(values[0]);
      if (recv === THREAD_SCOPE && name === 'spawn') return call(values[0], []);
      if (recv?.kind === 'sequence' && ['iter', 'iter_mut', 'into_iter'].includes(name)) return { ...recv, kind: 'iterator' };
      if (recv?.kind === 'iterator') {
        if (name === 'into_iter') return recv;
        if (name === 'map') return { ...recv, maps: [...(recv.maps || []), values[0]] };
        if (name === 'for_each') {
          if (!recv.empty) call(values[0], [elementOf(recv)]);
          return null;
        }
        // A custom FromIterator may discard its input. Vec's implementation consumes it.
        if (name === 'collect' && expected?.container === 'vec') return { ...expected, element: elementOf(recv), empty: recv.empty };
      }
      if (name === 'expect' || name === 'unwrap') evidence.direct = true;
      else if ((!recv || recv.kind === 'argument') && CHECKER.test(name)) evidence.namedChecker = true;
      values.forEach(unverified);
      return null;
    }
    const callee = value(target, env, file), parts = names(file, target);
    const values = args.map((a) => value(a, env, file));
    if (!callee && CHECKER.test(parts.at(-1) || '')) evidence.namedChecker = true;
    return call(callee, values);
  }
  function condition(node, env, file) {
    if (node?.name !== 'LetDeclaration') return { env, result: value(node, env, file) };
    const child = frame(env);
    const pat = children(node).find(pattern), subject = value(node.getChild('=')?.nextSibling, env, file);
    bind(file, pat, subject, child);
    const truth = patternTruth(file, pat, subject);
    return { env: child, result: truth === undefined ? null : boolean(truth) };
  }
  function value(node, env, file, expected = null) {
    if (!node || node.type.isError) return null;
    if (isName(node) || node.name === 'ScopedIdentifier') return binding(names(file, node), env);
    const parts = children(node), expressions = () => parts.filter(expr);
    switch (node.name) {
      case 'Boolean': return boolean(text(file, node) === 'true');
      case 'Integer': {
        const number = integerValue(text(file, node));
        return number === null ? null : { kind: 'integer', number };
      }
      case 'GenericFunction': return value(node.firstChild, env, file);
      case 'Block': return block(node, env, file, expected);
      case 'UnsafeBlock': case 'ConstBlock': return value(node.getChild('Block'), env, file, expected);
      case 'LabeledBlock': {
        const result = value(node.getChild('Block'), env, file, expected);
        return result?.kind === 'break' && result.label === text(file, node.getChild('LoopLabel')) ? null : result;
      }
      case 'TryBlock': {
        // `?` in this block produces a Result. Its caller can discard that Result.
        const previous = evidence.handlesError;
        const result = value(node.getChild('Block'), env, file, expected);
        evidence.handlesError = previous;
        return result;
      }
      case 'ExpressionStatement': case 'ParenthesizedExpression': case 'ReferenceExpression':
        return value(expressions()[0], env, file, expected);
      case 'CallExpression': return invocation(node, env, file, expected);
      case 'FieldExpression': return fieldType(value(node.firstChild, env, file), text(file, node.lastChild));
      case 'StructExpression': {
        for (const field of node.getChild('FieldInitializerList')?.getChildren('FieldInitializer') || []) {
          value(field.getChild(':')?.nextSibling, env, file);
        }
        return binding(names(file, node.firstChild), env, 'types');
      }
      case 'MacroInvocation': return macro(node, env, file);
      case 'ClosureExpression': return { kind: 'closure', node, env: node.getChild('move') ? capture(env) : env, file };
      case 'AsyncBlock': return { kind: 'future', body: node.getChild('Block'), env: node.getChild('move') ? capture(env) : env, file };
      case 'AwaitExpression': return resume(value(node.firstChild, env, file));
      case 'TryExpression': evidence.handlesError = true; return value(node.firstChild, env, file);
      case 'TupleExpression': return { kind: 'tuple', elements: expressions().map((n) => value(n, env, file)) };
      case 'ArrayExpression': {
        const entries = expressions(), values = entries.map((e) => value(e, env, file));
        const repeat = node.getChild(';')?.nextSibling;
        const count = repeat?.name === 'Integer' ? Number(text(file, repeat)) : NaN;
        return { kind: 'sequence', container: 'array', element: repeat || values.every((v) => v === values[0]) ? values[0] : null,
          empty: repeat ? (Number.isFinite(count) ? count === 0 : undefined) : entries.length === 0 };
      }
      case 'UnaryExpression': {
        const operand = value(expressions()[0], env, file);
        if (exits(operand)) return operand;
        if (text(file, node.firstChild) !== '!') return null;
        if (operand?.kind === 'bool') return boolean(!operand.truth);
        const inverted = callbackGuard(operand, false);
        return inverted === UNKNOWN_GUARD ? null : { kind: 'predicate', ...inverted };
      }
      case 'BinaryExpression': {
        const [left, right] = expressions(), lhs = value(left, env, file);
        if (exits(lhs)) return lhs;
        const op = text(file, parts.find((p) => p.name.endsWith('Op')));
        if (op === '&&' || op === '||') {
          if (lhs?.kind !== 'bool') {
            possible(() => value(right, env, file), false); // its writes are possible, its execution is not proven
            return null;
          }
          if (op === '&&' ? !lhs.truth : lhs.truth) return lhs;
          return value(right, env, file);
        }
        const rhs = value(right, env, file);
        if (exits(rhs)) return rhs;
        if (lhs?.kind === 'bool' && rhs?.kind === 'bool' && (op === '==' || op === '!=')) {
          return boolean(op === '==' ? lhs.truth === rhs.truth : lhs.truth !== rhs.truth);
        }
        return null;
      }
      case 'AssignmentExpression': {
        const rhs = value(node.lastChild, env, file);
        if (exits(rhs)) return rhs;
        const lhs = node.firstChild;
        if (lhs.name !== 'Identifier') { value(lhs, env, file); return null; }
        const name = text(file, lhs);
        for (let at = env; at; at = at.outer) {
          if (!at.bindings.has(name)) continue;
          if (!at.itemFrame) at.bindings.set(name, !uncertain && node.getChild('=') ? rhs : null);
          break;
        }
        return null;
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
        if (exits(iterable)) return iterable;
        if (iterable?.empty) return null;
        bind(file, parts.find(pattern), elementOf(iterable), inner);
        const step = () => value(node.getChild('Block'), inner, file);
        const result = loopExit(iterable?.empty === false ? step() : possible(step), node, file);
        if (iterable?.empty === false && exits(result) && result !== BREAK && result !== CONTINUE) return result;
        return null;
      }
      case 'MatchExpression': {
        const subject = value(node.getChild('match')?.nextSibling, env, file);
        if (exits(subject)) return subject;
        const results = [];
        for (const arm of node.getChild('MatchBlock')?.getChildren('MatchArm') || []) {
          const inner = frame(env), pat = children(arm).find(pattern), fits = patternTruth(file, pat, subject);
          if (fits === false) continue;
          bind(file, pat, subject, inner);
          const guard = arm.getChild('Guard');
          const checkGuard = () => value(children(guard).find(expr), inner, file);
          const accepted = !guard ? TRUE : fits === true ? checkGuard() : possible(checkGuard);
          if (accepted === FALSE) continue;
          const branch = () => value(arm.getChild('=>')?.nextSibling, inner, file, expected);
          results.push(fits === true && accepted === TRUE ? branch() : possible(branch));
          if (fits === true && accepted === TRUE) break;
        }
        return commonOutcome(results);
      }
      case 'WhileExpression': case 'IfExpression': {
        const test = condition(node.getChild('while')?.nextSibling || node.getChild('if')?.nextSibling, env, file);
        if (exits(test.result)) return test.result;
        const branch = () => value(node.getChild('Block'), test.env, file, expected);
        const body = test.result === FALSE ? null : test.result === TRUE ? branch() : possible(branch, true, callbackGuard(test.result, true));
        if (node.name === 'WhileExpression') {
          if (test.result !== TRUE) return null;
          const result = loopExit(body, node, file);
          return result === BREAK ? null : exits(result) && result !== CONTINUE ? result : HALT;
        }
        if (test.result === TRUE) return body;
        const alternative = () => value(node.getChild('else')?.nextSibling, env, file, expected);
        const other = test.result === FALSE ? alternative() : possible(alternative, true, callbackGuard(test.result, false));
        return test.result === FALSE ? other : commonOutcome([body, other]);
      }
      case 'LoopExpression': {
        const result = loopExit(value(node.getChild('Block'), env, file), node, file);
        return result === BREAK ? null : exits(result) && result !== CONTINUE ? result : HALT;
      }
      case 'ReturnExpression': case 'BreakExpression': case 'ContinueExpression':
        expressions().forEach((n) => value(n, env, file, expected));
        if (node.name === 'ReturnExpression') return RETURN;
        const exit = node.name === 'BreakExpression' ? BREAK : CONTINUE;
        const label = node.getChild('LoopLabel');
        return label ? { kind: exit.kind, label: text(file, label) } : exit;
      case 'TypeCastExpression': {
        const operand = value(node.firstChild, env, file);
        return exits(operand) ? operand : null;
      }
      case 'IndexExpression': expressions().forEach((n) => value(n, env, file)); return null;
      default:
        return null;
    }
  }
  const env = frame(fn.env);
  if (fn.owner) env.bindings.set('self', fn.owner);
  params(fn.file, fn.params, env, [], true);
  value(fn.body, env, fn.file, declaredType(fn.file, fn.returns, scope, fn.owner));
}

// An unresolved or ambiguous symbol supplies no proof until every matching definition
// can fail. Each proven symbol wakes its callers once, independent of declaration order.
function prove(unit) {
  const queue = [];
  const listeners = new Map(), actions = [];
  function useParameter(fn, op, index, guard) {
    const condition = guard === UNKNOWN_GUARD ? '?' : guard ? `${guard.index}=${guard.truth}` : '';
    const key = `${op}:${index}:${condition}`, group = fn.group;
    fn.uses.add(key);
    if (group.uses.has(key) || !group.defs.every((d) => d.uses.has(key))) return;
    group.uses.set(key, { op, index, guard });
    for (const apply of listeners.get(group) || []) actions.push(() => apply(op, index, guard));
  }
  function onUse(group, apply) {
    for (const { op, index, guard } of group.uses.values()) actions.push(() => apply(op, index, guard));
    if (group.unit !== unit) return; // the library summary is already complete
    if (!listeners.has(group)) listeners.set(group, []);
    listeners.get(group).push(apply);
  }
  function mark(fn) {
    if (fn.proven) return;
    fn.proven = true;
    if (--fn.group.remaining === 0) { fn.group.proven = true; queue.push(fn.group); }
  }
  // A wrapper can forward a callback before its callee's definition is visited.
  // Each proven parameter use wakes its call sites once, including transitive forwarding.
  let analyzed = 0, applied = 0;
  while (analyzed < unit.functions.length || applied < actions.length) {
    while (analyzed < unit.functions.length) analyze(unit.functions[analyzed++], useParameter, onUse);
    while (applied < actions.length) actions[applied++]();
  }
  for (const fn of unit.functions) {
    fn.group.remaining = fn.group.defs.length;
    for (const callee of fn.calls) if (callee.unit === unit) callee.dependents.push(fn);
  }
  for (const fn of unit.functions) if (fn.direct || fn.namedChecker || [...fn.calls].some((c) => c.proven)) mark(fn);
  for (let i = 0; i < queue.length; i++) for (const caller of queue[i].dependents) mark(caller);
  // A helper that hands a callback to unknown code also leaves its callers unverified.
  const unchecked = unit.functions.filter((fn) => fn.needsReview || [...fn.calls].some((g) => g.needsReview));
  for (let i = 0; i < unchecked.length; i++) {
    const fn = unchecked[i];
    fn.needsReview = true;
    if (fn.proven || fn.group.needsReview) continue;
    fn.group.needsReview = true;
    for (const caller of fn.group.dependents) unchecked.push(caller);
  }
  return unit;
}

function manifestOf(file, files) {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    const manifest = path.join(dir, 'Cargo.toml');
    if (files.has(manifest)) return manifest;
    if (dir === '.') return null;
  }
}

function packageTargets(ctx, manifest) {
  const dir = path.dirname(manifest), fields = new Map(), tests = [];
  let section = '', autoTests = true, test;
  for (const line of (ctx.headReader.read(manifest) || '').split('\n')) {
    const header = /^\s*(\[\[?)([^\]]+)\]\]?/.exec(line);
    if (header) {
      section = header[2];
      test = header[1] === '[[' && section === 'test' ? {} : null;
      if (test) tests.push(test);
    } else {
      if (section === 'package' && /^\s*autotests\s*=\s*false\b/.test(line)) autoTests = false;
      const field = /^\s*(name|path)\s*=\s*["']([^"']+)["']/.exec(line);
      if (field && test) test[field[1]] = field[2];
      else if (field && (section === 'package' || section === 'lib')) fields.set(`${section}.${field[1]}`, field[2]);
    }
  }
  const name = (fields.get('lib.name') || fields.get('package.name') || '').replace(/-/g, '_');
  const entry = path.join(dir, fields.get('lib.path') || 'src/lib.rs');
  const explicit = tests.flatMap((target) => target.path ? [path.join(dir, target.path)] : target.name ?
    [path.join(dir, 'tests', `${target.name}.rs`), path.join(dir, 'tests', target.name, 'main.rs')] : []);
  return { dir, name, autoTests, explicit: explicit.filter((p) => ctx.headFiles.has(p)),
    lib: ctx.headFiles.has(entry) ? prove(items(ctx, entry, name, null)) : null };
}

function rustTestHelpers(ctx) {
  const packages = new Map(), units = new Map(), targets = new Map();
  const conventional = /^tests\/(?:[^/]+\.rs|[^/]+\/main\.rs)$/;
  let auto;
  function unit(entry, pkg, unknownRoot = false) {
    if (!units.has(entry)) units.set(entry, prove(items(ctx, entry, pkg?.name, pkg?.lib, unknownRoot)));
    return units.get(entry);
  }
  function members(pkg, manifest) {
    if (!auto) {
      // Nested modules can be included by unrelated targets with #[path]. Enumerate the
      // possible Cargo entry points once, then follow each target's actual mod declarations.
      auto = new Map();
      for (const file of ctx.headFiles) {
        if (!/(?:^|\/)tests\/(?:[^/]+\.rs|[^/]+\/main\.rs)$/.test(file)) continue;
        const owner = manifestOf(file, ctx.headFiles);
        if (!owner || !conventional.test(path.relative(path.dirname(owner), file))) continue;
        if (!auto.has(owner)) auto.set(owner, []);
        auto.get(owner).push(file);
      }
    }
    if (!pkg.members) {
      pkg.members = new Map();
      const entries = new Set([...pkg.explicit, ...(pkg.autoTests ? auto.get(manifest) || [] : [])]);
      for (const entry of entries) {
        const target = unit(entry, pkg);
        for (const file of target.byFile.keys()) {
          if (!pkg.members.has(file)) pkg.members.set(file, []);
          pkg.members.get(file).push(target);
        }
      }
    }
    return pkg.members;
  }
  function owners(file) {
    const manifest = manifestOf(file, ctx.headFiles);
    if (!manifest) return [unit(file)];
    if (!packages.has(manifest)) packages.set(manifest, packageTargets(ctx, manifest));
    const pkg = packages.get(manifest), relative = path.relative(pkg.dir, file);
    if (pkg.lib?.byFile.has(file)) return [pkg.lib];
    if (pkg.explicit.includes(file) || (pkg.autoTests && conventional.test(relative))) return [unit(file, pkg)];
    return members(pkg, manifest).get(file) || [unit(file, pkg, true)];
  }
  return (file, line) => {
    if (!targets.has(file)) targets.set(file, owners(file));
    const outcomes = targets.get(file).map((target) => {
      const fn = target.byFile.get(file)?.get(line);
      if (!fn) return null;
      if (fn.proven || fn.handlesError) return true;
      return fn.needsReview ? null : false;
    });
    return outcomes.includes(false) ? false : outcomes.includes(null) ? null : true;
  };
}

module.exports = { rustTestHelpers };
