import { useCallback, useEffect, useRef, useState } from 'react'
import type { Token } from '@/lib/tokens'
import type { SwapStatus } from './useSwap'

/** What the choice was made for. Any of these changing ends it. */
export interface CowChoiceTrade {
  account: string | undefined
  chainId: number
  tokenIn: Token | null
  tokenOut: Token | null
  amountIn: string
  slippage: number
}

/**
 * [goal 199 R2-5, R3-3] The person pressed "Use CoW Swap" on the last screen: CoW is the selected route for THIS trade, whatever pays
 * more. The choice ends when the trade changes, and does not come back with it; when the person cancels (`clear`); and when the swap
 * ends (useEndCowChoice). After that the card picks the best route. v1 and v2 share this.
 */
export function useCowChoice(t: CowChoiceTrade) {
  const key = [t.account?.toLowerCase() ?? '', t.chainId, t.tokenIn?.address ?? '', t.tokenOut?.address ?? '', t.amountIn, t.slippage].join(':')
  const [chosenFor, setChosenFor] = useState<string | null>(null)
  if (chosenFor !== null && chosenFor !== key) setChosenFor(null)
  const choose = useCallback(() => setChosenFor(key), [key])
  const clear = useCallback(() => setChosenFor(null), [])
  return { chosen: chosenFor === key, choose, clear }
}

/**
 * CoW itself failed or was declined (`cowFailed`, useSwap): the choice ends at once. A limit, a lost connection or a missing approval is
 * not CoW's failure, and the next press asks it again. It went through: the choice ends with the success screen, whose "saved"
 * figure is computed from the selected route and must stay the one that was signed (the button is disabled until then).
 */
export function useEndCowChoice(status: SwapStatus, cowFailed: boolean, clear: () => void) {
  const last = useRef(status)
  useEffect(() => {
    if ((status === 'error' && cowFailed) || (last.current === 'success' && status !== 'success')) clear()
    last.current = status
  }, [status, cowFailed, clear])
}
