import {Logger} from '../app';
import {Sound} from '../scenes';
import {AudioManager} from './AudioManager';
import {AudioResourceManager} from './AudioResourceManager';

export class AudioManagerPool {
  private readonly context = new AudioContext();

  private pool: AudioManager[] = [];
  private managers: Map<Sound, AudioManager> = new Map();
  private sounds: Sound[] = [];

  private muted: boolean = true;
  private volume: number = 1;
  private paused: boolean = true;

  public constructor(
    private readonly logger: Logger,
    private readonly audioResources: AudioResourceManager,
  ) {}

  public async setupPool(sounds: Sound[]) {
    for (const manager of this.pool) {
      manager.dispose();
    }
    this.pool = [];
    for (const manager of this.managers.values()) {
      manager.dispose();
    }
    this.managers.clear();
    this.sounds = sounds;
  }

  public setMuted(muted: boolean) {
    this.muted = muted;
    this.managers.forEach(manager => manager.setMuted(muted));
  }

  public setVolume(volume: number) {
    this.volume = volume;
    this.managers.forEach(manager => manager.setVolume(volume));
  }

  public setTime(time: number) {
    this.managers.forEach(manager => manager.setTime(time));
  }

  public async setPaused(paused: boolean) {
    this.paused = paused;
    await Promise.all(
      Array.from(this.managers.values()).map(manager =>
        manager.setPaused(paused),
      ),
    );
  }

  private isInRange(sound: Sound, time: number) {
    const duration = this.audioResources.peekDuration(sound.audio);
    const audioStart = sound.start ?? 0;
    const audioEnd = Math.min(duration, sound.end ?? Infinity);
    const audioDuration = (audioEnd - audioStart) / sound.realPlaybackRate;

    return time >= sound.offset && time < sound.offset + audioDuration;
  }

  public prepare(time: number) {
    for (const sound of this.sounds) {
      if (this.isInRange(sound, time)) {
        let manager = this.managers.get(sound);
        if (manager) continue;

        // sound is starting
        manager = this.pool.pop() ?? this.spawn();
        manager.setSound(sound);
        manager.setMuted(this.muted);
        manager.setVolume(this.volume);
        manager.setTime(time);
        manager.setPaused(this.paused);
        this.managers.set(sound, manager);
      } else {
        const manager = this.managers.get(sound);
        if (!manager) continue;

        // sound has ended
        manager.setPaused(true);
        this.pool.push(manager);
        this.managers.delete(sound);
      }
    }
  }

  /**
   * A sound that plays at the given time, for the animation to catch up with
   * when it falls behind.
   *
   * @param time - The time of the animation, in seconds.
   *
   * @returns The manager of the sound, or `null` if none plays.
   */
  public clock(time: number): AudioManager | null {
    if (this.paused) return null;
    for (const manager of this.managers.values()) {
      // Its own time has to be within the sound as well: right after it
      // started, an element may still report where it was before.
      if (
        manager.isReady() &&
        manager.isPlaying() &&
        manager.isInRange(time) &&
        manager.isInRange(manager.getTime())
      ) {
        return manager;
      }
    }
    return null;
  }

  public spawn() {
    return new AudioManager(this.logger, this.context);
  }

  public resume() {
    if (this.context.state === 'suspended') {
      this.context.resume();
    }
  }
}
