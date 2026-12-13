/**
 * Represents a time event at runtime.
 */
export interface TimeEvent {
  /**
   * Name of the event.
   */
  name: string;
  /**
   * Time in seconds, relative to the beginning of the scene, at which the event
   * was registered.
   *
   * @remarks
   * In other words, the moment at which {@link flow.waitUntil} for this event
   * was invoked.
   */
  initialTime: number;
  /**
   * Time in seconds, relative to the beginning of the scene, at which the event
   * should end.
   */
  targetTime: number;
  /**
   * Duration of the event in seconds.
   */
  offset: number;
  /**
   * Stack trace at the moment of registration.
   */
  stack?: string;
  /**
   * Whether the target time was decided outside of the scene's meta file.
   *
   * @remarks
   * Such an event is shown on the timeline but never saved.
   * {@link TimeEvents.set} hands a change to {@link move}, if there is one.
   */
  external?: boolean;
  /**
   * Called when an external event is moved on the timeline.
   *
   * @param targetTime - Time in seconds, relative to the beginning of the
   *                     scene, to which the event was moved.
   * @param preserve - Whether whatever follows the event should stay where
   *                   it is.
   *
   * @returns `false` if the move changed nothing, so that the timeline can
   *          put the event back where it was.
   */
  move?: (targetTime: number, preserve: boolean) => boolean | void;
  /**
   * The earliest time in seconds, relative to the beginning of the scene, an
   * external event can be moved to while what follows it moves along.
   */
  earliest?: number;
}
