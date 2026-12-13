import type {Scene} from './Scene';

/**
 * What put a mark on the timeline of a scene.
 *
 * @remarks
 * - `statement` - a top-level statement of the scene's generator function.
 * - `section` - a statement that a `// --- … ---` comment stands in front of.
 * - `mark` - a call to {@link mark}.
 * - `cue` - a mark that some other part of the code waited for, such as a
 *           word of the voiceover.
 * - `beat` - a mark left by code that predates marks.
 */
export type MarkKind = 'statement' | 'section' | 'mark' | 'cue' | 'beat';

/**
 * A point on the timeline of a scene that can be addressed by name or by the
 * line of code that was reached there.
 */
export interface Mark {
  kind: MarkKind;
  /**
   * The name of the mark. For a section it is the text of its comment,
   * statements have none.
   */
  name: string | null;
  /**
   * The frame at which the mark was first reached, counted from the first
   * frame of its scene.
   */
  frame: number;
  /**
   * The last frame at which it was reached. Differs from {@link frame} for a
   * mark inside a loop.
   */
  lastFrame: number;
  /**
   * How many times it was reached.
   */
  hits: number;
  /**
   * The line its statement starts on, for statements and sections.
   */
  line?: number;
  /**
   * The first line that belongs to it: the line its comment starts on, or
   * {@link line} if it has none.
   */
  fromLine?: number;
  /**
   * The line its statement ends on.
   */
  toLine?: number;
}

/**
 * Collects the marks of a scene.
 *
 * @remarks
 * Marks cost no frame and change nothing about the animation. Statements and
 * sections are marked by code that the Vite plugin adds to scene files,
 * everything else by {@link mark}.
 *
 * The marks of a whole run are available from {@link get} once the scene has
 * been recalculated. Seeking runs a scene only up to the frame that was asked
 * for, so the marks of the run in progress are kept apart from them.
 */
export class Marks {
  private complete: Mark[] = [];
  private running = new Map<string, Mark>();

  public constructor(private readonly scene: Scene) {
    this.scene.onReset.subscribe(this.handleReset);
    this.scene.onRecalculated.subscribe(this.handleRecalculated);
  }

  /**
   * Get the marks of the last complete run of the scene, in the order in
   * which they were reached.
   */
  public get(): Mark[] {
    return this.complete;
  }

  /**
   * Put a mark at the current frame.
   *
   * @param kind - What the mark stands for.
   * @param name - The name of the mark.
   * @param lines - The lines of the statement, for statements and sections.
   */
  public add(
    kind: MarkKind,
    name: string | null,
    lines?: {line: number; fromLine: number; toLine: number},
  ) {
    const frame = this.scene.playback.frame - this.scene.firstFrame;
    const key = lines ? `L${lines.line}` : `${kind}:${name}`;
    const existing = this.running.get(key);
    if (existing) {
      existing.lastFrame = frame;
      existing.hits++;
      return;
    }

    this.running.set(key, {
      kind,
      name,
      frame,
      lastFrame: frame,
      hits: 1,
      ...lines,
    });
  }

  private handleReset = () => {
    this.running = new Map();
  };

  private handleRecalculated = () => {
    this.complete = [...this.running.values()].sort(
      (a, b) => a.frame - b.frame,
    );
  };
}
