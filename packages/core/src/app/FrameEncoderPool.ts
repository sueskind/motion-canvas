import type {CanvasOutputMimeType} from '../types';

/**
 * The code of an encoder worker.
 *
 * @remarks
 * Kept as a string so that the worker can be created no matter how the
 * package is bundled or served. The worker encodes a frame the same way
 * `canvas.toDataURL()` would, and uploads the file by itself so that the bytes
 * never pass through the main thread.
 */
const WORKER_SOURCE = `
let canvas = null;
let context = null;
onmessage = async ({data}) => {
  const {id, bitmap, mimeType, quality, url} = data;
  try {
    if (!canvas) {
      canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      context = canvas.getContext('bitmaprenderer');
    }
    context.transferFromImageBitmap(bitmap);
    const blob = await canvas.convertToBlob({type: mimeType, quality});
    if (blob.type !== mimeType) {
      throw new Error('This browser cannot encode ' + mimeType + ' in a worker.');
    }
    const response = await fetch(url, {method: 'POST', body: blob});
    if (!response.ok) {
      throw new Error(
        'The server responded with ' + response.status + ': ' +
          (await response.text()),
      );
    }
    postMessage({id, size: blob.size});
  } catch (e) {
    postMessage({id, error: String(e && e.message ? e.message : e)});
  }
};
`;

/**
 * The amount of encoded data after which a worker is replaced, in bytes.
 *
 * @remarks
 * The files a worker has encoded stay in the memory of the browser until the
 * garbage collector of the worker notices them. They are not on its heap, so
 * that may take forever, and the browser runs out of room for new ones after
 * a few thousand frames. Closing the worker releases them for sure.
 */
const WORKER_LIFETIME = 64 * 1024 * 1024;

interface Job {
  id: number;
  bitmap: ImageBitmap;
  url: string;
}

interface EncoderWorker {
  worker: Worker;
  job: Job | null;
  /**
   * The size of the files encoded by this worker so far.
   */
  encoded: number;
}

/**
 * Encodes frames and sends them to the server on background threads.
 *
 * @remarks
 * Encoding a frame takes longer than drawing it, and it's independent of the
 * other frames. Doing it in workers lets the main thread go on with the next
 * frame right away.
 */
export class FrameEncoderPool {
  /**
   * Whether the browser has everything the pool needs.
   */
  public static isSupported(): boolean {
    return (
      typeof Worker !== 'undefined' &&
      typeof OffscreenCanvas !== 'undefined' &&
      typeof createImageBitmap !== 'undefined'
    );
  }

  /**
   * The number of workers used when it's not specified.
   *
   * @remarks
   * More than half of the logical cores are left to the main thread, the
   * browser and the server.
   */
  public static defaultSize(): number {
    const cores = navigator.hardwareConcurrency || 4;
    return Math.max(1, Math.min(8, Math.floor(cores / 2) - 1));
  }

  private readonly workers: EncoderWorker[] = [];
  private readonly queue: Job[] = [];
  private readonly waiting: (() => void)[] = [];
  private readonly workerUrl: string;
  private pending = 0;
  private nextId = 0;
  private error: Error | null = null;

  /**
   * @param size - The maximum number of workers.
   * @param mimeType - The type of the encoded files.
   * @param quality - The quality of the encoded files, from 0 to 1.
   */
  public constructor(
    private readonly size: number,
    private readonly mimeType: CanvasOutputMimeType,
    private readonly quality: number,
  ) {
    this.workerUrl = URL.createObjectURL(
      new Blob([WORKER_SOURCE], {type: 'text/javascript'}),
    );
  }

  /**
   * The number of frames that can wait or be worked on at the same time.
   *
   * @remarks
   * Each of these frames holds a whole uncompressed image in memory.
   */
  private get limit() {
    return this.size + 2;
  }

  /**
   * Wait until the pool can take another frame.
   *
   * @remarks
   * Throws if any of the frames taken so far could not be exported.
   */
  public async ready(): Promise<void> {
    while (this.pending >= this.limit && !this.error) {
      await new Promise<void>(resolve => this.waiting.push(resolve));
    }
    if (this.error) {
      throw this.error;
    }
  }

  /**
   * Encode the given image and upload it to the given address.
   *
   * @remarks
   * The pool takes over the bitmap and closes it.
   *
   * @param bitmap - The image to encode.
   * @param url - The address to which the encoded file is posted.
   */
  public submit(bitmap: ImageBitmap, url: string) {
    this.pending++;
    this.queue.push({id: this.nextId++, bitmap, url});
    this.dispatch();
  }

  /**
   * Wait for the submitted frames and shut the pool down.
   *
   * @remarks
   * Throws if any of the frames could not be exported.
   *
   * @param discard - Whether to drop the frames nobody has started working
   *                  on yet.
   */
  public async close(discard = false): Promise<void> {
    if (discard) {
      for (const job of this.queue.splice(0)) {
        job.bitmap.close();
        this.pending--;
      }
    }
    while (this.pending > 0 && !this.error) {
      await new Promise<void>(resolve => this.waiting.push(resolve));
    }
    for (const {worker} of this.workers) {
      worker.terminate();
    }
    this.workers.length = 0;
    for (const job of this.queue.splice(0)) {
      job.bitmap.close();
    }
    URL.revokeObjectURL(this.workerUrl);
    const error = this.error;
    this.error = null;
    if (error) {
      throw error;
    }
  }

  private dispatch() {
    while (this.queue.length > 0 && !this.error) {
      let target = this.workers.find(worker => worker.job === null);
      if (!target && this.workers.length < this.size) {
        target = this.spawn();
      }
      if (!target) return;

      const job = this.queue.shift()!;
      target.job = job;
      target.worker.postMessage(
        {
          id: job.id,
          bitmap: job.bitmap,
          mimeType: this.mimeType,
          quality: this.quality,
          url: job.url,
        },
        [job.bitmap],
      );
    }
  }

  private spawn(): EncoderWorker {
    const entry: EncoderWorker = {
      worker: new Worker(this.workerUrl),
      job: null,
      encoded: 0,
    };
    entry.worker.onmessage = ({
      data,
    }: MessageEvent<{error?: string; size?: number}>) => {
      entry.encoded += data.size ?? 0;
      this.finish(entry, data.error);
    };
    entry.worker.onerror = event => {
      event.preventDefault();
      this.finish(entry, event.message || 'The encoder worker has crashed.');
    };
    this.workers.push(entry);
    return entry;
  }

  private finish(entry: EncoderWorker, error?: string) {
    if (entry.job) {
      entry.job = null;
      this.pending--;
    }
    if (error && !this.error) {
      this.error = new Error(`Could not export a frame. ${error}`);
    }
    if (entry.encoded >= WORKER_LIFETIME) {
      entry.worker.terminate();
      this.workers.splice(this.workers.indexOf(entry), 1);
    }
    for (const resolve of this.waiting.splice(0)) {
      resolve();
    }
    this.dispatch();
  }
}
