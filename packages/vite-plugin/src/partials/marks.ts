import {parse} from '@babel/parser';
import traverseImport, {NodePath} from '@babel/traverse';
import type {
  BlockStatement,
  CallExpression,
  Comment,
  Expression,
  Node,
  Statement,
  SwitchCase,
} from '@babel/types';
import MagicString from 'magic-string';
import type {Plugin} from 'vite';

// `@babel/traverse` exports as ESM `default` under CJS interop — pick whichever
// shape Node actually hands us at runtime.
const traverse =
  (traverseImport as unknown as {default?: typeof traverseImport}).default ??
  traverseImport;

const SUPPORTED_EXTENSIONS = /\.(ts|tsx|js|jsx)(?:$|\?)/;
const MARK = '__mc_mark';
// Added to the first line instead of in front of it: the line numbers of the
// file have to stay what they are in the editor.
const IMPORT = `import {markStatement as ${MARK}} from '@motion-canvas/core'; `;
const HEADER_START = /^\s*-{3,}\s*/;
const HEADER_END = /\s*-{3,}\s*$/;

/**
 * Statements that declare something instead of doing something. Reaching
 * them says nothing about when their content runs.
 */
const DECLARATIONS = new Set([
  'FunctionDeclaration',
  'ClassDeclaration',
  'TSTypeAliasDeclaration',
  'TSInterfaceDeclaration',
  'TSEnumDeclaration',
  'TSDeclareFunction',
  'EmptyStatement',
]);

/**
 * Makes the timeline of a scene addressable by its code.
 *
 * @remarks
 * In a file that defines a scene, a call that records the current frame is
 * put in front of:
 * - every statement at the top level of the scene's generator function, so
 *   that a line of the scene can be asked for the moment it was reached;
 * - every statement, at any depth, that a `// --- … ---` comment stands in
 *   front of. The text of the comment names the section that starts there.
 *
 * The calls take no frame, so the animation is the same with and without
 * them.
 */
export function marksPlugin(): Plugin {
  return {
    name: 'motion-canvas:marks',
    enforce: 'pre',
    transform(code, id) {
      if (!SUPPORTED_EXTENSIONS.test(id)) return null;
      if (id.includes('/node_modules/')) return null;
      // Cheap pre-check before parsing.
      if (!code.includes('makeScene2D(')) return null;
      if (code.includes(MARK)) return null;

      let ast;
      try {
        ast = parse(code, {
          sourceType: 'module',
          plugins: ['typescript', 'jsx'],
          allowReturnOutsideFunction: true,
          errorRecovery: true,
        });
      } catch {
        return null;
      }

      const ms = new MagicString(code);
      const marked = new Set<Statement>();

      function markStatement(statement: Statement, always: boolean) {
        if (marked.has(statement)) return;
        if (DECLARATIONS.has(statement.type)) return;
        if (statement.start == null || !statement.loc) return;
        const header = findHeader(statement);
        if (!header && !always) return;

        const line = statement.loc.start.line;
        const args = [line, header?.line ?? line, statement.loc.end.line];
        const name = header ? `, ${JSON.stringify(header.name)}` : '';
        ms.appendLeft(statement.start, `${MARK}(${args.join(', ')}${name}); `);
        marked.add(statement);
      }

      traverse(ast, {
        CallExpression(path: NodePath<CallExpression>) {
          const callee = path.node.callee;
          if (callee.type !== 'Identifier' || callee.name !== 'makeScene2D') {
            return;
          }
          const body = findSceneBody(path.node.arguments[0]);
          body?.body.forEach(statement => markStatement(statement, true));
        },
        BlockStatement(path: NodePath<BlockStatement>) {
          path.node.body.forEach(statement => markStatement(statement, false));
        },
        SwitchCase(path: NodePath<SwitchCase>) {
          path.node.consequent.forEach(statement =>
            markStatement(statement, false),
          );
        },
      });

      if (marked.size === 0) return null;

      ms.prepend(IMPORT);
      return {
        code: ms.toString(),
        map: ms.generateMap({hires: true, source: id}),
      };
    },
  };
}

/**
 * Find the body of the generator function a scene is made of.
 *
 * @remarks
 * The function may be wrapped, as in `makeScene2D(voiced(function* () {}))`.
 */
function findSceneBody(node: Node | undefined): BlockStatement | null {
  if (!node) return null;
  if (
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  ) {
    return node.body.type === 'BlockStatement' ? node.body : null;
  }
  if (node.type === 'CallExpression') {
    for (const argument of node.arguments) {
      const body = findSceneBody(argument as Expression);
      if (body) return body;
    }
  }
  return null;
}

/**
 * Find the section comment in front of a statement.
 *
 * @remarks
 * It is the run of `//` lines that ends on the line before the statement and
 * starts, at some line of the run, with three dashes:
 *
 * ```ts
 * // --- The first of them lights up, and "chunk" stands over it. Then
 * //     the rest follow ---
 * yield* all(…);
 * ```
 */
function findHeader(statement: Statement): {name: string; line: number} | null {
  const comments = statement.leadingComments;
  if (!comments || !statement.loc) return null;

  const run: Comment[] = [];
  let next = statement.loc.start.line;
  for (let i = comments.length - 1; i >= 0; i--) {
    const comment = comments[i];
    if (
      comment.type !== 'CommentLine' ||
      !comment.loc ||
      comment.loc.end.line !== next - 1
    ) {
      break;
    }
    run.unshift(comment);
    next = comment.loc.start.line;
  }

  // The comment the section starts with is the last one that opens with
  // dashes: a run may hold the end of an earlier explanation.
  let start = -1;
  for (let i = run.length - 1; i >= 0; i--) {
    if (HEADER_START.test(run[i].value)) {
      start = i;
      break;
    }
  }
  if (start < 0) return null;

  const parts: string[] = [];
  for (let i = start; i < run.length; i++) {
    let text = run[i].value.trim();
    if (i === start) text = text.replace(HEADER_START, '');
    const closed = HEADER_END.test(text);
    parts.push(text.replace(HEADER_END, ''));
    // What follows the closing dashes is a note on the code.
    if (closed) break;
  }

  const name = parts.join(' ').replace(/\s+/g, ' ').trim();
  if (!name) return null;
  return {name, line: run[start].loc!.start.line};
}
