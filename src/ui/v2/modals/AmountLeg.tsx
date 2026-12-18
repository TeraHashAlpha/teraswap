'use client'

import { useState } from 'react'
import { cx } from '../primitives/cx'

const CAPS = 'font-v2-mono text-[12px] uppercase tracking-[1.5px] text-v2-muted'

/**
 * [goal 181] One side of the review sheet's hero: label and chain, the amount large with the token beside it, the fiat line under it.
 * Every value is a string it is given. `testId` wraps the label, the amount and the symbol only, so its text stays what the old
 * one-line row read (the space between amount and symbol included — the grid does not draw it); chain and fiat sit beside it.
 */
export function AmountLeg({ testId, label, chain, amount, symbol, logo, fiat, cream = false }: { testId: string; label: string; chain: string | null; amount: string; symbol: string; logo: string; fiat: string | null; cream?: boolean }) {
  // The logo that failed, not a flag: a new token gets its own try.
  const [failed, setFailed] = useState<string | null>(null)
  return (
    <div className="ts-review-leg">
      <div className="ts-review-leg-main" data-testid={testId}>
        <span className={cx(CAPS, 'font-semibold')}>{label}</span>
        <span className={cx('ts-review-amount min-w-0 break-words font-v2-mono tabular-nums', cream ? 'text-v2-cream' : 'text-v2-text')}>{amount}</span>{' '}
        <span className="inline-flex items-center gap-2 self-center font-v2-mono text-[15px] font-semibold text-v2-text">
          {logo && failed !== logo ? (
            // eslint-disable-next-line @next/next/no-img-element -- remote token logos, same as the card's selector
            <img src={logo} alt="" width={22} height={22} className="h-[22px] w-[22px] rounded-full" onError={() => setFailed(logo)} />
          ) : (
            <span aria-hidden="true" data-letter={symbol.slice(0, 1)} className="ts-review-logo-fallback inline-flex h-[22px] w-[22px] items-center justify-center rounded-full bg-v2-surface2 text-[12px]" />
          )}
          <span>{symbol}</span>
        </span>
      </div>
      {chain && (
        <span data-leg-chain="" className={cx(CAPS, 'ts-review-leg-chain')}>
          {chain}
        </span>
      )}
      {fiat && (
        <p data-leg-fiat="" className="mt-1 font-v2-mono text-[13px] tabular-nums text-v2-muted">
          {fiat}
        </p>
      )}
    </div>
  )
}
