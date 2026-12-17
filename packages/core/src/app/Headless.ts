import {Scene} from '../scenes';
import {ReadOnlyTimeEvents} from '../scenes/timeEvents';
import {CanvasColorSpace, Vector2} from '../types';
import {loadFonts} from './loadFonts';
import {LogPayload} from './Logger';
import {PlaybackManager, PlaybackState} from './PlaybackManager';
import {PlaybackStatus} from './PlaybackStatus';
import {Project} from './Project';
import {SharedWebGLContext} from './SharedWebGLContext';
import {Stage} from './Stage';

export interface HeadlessSettings {
  /**
   * The frame rate to calculate the scenes at. Defaults to the preview frame
   * rate of the project.
   */
  fps?: number;
  /**
   * The resolution scale to draw at. Defaults to the preview scale of the
   * project. Can be changed later with {@link Headless.setScale}.
   */
  resolutionScale?: number;
  /**
   * Lengths of scenes in frames, by scene name, known from an earlier
   * calculation at the same frame rate. A scene listed here is not run just
   * to find out where the scenes after it start.
   */
  durations?: Record<string, HeadlessDuration>;
}

export interface HeadlessDuration {
  duration: number;
  transitionDuration: number;
}

/**
 * Runs a project without a user interface, for tools that look at it from
 * outside: seek to a frame, draw it, walk the scene that owns it.
 *
 * @remarks
 * Unlike the {@link Player} there is no update loop. Nothing happens unless
 * it is asked for, and scenes are only calculated when a question about them
 * comes up: placing a scene on the timeline takes the lengths of the scenes
 * before it, drawing a frame of it takes a run of the scene itself.
 *
 * Every method that touches the playback has to be awaited before the next
 * one is called.
 */
export class Headless {
  public readonly playback: PlaybackManager;
  public readonly status: PlaybackStatus;
  public readonly stage = new Stage({willReadFrequently: true});
  public readonly scenes: Scene[] = [];
  /**
   * Everything the project has logged since it was loaded here.
   */
  public readonly logs: (LogPayload & {scene: string | null})[] = [];

  public readonly fps: number;
  public readonly size: Vector2;
  private resolutionScale: number;
  private colorSpace: CanvasColorSpace;
  private readonly sharedWebGLContext: SharedWebGLContext;
  /**
   * The scenes that have been run at least once, as opposed to those whose
   * length is only {@link GeneratorScene.assume | assumed}.
   */
  private readonly calculated = new Set<Scene>();
  private readonly known = new Map<Scene, HeadlessDuration>();
  private activeScene: string | null = null;
  /**
   * Whether the scene the playback is in has been run to another frame
   * behind its back.
   */
  private positionInvalid = true;
  private fontsLoaded = false;

  public constructor(
    public readonly project: Project,
    settings: HeadlessSettings = {},
  ) {
    const preview = project.meta.getFullPreviewSettings();
    const rendering = project.meta.getFullRenderingSettings();
    this.fps = Math.max(1, settings.fps ?? preview.fps);
    this.size = preview.size;
    this.resolutionScale = settings.resolutionScale ?? preview.resolutionScale;
    this.colorSpace = rendering.colorSpace;

    this.playback = new PlaybackManager();
    this.playback.fps = this.fps;
    this.playback.state = PlaybackState.Rendering;
    this.status = new PlaybackStatus(this.playback);
    this.sharedWebGLContext = new SharedWebGLContext(project.logger);

    project.logger.onLogged.subscribe(payload => {
      this.logs.push({
        ...payload,
        scene: this.activeScene ?? this.playback.currentScene.name,
      });
    });

    for (const description of project.scenes) {
      const scene = new description.klass({
        ...description,
        meta: description.meta.clone(),
        logger: project.logger,
        playback: this.status,
        size: this.size,
        resolutionScale: this.resolutionScale,
        timeEventsClass: ReadOnlyTimeEvents,
        sharedWebGLContext: this.sharedWebGLContext,
        experimentalFeatures: project.experimentalFeatures,
      });
      scene.variables.updateSignals(project.variables ?? {});
      const duration = settings.durations?.[scene.name];
      if (duration) {
        this.known.set(scene, duration);
      }
      this.scenes.push(scene);
    }

    this.playback.setup(this.scenes);
    this.configureStage();
  }

  /**
   * The resolution scale frames are drawn at.
   */
  public get scale() {
    return this.resolutionScale;
  }

  /**
   * Whether the given scene has been run here, so that its marks are known.
   *
   * @param index - The index of the scene.
   */
  public isCalculated(index: number): boolean {
    return this.calculated.has(this.scenes[index]);
  }

  /**
   * The lengths of all scenes that are known by now.
   */
  public durations(): Record<string, HeadlessDuration> {
    const result: Record<string, HeadlessDuration> = {};
    for (const [scene, duration] of this.known) {
      result[scene.name] = duration;
    }
    return result;
  }

  /**
   * Set the length of a scene without running it, for a scene that cannot be
   * run to its end.
   *
   * @param index - The index of the scene.
   * @param duration - Its length in frames.
   */
  public assume(index: number, duration: number) {
    const scene = this.scenes[index];
    this.known.set(scene, {duration, transitionDuration: 0});
    this.calculated.delete(scene);
    scene.assume(duration, 0);
    this.invalidatePosition();
  }

  /**
   * Put the scenes up to the given one on the timeline.
   *
   * @remarks
   * Afterwards their `firstFrame` and `lastFrame` are valid. Scenes whose
   * length is not known yet are run to find it.
   *
   * @param index - The index of the last scene to place.
   * @param run - Whether that scene should have been run, which makes its
   *              marks available, even if its length is known.
   */
  public async place(index: number, run = false) {
    await this.prepare();
    const frame = this.playback.frame;
    try {
      let first = 0;
      for (let i = 0; i <= index; i++) {
        const scene = this.scenes[i];
        const known = this.known.get(scene);
        const needsRun =
          !known || (run && i === index && !this.calculated.has(scene));
        this.playback.frame = first;
        this.activeScene = scene.name;
        if (needsRun) {
          this.playback.previousScene = null;
          scene.reload();
          await scene.recalculate(value => {
            this.playback.frame = value;
          });
          this.calculated.add(scene);
          this.known.set(scene, {
            duration: scene.lastFrame - scene.firstFrame,
            transitionDuration: scene.transitionDuration,
          });
          // The run has left the scene at its end, where the playback is not.
          this.invalidatePosition();
        } else {
          if (!scene.isCached()) {
            scene.assume(known.duration, known.transitionDuration);
          }
          // Places a calculated scene without running it.
          await scene.recalculate(() => undefined);
        }
        first = scene.lastFrame;
      }
    } finally {
      this.activeScene = null;
      this.playback.frame = frame;
    }

    if (index === this.scenes.length - 1) {
      this.playback.duration = this.scenes[index].lastFrame;
    }
  }

  /**
   * Put every scene on the timeline.
   *
   * @param run - Whether every scene should have been run.
   */
  public async placeAll(run = false) {
    if (run) {
      for (let i = 0; i < this.scenes.length; i++) {
        await this.place(i, true);
      }
    } else {
      await this.place(this.scenes.length - 1);
    }
  }

  /**
   * Move to a frame of the project.
   *
   * @remarks
   * The scene the frame belongs to has to be placed.
   *
   * @param frame - The frame, counted from the start of the project.
   */
  public async seek(frame: number) {
    await this.prepare();
    if (this.positionInvalid) {
      // Make the playback start over from the first frame of the scene.
      this.playback.frame = Infinity;
      this.positionInvalid = false;
    } else if (frame === this.playback.frame) {
      // The playback would run the scene again to arrive where it is.
      return;
    }
    await this.playback.seek(frame);
  }

  /**
   * Move one frame ahead.
   *
   * @returns Whether the project has ended.
   */
  public async next(): Promise<boolean> {
    return this.playback.progress();
  }

  /**
   * Draw the current frame.
   *
   * @returns The canvas the frame was drawn on. The next call draws on it
   *          again.
   */
  public async render(): Promise<HTMLCanvasElement> {
    await this.stage.render(
      this.playback.currentScene,
      this.playback.previousScene,
    );
    return this.stage.finalBuffer;
  }

  /**
   * Change the resolution scale frames are drawn at.
   *
   * @remarks
   * Takes effect with the next {@link seek}, which then starts its scene
   * over.
   *
   * @param resolutionScale - The new scale.
   */
  public setScale(resolutionScale: number) {
    if (resolutionScale === this.resolutionScale) return;
    this.resolutionScale = resolutionScale;
    for (const scene of this.scenes) {
      const wasCached = scene.isCached();
      scene.reload({resolutionScale});
      const known = this.known.get(scene);
      if (wasCached && known) {
        scene.assume(known.duration, known.transitionDuration);
      }
    }
    this.configureStage();
    this.invalidatePosition();
  }

  private invalidatePosition() {
    this.positionInvalid = true;
  }

  private configureStage() {
    this.stage.configure({
      size: this.size,
      resolutionScale: this.resolutionScale,
      colorSpace: this.colorSpace,
      background: this.project.meta.shared.background.get(),
    });
  }

  private async prepare() {
    if (this.fontsLoaded) return;
    this.fontsLoaded = true;
    await loadFonts(this.project.logger);
  }
}
