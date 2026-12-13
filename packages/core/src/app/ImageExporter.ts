import {
  BoolMetaField,
  EnumMetaField,
  NumberMetaField,
  ObjectMetaField,
  ValueOf,
} from '../meta';
import {clamp} from '../tweening';
import {CanvasOutputMimeType} from '../types';
import type {Exporter} from './Exporter';
import {FrameEncoderPool} from './FrameEncoderPool';
import type {Project} from './Project';
import {RenderedScene, RendererResult, RendererSettings} from './Renderer';
import {FileTypes} from './presets';

/**
 * The number of frames that can be uploaded at the same time when the frames
 * are encoded on the main thread.
 */
const UPLOAD_LIMIT = 8;

type ImageExporterOptions = ValueOf<ReturnType<typeof ImageExporter.meta>> & {
  /**
   * The number of workers encoding the frames.
   *
   * @remarks
   * Not a part of the meta file. Scripts that render a project in multiple
   * browsers at once use it to share the cores. Zero encodes the frames on
   * the main thread.
   */
  workers?: number;
};

/**
 * The picture of a frame: a bitmap when the frame is going to be encoded by
 * the pool, the bytes of an encoded file otherwise.
 */
type Snapshot = ImageBitmap | ArrayBuffer;

interface ExportedFrame {
  snapshot: Snapshot;
  /**
   * The address to which the encoded file is posted.
   */
  url: string;
}

/**
 * Image sequence exporter.
 *
 * @internal
 */
export class ImageExporter implements Exporter {
  public static readonly id = '@motion-canvas/core/image-sequence';
  public static readonly displayName = 'Image sequence';

  public static meta() {
    const meta = new ObjectMetaField(this.name, {
      fileType: new EnumMetaField('file type', FileTypes),
      quality: new NumberMetaField('quality', 100)
        .setRange(0, 100)
        .describe('A number between 0 and 100 indicating the image quality.'),
      groupByScene: new BoolMetaField('group by scene', false).describe(
        'Group exported images by scene. When checked, separates the sequence into subdirectories for each scene in the project.',
      ),
      groupByAnimation: new BoolMetaField('group by animation', false).describe(
        'Group exported images by animation. Each run of a top-level `yield*` statement in a scene becomes its own subdirectory, numbered in playback order (0001, 0002, ...), so a statement inside a loop gets one per iteration. Without "group by scene", frames from different scenes share folders.',
      ),
      saveOneFrameGroups: new BoolMetaField(
        'save one-frame groups',
        true,
      ).describe(
        'When unchecked, groups that end up containing only a single frame are discarded instead of written to disk. Has no effect when neither grouping option is enabled.',
      ),
    });

    meta.fileType.onChanged.subscribe(value => {
      meta.quality.disable(value === 'image/png');
    });

    const refreshGroupedState = () => {
      const grouped = meta.groupByScene.get() || meta.groupByAnimation.get();
      meta.saveOneFrameGroups.disable(!grouped);
    };
    meta.groupByScene.onChanged.subscribe(refreshGroupedState);
    meta.groupByAnimation.onChanged.subscribe(refreshGroupedState);
    refreshGroupedState();

    return meta;
  }

  public static async create(
    project: Project,
    settings: RendererSettings,
  ): Promise<ImageExporter> {
    return new ImageExporter(settings);
  }

  private readonly projectName: string;
  private readonly quality: number;
  private readonly fileType: CanvasOutputMimeType;
  private readonly groupByScene: boolean;
  private readonly groupByAnimation: boolean;
  private readonly saveOneFrameGroups: boolean;
  private lastGroupKey: string | null = null;
  private animationFrame = 0;
  private readonly workers: number;
  private pendingFrame: ExportedFrame | null = null;
  private pool: FrameEncoderPool | null = null;
  private readonly uploads = new Set<Promise<void>>();
  private error: Error | null = null;

  public constructor(settings: RendererSettings) {
    const options = settings.exporter.options as ImageExporterOptions;
    this.projectName = settings.name;
    this.quality = clamp(0, 1, options.quality / 100);
    this.fileType = options.fileType;
    this.groupByScene = options.groupByScene;
    this.groupByAnimation = options.groupByAnimation;
    this.saveOneFrameGroups = options.saveOneFrameGroups;
    this.workers = options.workers ?? FrameEncoderPool.defaultSize();
  }

  public async start() {
    if (this.workers > 0 && FrameEncoderPool.isSupported()) {
      this.pool = new FrameEncoderPool(
        this.workers,
        this.fileType,
        this.quality,
      );
    }
  }

  public async handleFrame(
    canvas: HTMLCanvasElement,
    frame: number,
    sceneFrame: number,
    sceneName: string,
    signal: AbortSignal,
    _context: CanvasRenderingContext2D,
    animationName: string | null = null,
  ) {
    if (!import.meta.hot) return;

    await this.ready();
    if (signal.aborted) return;

    const subDirectories = [this.projectName];
    if (this.groupByScene) subDirectories.push(sceneName);
    if (this.groupByAnimation) {
      subDirectories.push(`${sceneName}-${animationName ?? '_ungrouped'}`);
    }
    const grouping = this.groupByScene || this.groupByAnimation;
    const groupKey = grouping ? subDirectories.join('/') : null;
    const groupChanged = groupKey !== null && groupKey !== this.lastGroupKey;

    if (groupChanged) {
      // Previous group is finished. It had a single frame, or nothing would
      // be buffered anymore.
      this.discardPending();
      this.lastGroupKey = groupKey;
      this.animationFrame = 0;
    } else if (this.groupByAnimation && groupKey !== null) {
      this.animationFrame++;
    }

    let frameNumber: number;
    if (this.groupByAnimation) {
      frameNumber = this.animationFrame;
    } else if (this.groupByScene) {
      frameNumber = sceneFrame;
    } else {
      frameNumber = frame;
    }

    const paddedFrame = frameNumber.toString().padStart(6, '0');
    const name = this.groupByAnimation
      ? `${sceneName}-${animationName ?? '_ungrouped'}-${paddedFrame}`
      : paddedFrame;

    // The canvas is reused for the next frame, so its current content has to
    // be captured before this method returns.
    const exported: ExportedFrame = {
      snapshot: await this.capture(canvas),
      url: this.getUploadUrl(subDirectories, name),
    };

    // Buffer the first frame of each group so that 1-frame groups can be
    // discarded if `saveOneFrameGroups` is unchecked. When grouping is off
    // there is no concept of a group, so just stream frames as before.
    if (!this.saveOneFrameGroups && grouping && groupChanged) {
      this.pendingFrame = exported;
      return;
    }

    if (this.pendingFrame) {
      // We just confirmed the buffered frame's group has >= 2 frames.
      this.send(this.pendingFrame);
      this.pendingFrame = null;
    }
    this.send(exported);
  }

  public async stop(result?: RendererResult, scenes: RenderedScene[] = []) {
    this.discardPending();
    const pool = this.pool;
    this.pool = null;
    try {
      // Frames nobody has started encoding yet are only worth the wait if
      // the rendering went well.
      await pool?.close(result !== RendererResult.Success);
      await Promise.all(this.uploads);
      // Where the frames of each scene lie goes next to them, once they are
      // all there: whoever finds this file can rely on the frames it lists.
      for (const scene of scenes) {
        await this.upload(
          new TextEncoder().encode(JSON.stringify(scene, null, 1)).buffer,
          this.getUploadUrl(
            this.groupByScene
              ? [this.projectName, scene.name]
              : [this.projectName],
            this.groupByScene ? 'frames' : `${scene.name}-frames`,
            'application/json',
          ),
        );
      }
    } catch (e: any) {
      this.error ??= e;
    }

    const error = this.error;
    this.error = null;
    if (error && result === RendererResult.Success) {
      throw error;
    }
  }

  /**
   * Wait until another frame can be exported.
   *
   * @remarks
   * Throws if any of the previous frames could not be exported.
   */
  private async ready() {
    if (this.pool) {
      await this.pool.ready();
    } else {
      while (this.uploads.size >= UPLOAD_LIMIT) {
        await Promise.race(this.uploads);
      }
    }
    if (this.error) {
      throw this.error;
    }
  }

  private async capture(canvas: HTMLCanvasElement): Promise<Snapshot> {
    if (this.pool) {
      return createImageBitmap(canvas);
    }

    // Plain bytes rather than a blob from `canvas.toBlob()`: blobs pile up in
    // the memory of the browser until the garbage collector notices them.
    const dataUrl = canvas.toDataURL(this.fileType, this.quality);
    const base64 = atob(dataUrl.slice(dataUrl.indexOf(',') + 1));
    const buffer = new ArrayBuffer(base64.length);
    const bytes = new Uint8Array(buffer);
    for (let i = 0; i < base64.length; i++) {
      bytes[i] = base64.charCodeAt(i);
    }
    return buffer;
  }

  private send({snapshot, url}: ExportedFrame) {
    if (snapshot instanceof ArrayBuffer) {
      const upload = this.upload(snapshot, url)
        .catch(e => {
          this.error ??= e;
        })
        .finally(() => this.uploads.delete(upload));
      this.uploads.add(upload);
    } else {
      this.pool!.submit(snapshot, url);
    }
  }

  private async upload(bytes: ArrayBuffer, url: string) {
    const response = await fetch(url, {method: 'POST', body: bytes});
    if (!response.ok) {
      throw new Error(
        `Could not export a frame. The server responded with ${
          response.status
        }: ${await response.text()}`,
      );
    }
  }

  private getUploadUrl(
    subDirectories: string[],
    name: string,
    mimeType: string = this.fileType,
  ): string {
    const params = new URLSearchParams({name, mimeType});
    for (const directory of subDirectories) {
      params.append('dir', directory);
    }
    return new URL(`/__export-frame?${params}`, location.href).href;
  }

  private discardPending() {
    if (this.pendingFrame?.snapshot instanceof ImageBitmap) {
      this.pendingFrame.snapshot.close();
    }
    this.pendingFrame = null;
  }
}
