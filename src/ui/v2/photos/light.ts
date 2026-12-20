/**
 * [light mode] The light photographs: the pack's pre-baked paper composites of the same eight stills (same subject, same
 * photographer, so the same credit), one 1920x1080 file each. They are static imports like the dark set, hashed and served from our
 * own origin, and nothing asks for one unless the light theme is on screen.
 *
 * The map per route is the pack's (README §4). The app tabs keep their dark assignment; the landing is the overpass throughout;
 * Docs, Terms and Privacy all share the Swap still.
 */
import { urlOf } from './photos'
import type { NarrativePhotoId } from './narrative'
import { TAB_PHOTO } from './tab-photos'
import type { V2TabId } from '../shell/tab-paths'
import type { V2DocsLegalPage } from '../shell/docs-legal-paths'

import archlight from './narrative/light-archlight.webp'
import archnight from './narrative/light-archnight.webp'
import footbridge from './narrative/light-footbridge.webp'
import highway from './narrative/light-highway.webp'
import overpass from './narrative/light-overpass.webp'
import tunnel from './narrative/light-tunnel.webp'
import underpass from './narrative/light-underpass.webp'
import zakim from './narrative/light-zakim.webp'

export const LIGHT_PHOTO_URL: Record<NarrativePhotoId, string> = {
  archlight: urlOf(archlight),
  archnight: urlOf(archnight),
  footbridge: urlOf(footbridge),
  highway: urlOf(highway),
  overpass: urlOf(overpass),
  tunnel: urlOf(tunnel),
  underpass: urlOf(underpass),
  zakim: urlOf(zakim),
}

export const LIGHT_TAB_PHOTO: Record<V2TabId, NarrativePhotoId> = TAB_PHOTO

export const LIGHT_DOCS_LEGAL_PHOTO: Record<V2DocsLegalPage, NarrativePhotoId> = { docs: 'zakim', terms: 'zakim', privacy: 'zakim' }

/** `/`: every landing section. The stylesheet (photos/photo-light.css) names the same file; a test holds the two together. */
export const LIGHT_LANDING_PHOTO: NarrativePhotoId = 'overpass'
