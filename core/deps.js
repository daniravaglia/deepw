import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

function inside(root, file) {
  const rel = relative(root, file);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep) && !rel.split(sep).includes('node_modules');
}

// Blank comments and strings without moving source positions. Keep literal values
// separately for syntaxes where the dependency itself is a quoted string.
function lex(text, ext) {
  const literals = new Map();
  const pattern = ext === '.py'
    ? /#[^\n]*|("""|'''|"|')(?:\\[\s\S]|(?!\1)[^\\])*(?:\1|$)/g
    : /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"""[\s\S]*?(?:"""|$)|`[^`]*`|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\.|[^'\\\n])+'/g;
  const code = text.replace(pattern, (token, ...args) => {
    const offset = args.at(-2);
    if (token[0] === '"' || token[0] === '`') literals.set(offset, token.slice(1, -1));
    return token.replace(/[^\n]/g, ' ');
  });
  return { code, literals };
}

const javascriptExtension = /^\.(?:[cm]?[jt]s|[jt]sx)$/;
export function supportsDependencies(path) {
  const ext = extname(path).toLowerCase();
  return javascriptExtension.test(ext) || /^\.(?:py|java|kts?|go|rs|c|cc|cpp|cxx|h|hh|hpp|hxx|ipp|cu|cuh)$/.test(ext);
}

export async function resolveDependencies(root, path, content, watch) {
  if (!content || !supportsDependencies(path)) return [];
  const ext = extname(path).toLowerCase();
  root = resolve(root);
  const source = resolve(root, path);
  if (!inside(root, source)) return [];
  const dir = dirname(source);
  const physicalRoot = await realpath(root);
  const edges = new Map();
  const starts = [0];
  for (let i = content.indexOf('\n'); i !== -1; i = content.indexOf('\n', i + 1)) starts.push(i + 1);
  function lineAt(index) {
    let lo = 0, hi = starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (starts[mid] <= index) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  async function local(file, directory = false) {
    if (!inside(root, file) || file.includes('\0')) return false;
    if (!directory) watch?.file(file);
    try {
      const info = await stat(file);
      return (directory ? info.isDirectory() : info.isFile()) && inside(physicalRoot, await realpath(file));
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP', 'ENAMETOOLONG'].includes(error.code)) return false;
      throw error;
    }
  }
  async function add(file, index, kind = 'import') {
    if (!await local(file)) return false;
    const target = relative(root, file).split(sep).join('/');
    if (file !== source && !edges.has(target)) edges.set(target, { source: path, target, line: lineAt(index), kind });
    return true;
  }
  async function ancestor(name) {
    for (let base = dir; inside(root, base); base = dirname(base)) {
      const file = join(base, name);
      if (await local(file)) return file;
      if (base === root) break;
    }
  }
  async function files(base, pattern) {
    if (inside(root, base)) watch?.directory(base, pattern);
    if (!await local(base, true)) return [];
    const entries = await readdir(base, { withFileTypes: true });
    return entries.filter(e => e.isFile() && pattern.test(e.name)).map(e => join(base, e.name));
  }
  const ctx = { root, dir, source, ext, content, add, files, local, ancestor, watch };
  if (javascriptExtension.test(ext)) await javascript(ctx);
  else {
    const { code, literals } = lex(content, ext);
    if (ext === '.py') await python(ctx, code);
    else if (['.java', '.kt', '.kts'].includes(ext)) await jvm(ctx, code);
    else if (ext === '.go') await go(ctx, code, literals);
    else if (ext === '.rs') await rust(ctx, code);
    else {
      for (const match of code.matchAll(/^[ \t]*#[ \t]*include\b/gm)) {
        const offset = match.index + match[0].length;
        const literal = /^[ \t]*(?:"([^"\n]+)"|<([^>\n]+)>)/.exec(content.slice(offset));
        if (!literal) continue;
        const name = literal[1] || literal[2];
        if (literal[1] && await add(resolve(dir, name), match.index, 'include')) continue;
        for (const base of [root, join(root, 'include')]) {
          if (await add(resolve(base, name), match.index, 'include')) break;
        }
      }
    }
  }
  return [...edges.values()];
}

async function javascript({ root, source, content, ancestor, add, watch }) {
  const { default: ts } = await import('../node_modules/typescript/lib/typescript.js');
  const tree = ts.createSourceFile(source, content, ts.ScriptTarget.Latest);
  const imports = new Map();
  function visit(node) {
    let spec;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) spec = node.moduleSpecifier;
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) spec = node.moduleReference.expression;
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) spec = node.argument.literal;
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === 'require' && node.arguments.length === 1))) spec = node.arguments[0];
    if (spec && ts.isStringLiteralLike(spec) && !imports.has(spec.text)) imports.set(spec.text, node.getStart(tree));
    ts.forEachChild(node, visit);
  }
  visit(tree);
  if (!imports.size) return;
  const options = { moduleResolution: ts.ModuleResolutionKind.Bundler, allowJs: true, resolveJsonModule: true };
  const config = await ancestor('tsconfig.json') || await ancestor('jsconfig.json');
  if (config) {
    watch?.content(config);
    const raw = ts.readConfigFile(config, ts.sys.readFile).config?.compilerOptions;
    if (raw?.paths || raw?.baseUrl) {
      const { options: configured } = ts.convertCompilerOptionsFromJson(raw, dirname(config));
      options.paths = configured.paths;
      options.pathsBasePath = dirname(config);
      options.baseUrl = configured.baseUrl;
    }
  }
  const host = {
    fileExists(file) {
      if (!inside(root, file)) return false;
      watch?.file(file);
      return ts.sys.fileExists(file);
    },
    directoryExists(dir) {
      if (!inside(root, dir)) return false;
      if (ts.sys.directoryExists(dir)) return true;
      // TypeScript skips probing individual files beneath missing directories.
      watch?.missing(dir);
      return false;
    },
    readFile(file) {
      if (!inside(root, file)) return;
      watch?.content(file);
      return ts.sys.readFile(file);
    },
  };
  for (const [name, index] of imports) {
    if (name.includes('\0') || (!name.startsWith('.') && !options.baseUrl && !options.paths)) continue;
    const module = ts.resolveModuleName(name, source, options, host).resolvedModule;
    if (module) await add(module.resolvedFileName, index);
    else if (name.startsWith('.')) await add(resolve(dirname(source), name), index);
  }
}

async function python({ root, dir, add }, code) {
  async function module(name, index) {
    const dots = /^\.*/.exec(name)[0].length;
    const tail = name.slice(dots).replaceAll('.', '/');
    const bases = dots ? [resolve(dir, '../'.repeat(dots - 1))] : [root, join(root, 'src')];
    for (const base of bases) {
      const file = join(base, tail);
      if (await add(join(file, '__init__.py'), index) || (tail && await add(file + '.py', index))) return;
    }
  }
  for (const match of code.matchAll(/(?:^|;)[ \t]*(?:from\s+([.\w]+)\s+)?import\s+(\([^)]*\)|[^;\n]+)/gm)) {
    const [, prefix, list] = match;
    if (prefix) await module(prefix, match.index);
    for (const part of list.replace(/[()]/g, '').split(',')) {
      const name = part.trim().split(/\s/)[0];
      if (!name || name === '*') continue;
      await module(prefix ? prefix + (prefix.endsWith('.') ? '' : '.') + name : name, match.index);
    }
  }
}

// Package paths narrow the search; actual declarations, not filenames, identify owners.
async function jvm({ root, dir, files, add }, code) {
  const packageName = text => /^[ \t]*package\s+([\w.]+)/m.exec(text)?.[1] || '';
  const pkg = packageName(code);
  const bases = new Set([root]);
  if (!pkg || dir.endsWith(sep + pkg.replaceAll('.', sep))) bases.add(resolve(dir, '../'.repeat(pkg ? pkg.split('.').length : 0)));
  for (const base of [...bases]) {
    if (['java', 'kotlin'].includes(basename(base))) {
      bases.add(join(dirname(base), 'java'));
      bases.add(join(dirname(base), 'kotlin'));
    }
  }
  const packages = new Map();
  async function owners(name) {
    if (packages.has(name)) return packages.get(name);
    const found = new Map();
    for (const base of bases) {
      for (const file of await files(join(base, name.replaceAll('.', sep)), /\.(java|kt)$/)) {
        const text = lex(await readFile(file, 'utf8'), extname(file)).code;
        if (packageName(text) !== name) continue;
        let depth = 0;
        for (const m of text.matchAll(/[{}]|\b(?:class|interface|object|record|enum|typealias|fun|val|var)\s+([\w$]+)/g)) {
          if (m[0] === '{') depth++;
          else if (m[0] === '}') depth--;
          else if (!depth) found.set(m[1], found.has(m[1]) ? null : file);
        }
      }
    }
    packages.set(name, found);
    return found;
  }
  const visible = new Set([pkg]);
  const imported = new Set();
  const imports = /\bimport\s+(?:static\s+)?([\w$.]+(?:\*)?)(?:\s+as\s+(\w+))?/g;
  const body = code.replace(imports, str => ' '.repeat(str.length));
  for (const m of code.matchAll(imports)) {
    const parts = m[1].split('.');
    if (parts.at(-1) === '*') visible.add(parts.slice(0, -1).join('.'));
    else imported.add(m[2] || parts.at(-1));
    while (parts.length > 1) {
      const symbol = parts.pop();
      const file = (await owners(parts.join('.'))).get(symbol);
      if (file) { await add(file, m.index); break; }
    }
  }
  const scopes = await Promise.all([...visible].map(owners));
  for (const m of body.matchAll(/(?<![.\w])([A-Z]\w*)\b/g)) {
    const name = m[1];
    if (imported.has(name)) continue;
    imported.add(name);
    const matches = scopes.filter(scope => scope.has(name));
    if (matches.length === 1 && matches[0].get(name)) await add(matches[0].get(name), m.index, 'reference');
  }
}

async function go({ ancestor, files, add, watch }, code, literals) {
  const manifest = await ancestor('go.mod');
  if (!manifest) return;
  watch?.content(manifest);
  const module = /^\s*module\s+"?([^"\s]+)/m.exec(await readFile(manifest, 'utf8'))?.[1];
  if (!module) return;
  for (const m of code.matchAll(/\bimport[ \t]*(?:\([^)]*\)|[^;\n]*)/g)) {
    for (const [offset, name] of literals) {
      if (offset < m.index || offset >= m.index + m[0].length || (name !== module && !name.startsWith(module + '/'))) continue;
      const base = join(dirname(manifest), name.slice(module.length));
      const alias = code.slice(m.index + 6, offset).split(/[\n(;]/).at(-1).trim();
      const sources = await files(base, /^(?![._])(?!.*_test\.go$).*\.go$/);
      for (const file of sources) {
        const text = lex(await readFile(file, 'utf8'), '.go').code;
        const pkg = /^\s*package\s+(\w+)/m.exec(text)?.[1];
        if (!pkg || pkg === 'main') continue;
        if (sources.length === 1) { await add(file, offset); continue; }
        const symbols = new Set(Array.from(text.matchAll(/^(?:func|type|var|const)\s+([A-Z]\w*)/gm), item => item[1]));
        for (const ref of code.matchAll(/\b(\w+)\.([A-Z]\w*)/g)) {
          if (ref[1] === (alias || pkg) && symbols.has(ref[2])) { await add(file, ref.index, 'reference'); break; }
        }
      }
    }
  }
}

async function rust({ root, dir, source, ancestor, local, add }, code) {
  const base = /^(?:main|lib|mod)\.rs$/.test(basename(source)) ? dir : join(dir, basename(source, '.rs'));
  async function module(path, index) {
    const flat = path + '.rs', nested = join(path, 'mod.rs');
    const a = await local(flat), b = await local(nested);
    if (a === b) return false;
    return add(a ? flat : nested, index);
  }
  for (const m of code.matchAll(/\bmod\s+(\w+)\s*;/g)) await module(join(base, m[1]), m.index);
  const manifest = await ancestor('Cargo.toml');
  const entry = !manifest && (await ancestor('lib.rs') || await ancestor('main.rs'));
  const crateDir = manifest ? join(dirname(manifest), 'src') : entry ? dirname(entry) : root;
  for (const m of code.matchAll(/\buse\s+((?:\w+::)+)(\w+|\*|\{)/g)) {
    const parts = m[1].split('::').slice(0, -1);
    let parent = crateDir;
    if (parts[0] === 'crate') parts.shift();
    else if (parts[0] === 'self') { parent = base; parts.shift(); }
    else if (parts[0] === 'super') {
      parent = base;
      while (parts[0] === 'super') { parts.shift(); parent = dirname(parent); }
    }
    if (/^\w+$/.test(m[2])) parts.push(m[2]);
    if (!parts.length || await module(join(parent, ...parts), m.index)) continue;
    // The final component can be an item exported by the containing module.
    if (/^\w+$/.test(m[2]) && parts.length > 1) await module(join(parent, ...parts.slice(0, -1)), m.index);
  }
}
