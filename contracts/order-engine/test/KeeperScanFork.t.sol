// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "../TeraSwapOrderExecutorV3.sol";

// [ADR-028 §7 / goal 150 details D.2] Fork test on Base: the REAL OrderExecutorV3 and the REAL Multicall3.
//
//   - a gas-burning tokenIn, asked alone with the keeper's 300,000 gas limit, fails alone;
//   - trusted chunks of 100 (canExecute through Multicall3.aggregate3, allowFailure) answer beside it;
//   - why an untrusted row is never batched: the same burner INSIDE a batch takes the batch's gas.
//
// It needs a Base RPC: set BASE_FORK_RPC_URL (a public endpoint is enough; the test only reads). Without the
// variable every test here is SKIPPED, so the CI job, which has no RPC, stays as it was.
//
//   BASE_FORK_RPC_URL=https://mainnet.base.org forge test --match-path test/KeeperScanFork.t.sol -vv
//
// Addresses: docs/DEPLOYMENTS.md (OrderExecutor V3, Base). The premises the test relies on are read from the
// chain in setUp and asserted: chain id 8453, code at both addresses, USDC registered in tokenUsdFeeds, the
// router whitelisted, the executor not paused.

interface IMulticall3 {
    struct Call3 {
        address target;
        bool allowFailure;
        bytes callData;
    }

    struct Result {
        bool success;
        bytes returnData;
    }

    function aggregate3(Call3[] calldata calls) external payable returns (Result[] memory returnData);
}

/// @dev A "token" an order's signer can name as tokenIn: balanceOf burns all the gas it is given.
contract GasBurnerToken {
    function balanceOf(address) external view returns (uint256 burned) {
        while (true) {
            unchecked {
                burned++;
            }
        }
    }

    function allowance(address, address) external pure returns (uint256) {
        return type(uint256).max;
    }
}

contract KeeperScanForkTest is Test {
    address constant V3 = 0x686b4f812291F4De238E59ED00BA6dD6129e60a0;
    address constant MULTICALL3 = 0xcA11bde05977b3631167028862bE2a173976CA11;
    address constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address constant WETH = 0x4200000000000000000000000000000000000006;
    address constant ROUTER = 0x6A000F20005980200259B80c5102003040001068; // Velora Augustus V6.2

    /// The keeper's gas limit for the single eth_call that asks an untrusted row (untrusted-scan.js).
    uint256 constant UNTRUSTED_GAS_LIMIT = 300_000;
    /// The keeper's trusted chunk (order-scan.js).
    uint256 constant TRUSTED_CHUNK = 100;
    uint256 constant FUNDED = 3;

    TeraSwapOrderExecutorV3 internal executor = TeraSwapOrderExecutorV3(payable(V3));
    bool internal forked;

    function setUp() public {
        string memory rpc = vm.envOr("BASE_FORK_RPC_URL", string(""));
        if (bytes(rpc).length == 0) return;
        vm.createSelectFork(rpc);
        forked = true;

        assertEq(block.chainid, 8453, "not Base");
        assertGt(V3.code.length, 0, "no code at the V3 executor");
        assertGt(MULTICALL3.code.length, 0, "no code at Multicall3");
        (address feed,,,, bool registered) = executor.tokenUsdFeeds(USDC);
        assertTrue(registered, "USDC is not registered in tokenUsdFeeds");
        assertTrue(feed != address(0));
        assertTrue(executor.whitelistedRouters(ROUTER), "the router is not whitelisted");
        assertFalse(executor.paused(), "the executor is paused");
    }

    modifier onFork() {
        if (forked) {
            _;
        } else {
            vm.skip(true);
        }
    }

    /// A signed v3 DCA order selling `tokenIn`, with no trigger feed (priceFeed = 0).
    function _order(uint256 pk, address tokenIn) internal view returns (TeraSwapOrderExecutorV3.Order memory o, bytes memory sig) {
        o = TeraSwapOrderExecutorV3.Order({
            owner: vm.addr(pk),
            tokenIn: tokenIn,
            tokenOut: WETH,
            amountIn: 4_000_000,
            minAmountOut: 1,
            maxSlippageBps: 50,
            orderType: TeraSwapOrderExecutorV3.OrderType.DCA,
            condition: TeraSwapOrderExecutorV3.PriceCondition.ABOVE,
            targetPrice: 0,
            priceFeed: address(0),
            expiry: block.timestamp + 30 days,
            nonce: pk,
            router: ROUTER,
            routerDataHash: bytes32(0),
            dcaInterval: 3600,
            dcaTotal: 4
        });
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", executor.domainSeparator(), executor.getOrderHash(o)));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        sig = abi.encodePacked(r, s, v);
    }

    function _fund(address owner) internal {
        deal(USDC, owner, 4_000_000);
        vm.prank(owner);
        IERC20(USDC).approve(V3, type(uint256).max);
    }

    /// 100 trusted orders (tokenIn USDC, registered; no trigger feed). The first FUNDED owners hold USDC and
    /// approved the executor, so their orders are executable; the others are honest orders that are not.
    function _trustedChunk() internal returns (IMulticall3.Call3[] memory calls) {
        calls = new IMulticall3.Call3[](TRUSTED_CHUNK);
        for (uint256 i = 0; i < TRUSTED_CHUNK; i++) {
            uint256 pk = 0xA11CE000 + i;
            (TeraSwapOrderExecutorV3.Order memory o, bytes memory sig) = _order(pk, USDC);
            if (i < FUNDED) _fund(o.owner);
            calls[i] = IMulticall3.Call3({target: V3, allowFailure: true, callData: abi.encodeCall(executor.canExecute, (o, sig))});
        }
    }

    function _assertChunkAnswered(IMulticall3.Result[] memory results) internal pure {
        assertEq(results.length, TRUSTED_CHUNK);
        for (uint256 i = 0; i < results.length; i++) {
            assertTrue(results[i].success, "a trusted row lost its answer");
            (bool canExec, string memory reason) = abi.decode(results[i].returnData, (bool, string));
            if (i < FUNDED) {
                assertTrue(canExec, reason);
            } else {
                assertFalse(canExec);
                assertEq(reason, "Insufficient balance");
            }
        }
    }

    /// Trusted rows: one eth_call for 100 orders; every one answers; the funded ones answer "executable".
    function test_fork_trustedChunkOf100_everyRowAnswers() public onFork {
        IMulticall3.Call3[] memory calls = _trustedChunk();
        uint256 before = gasleft();
        IMulticall3.Result[] memory results = IMulticall3(MULTICALL3).aggregate3(calls);
        uint256 used = before - gasleft();
        _assertChunkAnswered(results);
        emit log_named_uint("gas used by one batch of 100 trusted canExecute calls", used);
        // far below any provider's eth_call gas cap (the smallest in common use is 30M-50M)
        assertLt(used, 20_000_000);
    }

    /// The gas burner asked ALONE with the keeper's limit fails ALONE: the call returns false within the
    /// limit, and the honest order and the trusted chunk asked beside it answer.
    function test_fork_gasBurnerAskedAlone_failsAlone_trustedChunkAnswersBesideIt() public onFork {
        GasBurnerToken burner = new GasBurnerToken();
        (TeraSwapOrderExecutorV3.Order memory hostile, bytes memory hostileSig) = _order(0xBAD, address(burner));

        // 1. the burner, alone, with 300,000 gas
        uint256 before = gasleft();
        (bool ok, bytes memory ret) = V3.staticcall{gas: UNTRUSTED_GAS_LIMIT}(abi.encodeCall(executor.canExecute, (hostile, hostileSig)));
        uint256 burned = before - gasleft();
        assertFalse(ok, "the burner's canExecute answered");
        assertEq(ret.length, 0, "an out-of-gas call returns no data");
        assertLe(burned, UNTRUSTED_GAS_LIMIT + 5_000, "the call cost more than the limit");
        emit log_named_uint("gas the burner cost, asked alone under the 300,000 limit", burned);

        // 2. an honest order asked the same way, same limit: it answers, with room to spare
        (TeraSwapOrderExecutorV3.Order memory honest, bytes memory honestSig) = _order(0xC0FFEE, USDC);
        _fund(honest.owner);
        before = gasleft();
        (ok, ret) = V3.staticcall{gas: UNTRUSTED_GAS_LIMIT}(abi.encodeCall(executor.canExecute, (honest, honestSig)));
        uint256 honestGas = before - gasleft();
        assertTrue(ok, "an honest order does not fit in the 300,000 limit");
        (bool canExec, string memory reason) = abi.decode(ret, (bool, string));
        assertTrue(canExec, reason);
        emit log_named_uint("gas an honest USDC order costs, asked alone", honestGas);
        assertLt(honestGas, UNTRUSTED_GAS_LIMIT / 2, "less than half the limit is left as headroom");

        // 3. the trusted chunk, asked beside it, answers in full
        _assertChunkAnswered(IMulticall3(MULTICALL3).aggregate3(_trustedChunk()));

        // 4. without the limit the same burner costs whatever it is given: 30M here
        before = gasleft();
        (ok, ) = V3.staticcall{gas: 30_000_000}(abi.encodeCall(executor.canExecute, (hostile, hostileSig)));
        uint256 unbounded = before - gasleft();
        assertFalse(ok);
        assertGt(unbounded, 29_000_000, "the burner did not take the gas it was given");
        emit log_named_uint("gas the burner costs with a 30,000,000 limit", unbounded);
    }

    /// Why an untrusted row never shares an eth_call: the burner INSIDE the batch takes the batch's gas, and
    /// the trusted rows behind it lose their answers (the whole call fails, or the rows after it do).
    function test_fork_gasBurnerInsideABatch_costsTheTrustedRowsTheirAnswers() public onFork {
        GasBurnerToken burner = new GasBurnerToken();
        (TeraSwapOrderExecutorV3.Order memory hostile, bytes memory hostileSig) = _order(0xBAD, address(burner));
        IMulticall3.Call3[] memory trusted = _trustedChunk();
        IMulticall3.Call3[] memory calls = new IMulticall3.Call3[](trusted.length + 1);
        calls[0] = IMulticall3.Call3({target: V3, allowFailure: true, callData: abi.encodeCall(executor.canExecute, (hostile, hostileSig))});
        for (uint256 i = 0; i < trusted.length; i++) calls[i + 1] = trusted[i];

        // 50M: a common eth_call gas cap
        (bool ok, bytes memory ret) = MULTICALL3.staticcall{gas: 50_000_000}(abi.encodeCall(IMulticall3.aggregate3, (calls)));
        uint256 answered = 0;
        if (ok) {
            IMulticall3.Result[] memory results = abi.decode(ret, (IMulticall3.Result[]));
            for (uint256 i = 1; i < results.length; i++) if (results[i].success) answered++;
        }
        emit log_named_uint("batch with one burner at 50M gas: the call returned (1) or failed (0)", ok ? 1 : 0);
        emit log_named_uint("trusted rows that still got an answer, of 100", answered);
        assertLt(answered, TRUSTED_CHUNK, "the burner did not cost any trusted row its answer");
    }
}
