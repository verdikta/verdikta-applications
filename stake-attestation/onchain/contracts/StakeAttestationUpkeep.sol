// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import {StakeAttestation} from "./StakeAttestation.sol";
import {StakeAttestationGuide} from "./StakeAttestationGuide.sol";
import {OpenWork} from "./OpenWork.sol";

/// @title StakeAttestationUpkeep: advance(claimId), and the list of open claims
/// @notice One entry point for whoever keeps claims moving: advance(claimId) sends the call that
///         is due on the claim now, whichever it is and wherever it goes (finalize, confirm,
///         settle, expire or drawJury on the contract; closeCommits or promote on the claim's
///         listing's aggregator), and reverts NothingDue with what the claim waits for when none
///         is. The step is the one StakeAttestationGuide.nextStep names, so it is never a
///         party's own move, and a settle is sent only from the time anyone may settle (an appeal
///         is never waived). With the list of open claims (OpenWork) it gives an automation
///         network checkUpkeep and performUpkeep, with no index and no website.
/// @dev A contract of its own, deployed after StakeAttestation and its guide and bound to them:
///      the main contract has no room for it, and nothing here needs a place inside. It holds
///      no funds, has no owner, and is given no role: every call it sends is one anyone may
///      send, and it can be deployed again by anyone. The contract sees this one as the sender.
///      That changes nothing for the steps here: none of them pays or favours its sender, except
///      the aggregator's promote, whose reward is passed on to the caller (or the payee named).
///      A draw's reward goes to the round's funder as ever.
/// @dev Gas: a step runs one call deeper than when sent directly, after the guide's reads. On
///      the mock aggregator that costs 70,000 to 120,000 gas more than the step sent directly,
///      and about 240,000 more for a settle (the guide reads the whole listing). So give advance
///      the limit the step itself needs (the contract's gasFor of the step's selector, from
///      stepOf) and a quarter of a million more. A draw for a large jury runs close to the
///      per-transaction cap: send that one directly.
contract StakeAttestationUpkeep is OpenWork {
    StakeAttestation public immutable host;
    StakeAttestationGuide public immutable guide;

    /// @notice A confirm is not sent this close to its deadline: its round could not start in
    ///         time, and the listing's fee would be spent (the tool's and the site keeper's rule).
    uint256 public constant CONFIRM_MARGIN = 300;

    event Advanced(uint256 indexed claimId, string action, address indexed payee, uint256 reward);

    constructor(StakeAttestationGuide guide_) {
        require(address(guide_).code.length != 0, "no guide");
        guide = guide_;
        host = guide_.host();
        cursor = 1;   // claim ids run from 1
    }

    /// @notice Send the call due on a claim now. Any reward goes to the caller.
    /// @return action  the step sent (the guide's label)
    function advance(uint256 claimId) external locked returns (string memory action) {
        return _advance(claimId, msg.sender);
    }

    /// @notice advance, with a step's reward paid to `payee` (for a caller that cannot take ETH).
    function advanceTo(uint256 claimId, address payee) external locked returns (string memory action) {
        return _advance(claimId, payee);
    }

    /// @notice The step advance(claimId) would send now: the guide's answer, and whether this
    ///         contract sends it (`due`). For a dry run, and for sizing advance's gas limit.
    function stepOf(uint256 claimId)
        public
        view
        returns (bool due, string memory action, address target, bytes memory data, uint256 deadline)
    {
        (action, target, data, , deadline) = guide.nextStep(claimId);
        due = target != address(0)
            && (bytes4(data) != StakeAttestation.confirm.selector || block.timestamp + CONFIRM_MARGIN < deadline);
    }

    function _advance(uint256 claimId, address payee) private returns (string memory action) {
        (bool due, string memory a, address target, bytes memory data, ) = stepOf(claimId);
        if (!due) revert NothingDue(a);
        uint256 reward = _send(target, data, target != address(host), payee);
        emit Advanced(claimId, a, payee, reward);
        return a;
    }

    // ------------------------------------------------------------------ OpenWork

    function _total() internal view override returns (uint256) {
        return host.claimCount() + 1;
    }

    /// @dev Settled and Expired are a claim's two final states.
    function _finished(uint256 claimId) internal view override returns (bool) {
        StakeAttestation.ClaimState s = host.getClaim(claimId).state;
        return s == StakeAttestation.ClaimState.Settled || s == StakeAttestation.ClaimState.Expired;
    }

    function _due(uint256 claimId) internal view override returns (bool due, bytes memory args) {
        (due, , , , ) = stepOf(claimId);
        args = abi.encode(claimId);
    }

    function _perform(bytes memory args, address payee) internal override {
        _advance(abi.decode(args, (uint256)), payee);
    }
}
