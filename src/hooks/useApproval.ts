import { useState, useEffect, useCallback } from 'react'
import { useAccount, useReadContract, useWriteContract, useWaitForTransactionReceipt } from 'wagmi'
import { erc20Abi, parseUnits } from 'viem'
import type { ApprovalPlan } from '@/lib/approvals'
import { isNativeETH, type Token } from '@/lib/tokens'
import { trackWalletActivity } from '@/lib/wallet-activity-tracker'
import { isTrustedSpender } from '@/lib/trusted-addresses'
import { useActiveChainId } from './useChainId'

export type ApprovalStatus = 'idle' | 'checking' | 'approving' | 'ready' | 'error'

interface UseApprovalResult {
  plan: ApprovalPlan | null
  status: ApprovalStatus
  error: string | null
  /** Call this to execute the necessary approval steps */
  approve: () => Promise<void>
  /** Is the token ready to be swapped? (no further approval needed) */
  isReady: boolean
}

export function useApproval(
  tokenIn: Token | null,
  amountIn: string,
  spenderAddress: `0x${string}` | undefined,
): UseApprovalResult {
  const { address } = useAccount()
  const chainId = useActiveChainId() // [P222] chain-aware spender allowlist
  const [plan, setPlan] = useState<ApprovalPlan | null>(null)
  const [status, setStatus] = useState<ApprovalStatus>('idle')
  const [approvalError, setApprovalError] = useState<string | null>(null)

  const isNative = tokenIn ? isNativeETH(tokenIn) : true
  let rawAmount = 0n
  try {
    if (tokenIn && amountIn && Number(amountIn) > 0) {
      rawAmount = parseUnits(amountIn, tokenIn.decimals)
    }
  } catch {
    // Invalid input (e.g. too many decimals) — treat as zero
  }

  // ── Direct allowance to spender (for exact approve) ──
  const { data: directAllowance, refetch: refetchAllowance } = useReadContract({
    chainId, // [SPRINT-9Q] pin the spender-allowance read to the active chain — this drives the
    // approval gate; reading the wrong chain made the gate say "no approval needed" on Base.
    address: tokenIn?.address as `0x${string}`,
    abi: erc20Abi,
    functionName: 'allowance',
    args: [address!, spenderAddress!],
    query: { enabled: !!address && !!spenderAddress && !!tokenIn && !isNative },
  })

  const hasDirectAllowance = directAllowance !== undefined && rawAmount > 0n && directAllowance >= rawAmount

  // ── Plan approval method ──
  useEffect(() => {
    if (!tokenIn || rawAmount === 0n) {
      setPlan(null)
      return
    }

    // If user already has direct allowance to spender, they're ready
    if (hasDirectAllowance || isNative) {
      setPlan({
        method: 'exact',
        needsOnChainApprove: false,
        label: isNative ? 'No approval needed' : 'Existing approval',
        extraGas: 0,
      })
      setStatus('ready')
      return
    }

    // Always an exact approve to the actual spender: the contracts pull with a plain ERC-20 allowance.
    setPlan({
      method: 'exact',
      needsOnChainApprove: true,
      label: 'Exact approval (1 transaction)',
      extraGas: 46_000,
    })
    setStatus('idle')
  }, [tokenIn, rawAmount, hasDirectAllowance, isNative])

  // ── Direct exact approve ──
  const {
    writeContract: writeExactApprove,
    data: exactApproveHash,
    error: exactApproveError,
    reset: _resetExactApprove,
  } = useWriteContract()

  const { isSuccess: exactApproveConfirmed } = useWaitForTransactionReceipt({
    hash: exactApproveHash,
  })

  // ── Execute approval ──
  const approve = useCallback(async () => {
    if (!plan || !tokenIn || !address || rawAmount === 0n) return
    setApprovalError(null)

    // [Wallet Activity] Track approval start
    trackWalletActivity(address, {
      category: 'approval', action: 'approval_started',
      token_in: tokenIn.symbol,
      metadata: { method: plan.method, spender: spenderAddress },
    })

    try {
      if (plan.needsOnChainApprove && spenderAddress) {
        // [FULL-H-02] Defense-in-depth: reject approval to an untrusted
        // spender even if SwapBox's validation was bypassed. The user must
        // never sign approve() for an address outside the known allowlist.
        if (!isTrustedSpender(spenderAddress, chainId)) {
          console.error('[Security] Blocked approval to untrusted spender:', spenderAddress)
          throw new Error('Approval blocked: untrusted spender address')
        }
        // Exact approve: ONLY the amount needed, never more
        setStatus('approving')
        writeExactApprove({
          address: tokenIn.address as `0x${string}`,
          abi: erc20Abi,
          functionName: 'approve',
          args: [spenderAddress, rawAmount],
        })
        return
      }

      // Nothing to send: no approval is needed, or there is no spender yet
      setStatus('ready')
    } catch (err) {
      setStatus('error')
      setApprovalError(err instanceof Error ? err.message : 'Approval error')
    }
  }, [plan, tokenIn, address, rawAmount, spenderAddress, chainId])

  // ── React to approve confirmations ──
  useEffect(() => {
    if (exactApproveConfirmed) {
      refetchAllowance()
      setStatus('ready')
      if (address && tokenIn) {
        trackWalletActivity(address, {
          category: 'approval', action: 'approval_confirmed',
          token_in: tokenIn.symbol, success: true,
          tx_hash: exactApproveHash,
          metadata: { method: 'exact', spender: spenderAddress },
        })
      }
    }
  }, [exactApproveConfirmed])

  // ── React to errors ──
  useEffect(() => {
    if (exactApproveError) {
      setStatus('error')
      const errMsg = parseApprovalError(exactApproveError)
      setApprovalError(errMsg)
      if (address && tokenIn) {
        const isRejected = exactApproveError.message.toLowerCase().includes('user rejected') ||
          exactApproveError.message.toLowerCase().includes('user denied')
        trackWalletActivity(address, {
          category: 'approval',
          action: isRejected ? 'approval_rejected' : 'approval_failed',
          token_in: tokenIn.symbol, success: false,
          error_code: isRejected ? 'user_rejected' : 'tx_error',
          error_msg: errMsg,
        })
      }
    }
  }, [exactApproveError])

  const isReady = status === 'ready' || isNative || hasDirectAllowance

  return { plan, status, error: approvalError, approve, isReady }
}

function parseApprovalError(error: Error): string {
  const msg = error.message.toLowerCase()
  if (msg.includes('user rejected') || msg.includes('user denied')) {
    return 'Approval rejected in wallet.'
  }
  return 'Approval error. Please try again.'
}
