'use strict';

const path = require('node:path').posix;

// Remove literals and comments before looking for calls or matching braces.
// Rust block comments nest, and a raw string may use several hash delimiters.
function codeOnly(source) {
  const tokens = /\/\*|\/\/[^\n]*|(?:b?r|cr)(#*)"(?:[\s\S]*?)"\1|(?:b|c)?"(?:\\[\s\S]|[^"\\])*"|b?'(?:\\(?:u\{[0-9a-fA-F]+\}|x[0-9a-fA-F]{2}|.)|[^\\'\n])'/g;
  let out = '', edge = 0, token;
  while ((token = tokens.exec(source)) !== null) {
    out += source.slice(edge, token.index) + ' ';
    if (token[0] === '/*') {
      const delimiters = /\/\*|\*\//g;
      delimiters.lastIndex = tokens.lastIndex;
      let depth = 1, part;
      while (depth && (part = delimiters.exec(source)) !== null) {
        depth += part[0] === '/*' ? 1 : -1;
      }
      tokens.lastIndex = depth ? source.length : delimiters.lastIndex;
    }
    edge = tokens.lastIndex;
  }
  return out + source.slice(edge);
}

function functionBodies(source) {
  const code = codeOnly(source);
  const signature = /\bfn\s+(?:r#)?([A-Za-z_]\w*)\b[^;{}]*\{/g;
  const result = [];
  for (const match of code.matchAll(signature)) {
    const start = match.index + match[0].length;
    let depth = 1, end = start;
    while (end < code.length && depth > 0) {
      if (code[end] === '{') depth++;
      else if (code[end] === '}') depth--;
      end++;
    }
    if (depth === 0) result.push([match[1], code.slice(start, end - 1)]);
  }
  return result;
}

function calls(code) {
  return [...code.matchAll(/\b(?:r#)?([A-Za-z_]\w*)\s*(?:::\s*<[^;{}()]*>)?\s*\(/g)].map((match) => match[1]);
}

function crateRoot(file, files) {
  let dir = path.dirname(file);
  for (;;) {
    if (files.has(path.join(dir, 'Cargo.toml'))) return dir;
    if (dir === '.') return null;
    dir = path.dirname(dir);
  }
}

function rustTestHelpers(ctx, asserts) {
  const roots = new Map();
  const rootsByFile = new Map();
  function rootOf(file) {
    if (!rootsByFile.has(file)) rootsByFile.set(file, crateRoot(file, ctx.headFiles));
    return rootsByFile.get(file);
  }
  function index(root) {
    const files = [...ctx.headFiles].filter((f) => f.endsWith('.rs') && rootOf(f) === root &&
      !['vendor', 'lock', 'binary'].includes(ctx.kindOf(f)));
    const definitions = new Map(), proven = new Set();
    for (let i = 0; i < files.length; i += 256) {
      for (const source of ctx.headReader.readMany(files.slice(i, i + 256))) {
        if (source === null) continue;
        for (const [name, text] of functionBodies(source)) {
          if (!definitions.has(name)) definitions.set(name, []);
          definitions.get(name).push({ direct: asserts.test(text), calls: calls(text) });
        }
      }
    }
    // An unresolved receiver can refer to multiple methods of the same name.
    // Suppress a finding only when every matching definition can fail.
    let previous;
    do {
      previous = proven.size;
      for (const [name, choices] of definitions) {
        if (!proven.has(name) && choices.every((d) => d.direct || d.calls.some((c) => proven.has(c)))) proven.add(name);
      }
    } while (proven.size !== previous);
    return proven;
  }
  return (file, test) => {
    const root = rootOf(file), names = calls(codeOnly(test).replace(/^[^{]*\{/, ''));
    if (root === null || names.length === 0) return false;
    if (!roots.has(root)) roots.set(root, index(root));
    return names.some((name) => roots.get(root).has(name));
  };
}

module.exports = { rustTestHelpers };
