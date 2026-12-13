import styles from './Timeline.module.scss';

import type {Scene} from '@motion-canvas/core';
import type {TimeEvent} from '@motion-canvas/core/lib/scenes/timeEvents';
import {useLayoutEffect, useState} from 'preact/hooks';
import {useApplication, useTimelineContext} from '../../contexts';
import {labelClipDraggingLeftSignal} from '../../signals';
import {findAndOpenFirstUserFile} from '../../utils';

interface LabelProps {
  event: TimeEvent;
  scene: Scene;
}

export function Label({event, scene}: LabelProps) {
  const {framesToPercents, pixelsToFrames} = useTimelineContext();
  const {player} = useApplication();
  const [eventTime, setEventTime] = useState(event.offset);
  const [alone, setAlone] = useState(false);
  // An event of the scene waits at least until the animation gets there.
  // One that is moved by its owner may be put earlier, as far as its owner
  // allows: what leads up to it is then expected to make room.
  const least = !event.move
    ? 0
    : alone || event.earliest === undefined
      ? -event.initialTime
      : event.earliest - event.initialTime;

  // Every run of the scene registers its events anew. An external event is
  // put where that run left it, also when its offset came out the same.
  useLayoutEffect(() => {
    setEventTime(event.offset);
  }, [event.offset, event.external ? event : null]);

  return (
    <>
      <div
        onDblClick={async () => {
          if (event.stack) {
            await findAndOpenFirstUserFile(event.stack);
          }
        }}
        onPointerDown={e => {
          e.preventDefault();
          if (e.button === 0) {
            // Its time is not stored in the scene: only its owner can move it.
            if (event.external && !event.move) return;
            e.stopPropagation();
            e.currentTarget.setPointerCapture(e.pointerId);
            setAlone(e.shiftKey);
            labelClipDraggingLeftSignal.value =
              event.initialTime + Math.max(least, eventTime);
          } else if (e.button === 1) {
            player.requestSeek(
              scene.firstFrame +
                player.status.secondsToFrames(event.initialTime + event.offset),
            );
          }
        }}
        onPointerMove={e => {
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.stopPropagation();
            const newTime =
              eventTime +
              player.status.framesToSeconds(pixelsToFrames(e.movementX));
            labelClipDraggingLeftSignal.value =
              event.initialTime + Math.max(least, newTime);
            setAlone(e.shiftKey);
            setEventTime(newTime);
          }
        }}
        onPointerUp={e => {
          if (e.button === 0) {
            e.currentTarget.releasePointerCapture(e.pointerId);
            labelClipDraggingLeftSignal.value = null;
            const newFrame = Math.max(least, eventTime);
            setEventTime(newFrame);
            if (event.move) {
              // Moved by its owner; if that changes nothing, it goes back.
              const moved =
                event.offset !== newFrame &&
                event.move(event.initialTime + newFrame, e.shiftKey) !== false;
              if (!moved) {
                setEventTime(event.offset);
              }
            } else if (event.offset !== newFrame) {
              scene.timeEvents.set(event.name, newFrame, e.shiftKey);
            }
          }
        }}
        className={styles.labelClip}
        data-name={event.name}
        style={{
          left: `${framesToPercents(
            scene.firstFrame +
              scene.playback.secondsToFrames(
                event.initialTime + Math.max(least, eventTime),
              ),
          )}%`,
        }}
      />
      <div
        className={styles.labelClipTarget}
        style={{
          left: `${framesToPercents(
            scene.firstFrame + scene.playback.secondsToFrames(event.targetTime),
          )}%`,
        }}
      />
      <div
        className={styles.labelClipStart}
        style={{
          left: `${framesToPercents(
            scene.firstFrame +
              scene.playback.secondsToFrames(event.initialTime),
          )}%`,
          width: `${Math.max(
            0,
            framesToPercents(scene.playback.secondsToFrames(eventTime)),
          )}%`,
        }}
      />
    </>
  );
}
