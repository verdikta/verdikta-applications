// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

/// @dev The aggregator's ledger, where a step's reward (promote) is credited to its caller.
interface IStepRewards {
    function withdrawEth() external;
}

/// @title OpenWork: the list of open work behind an application's advance(id), and its upkeep
/// @notice The part BountyUpkeep and StakeAttestationUpkeep share (this file is kept byte-identical
///         in example-bounty-program and stake-attestation). An application numbers its work in
///         sequence (bounties, claims). This contract keeps the ids that are not finished yet, so
///         that a keeper with nothing but an RPC, or an automation network, finds what is due
///         without walking the whole history and without an index:
///           - checkUpkeep(checkData) names one thing to do, performUpkeep(performData) does it
///             (the interface automation networks call);
///           - tidy takes new ids into the list and drops finished ones. Anyone may call it, and
///             it cannot be made to lie: an id is taken in by sequence, and dropped only when the
///             application itself says it is finished, which is for good.
/// @dev The list is bookkeeping, never a gate: checkUpkeep also looks at the ids not yet taken
///      in, and advance needs no list at all. This contract holds no funds between calls and has
///      no owner and no role at the application or the aggregator: it sends only calls anyone may
///      send. A reward the aggregator credits to it for a step (promote pays its caller) is
///      withdrawn in the same call and passed on.
abstract contract OpenWork {
    /// @notice Every id below this one has been taken in (listed while it is open).
    uint256 public cursor;
    uint256[] private _open;
    uint256 private _lock = 1;

    /// @notice checkUpkeep asks for a tidy once this many ids wait to be taken in, or this many
    ///         listed ids are finished.
    uint256 public constant TIDY_AT = 8;
    /// @notice The most ids one tidy asked for by checkUpkeep takes in, and the most it drops.
    uint256 public constant TIDY_MAX = 32;
    uint8 internal constant KIND_STEP = 1;
    uint8 internal constant KIND_TIDY = 2;

    /// @notice No call is due: `action` is what the work waits for (the application's own label).
    error NothingDue(string action);
    /// @notice The payee did not take the step's reward (a contract that refuses ETH).
    error RewardNotAccepted();

    event Tidied(uint256 cursor, uint256 taken, uint256 dropped);

    modifier locked() {
        require(_lock == 1, "reentered");
        _lock = 2;
        _;
        _lock = 1;
    }

    /// @dev ETH arrives only as a step's reward, withdrawn inside a call of this contract.
    receive() external payable {
        require(_lock == 2, "no deposits");
    }

    // ------------------------------------------------------------------ the application's part

    /// @dev One past the newest id.
    function _total() internal view virtual returns (uint256);

    /// @dev Whether an id is finished, for good: no call will ever be due on it again.
    function _finished(uint256 id) internal view virtual returns (bool);

    /// @dev Whether a call is due on an id now, and the arguments _perform takes for it.
    function _due(uint256 id) internal view virtual returns (bool due, bytes memory args);

    /// @dev Send the call due (the arguments are _due's), paying any reward to `payee`. Reverts
    ///      NothingDue when none is. Its caller holds the lock.
    function _perform(bytes memory args, address payee) internal virtual;

    // ------------------------------------------------------------------ the list

    /// @notice How many ids are listed.
    function openCount() external view returns (uint256) {
        return _open.length;
    }

    /// @notice Up to `limit` listed ids from position `offset`. An id may have finished since it
    ///         was listed (tidy drops it), and ids from `cursor` on are not listed yet.
    function openIds(uint256 offset, uint256 limit) external view returns (uint256[] memory ids) {
        uint256 n = _open.length;
        if (offset >= n) return ids;
        if (limit > n - offset) limit = n - offset;
        ids = new uint256[](limit);
        for (uint256 i = 0; i < limit; i++) ids[i] = _open[offset + i];
    }

    /// @notice How many ids wait to be taken in.
    function backlog() public view returns (uint256) {
        return _total() - cursor;
    }

    /// @notice Take up to `take` new ids into the list (those already finished are passed over),
    ///         and drop the finished ids at the list positions `drop`. Anyone may call.
    /// @param drop  positions in the list, highest first (dropping one moves the last id into its
    ///              place). A position past the end, or whose id is not finished, is passed over.
    function tidy(uint256 take, uint256[] memory drop) public {
        uint256 dropped;
        for (uint256 i = 0; i < drop.length; i++) {
            uint256 at = drop[i];
            uint256 n = _open.length;
            if (at >= n || !_finished(_open[at])) continue;
            _open[at] = _open[n - 1];
            _open.pop();
            dropped++;
        }
        uint256 id = cursor;
        uint256 total = _total();
        uint256 taken;
        for (; id < total && taken < take; id++) {
            taken++;
            if (!_finished(id)) _open.push(id);
        }
        cursor = id;
        emit Tidied(id, taken, dropped);
    }

    // ------------------------------------------------------------------ upkeep

    /// @notice What an automation network asks before each block: is there something to do?
    /// @param checkData  empty, or abi.encode(address payee, uint256 offset, uint256 limit): who
    ///                   is paid a step's reward (zero: whoever sends performUpkeep; name an
    ///                   address when the sender is a forwarder that cannot take ETH), and the
    ///                   part of the list this upkeep looks at (several upkeeps can share a long
    ///                   list). Empty: the sender, the whole list.
    /// @return upkeepNeeded  a call is due, or the list wants tidying
    /// @return performData   what to pass to performUpkeep
    /// @dev A view that reads the newest block: what it names passes in the next one.
    function checkUpkeep(bytes calldata checkData) external view returns (bool upkeepNeeded, bytes memory performData) {
        address payee;
        uint256 offset;
        uint256 limit = type(uint256).max;
        if (checkData.length != 0) (payee, offset, limit) = abi.decode(checkData, (address, uint256, uint256));
        uint256 n = _open.length;
        uint256 end = offset >= n ? offset : (limit > n - offset ? n : offset + limit);
        uint256[] memory drop = new uint256[](TIDY_MAX);
        uint256 drops;
        for (uint256 i = end; i > offset; i--) {
            uint256 id = _open[i - 1];
            if (_finished(id)) {
                if (drops < TIDY_MAX) drop[drops++] = i - 1;
                continue;
            }
            (bool due, bytes memory args) = _due(id);
            if (due) return (true, abi.encode(KIND_STEP, payee, args));
        }
        uint256 first = cursor;
        uint256 total = _total();
        for (uint256 id = first; id < total && id - first < limit; id++) {
            if (_finished(id)) continue;
            (bool due, bytes memory args) = _due(id);
            if (due) return (true, abi.encode(KIND_STEP, payee, args));
        }
        if (drops < TIDY_AT && total - first < TIDY_AT) return (false, "");
        assembly ("memory-safe") {
            mstore(drop, drops)
        }
        uint256 take = total - first;
        return (true, abi.encode(KIND_TIDY, payee, abi.encode(take > TIDY_MAX ? TIDY_MAX : take, drop)));
    }

    /// @notice Do what checkUpkeep named. Anyone may call, with any data: a step is looked up
    ///         again here and sent only if it is due now (NothingDue otherwise), and a tidy is
    ///         checked id by id.
    function performUpkeep(bytes calldata performData) external locked {
        (uint8 kind, address payee, bytes memory args) = abi.decode(performData, (uint8, address, bytes));
        if (kind == KIND_TIDY) {
            (uint256 take, uint256[] memory drop) = abi.decode(args, (uint256, uint256[]));
            tidy(take, drop);
        } else {
            _perform(args, payee == address(0) ? msg.sender : payee);
        }
    }

    // ------------------------------------------------------------------ sending a step

    /// @dev Send a step as it stands, passing its revert on. A step sent to the aggregator may be
    ///      paid (promote): the credit is withdrawn and passed to `payee`. The withdrawal is best
    ///      effort, so that an aggregator that cannot pay out does not stop the step; a credit
    ///      left there goes with the next reward.
    /// @param rewarded  the step went to the aggregator (`target`), which may have paid for it
    function _send(address target, bytes memory data, bool rewarded, address payee) internal returns (uint256 reward) {
        (bool ok, bytes memory ret) = target.call(data);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 32), mload(ret))
            }
        }
        if (!rewarded) return 0;
        try IStepRewards(target).withdrawEth() {} catch {}
        reward = address(this).balance;
        if (reward != 0) {
            (ok, ) = payable(payee).call{value: reward}("");
            if (!ok) revert RewardNotAccepted();
        }
    }
}
