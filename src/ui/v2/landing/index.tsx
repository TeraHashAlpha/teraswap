'use client'

import './landing.css'
import { v2FontClassNames } from '../font-loader'
import { LIGHT_LANDING_PHOTO } from '../photos/light'
import { NARRATIVE_PHOTOS } from '../photos/narrative'
import { useIsLight } from '../theme/use-is-light'
import { HelpFab, MusicToggle } from '../shell/Fabs'
import { Footer } from '../shell/Footer'
import { V2ToastProvider } from '../shell/toasts'
import { Hero } from './Hero'
import { Intro } from './Intro'
import { LandingHeader } from './LandingHeader'
import { NarrativeStack } from './NarrativeStack'
import { STILL_PHOTO, photosFor } from './narrative'
import { BottomCtaSection, DifferentSection, DocsSection, ExperienceSection, FeaturesSection, PerformanceSection, SecuritySection } from './Sections'

/** The landing's photos outside the stack, in page order — the footer names each author once (the hero still, then the other stills). */
const LANDING_PHOTOS = [NARRATIVE_PHOTOS[STILL_PHOTO.hero], NARRATIVE_PHOTOS[STILL_PHOTO.performance], NARRATIVE_PHOTOS[STILL_PHOTO.why], NARRATIVE_PHOTOS[STILL_PHOTO.cta]] as const
/** The narrative photos a ≤ 600 px viewport shows: the footer band is the only place their credit appears there. */
const MOBILE_NARRATIVE_PHOTOS = photosFor(true).map((id) => NARRATIVE_PHOTOS[id])
/** [light mode] One photograph at every section, so one name. */
const LIGHT_LANDING_PHOTOS = [NARRATIVE_PHOTOS[LIGHT_LANDING_PHOTO]] as const

/**
 * [ADR-025] The v2 landing (pack 10 / 10a / m01; landing-a hero, landing-b rhythm): ten sections — header, hero,
 * performance, why, security, experience, features, roadmap, bottom CTA, docs — then the shell footer (section 10).
 * Shown at `/` for a visitor who has not launched the app (HomeV2 holds the same landing-vs-app state v1 does). Every
 * CTA calls `onLaunchApp`, v1's `handleLaunchApp`.
 */
export function LandingV2({ onLaunchApp }: { onLaunchApp: () => void }) {
  const light = useIsLight()
  return (
    <V2ToastProvider>
      <div data-ts-ui="v2" data-ts-landing="" className={`ts-v2 relative min-h-screen ${v2FontClassNames}`}>
        <Intro />
        <NarrativeStack />
        <LandingHeader onLaunchApp={onLaunchApp} />
        <main>
          <Hero onLaunchApp={onLaunchApp} />
          <PerformanceSection />
          <DifferentSection />
          <SecuritySection />
          <ExperienceSection onLaunchApp={onLaunchApp} />
          <FeaturesSection />
          <BottomCtaSection onLaunchApp={onLaunchApp} />
          <DocsSection />
        </main>
        <div className="ts-v2-opaque">
          <Footer photos={light ? LIGHT_LANDING_PHOTOS : LANDING_PHOTOS} mobilePhotos={light ? undefined : MOBILE_NARRATIVE_PHOTOS} />
        </div>
        <MusicToggle />
        <HelpFab />
      </div>
    </V2ToastProvider>
  )
}
