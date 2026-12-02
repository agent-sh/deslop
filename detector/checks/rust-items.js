'use strict';

const IDENT = /^[A-Za-z_]\w*$/;

// Keep literals as single tokens and pair delimiters once. Both item collection and test
// analysis then agree on body boundaries, including braces in raw strings and nested comments.
function rustTokens(source) {
  const token = /\/\*|\/\/[^\n]*|(?:b?r|cr)(#*)"[\s\S]*?"\1|(?:b|c)?"(?:\\[\s\S]|[^"\\])*"|b?'(?:\\(?:u\{[\da-fA-F]+\}|x[\da-fA-F]{2}|.)|[^\\'\n])'|(?:r#)?[A-Za-z_]\w*|::|->|=>|\|\||\n|[^\s]/g;
  const words = [], lines = [], pairs = [], stack = [];
  let match, line = 1;
  while ((match = token.exec(source))) {
    let word = match[0];
    if (word === '/*') {
      const delimiter = /\/\*|\*\//g;
      delimiter.lastIndex = token.lastIndex;
      let level = 1, part;
      while (level && (part = delimiter.exec(source))) level += part[0] === '/*' ? 1 : -1;
      token.lastIndex = level ? source.length : delimiter.lastIndex;
      word = source.slice(match.index, token.lastIndex);
    }
    if (word !== '\n' && !word.startsWith('//') && !word.startsWith('/*')) {
      const i = words.length;
      words.push(/^r#[A-Za-z_]/.test(word) ? word.slice(2) : word);
      lines.push(line);
      if (word === '(' || word === '[' || word === '{') stack.push(i);
      if (word === ')' || word === ']' || word === '}') {
        const open = stack.pop();
        if (open !== undefined) { pairs[open] = i; pairs[i] = open; }
      }
    }
    if (word.includes('\n')) line += word.split('\n').length - 1;
  }
  return { words, lines, pairs };
}

function afterAngles(src, i, end) {
  if (src.words[i] !== '<') return i;
  let depth = 1;
  for (i++; i < end; i++) {
    if (src.words[i] === '<') depth++;
    else if (src.words[i] === '>' && --depth === 0) return i + 1;
    else if (src.pairs[i] > i) i = src.pairs[i];
  }
  return end;
}

function pathAt(words, i) {
  const names = [];
  while (IDENT.test(words[i] || '')) {
    names.push(words[i++]);
    if (words[i] !== '::' || !IDENT.test(words[i + 1] || '')) break;
    i++;
  }
  return { names, end: i };
}

function typeAt(words, i) {
  if (words[i] === '&') i++;
  if (words[i] === "'") i += 2;
  if (words[i] === 'mut') i++;
  return pathAt(words, i).names;
}

// Items end at a body or a top-level semicolon. Array lengths, const generics and
// function-type parameters can contain the same delimiters inside brackets or parentheses.
function itemEnd(src, i, end) {
  for (; i < end; i++) {
    if (src.words[i] === '{' || src.words[i] === ';') break;
    if (src.words[i] === '<') i = afterAngles(src, i, end) - 1;
    else if (src.pairs[i] > i) i = src.pairs[i];
  }
  return i;
}

function functionAt(src, i, end) {
  const { words, lines, pairs } = src;
  if (!IDENT.test(words[i + 1] || '')) return null;
  const args = afterAngles(src, i + 2, end);
  if (words[args] !== '(' || pairs[args] === undefined) return null;
  const body = itemEnd(src, pairs[args] + 1, end);
  if (words[body] !== '{' || pairs[body] === undefined) return null;
  const returns = words[pairs[args] + 1] === '->' ? typeAt(words, pairs[args] + 2) : [];
  let qualifier = i - 1;
  while (words[qualifier] === 'unsafe' || words[qualifier] === 'extern' || words[qualifier]?.startsWith('"')) qualifier--;
  return { src, name: words[i + 1], line: lines[i], args, body, end: pairs[body], returns, isAsync: words[qualifier] === 'async' };
}

// Flatten imports such as crate::outer::{self, Type as Local, inner::{one, two}}.
function imports(words, start, end, add) {
  let i = start;
  function tree(prefix) {
    const names = [...prefix];
    while (i < end) {
      const word = words[i++];
      if (word === '{') {
        while (i < end && words[i] !== '}') {
          tree(names);
          if (words[i] !== ',') break;
          i++;
        }
        if (words[i] === '}') i++;
        return;
      }
      if (word !== 'self' || !names.length) names.push(word);
      if (words[i] === '::') { i++; continue; }
      let alias = names.at(-1);
      if (words[i] === 'as') { alias = words[i + 1]; i += 2; }
      if (alias && names.length) add(alias, names);
      return;
    }
  }
  tree([]);
}

module.exports = { IDENT, rustTokens, afterAngles, pathAt, typeAt, itemEnd, functionAt, imports };
