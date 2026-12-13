import {EventDispatcher, ValueDispatcher} from '../events';
import type {Scene, Sound, Threadable} from '../scenes';
import {ReadOnlyTimeEvents} from '../scenes/timeEvents';
import {
  getActiveAnimationGroup,
  isActiveAnimationGroupWait,
} from '../flow/animationGroup';
import {clampRemap} from '../tweening';
import {Vector2} from '../types';
import {Semaphore} from '../utils';
import type {Exporter} from './Exporter';
import type {Logger} from './Logger';
import {PlaybackManager, PlaybackState} from './PlaybackManager';
import {PlaybackStatus} from './PlaybackStatus';
import type {Project} from './Project';
import {SharedWebGLContext} from './SharedWebGLContext';
import {Stage, StageSettings} from './Stage';
import {TimeEstimator} from './TimeEstimator';

export interface RendererSettings extends StageSettings {
  name: string;
  range: [number, number];
  fps: number;
  /**
   * The name of the only scene to render.
   *
   * @remarks
   * When set, the `range` is ignored and the whole scene is rendered instead.
   */
  scene?: string | null;
  /**
   * Whether to leave out the idle frames of top-level waits.
   *
   * @remarks
   * Applies to animation groups consisting of a single `waitFor` or
   * `waitUntil` call. The first frame of such a group is always exported,
   * the following frames only if something moved in them.
   */
  skipWaits?: boolean;
  /**
   * Leave out every stretch of frames in which nothing moves.
   *
   * @remarks
   * The frames that are exported fall into runs: from where something starts
   * to move to where everything has come to rest. Each run is handed to the
   * exporter under a name of its own (`0001`, `0002`, …) in place of the
   * animation group. The stretch between two runs is a hold of the last
   * picture of the run before it; none of its frames are exported. Where the
   * runs lie is passed to {@link Exporter.stop}, so that a timeline can be
   * built from them.
   *
   * Takes precedence over `skipWaits`.
   */
  holds?: HoldSettings | null;
  exporter: {
    name: string;
    options: unknown;
  };
}

export interface HoldSettings {
  /**
   * The shortest standstill, in seconds, that is left out. Shorter ones are
   * exported as a part of the run they interrupt.
   */
  shortest: number;
  /**
   * Runs begin at a frame of their scene that is a multiple of this number.
   *
   * @remarks
   * For frames that are going onto a timeline with a lower frame rate: with
   * 120 frames per second rendered for a timeline of 60, a grid of 2 makes
   * the first file of every run fall onto a frame of the timeline.
   */
  grid: number;
}

/**
 * Consecutive frames of a scene that were exported under one name.
 */
export interface RenderedRun {
  name: string;
  /**
   * The frame of the scene the run begins at.
   */
  from: number;
  /**
   * The number of frames in the run.
   */
  frames: number;
}

/**
 * Where the exported frames of a scene lie, when rendering with
 * {@link RendererSettings.holds}.
 */
export interface RenderedScene {
  name: string;
  fps: number;
  /**
   * The frame of the scene the rendering began at.
   */
  from: number;
  /**
   * The number of frames of the scene that were gone through, exported or
   * not. Whatever is not in a run shows the last frame of the run before it.
   */
  frames: number;
  runs: RenderedRun[];
  /**
   * The sounds played by the scene, with `offset` in seconds from the
   * beginning of the scene.
   */
  sounds: Omit<Sound, 'move'>[];
}

/**
 * The scene that is being rendered with holds.
 */
interface Cut {
  scene: Scene;
  report: RenderedScene;
  /**
   * The run the exported frames currently go to.
   */
  run: RenderedRun;
  /**
   * Frames in which nothing moved and that have not been exported, as
   * `[frame, sceneFrame]`. The stage still shows their picture.
   */
  held: [number, number][];
  /**
   * Whether the picture has been found to stay the same while the threads are
   * idle. Checked anew whenever the threads have been busy.
   */
  verified: boolean;
  /**
   * Whether the picture has been found to change while the threads are idle.
   */
  restless: boolean;
}

export enum RendererState {
  Initial,
  Working,
  Aborting,
}

export enum RendererResult {
  Success,
  Error,
  Aborted,
}

/**
 * The state of the top-level wait that is currently being trimmed.
 */
interface WaitTrim {
  /**
   * Identifies the wait among all animation groups of the project.
   */
  key: string;
  /**
   * Whether anything has moved since the first frame of the wait.
   */
  active: boolean;
  /**
   * Whether the picture has been found to stay the same while the threads are
   * idle. Checked anew after each rendered frame.
   */
  verified: boolean;
  /**
   * Whether the picture has been found to change while the threads are idle.
   * Such a wait is rendered in full.
   */
  restless: boolean;
  /**
   * Idle frames that have not been exported, as `[frame, sceneFrame]`.
   */
  held: [number, number][];
}

/**
 * How often the render loop hands control back to the browser, in
 * milliseconds.
 */
const REFRESH_INTERVAL = 1000 / 30;

/**
 * Let the browser handle its pending events and update the UI.
 *
 * @remarks
 * A message is used instead of a zero-delay timeout because browsers delay
 * nested timeouts by at least 4 ms, and by a second or more in a tab that is
 * in the background.
 */
function yieldToBrowser(): Promise<void> {
  return new Promise(resolve => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

/**
 * How long the renderer waits for the fonts, in milliseconds.
 */
const FONT_TIMEOUT = 15000;

/**
 * Load all the fonts declared by the page.
 *
 * @remarks
 * A browser fetches a font the first time some text needs it and uses a
 * fallback until it arrives. Nothing is measured or drawn again afterwards, so
 * text that was laid out too early stays wrong. This can't happen once every
 * font is there before the scenes are calculated.
 */
async function loadFonts(logger: Logger) {
  if (typeof document === 'undefined' || !document.fonts) return;
  const fonts: Promise<unknown>[] = [];
  document.fonts.forEach(font => fonts.push(font.load()));

  // A font that fails to load is none of the renderer's business, and neither
  // is a server that never answers.
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timedOut = await Promise.race([
    Promise.allSettled(fonts).then(() => false),
    new Promise<boolean>(resolve => {
      timeout = setTimeout(() => resolve(true), FONT_TIMEOUT);
    }),
  ]);
  clearTimeout(timeout);
  if (timedOut) {
    logger.warn(
      'Some fonts are still loading. Text may be rendered with a fallback font.',
    );
  }
}

function isIdle(scene: Scene | null): boolean {
  if (!scene) return true;
  const thread = (scene as Partial<Threadable>).onThreadChanged?.current;
  return thread?.idle ?? false;
}

function isSameImage(a: ImageData, b: ImageData): boolean {
  if (a.width !== b.width || a.height !== b.height) return false;
  const pixelsA = new Uint32Array(a.data.buffer);
  const pixelsB = new Uint32Array(b.data.buffer);
  for (let i = 0; i < pixelsA.length; i++) {
    if (pixelsA[i] !== pixelsB[i]) return false;
  }
  return true;
}

/**
 * The rendering logic used by the editor to export animations.
 *
 * @remarks
 * This class uses the `PlaybackManager` to render animations. In contrast to a
 * player, a renderer does not use an update loop. It plays through the
 * animation as fast as it can, occasionally pausing to keep the UI responsive.
 *
 * The actual exporting is outsourced to an {@link Exporter}.
 */
export class Renderer {
  public get onStateChanged() {
    return this.state.subscribable;
  }
  private readonly state = new ValueDispatcher(RendererState.Initial);

  public get onFinished() {
    return this.finished.subscribable;
  }
  private readonly finished = new EventDispatcher<RendererResult>();

  public get onFrameChanged() {
    return this.frame.subscribable;
  }
  private readonly frame = new ValueDispatcher(0);

  public readonly stage = new Stage();
  public readonly estimator = new TimeEstimator();

  private readonly lock = new Semaphore();
  private readonly playback: PlaybackManager;
  private readonly status: PlaybackStatus;
  private readonly sharedWebGLContext: SharedWebGLContext;
  private exporter: Exporter | null = null;
  private waitTrim: WaitTrim | null = null;
  private cut: Cut | null = null;
  private rendered: RenderedScene[] = [];
  private abortController: AbortController | null = null;

  public constructor(private project: Project) {
    this.playback = new PlaybackManager();
    this.status = new PlaybackStatus(this.playback);
    this.sharedWebGLContext = new SharedWebGLContext(this.project.logger);
    const scenes: Scene[] = [];
    for (const description of project.scenes) {
      const scene = new description.klass({
        ...description,
        meta: description.meta.clone(),
        logger: this.project.logger,
        playback: this.status,
        size: new Vector2(1920, 1080),
        resolutionScale: 1,
        timeEventsClass: ReadOnlyTimeEvents,
        sharedWebGLContext: this.sharedWebGLContext,
        experimentalFeatures: project.experimentalFeatures,
      });
      scenes.push(scene);
    }
    this.playback.setup(scenes);
  }

  /**
   * Render the animation using the provided settings.
   *
   * @param settings - The rendering settings.
   */
  public async render(settings: RendererSettings) {
    if (this.state.current !== RendererState.Initial) return;
    await this.lock.acquire();
    this.estimator.reset();
    this.state.current = RendererState.Working;
    let result: RendererResult;
    try {
      this.abortController = new AbortController();
      result = await this.run(settings, this.abortController.signal);
    } catch (e: any) {
      this.project.logger.error(e);
      result = RendererResult.Error;
      if (this.exporter) {
        try {
          await this.exporter.stop?.(result, []);
        } catch (_) {
          // do nothing
        }
        this.exporter = null;
      }
    }

    this.estimator.update(1);
    this.state.current = RendererState.Initial;
    this.finished.dispatch(result);
    this.sharedWebGLContext.dispose();
    this.lock.release();
  }

  /**
   * Abort the ongoing render process.
   */
  public abort() {
    if (this.state.current !== RendererState.Working) return;
    this.abortController?.abort();
    this.state.current = RendererState.Aborting;
  }

  /**
   * Export an individual frame.
   *
   * @remarks
   * This method always uses the default `ImageExporter`.
   *
   * @param settings - The rendering settings.
   * @param time - The timestamp to export.
   */
  public async renderFrame(settings: RendererSettings, time: number) {
    await this.lock.acquire();

    try {
      const frame = this.status.secondsToFrames(time);
      this.stage.configure(settings);
      this.playback.fps = settings.fps;
      this.playback.state = PlaybackState.Rendering;

      await loadFonts(this.project.logger);
      await this.reloadScenes(settings);
      await this.playback.reset();
      await this.playback.seek(frame);
      await this.stage.render(
        this.playback.currentScene!,
        this.playback.previousScene,
      );

      if (import.meta.hot) {
        import.meta.hot.send('motion-canvas:export', {
          frame,
          name: frame.toString().padStart(6, '0'),
          data: this.stage.finalBuffer.toDataURL('image/png'),
          mimeType: 'image/png',
          subDirectories: ['still', this.project.name],
        });
      }
    } catch (e: any) {
      this.project.logger.error(e);
    }

    this.lock.release();
  }

  private async run(
    settings: RendererSettings,
    signal: AbortSignal,
  ): Promise<RendererResult> {
    const exporterClass = this.project.meta.rendering.exporter.exporters.find(
      exporter => exporter.id === settings.exporter.name,
    );
    if (!exporterClass) {
      this.project.logger.error(
        `Could not find the "${settings.exporter.name}" exporter.`,
      );
      return RendererResult.Error;
    }

    await this.prepare(settings);
    if (signal.aborted) return RendererResult.Aborted;

    let scene: Scene | null = null;
    if (settings.scene) {
      scene = this.findScene(settings.scene);
      if (!scene) {
        this.project.logger.error(
          `Could not find the "${settings.scene}" scene.`,
        );
        return RendererResult.Error;
      }
      settings = {...settings, range: this.getSceneRange(scene)};
    }

    this.exporter = await exporterClass.create(this.project, settings);
    const overrides = await this.exporter.configuration?.();
    if (overrides) {
      settings = {...settings, ...overrides};
      await this.prepare(settings);
      if (signal.aborted) return RendererResult.Aborted;
      if (scene) {
        settings = {...settings, range: this.getSceneRange(scene)};
      }
    }

    let from = this.status.secondsToFrames(settings.range[0]);
    let to = Math.min(
      this.playback.duration,
      this.status.secondsToFrames(settings.range[1]),
    );
    if (scene) {
      from = scene.firstFrame;
      to = scene.lastFrame;
    }
    this.frame.current = from;

    const sounds = this.collectSounds();
    await this.playback.reset();
    if (signal.aborted) return RendererResult.Aborted;

    await this.playback.seek(from);
    if (signal.aborted) return RendererResult.Aborted;

    await this.exporter.start?.(sounds, to - from);
    this.waitTrim = null;
    this.cut = null;
    this.rendered = [];
    const holds = settings.holds ?? null;
    const skipWaits = !holds && (settings.skipWaits ?? false);
    let lastRefresh = performance.now();
    let result = RendererResult.Success;
    try {
      this.estimator.reset(1 / (to - from));
      await this.exportFrame(signal, skipWaits, holds);
      this.estimator.update(clampRemap(from, to, 0, 1, this.playback.frame));

      if (signal.aborted) {
        result = RendererResult.Aborted;
      } else {
        let finished = false;
        while (!finished) {
          await this.playback.progress();
          if (scene && this.playback.currentScene !== scene) {
            // This frame already belongs to the next scene.
            break;
          }
          if (this.playback.finished) {
            // The last scene has run to its end. This frame lies one past
            // the animation's last frame (it is frame number `duration`) and
            // shows that last frame again.
            break;
          }
          await this.exportFrame(signal, skipWaits, holds);
          this.estimator.update(
            clampRemap(from, to, 0, 1, this.playback.frame),
          );
          if (performance.now() - lastRefresh > REFRESH_INTERVAL) {
            await yieldToBrowser();
            lastRefresh = performance.now();
          }
          if (this.playback.finished || this.playback.frame >= to) {
            finished = true;
          }
          if (signal.aborted) {
            result = RendererResult.Aborted;
            finished = true;
          }
        }
      }
      if (holds && result === RendererResult.Success) {
        await this.finishCut(signal, holds);
      }
    } catch (e: any) {
      this.project.logger.error(e);
      result = RendererResult.Error;
    }

    const rendered = this.rendered;
    this.cut = null;
    this.rendered = [];
    await this.exporter.stop?.(
      result,
      result === RendererResult.Success ? rendered : [],
    );
    this.exporter = null;
    return result;
  }

  /**
   * Configure the stage and the playback, and recalculate the scenes.
   *
   * @param settings - The rendering settings.
   */
  private async prepare(settings: RendererSettings) {
    this.stage.configure(settings);
    this.playback.fps = settings.fps;
    this.playback.state = PlaybackState.Rendering;
    await loadFonts(this.project.logger);
    await this.reloadScenes(settings);
    await this.playback.recalculate();
  }

  private findScene(name: string): Scene | null {
    return (
      this.playback.onScenesRecalculated.current.find(
        scene => scene.name === name,
      ) ?? null
    );
  }

  private getSceneRange(scene: Scene): [number, number] {
    return [
      this.status.framesToSeconds(scene.firstFrame),
      this.status.framesToSeconds(scene.lastFrame),
    ];
  }

  private async reloadScenes(settings: RendererSettings) {
    for (let i = 0; i < this.project.scenes.length; i++) {
      const description = this.project.scenes[i];
      const scene = this.playback.onScenesRecalculated.current[i];
      scene.reload({
        config: description.onReplaced.current.config,
        size: settings.size,
        resolutionScale: settings.resolutionScale,
      });
      scene.meta.set(description.meta.get());
      scene.variables.updateSignals(this.project.variables ?? {});
    }
  }

  private collectSounds() {
    const sounds: Sound[] = [];
    for (const scene of this.playback.onScenesRecalculated.current) {
      sounds.push(...scene.sounds.getSounds());
    }
    return sounds;
  }

  private async exportFrame(
    signal: AbortSignal,
    skipWaits: boolean,
    holds: HoldSettings | null,
  ) {
    if (holds) {
      await this.exportFrameOfRun(signal, holds);
      return;
    }

    const scene = this.playback.currentScene;
    const frame = this.playback.frame;
    const sceneFrame = frame - scene.firstFrame;
    this.frame.current = frame;

    if (!skipWaits || !isActiveAnimationGroupWait(scene)) {
      this.waitTrim = null;
      await this.renderFrameAndSend(frame, sceneFrame, signal);
      return;
    }

    const key = `${scene.name}/${getActiveAnimationGroup(scene)}`;
    if (this.waitTrim?.key !== key) {
      // The first frame of a wait shows the outcome of whatever came before
      // it, so it's always exported. The idle frames right after it are just
      // a longer hold of that image.
      this.waitTrim = {
        key,
        active: false,
        verified: false,
        restless: false,
        held: [],
      };
      await this.renderFrameAndSend(frame, sceneFrame, signal);
      return;
    }

    const trim = this.waitTrim;
    let rendered = false;
    if (
      !trim.restless &&
      isIdle(scene) &&
      isIdle(this.playback.previousScene)
    ) {
      if (!trim.verified) {
        // Not everything that moves is driven by a thread: signals can depend
        // on time directly, as do shaders and videos. Such things move
        // continuously, so one look at the picture is enough to notice them.
        const before = this.readStage();
        await this.renderStage();
        rendered = true;
        trim.verified = true;
        trim.restless = !isSameImage(before, this.readStage());
      }

      if (!trim.restless) {
        // Nothing moved. This frame is only exported if something moves again
        // before the wait is over.
        trim.held.push([frame, sceneFrame]);
        return;
      }
    }

    if (trim.active) {
      // A pause between two movements is a part of the animation. The stage
      // still shows the same picture as during the held frames.
      for (const [heldFrame, heldSceneFrame] of trim.held) {
        await this.send(heldFrame, heldSceneFrame, signal);
      }
    }
    trim.held = [];
    trim.active = true;
    trim.verified = false;
    if (!rendered) {
      await this.renderStage();
    }
    await this.send(frame, sceneFrame, signal);
  }

  /**
   * Export the current frame when rendering with holds: only if something
   * moves in it.
   */
  private async exportFrameOfRun(signal: AbortSignal, holds: HoldSettings) {
    const scene = this.playback.currentScene;
    const frame = this.playback.frame;
    const sceneFrame = frame - scene.firstFrame;
    this.frame.current = frame;

    if (this.cut?.scene !== scene) {
      await this.finishCut(signal, holds);
      const run: RenderedRun = {name: '0001', from: sceneFrame, frames: 0};
      this.cut = {
        scene,
        report: {
          name: scene.name,
          fps: this.playback.fps,
          from: sceneFrame,
          frames: 1,
          runs: [run],
          sounds: [],
        },
        run,
        held: [],
        verified: false,
        restless: false,
      };
      // The first frame of a scene is always exported: it is the picture
      // everything after it starts from.
      await this.renderStage();
      await this.sendToRun(frame, sceneFrame, signal);
      return;
    }

    const cut = this.cut;
    cut.report.frames++;
    const quiet = isIdle(scene) && isIdle(this.playback.previousScene);
    if (!quiet) {
      cut.verified = false;
      cut.restless = false;
    }

    let rendered = false;
    if (quiet && !cut.verified) {
      // Not everything that moves is driven by a thread: signals can depend
      // on time directly, as do shaders and videos. Such things move
      // continuously, so one look at the picture is enough to notice them.
      const before = this.readStage();
      await this.renderStage();
      rendered = true;
      cut.verified = true;
      cut.restless = !isSameImage(before, this.readStage());
    }

    if (quiet && !cut.restless) {
      // Nothing moved. Whether this frame is exported depends on how long
      // that lasts.
      cut.held.push([frame, sceneFrame]);
      return;
    }

    await this.settleHeld(signal, holds, sceneFrame);
    if (!rendered) {
      await this.renderStage();
    }
    await this.sendToRun(frame, sceneFrame, signal);
  }

  /**
   * Decide what becomes of the frames in which nothing moved, now that
   * something moves again or the scene is over.
   *
   * @remarks
   * The stage still shows their picture, so they can be exported from it.
   *
   * @param signal - The abort signal of the rendering.
   * @param holds - The settings of the holds.
   * @param next - The frame of the scene that comes after them, or `null` at
   *               the end of the scene.
   */
  private async settleHeld(
    signal: AbortSignal,
    holds: HoldSettings,
    next: number | null,
  ) {
    const cut = this.cut!;
    const held = cut.held;
    cut.held = [];
    if (held.length === 0) return;

    // The run after a hold begins on the grid. The frames between there and
    // the frame that moves show the picture of the hold.
    const grid = Math.max(1, Math.round(holds.grid));
    const lead = next === null ? 0 : next % grid;
    const shortest = Math.max(1, Math.round(holds.shortest * cut.report.fps));
    if (held.length - lead < shortest) {
      // Too short for a hold: a pause within the run.
      for (const [frame, sceneFrame] of held) {
        await this.sendToRun(frame, sceneFrame, signal);
      }
      return;
    }

    if (next === null) return;
    cut.run = {
      name: (cut.report.runs.length + 1).toString().padStart(4, '0'),
      from: next - lead,
      frames: 0,
    };
    cut.report.runs.push(cut.run);
    for (const [frame, sceneFrame] of held.slice(held.length - lead)) {
      await this.sendToRun(frame, sceneFrame, signal);
    }
  }

  /**
   * Conclude the scene that is being rendered with holds, if there is one.
   */
  private async finishCut(signal: AbortSignal, holds: HoldSettings) {
    const cut = this.cut;
    if (!cut) return;
    await this.settleHeld(signal, holds, null);
    const start = this.status.framesToSeconds(cut.scene.firstFrame);
    cut.report.sounds = cut.scene.sounds
      .getSounds()
      .map(({move: _, ...sound}) => ({...sound, offset: sound.offset - start}));
    this.rendered.push(cut.report);
    this.cut = null;
  }

  private async sendToRun(
    frame: number,
    sceneFrame: number,
    signal: AbortSignal,
  ) {
    const cut = this.cut!;
    cut.run.frames++;
    await this.exporter!.handleFrame(
      this.stage.finalBuffer,
      frame,
      sceneFrame,
      cut.scene.name,
      signal,
      this.stage.context,
      cut.run.name,
    );
  }

  private async renderFrameAndSend(
    frame: number,
    sceneFrame: number,
    signal: AbortSignal,
  ) {
    await this.renderStage();
    await this.send(frame, sceneFrame, signal);
  }

  private async renderStage() {
    await this.stage.render(
      this.playback.currentScene!,
      this.playback.previousScene,
    );
  }

  private readStage(): ImageData {
    const {width, height} = this.stage.finalBuffer;
    return this.stage.context.getImageData(0, 0, width, height);
  }

  private async send(frame: number, sceneFrame: number, signal: AbortSignal) {
    const scene = this.playback.currentScene;
    await this.exporter!.handleFrame(
      this.stage.finalBuffer,
      frame,
      sceneFrame,
      scene.name,
      signal,
      this.stage.context,
      getActiveAnimationGroup(scene),
    );
  }
}
