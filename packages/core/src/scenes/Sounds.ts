import {ValueDispatcher} from '../events';
import {useScene} from '../utils';
import type {Scene} from './Scene';

export interface SoundSettings {
  audio: string;
  start?: number;
  end?: number;
  gain?: number;
  detune?: number;
  playbackRate?: number;
  /**
   * Text shown on the sound's clip on the timeline.
   */
  label?: string;
  /**
   * Called when the sound's clip is moved on the timeline, with the time in
   * seconds, relative to the beginning of the project, it was moved to.
   * Without it the clip cannot be moved. Returns `false` if the move changed
   * nothing, so that the timeline can put the clip back where it was.
   */
  move?: (offset: number) => boolean | void;
}

export interface Sound extends SoundSettings {
  offset: number;
  realPlaybackRate: number;
}

export class SoundBuilder {
  private settings: SoundSettings;

  /**
   * {@inheritDoc sound}
   */
  public constructor(audio: string | SoundBuilder) {
    if (audio instanceof SoundBuilder) {
      this.settings = {...audio.settings};
    } else {
      this.settings = {audio};
    }
  }

  /**
   * Trim the audio file to a specific portion of it.
   *
   * @param start - The offset in seconds to play from.
   * @param end - The offset in seconds to play to.
   */
  public trim(start?: number, end?: number): this {
    this.settings.start = start;
    this.settings.end = end;
    return this;
  }

  /**
   * Set the amplification of the played sound.
   *
   * @param db - The gain in dB.
   */
  public gain(db: number): this {
    this.settings.gain = db;
    return this;
  }

  /**
   * Pitch shift the played sound.
   *
   * @remarks
   * This also affects the duration of the sound.
   *
   * @param cents - The pitch shift in cents.
   */
  public detune(cents: number): this {
    this.settings.detune = cents;
    return this;
  }

  /**
   * Change the playback rate of the sound.
   *
   * @remarks
   * This also affects the perceived pitch of the sound.
   *
   * @param rate - The new playback rate. Must be greater than 0.
   */
  public playbackRate(rate: number): this {
    this.settings.playbackRate = rate > 0 ? rate : 1;
    return this;
  }

  /**
   * Show a text on the sound's clip on the timeline, such as what is said
   * in it.
   *
   * @param text - The text to show.
   */
  public label(text: string): this {
    this.settings.label = text;
    return this;
  }

  /**
   * Let the sound's clip be moved on the timeline.
   *
   * @remarks
   * Where a sound plays is decided by the scene, so the scene has to take
   * the move into account the next time it runs.
   *
   * @param handler - Called with the time in seconds, relative to the
   *                  beginning of the project, the clip was moved to.
   *                  Returns `false` if that changed nothing.
   */
  public onMove(handler: (offset: number) => boolean | void): this {
    this.settings.move = handler;
    return this;
  }

  /**
   * Play the configured sound at the current frame.
   *
   * @param offset - An offset in seconds from the current frame. Defaults to 0.
   */
  public play(offset?: number) {
    useScene().sounds.add(this.settings, offset);
  }
}

/**
 * Begin configuring a sound to be played back.
 */
export function sound(audio: string | SoundBuilder) {
  return new SoundBuilder(audio);
}

export class Sounds {
  public get onChanged() {
    return this.sounds.subscribable;
  }
  private readonly sounds = new ValueDispatcher<Sound[]>([]);
  private registeredSounds: Sound[] = [];
  /**
   * The sounds of the scene's last complete run, with their offsets counted
   * from the start of the scene.
   */
  private calculatedSounds: Sound[] = [];

  public constructor(private readonly scene: Scene) {
    this.scene.onReset.subscribe(this.reset);
    this.scene.onReloaded.subscribe(this.reset);
    this.scene.onRecalculated.subscribe(this.handleRecalculated);
    // The scene moves when one before it changes its length.
    this.scene.onCacheChanged.subscribe(this.place, false);
  }

  public add(settings: SoundSettings, offset?: number) {
    const playbackTime = this.scene.playback.time + (offset ?? 0);

    this.registeredSounds.push({
      offset: playbackTime,
      realPlaybackRate:
        Math.pow(2, (settings.detune ?? 0) / 1200) *
        (settings.playbackRate ?? 1),
      ...settings,
    });
  }

  /**
   * The sounds the scene's current run has played so far.
   */
  public getSounds(): readonly Sound[] {
    return this.registeredSounds;
  }

  /**
   * The sounds of the scene's last complete run, placed where the scene begins
   * now.
   *
   * @remarks
   * Unlike {@link getSounds}, these do not depend on how far the scene was run
   * since: a seek starts it anew, and a scene that is not recalculated keeps
   * what its last calculation played.
   */
  public getCalculatedSounds(): readonly Sound[] {
    return this.sounds.current;
  }

  private start() {
    return this.scene.playback.framesToSeconds(this.scene.firstFrame);
  }

  private handleRecalculated = () => {
    const start = this.start();
    this.calculatedSounds = this.registeredSounds.map(sound => ({
      ...sound,
      offset: sound.offset - start,
    }));
    this.place();
  };

  private place = () => {
    const start = this.start();
    this.sounds.current = this.calculatedSounds.map(sound => ({
      ...sound,
      offset: sound.offset + start,
    }));
  };

  private reset = () => {
    this.registeredSounds = [];
  };
}
