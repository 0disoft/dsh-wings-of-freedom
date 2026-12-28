/**
 * Inline the Node-testable client model and view modules into client.js.
 *
 * The host module loader only accepts the single client.js module and its
 * factory's React require, so focused model modules and relative-import view
 * sources are bundled between markers instead of being imported at runtime.
 * Run `npm run build:client` after client source changes; `--check` verifies
 * the checked-in bundle is current.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const clientPath = path.join(root, 'client.js');
const startMarker = '    // <client-model>\n';
const endMarker = '    // </client-model>';
const viewStartMarker = '    // <client-views>\n';
const viewEndMarker = '    // </client-views>';
export const CLIENT_MODEL_MODULES = ['client-i18n.js', 'client-api.js', 'client-selectors.js', 'client-actions.js'];
/** Languages embedded in client.js; others are loaded from the host's /i18n route. */
export const EMBEDDED_I18N_LANGS = ['en'];
export const EMBEDDED_SCENE_LANGS = [];
export const CLIENT_VIEW_MODULES = ['client-views/shared.js', 'client-views/requests.js', 'client-views/control.js', 'client-views/research.js'];

const stripModuleSyntax = (source) => source
  .replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '')
  .replace(/^\s*export\s+\{[^}]*\}\s*(?:from\s+['"][^'"]+['"])?;?\s*$/gm, '')
  .replace(/^export\s+(?=(?:async\s+)?function|const|let|var|class)/gm, '')
  .trim();

/** Compact embedded STR dictionaries into shared key/value tables; other languages load at runtime. */
export async function compactI18nSource(source, projectRoot = root) {
  const start = source.indexOf('export const STR = {');
  const scenesStart = source.indexOf('export const SCENES = {', start);
  const scenesEnd = source.indexOf('export const SCOPE_TEMPLATE', scenesStart);
  if (start < 0 || scenesStart < 0 || scenesEnd < 0) throw new Error('client-i18n.js STR block is missing');
  const { STR, SCENES } = await import(pathToFileURL(path.join(projectRoot, 'lib', 'client-i18n.js')).href);
  const keys = Object.keys(STR.en ?? {});
  for (const lang of Object.keys(STR)) {
    for (const key of Object.keys(STR[lang] ?? {})) if (!keys.includes(key)) keys.push(key);
  }
  const embedded = Object.keys(STR).filter((lang) => EMBEDDED_I18N_LANGS.includes(lang));
  const values = Object.fromEntries(embedded.map((lang) => [lang, keys.map((key) => STR[lang]?.[key])]));
  const table = (lang) => {
    const rows = values[lang].map((value) => String(value ?? '').replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${'));
    if (rows.some((row) => row.includes('~'))) throw new Error('embedded i18n value contains the table delimiter');
    return `${lang}: \`${rows.join('~')}\`.split('~')`;
  };
  const compact = [
    'export const STR = (() => {',
    `  const keys = ${JSON.stringify(keys)}`,
    `  const values = { ${embedded.map(table).join(', ')} }`,
    '  return Object.fromEntries(Object.entries(values).map(([lang, items]) => [lang, Object.fromEntries(keys.map((key, index) => [key, items[index]]))]))',
    '})()',
    '',
  ].join('\n');
  const q = (value) => `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  const sceneLines = ['export const SCENES = {'];
  for (const lang of EMBEDDED_SCENE_LANGS) {
    if (!Array.isArray(SCENES[lang])) continue;
    sceneLines.push(`  ${lang}: [`);
    for (const row of SCENES[lang]) sceneLines.push(`    [${q(row[0])}, ${q(row[1])}],`);
    sceneLines.push('  ],');
  }
  sceneLines.push('}', '');
  return source.slice(0, start) + compact + sceneLines.join('\n') + '\n' + source.slice(scenesEnd);
}

/** Build the single-file client model from the focused lib/client-*.js modules. */
export async function bundleClientModel(projectRoot = root) {
  const parts = [];
  for (const name of CLIENT_MODEL_MODULES) {
    let source = await fs.readFile(path.join(projectRoot, 'lib', name), 'utf8');
    if (name === 'client-i18n.js') source = await compactI18nSource(source, projectRoot);
    parts.push(stripModuleSyntax(source));
  }
  return `${parts.join('\n\n')}\n`;
}

/** Statically resolve relative imports between lib/client-views modules. */
export async function bundleClientViews(projectRoot = root) {
  const libRoot = path.join(projectRoot, 'lib');
  const ordered = [];
  const state = new Map();
  const visit = async (relativePath) => {
    const absolute = path.resolve(libRoot, relativePath);
    const status = state.get(absolute);
    if (status === 'done') return;
    if (status === 'visiting') throw new Error(`circular client view import: ${relativePath}`);
    state.set(absolute, 'visiting');
    const source = await fs.readFile(absolute, 'utf8');
    const imports = [...source.matchAll(/^\s*import\s+[\s\S]*?from\s+['"](\.[^'"]+)['"];?/gm)].map((match) => match[1]);
    for (const specifier of imports) {
      const dependency = path.relative(libRoot, path.resolve(path.dirname(absolute), specifier));
      if (!dependency || dependency.startsWith('..') || !dependency.startsWith('client-views/')) {
        throw new Error(`client view import must stay inside lib/client-views: ${specifier}`);
      }
      await visit(dependency);
    }
    state.set(absolute, 'done');
    ordered.push(stripModuleSyntax(source));
  };
  for (const entry of CLIENT_VIEW_MODULES) await visit(entry);
  return `${ordered.join('\n\n')}\n`;
}

function indentModule(modelSource) {
  return modelSource
    .split('\n')
    .filter((line) => !/^\s*import\s/.test(line))
    .map((line) => line.replace(/^export\s+/, ''))
    .join('\n')
    .trimEnd()
    .split('\n')
    .map((line) => (line ? `    ${line}` : ''))
    .join('\n');
}

function inlineBetween(template, start, end, source, label) {
  const startIndex = template.indexOf(start);
  const endIndex = template.indexOf(end, startIndex + start.length);
  if (startIndex < 0 || endIndex < 0) throw new Error(`client.js ${label} markers are missing`);
  return `${template.slice(0, startIndex)}${start}${indentModule(source)}\n${end}${template.slice(endIndex + end.length)}`;
}

export function inlineClientModel(template, modelSource) {
  return inlineBetween(template, startMarker, endMarker, modelSource, 'model');
}

export function inlineClientViews(template, viewsSource) {
  return inlineBetween(template, viewStartMarker, viewEndMarker, viewsSource, 'view');
}

function skipQuoted(source, index, quote) {
  let cursor = index + 1;
  while (cursor < source.length) {
    if (source[cursor] === '\\') cursor += 2;
    else if (source[cursor] === quote) return cursor + 1;
    else cursor += 1;
  }
  return cursor;
}

function skipComment(source, index) {
  if (source[index] !== '/') return index;
  if (source[index + 1] === '/') {
    const end = source.indexOf('\n', index + 2);
    return end < 0 ? source.length : end;
  }
  if (source[index + 1] === '*') {
    const end = source.indexOf('*/', index + 2);
    return end < 0 ? source.length : end + 2;
  }
  return index;
}

function isRegexStart(prevChar, prevWord) {
  if (/^[=([{,;:!&|?+\-*%^~<>]$/.test(prevChar)) return true;
  return ['return', 'case', 'throw', 'in', 'of', 'delete', 'void', 'typeof', 'instanceof', 'new', 'else', 'do', 'yield', 'await'].includes(prevWord);
}

function skipRegex(source, index) {
  let cursor = index + 1;
  let inClass = false;
  while (cursor < source.length) {
    const char = source[cursor];
    if (char === '\\') { cursor += 2; continue; }
    if (char === '\n') return cursor;
    if (char === '[') inClass = true;
    else if (char === ']') inClass = false;
    else if (char === '/' && !inClass) {
      cursor += 1;
      while (cursor < source.length && /[a-z]/i.test(source[cursor])) cursor += 1;
      return cursor;
    }
    cursor += 1;
  }
  return cursor;
}

function readWord(source, index) {
  let cursor = index;
  while (cursor < source.length && /[A-Za-z0-9_$]/.test(source[cursor])) cursor += 1;
  return cursor;
}

function skipTemplateExpression(source, index) {
  let depth = 1;
  let cursor = index;
  let prevChar = '';
  let prevWord = '';
  while (cursor < source.length) {
    const char = source[cursor];
    if (/\s/.test(char)) { cursor += 1; continue; }
    if (char === '/' && (source[cursor + 1] === '/' || source[cursor + 1] === '*')) { cursor = skipComment(source, cursor); continue; }
    if (char === '/' && isRegexStart(prevChar, prevWord)) { cursor = skipRegex(source, cursor); prevChar = ')'; prevWord = ''; continue; }
    if (char === "'" || char === '"') { cursor = skipQuoted(source, cursor, char); prevChar = char; prevWord = ''; continue; }
    if (char === '`') { cursor = skipTemplate(source, cursor); prevChar = '`'; prevWord = ''; continue; }
    if (/[A-Za-z0-9_$]/.test(char)) { const end = readWord(source, cursor); prevWord = source.slice(cursor, end); prevChar = ''; cursor = end; continue; }
    if (char === '{') { depth += 1; prevChar = '{'; prevWord = ''; cursor += 1; continue; }
    if (char === '}') {
      depth -= 1;
      cursor += 1;
      prevChar = '}';
      prevWord = '';
      if (depth === 0) return cursor;
      continue;
    }
    prevChar = char;
    prevWord = '';
    cursor += 1;
  }
  return cursor;
}

function skipTemplate(source, index) {
  let cursor = index + 1;
  while (cursor < source.length) {
    const char = source[cursor];
    if (char === '\\') { cursor += 2; continue; }
    if (char === '`') return cursor + 1;
    if (char === '$' && source[cursor + 1] === '{') { cursor = skipTemplateExpression(source, cursor + 2); continue; }
    cursor += 1;
  }
  return cursor;
}

function stripComments(source, { keepMarkers = true } = {}) {
  let output = '';
  let cursor = 0;
  let prevChar = '';
  let prevWord = '';
  while (cursor < source.length) {
    const char = source[cursor];
    if (char === '/' && (source[cursor + 1] === '/' || source[cursor + 1] === '*')) {
      const end = skipComment(source, cursor);
      const comment = source.slice(cursor, end);
      const marker = keepMarkers && /^\/\/ <\/?client-(?:model|views)>/.test(comment);
      if (marker) output += comment;
      else output += comment.includes('\n') ? '\n' : ' ';
      cursor = end;
      continue;
    }
    if (char === '/' && isRegexStart(prevChar, prevWord)) {
      const end = skipRegex(source, cursor);
      output += source.slice(cursor, end);
      cursor = end;
      prevChar = ')';
      prevWord = '';
      continue;
    }
    if (char === "'" || char === '"') {
      const end = skipQuoted(source, cursor, char);
      output += source.slice(cursor, end);
      cursor = end;
      prevChar = char;
      prevWord = '';
      continue;
    }
    if (char === '`') {
      const end = skipTemplate(source, cursor);
      output += source.slice(cursor, end);
      cursor = end;
      prevChar = '`';
      prevWord = '';
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(char)) {
      const end = readWord(source, cursor);
      const word = source.slice(cursor, end);
      output += word;
      prevWord = word;
      prevChar = '';
      cursor = end;
      continue;
    }
    output += char;
    if (!/\s/.test(char)) {
      prevChar = char;
      prevWord = '';
    }
    cursor += 1;
  }
  return output;
}

const SPACE_AFTER = new Set([')', ']', '}', '(', '[', '{', ',', ';', ':', '=', '+', '-', '*', '/', '%', '<', '>', '!', '&', '|', '^', '?']);
const SPACE_BEFORE = new Set(['(', '[', '{', ')', ']', '}', ',', ';', ':', '=', '+', '-', '*', '/', '%', '<', '>', '!', '&', '|', '^', '?']);
const NEWLINE_SAFE_AFTER = new Set(['(', '[', '{', ',', ';', ':', '=', '?', '+', '-', '*', '&', '|', '!']);

function compactJsSpacing(source) {
  let output = '';
  let cursor = 0;
  let prevChar = '';
  let prevWord = '';
  let pendingSpace = false;
  while (cursor < source.length) {
    const char = source[cursor];
    if (/\s/.test(char)) {
      let end = cursor;
      let newline = false;
      while (end < source.length && /\s/.test(source[end])) {
        if (source[end] === '\n') newline = true;
        end += 1;
      }
      if (newline) {
        const nextChar = source[end] || '';
        const rest = source.slice(end).replace(/^\s+/, '');
        const isComment = rest.startsWith('//') || rest.startsWith('/*');
        const punctSafe = /^[,)\]}.;?:&|=]/.test(rest);
        if (!isComment && (punctSafe || (NEWLINE_SAFE_AFTER.has(prevChar) && nextChar !== '/'))) {
          pendingSpace = true;
        } else {
          output += '\n';
          prevChar = '\n';
          prevWord = '';
          pendingSpace = false;
        }
      } else {
        pendingSpace = true;
      }
      cursor = end;
      continue;
    }
    if (char === '/' && source[cursor + 1] === '/') {
      const end = source.indexOf('\n', cursor);
      const stop = end < 0 ? source.length : end;
      if (pendingSpace && !SPACE_AFTER.has(prevChar)) output += ' ';
      pendingSpace = false;
      output += source.slice(cursor, stop);
      cursor = stop;
      prevChar = '/';
      prevWord = '';
      continue;
    }
    let tokenEnd = cursor + 1;
    let token;
    if (char === '/' && isRegexStart(prevChar, prevWord)) tokenEnd = skipRegex(source, cursor);
    else if (char === "'" || char === '"') tokenEnd = skipQuoted(source, cursor, char);
    else if (char === '`') tokenEnd = skipTemplate(source, cursor);
    else if (/[A-Za-z0-9_$]/.test(char)) tokenEnd = readWord(source, cursor);
    token = source.slice(cursor, tokenEnd);
    if (pendingSpace) {
      const keep = (char === '/' && (prevChar === '/' || prevChar === '*'))
        || (prevChar === '/' && char === '*')
        || (char === prevChar && (char === '+' || char === '-'))
        || (prevChar === '?' && char === '.');
      if (keep || (!SPACE_AFTER.has(prevChar) && !SPACE_BEFORE.has(char))) output += ' ';
      pendingSpace = false;
    }
    output += token;
    if (/^[A-Za-z0-9_$]+$/.test(token)) {
      prevWord = token;
      prevChar = token[token.length - 1];
    } else if (token.length === 1) {
      prevChar = token;
      prevWord = '';
    } else {
      prevChar = token[token.length - 1];
      prevWord = '';
    }
    cursor = tokenEnd;
  }
  return output.replace(/\n\/\/ <(\/?)client-(model|views)>/g, '\n    // <$1client-$2>');
}

function compactCssTemplate(source) {
  const marker = 'const CSS = `';
  const index = source.indexOf(marker);
  if (index < 0) return source;
  const start = index + marker.length - 1;
  const end = skipTemplate(source, start);
  const body = source.slice(start + 1, end - 1);
  if (!body.includes('.wf-title{')) return source;
  const compact = body.replace(/\s+/g, ' ').trim();
  return source.slice(0, start + 1) + compact + source.slice(end - 1);
}

function templateRanges(source) {
  const ranges = [];
  let cursor = 0;
  let prevChar = '';
  let prevWord = '';
  while (cursor < source.length) {
    const char = source[cursor];
    if (/\s/.test(char)) { cursor += 1; continue; }
    if (char === '/' && (source[cursor + 1] === '/' || source[cursor + 1] === '*')) { cursor = skipComment(source, cursor); continue; }
    if (char === '/' && isRegexStart(prevChar, prevWord)) { cursor = skipRegex(source, cursor); prevChar = ')'; prevWord = ''; continue; }
    if (char === "'" || char === '"') { cursor = skipQuoted(source, cursor, char); prevChar = char; prevWord = ''; continue; }
    if (char === '`') {
      const end = skipTemplate(source, cursor);
      ranges.push([cursor, end]);
      cursor = end;
      prevChar = '`';
      prevWord = '';
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(char)) { const end = readWord(source, cursor); prevWord = source.slice(cursor, end); prevChar = ''; cursor = end; continue; }
    prevChar = char;
    prevWord = '';
    cursor += 1;
  }
  return ranges;
}

/** Remove indentation/blank lines outside template literals to shrink generated code safely. */
export function compactClientSource(source) {
  const stripped = stripComments(source);
  const ranges = templateRanges(stripped);
  const lines = stripped.split('\n');
  const output = [];
  let offset = 0;
  for (const line of lines) {
    const start = offset;
    offset += line.length + 1;
    const insideTemplate = ranges.some(([begin, end]) => start > begin && start < end);
    if (insideTemplate) {
      output.push(line.replace(/[ \t]+$/, ''));
      continue;
    }
    const trimmed = line.replace(/^[ \t]+/, '').replace(/[ \t]+$/, '');
    if (trimmed === '') continue;
    if (/^\/\/ <client-(?:model|views)>$/.test(trimmed) || /^\/\/ <\/client-(?:model|views)>$/.test(trimmed)) {
      output.push(line.replace(/[ \t]+$/, ''));
      continue;
    }
    output.push(trimmed);
  }
  let compact = compactJsSpacing(compactCssTemplate(output.join('\n')))
    .replace("const STR=(()=>{", 'const STR = (() => {')
    .replace('const SCENES={', 'const SCENES = {')
    .replace(/role:'/g, "role: '")
    .replace("id:'@0disoft/dsh-wings-of-freedom'", "id: '@0disoft/dsh-wings-of-freedom'")
    .replace('return()=>clearTimeout(timer)', 'return () => clearTimeout(timer)')
    .replace('4000*2**failures', '4000 * 2 ** failures');
  const sceneStart = compact.indexOf('const SCENES = {');
  const sceneEnd = compact.indexOf('const CSS=`', sceneStart);
  if (sceneStart >= 0 && sceneEnd > sceneStart) {
    compact = compact.slice(0, sceneStart) + compact.slice(sceneStart, sceneEnd).replaceAll(':[[', ':[\n[').replaceAll('],[', '],\n[') + compact.slice(sceneEnd);
  }
  return compact.endsWith('\n') ? compact : `${compact}\n`;
}

async function main() {
  const check = process.argv.includes('--check');
  const [template, model, views] = await Promise.all([
    fs.readFile(clientPath, 'utf8'),
    bundleClientModel(root),
    bundleClientViews(root),
  ]);
  const styleBlock = /const CSS\s*=\s*`[^`]*`/;
  if (!styleBlock.test(template)) throw new Error('Missing client CSS block');
  const next = compactClientSource(inlineClientViews(inlineClientModel(template, model), views));
  if (check) {
    if (next !== template) {
      console.error('client.js is out of date; run npm run build:client');
      process.exit(1);
    }
    console.log('client bundle is current');
    return;
  }
  await fs.writeFile(clientPath, next, 'utf8');
  console.log(`updated client.js (${Buffer.byteLength(next)} bytes)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
