import type {SubscribableValueEvent} from '../../events';
import type {TimeEvent} from './TimeEvent';

/**
 * An interface for classes managing the time events.
 */
export interface TimeEvents {
  /**
   * Triggered when time events change.
   *
   * @eventProperty
   */
  get onChanged(): SubscribableValueEvent<TimeEvent[]>;
  /**
   * Change the time offset of the given event.
   *
   * @param name - The name of the event.
   * @param offset - The time offset in seconds.
   * @param preserve - Whether the timing of the consecutive events should be
   *                   preserved. When set to `true` their offsets will be
   *                   adjusted to keep them in place.
   */
  set(name: string, offset: number, preserve?: boolean): void;
  /**
   * Register a time event.
   *
   * @param name - The name of the event.
   * @param initialTime - Time in seconds, relative to the beginning of the
   *                      scene, at which the event was registered.
   *
   * @returns The duration of the event in seconds.
   *
   * @internal
   */
  register(name: string, initialTime: number): number;
  /**
   * Show an event whose target time is decided elsewhere.
   *
   * @remarks
   * Used for events that take their time from a source other than the scene's
   * meta file, such as a voiceover. The event appears on the timeline like
   * any other, but it is not stored.
   *
   * @param name - The name of the event.
   * @param initialTime - Time in seconds, relative to the beginning of the
   *                      scene, at which the event was registered.
   * @param targetTime - Time in seconds, relative to the beginning of the
   *                     scene, at which the event ends.
   * @param move - Called when the event is moved on the timeline. Without
   *               it the event cannot be moved. See {@link TimeEvent.move}.
   * @param earliest - See {@link TimeEvent.earliest}.
   */
  registerExternal(
    name: string,
    initialTime: number,
    targetTime: number,
    move?: (targetTime: number, preserve: boolean) => boolean | void,
    earliest?: number,
  ): void;
}
