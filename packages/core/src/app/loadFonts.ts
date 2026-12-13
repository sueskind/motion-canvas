import type {Logger} from './Logger';

/**
 * How long to wait for the fonts, in milliseconds.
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
export async function loadFonts(logger: Logger) {
  if (typeof document === 'undefined' || !document.fonts) return;
  const fonts: Promise<unknown>[] = [];
  document.fonts.forEach(font => fonts.push(font.load()));

  // A font that fails to load is none of the caller's business, and neither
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
