import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

/**
 * Static guard for React error #310 ("rendered more hooks than during the
 * previous render") — a WHITE-SCREEN class bug. It happens when a hook is
 * called AFTER a component-body early return: on the render where the branch
 * is taken, the hook count is lower, and React throws when the branch flips.
 *
 * We caught two of these live (MessageBody's `if (streaming) return` before
 * its useMemos; DocumentView's `useState` after `if (!document) return`).
 * This recursively walks `src/sidepanel/components` (including all
 * subdirectories) plus `src/sidepanel/App.tsx` using the TypeScript AST and
 * fails if any hook call appears after a body-level return.
 */

const BUILTIN_HOOKS = new Set([
  'useState', 'useEffect', 'useMemo', 'useCallback', 'useRef', 'useReducer',
  'useLayoutEffect', 'useContext', 'useImperativeHandle', 'useTransition',
  'useDeferredValue', 'useSyncExternalStore', 'useId',
]);

interface Violation { file: string; line: number; hook: string; returnLine: number }

function getHookCallName(node: ts.Node): string | null {
  if (!ts.isCallExpression(node)) return null;
  const expr = node.expression;
  if (ts.isIdentifier(expr) && (BUILTIN_HOOKS.has(expr.text) || /^use[A-Z]/.test(expr.text))) {
    return expr.text;
  }
  if (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    expr.expression.text === 'React' &&
    BUILTIN_HOOKS.has(expr.name.text)
  ) {
    return expr.name.text;
  }
  return null;
}

function hasDirectReturn(stmt: ts.Statement): boolean {
  if (ts.isReturnStatement(stmt)) return true;
  if (ts.isIfStatement(stmt)) {
    return hasDirectReturn(stmt.thenStatement) || (stmt.elseStatement ? hasDirectReturn(stmt.elseStatement) : false);
  }
  if (ts.isBlock(stmt)) return stmt.statements.some(hasDirectReturn);
  if (ts.isTryStatement(stmt)) {
    return (
      hasDirectReturn(stmt.tryBlock) ||
      (stmt.catchClause ? hasDirectReturn(stmt.catchClause.block) : false) ||
      (stmt.finallyBlock ? hasDirectReturn(stmt.finallyBlock) : false)
    );
  }
  if (ts.isSwitchStatement(stmt)) {
    return stmt.caseBlock.clauses.some(clause => clause.statements.some(hasDirectReturn));
  }
  return false;
}

function collectHookCalls(node: ts.Node, sf: ts.SourceFile, out: Array<{ hook: string; line: number }>): void {
  const hook = getHookCallName(node);
  if (hook) {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    out.push({ hook, line });
  }
  // Nested functions (callbacks, useMemo factories, JSX handlers) have their own scope.
  if (ts.isFunctionLike(node)) return;
  ts.forEachChild(node, child => collectHookCalls(child, sf, out));
}

function unwrapComponentFunction(expr: ts.Expression): ts.ArrowFunction | ts.FunctionExpression | null {
  if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) return expr;
  if (ts.isCallExpression(expr) && expr.arguments.length > 0) {
    const first = expr.arguments[0];
    if (ts.isArrowFunction(first) || ts.isFunctionExpression(first)) return first;
  }
  return null;
}

function scanComponentBody(
  body: ts.ConciseBody | undefined,
  sf: ts.SourceFile,
  rel: string,
  out: Violation[],
): void {
  if (!body || !ts.isBlock(body)) return;
  let returnLine = -1;
  for (const stmt of body.statements) {
    if (returnLine !== -1) {
      const hooks: Array<{ hook: string; line: number }> = [];
      collectHookCalls(stmt, sf, hooks);
      for (const h of hooks) out.push({ file: rel, line: h.line, hook: h.hook, returnLine });
    }
    if (returnLine === -1 && hasDirectReturn(stmt)) {
      returnLine = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
    }
  }
}

function scanSource(source: string, rel: string): Violation[] {
  const sf = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: Violation[] = [];

  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name && /^[A-Z]/.test(stmt.name.text)) {
      scanComponentBody(stmt.body, sf, rel, out);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && /^[A-Z]/.test(decl.name.text) && decl.initializer) {
          const fn = unwrapComponentFunction(decl.initializer);
          if (fn) scanComponentBody(fn.body, sf, rel, out);
        }
      }
    }
  }
  return out;
}

function scanFile(path: string, rel: string): Violation[] {
  return scanSource(readFileSync(path, 'utf8'), rel);
}

function collectTsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsxFiles(full));
    else if (entry.name.endsWith('.tsx')) out.push(full);
  }
  return out.sort();
}

describe('React hook-order guard (no hooks after a component early return)', () => {
  const sidepanelDir = join(dirname(fileURLToPath(import.meta.url)), '..');
  const componentFiles = collectTsxFiles(join(sidepanelDir, 'components'));
  const files = [join(sidepanelDir, 'App.tsx'), ...componentFiles];
  const relFiles = files.map(f => relative(sidepanelDir, f).replace(/\\/g, '/'));

  it('recursively scans App.tsx and nested component subdirectories', () => {
    expect(relFiles.length).toBeGreaterThanOrEqual(50);
    expect(relFiles).toContain('App.tsx');
    expect(relFiles).toContain('components/chat/MarkdownMessage.tsx');
    expect(relFiles).toContain('components/chat/ChatTimelineExtras.tsx');
    expect(relFiles).toContain('components/views/DocumentMarkdown.tsx');
    expect(relFiles).toContain('components/views/DocumentChrome.tsx');
  });

  it('detects hooks after early returns in multiline React.FC and custom hooks', () => {
    const bad = `
      export const Broken: React.FC<{
        open: boolean;
        onClose: () => void;
      }> = ({ open, onClose }) => {
        if (!open) return null;
        const [x] = useState(0);
        useCustomHook(onClose);
        return <div>{x}</div>;
      };
    `;
    const violations = scanSource(bad, 'Broken.tsx');
    expect(violations.map(v => v.hook)).toEqual(['useState', 'useCustomHook']);
  });

  it('allows hooks before early returns and returns inside nested callbacks', () => {
    const good = `
      export const Clean: React.FC<{ show: boolean }> = ({ show }) => {
        const [n, setN] = useState(0);
        const onClick = () => { if (!show) return; setN(1); };
        useEffect(() => { if (!show) return; }, [show]);
        if (!show) return null;
        return <button onClick={onClick}>{n}</button>;
      };
    `;
    expect(scanSource(good, 'Clean.tsx')).toEqual([]);
  });

  for (let i = 0; i < files.length; i++) {
    const abs = files[i];
    const rel = relFiles[i];
    it(`${rel} calls no hook after a body-level return`, () => {
      const violations = scanFile(abs, rel);
      expect(
        violations,
        violations.map(v => `${v.file}:${v.line} — ${v.hook}() after return on line ${v.returnLine}`).join('\n')
      ).toEqual([]);
    });
  }
});
