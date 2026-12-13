import type {MarkKind} from '../scenes/Marks';
import {useScene} from './useScene';

/**
 * Give the current moment of the scene a name.
 *
 * @remarks
 * Tools can then address the moment by that name, however the animations
 * before it are retimed. A mark takes no frame and does not change the
 * animation.
 *
 * Statements at the top level of a scene and `// --- … ---` comments are
 * marked on their own, so a call to this function is only needed for a moment
 * that neither of them names.
 *
 * @example
 * ```ts
 * yield* circle().scale(2, 1);
 * mark('grown');
 * ```
 *
 * @param name - The name of the mark.
 * @param kind - What the mark stands for.
 */
export function mark(name: string, kind: MarkKind = 'mark') {
  useScene().marks.add(kind, name);
}

/**
 * Mark the statement that is about to run.
 *
 * @remarks
 * Calls to this function are added to scene files by the Vite plugin. Outside
 * a scene it does nothing: a helper function that carries a section comment
 * may be called from anywhere.
 *
 * @param line - The line the statement starts on.
 * @param fromLine - The line its comment starts on, or `line`.
 * @param toLine - The line the statement ends on.
 * @param name - The text of its section comment, if it has one.
 *
 * @internal
 */
export function markStatement(
  line: number,
  fromLine: number,
  toLine: number,
  name?: string,
) {
  let scene;
  try {
    scene = useScene();
  } catch {
    return;
  }
  scene.marks.add(name === undefined ? 'statement' : 'section', name ?? null, {
    line,
    fromLine,
    toLine,
  });
}
