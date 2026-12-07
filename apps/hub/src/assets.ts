/**
 * The hub's own stylesheet, fonts and artwork, read once at start. Everything a page loads comes from this origin:
 * the Content-Security-Policy allows nothing else.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const STATIC = join(dirname(fileURLToPath(import.meta.url)), '..', 'static');

export const CSS = readFileSync(join(STATIC, 'hub.css'), 'utf8');

/**
 * Part of the stylesheet's address. Pages and the stylesheet change together in a release, and the stylesheet may be
 * cached for an hour: without this, a new page could be laid out by the previous release's styles.
 */
export const CSS_VERSION = createHash('sha256').update(CSS).digest('hex').slice(0, 10);

/**
 * IBM Plex Sans and IBM Plex Mono (SIL Open Font License, static/fonts/OFL.txt), unmodified Latin subsets, by file
 * name. A Map, so a request for a name like "constructor" finds nothing; the route serves these and no other file.
 */
export const FONTS: ReadonlyMap<string, Buffer> = new Map(
  ['ibm-plex-sans-latin-wght-normal.woff2', 'ibm-plex-mono-latin-400-normal.woff2', 'ibm-plex-mono-latin-500-normal.woff2'].map((name) => [name, readFileSync(join(STATIC, 'fonts', name))]),
);

/** The guilloché rosette behind the sign-in card, used as a CSS mask. */
export const LACE_SVG = readFileSync(join(STATIC, 'guilloche.svg'), 'utf8');

/** The mark, as the favicon. */
export const FAVICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 28"><rect width="28" height="28" rx="7" fill="#2b3fd4"/><path d="M6.5 18.5 11 12l3.2 4.2 3.2-7.4 4.1 9.7" fill="none" stroke="#fff" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
