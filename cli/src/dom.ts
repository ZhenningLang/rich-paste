// Node has no DOMParser. jsdom is what the desktop tests use for a whole page: Readability
// does not run on the smaller DOM implementations (domino, linkedom, happy-dom).

import { JSDOM } from 'jsdom'

export function parseHtml(html: string): Document {
  return new JSDOM(html).window.document
}
