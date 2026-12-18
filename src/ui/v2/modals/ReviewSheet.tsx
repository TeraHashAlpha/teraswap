'use client'

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { decodeTransactionPreview } from '@/lib/calldata-decoder'
import { FEE_COLLECTOR_ADDRESS } from '@/lib/constants'
import { fmtToken } from '@/lib/format'
import { Button, EyebrowLabel, Skeleton } from '../primitives'
import { shortAddress } from '../shell/format-address'
import { TierNotice } from '../swap/TierNotice'
import { AmountLeg } from './AmountLeg'
import { Sheet } from './Sheet'
import { ConsentBlock, Mark, ReviewRow } from './parts'
import { consentRequired, decodedMinimumOutput, type ReviewModel } from './review-model'

/**
 * The frozen, signable half of the review — what `useSwap` holds once /api/swap has answered (`pendingSwap`). B4 has none (display
 * only), so the sheet renders the quote half alone; B5 passes this and the calldata rows below appear, byte-for-byte what v1's
 * TransactionPreview shows. Same decoder (`decodeTransactionPreview`), same rules.
 */
export interface ReviewPending {
  calldata: string
  routerAddress: string
  source: string
  /** The signer's address — only used to label the decoded recipient. */
  userAddress: string
  routeViaFeeCollector: boolean
  /** [H-04] FeeCollector-enforced minimum output, raw. Only meaningful when routeViaFeeCollector. */
  minimumOutput?: bigint
  /** For the minimum-output line: decimals of the buy token. */
  decimalsOut: number
  /** [A69 H-1] The buy token's address — the decoded router floor is only shown when the calldata's buy token is this one (v1's `formatDecodedAmount` guard). */
  tokenOutAddress: string
}

export interface ReviewConfirm {
  /** v1's `executeSwap(…, { unpricedAck: true })` — true only after the consent box was ticked. */
  unpricedAck: boolean
}

function formatDeadline(timestamp: number): string {
  const diff = timestamp - Math.floor(Date.now() / 1000)
  if (diff <= 0) return 'Expired'
  if (diff < 60) return `${diff}s remaining`
  if (diff < 3600) return `${Math.floor(diff / 60)}m remaining`
  return `${Math.floor(diff / 3600)}h remaining`
}

/**
 * [ADR-025] Round 7 frames 26 / m03 — "Review Transaction" as a full-bleed sheet (bottom sheet on a phone). Field set = v1's
 * TransactionPreview (source, send / receive, minimum output, recipient, route, deadline, validation, selector, raw calldata) plus
 * the owner's extras from the quote object (rate, route path, max slippage, platform fee, est. gas, price-tier line). The unpriced
 * consent (#608) sits inline and GATES Confirm; a server 409 (`ackRequired`) brings it back unticked. Confirm is the screen's one
 * solid cream CTA; B5 drives its label and handler from the swap hooks.
 *
 * [goal 175, owner 2026-12-16] The button shows without scrolling: Source, Send, Receive, Minimum output, Route and Recipient stay on
 * the sheet; rate, max slippage, est. gas, platform fee, validation, selector and raw calldata sit behind "Details", closed on every
 * open. Nothing that warns, refuses or asks goes behind it — a selector that is not validated brings Validation and Selector out.
 */
export function ReviewSheet({
  model,
  pending,
  ackRequired = false,
  confirmLabel = 'Confirm & Sign',
  confirmBusy = false,
  confirmDisabled = false,
  confirmTone = 'primary',
  step,
  onConfirm,
  onCancel,
}: {
  model: ReviewModel
  pending?: ReviewPending
  /** /api/swap answered 409 `unpriced_ack_required` (useSwap.unpricedAckRequired / the split hook's). */
  ackRequired?: boolean
  /** B5: the button's words follow the hooks' state (v1's SwapButton labels); B4's default when nothing is in flight. */
  confirmLabel?: string
  /** B5: a hook is working (approving / building / simulating) — the button is held and the sheet reads as busy. */
  confirmBusy?: boolean
  /** [A69 L-1] Confirm cannot be pressed at all (a price-gate block, no quote to execute): a real `disabled`, with `confirmLabel` saying why. */
  confirmDisabled?: boolean
  confirmTone?: 'primary' | 'loading' | 'error'
  /** B5: v1's approval stepper / exact-approval note, between the details and the buttons. */
  step?: ReactNode
  onConfirm: (c: ReviewConfirm) => void
  onCancel: () => void
}) {
  const needsConsent = consentRequired(model, ackRequired)
  const [ack, setAck] = useState(false)
  // A 409 is a fresh question: any earlier tick is void (derived during render, React's documented pattern for resetting state on a prop change).
  const [prevAckRequired, setPrevAckRequired] = useState(ackRequired)
  if (ackRequired !== prevAckRequired) {
    setPrevAckRequired(ackRequired)
    if (ackRequired) setAck(false)
  }
  const [showRaw, setShowRaw] = useState(false)
  // Per mount, so every opening of the sheet starts closed.
  const [showDetails, setShowDetails] = useState(false)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const consentRef = useRef<HTMLInputElement>(null)
  // A 409 turns the (focused) Confirm into a gated button and brings the consent back unticked: put focus on the box so it is not
  // dropped to the page behind the sheet. Derived from the prop change, in the same render step that voids the old tick.
  useEffect(() => {
    if (ackRequired) consentRef.current?.focus({ preventScroll: true })
  }, [ackRequired])

  const preview = useMemo(() => (pending ? decodeTransactionPreview(pending.calldata, pending.routerAddress, pending.source) : null), [pending])
  const decodeFailed = preview?.functionName === 'unknown'
  const recipient = useMemo(() => {
    if (!pending || !preview) return null
    if (!preview.recipient) return { text: 'msg.sender', badge: 'implicit' as const }
    const lower = preview.recipient.toLowerCase()
    const badge = lower === pending.userAddress.toLowerCase() ? ('match' as const) : lower === FEE_COLLECTOR_ADDRESS.toLowerCase() ? ('feecollector' as const) : ('other' as const)
    return { text: shortAddress(preview.recipient), badge }
  }, [pending, preview])
  const enforcedMinOut =
    pending && pending.routeViaFeeCollector && pending.minimumOutput != null && pending.minimumOutput > 0n ? `${fmtToken(pending.minimumOutput, pending.decimalsOut)} ${model.symbolOut}` : null
  // [A69 H-1] Otherwise the router floor decoded from the FROZEN calldata — TransactionPreview.tsx:113,208-213. Never a figure the card
  // computed from the quote: until the hook has frozen the transaction there is nothing to show (a skeleton while it works, else no row).
  const decodedMinOut = pending && preview ? decodedMinimumOutput(preview, pending.tokenOutAddress) : null
  const minOutShown = enforcedMinOut ?? (decodedMinOut !== null && pending ? `${fmtToken(decodedMinOut, pending.decimalsOut)} ${model.symbolOut}` : null)
  const awaitingFrozen = !pending && confirmBusy

  // The consent gate is a real `disabled` (the button was never the focus there). A busy hook is NOT: the button the user just pressed
  // keeps focus (`aria-disabled`) so the sheet never drops it to the page behind while approving / preparing / simulating.
  const consentGated = needsConsent && !ack

  // One row each, two places: behind Details when the selector is validated, on the sheet when it is not.
  const selectorRows = preview && (
    <>
      <ReviewRow label="Validation" tone={preview.validated ? 'green' : 'amber'} testId="review-validation" wrap>
        {preview.validated ? (
          <>
            <span aria-hidden="true">✓</span> Validated selector
          </>
        ) : (
          <>
            <span aria-hidden="true">⚠</span> {preview.validationReason ?? 'Unvalidated'}
          </>
        )}
      </ReviewRow>
      <ReviewRow label="Selector" testId="review-selector">
        {preview.selector}
      </ReviewRow>
    </>
  )

  return (
    <Sheet
      name="review"
      size="md"
      eyebrow={<EyebrowLabel className="ts-review-eyebrow">{model.chainName ? `Swap · ${model.chainName}` : 'Swap'}</EyebrowLabel>}
      title="Review Transaction"
      subtitle="Verify the details before signing"
      onClose={onCancel}
      closeButton
      initialFocusRef={cancelRef}
      dismissOnEscape={!confirmBusy}
    >
      {decodeFailed && <p className="mt-4 border-l-2 ts-v2-accent-stroke pl-3 text-[13px] text-v2-amber">Could not decode transaction details. Verify in your wallet before signing.</p>}

      <div className="mt-5 ts-v2-rule-t" data-testid="review-amounts">
        <AmountLeg testId="review-send" label="Send" chain={model.chainName} amount={model.send} symbol={model.symbolIn} logo={model.logoIn} fiat={model.fiatIn} />
        <div aria-hidden="true" className="ts-review-arrow text-v2-cream">
          ↓
        </div>
        <AmountLeg testId="review-receive" label="Receive (est.)" chain={model.chainName} amount={model.receive} symbol={model.symbolOut} logo={model.logoOut} fiat={model.fiatOut} cream />
      </div>

      <div className="ts-review-block mt-2 ts-v2-rule-t pt-2">
        <ReviewRow label="Source" testId="review-source">
          <span className="font-sans text-[15px] font-semibold text-v2-text">{preview ? preview.sourceDex : model.sourceLabel}</span>
          {preview && preview.functionName !== 'unknown' && <span className="ml-2 text-[12px] text-v2-muted">{preview.functionName}()</span>}
          {model.intent && <span className="ml-2 align-middle"><Mark tone="cream">Gasless</Mark></span>}
        </ReviewRow>
        {model.intent && (
          <ReviewRow label="Gas fee" testId="review-cow-gas">
            $0.00 <span className="text-[12px] text-v2-muted">(paid by solver)</span>
          </ReviewRow>
        )}
        <ReviewRow label="Route" testId="review-route" wrap>
          <span className="break-words">{model.route}</span>
          {pending?.routeViaFeeCollector && <span className="block text-v2-cream">Via TeraSwap FeeCollector (0.1% fee)</span>}
        </ReviewRow>
      </div>

      {(minOutShown !== null || awaitingFrozen) && (
        <div className="ts-review-block mt-2 ts-v2-rule-t pt-2">
          <ReviewRow
            label={
              <span className="inline-flex flex-wrap items-center gap-x-2">
                Minimum output
                {enforcedMinOut && <Mark>Enforced on-chain</Mark>}
              </span>
            }
            testId={minOutShown !== null ? 'review-min' : 'review-min-pending'}
          >
            {minOutShown ?? <Skeleton height={14} width={96} />}
          </ReviewRow>
        </div>
      )}

      {preview && recipient && (
        <div className="ts-review-block mt-2 ts-v2-rule-t pt-2" data-testid="review-decoded">
          <ReviewRow label="Recipient" testId="review-recipient" wrap>
            {recipient.text}{' '}
            {recipient.badge === 'match' && <Mark>Your wallet</Mark>}
            {recipient.badge === 'implicit' && <Mark tone="cream">Implicit</Mark>}
            {recipient.badge === 'feecollector' && <Mark tone="cream">FeeCollector</Mark>}
            {recipient.badge === 'other' && <Mark tone="amber">Unknown</Mark>}
          </ReviewRow>
          {preview.deadline != null && preview.deadline > 0 && <ReviewRow label="Deadline">{formatDeadline(preview.deadline)}</ReviewRow>}
          {!preview.validated && selectorRows}
        </div>
      )}

      {/* The tier line: single-source → v1's amber notice; unpriced → the consent block below instead of the one-line notice. */}
      {model.tier?.tier === 'single-source' && (
        <div className="mt-3">
          <TierNotice tier={model.tier} />
        </div>
      )}
      {needsConsent && <ConsentBlock values={model.consent} checked={ack} onChange={setAck} checkboxRef={consentRef} />}

      <Button variant="text" className="mt-2" aria-expanded={showDetails} onClick={() => setShowDetails(!showDetails)}>
        <span aria-hidden="true">{showDetails ? '▾' : '▸'}&nbsp;</span>Details
      </Button>
      {showDetails && (
        <div data-testid="review-details">
          <ReviewRow label="Rate" testId="review-rate">
            {model.rate}
          </ReviewRow>
          <ReviewRow label="Max slippage" testId="review-slippage">
            {model.slippage}
          </ReviewRow>
          <ReviewRow label="Est. gas" tone={model.gasFree ? 'green' : undefined} testId="review-gas" wrap>
            {model.gas}
          </ReviewRow>
          <ReviewRow label={model.feeLabel} tone={model.feeValue ? undefined : 'green'} testId="review-fee" wrap>
            {model.feeValue ?? 'Free'}
          </ReviewRow>
          {model.approval && (
            <ReviewRow label="Approval" tone="green" testId="review-approval" wrap>
              {model.approval}
            </ReviewRow>
          )}
          {preview && (
            <>
              {preview.validated && selectorRows}
              <div className="mt-1 ts-v2-rule-t">
                <button
                  type="button"
                  aria-expanded={showRaw}
                  onClick={() => setShowRaw(!showRaw)}
                  className="flex min-h-[44px] w-full items-center justify-between text-[13px] text-v2-muted hover:text-v2-text focus-visible:outline focus-visible:outline-2 focus-visible:outline-v2-teal"
                >
                  <span>Raw calldata ({Math.floor(pending!.calldata.length / 2)} bytes)</span>
                  <span aria-hidden="true">{showRaw ? '▲' : '▼'}</span>
                </button>
                {showRaw && <div className="mb-2 max-h-24 overflow-auto break-all font-v2-mono text-[12px] leading-relaxed text-v2-muted">{pending!.calldata}</div>}
              </div>
            </>
          )}
          {model.delta && (
            <p data-testid="review-delta" className="py-1 text-right font-v2-mono text-[13px] font-semibold text-v2-green">
              {model.delta}
            </p>
          )}
        </div>
      )}

      {step}

      <div className="ts-review-actions mt-6 flex flex-col gap-1">
        <Button
          variant="primary"
          disabled={consentGated || confirmDisabled}
          aria-disabled={confirmBusy || undefined}
          aria-busy={confirmBusy || undefined}
          data-tone={confirmTone}
          className="w-full aria-disabled:cursor-wait aria-disabled:bg-v2-surface2 aria-disabled:text-v2-dim"
          onClick={() => {
            if (!confirmBusy && !confirmDisabled) onConfirm({ unpricedAck: needsConsent && ack })
          }}
          data-testid="review-confirm"
        >
          {confirmLabel === 'Confirm & Sign' ? <>Confirm &amp; Sign</> : confirmLabel}
        </Button>
        <Button ref={cancelRef} variant="text" className="ts-review-cancel w-full" aria-disabled={confirmBusy || undefined} onClick={() => !confirmBusy && onCancel()} data-testid="review-cancel">
          Cancel
        </Button>
      </div>
    </Sheet>
  )
}
