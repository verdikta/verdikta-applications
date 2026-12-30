// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import {IStakeAttestation, IStakeAttestationLens, StakeAttestationBase} from "./base/StakeAttestationBase.sol";

/// @notice The deployment's wiring: what the constructor took and made, and what the base leaves untouched.
contract DeploymentTest is StakeAttestationBase {
    function test_constructorArgumentsAndProgramDefaults() public view {
        assertEq(lens.verdikta(), address(aggregator));
        assertEq(lens.nextVerdikta(), address(aggregator), "no change of aggregator is announced");
        assertEq(sa.owner(), owner);
        assertEq(sa.feeRecipient(), feeRecipient);
        assertEq(sa.listingFeeWei(), LISTING_FEE);
        assertEq(sa.narrowInvalidFloor(), sa.THRESHOLD(), "the empty band until the owner sets a floor");
        assertEq(sa.confirmAboveWei(), 0, "every counted award waits for a confirmation until the owner sets a size");
        assertEq(sa.listingCount(), 0);
        assertEq(sa.claimCount(), 0);
        assertEq(address(sa).balance, 0);
        // The mock aggregator as it deploys: no control has been called.
        assertEq(aggregator.maxOracleFee(), 0.0004 ether);
        assertEq(aggregator.bonusFactor(), 10);
        assertEq(aggregator.drawRewardFees(), 2);
        assertEq(aggregator.promoteRewardFees(), 1);
        assertEq(aggregator.maxTotalFee(MAX_ORACLE_FEE, 0, false, JURY_K, JURY_P), FEE);
        assertEq(aggregator.maxTotalFee(DISPUTE_MAX_ORACLE_FEE, 0, false, JURY_K, JURY_P), DISPUTE_FEE);
        assertFalse(aggregator.paused());
    }

    function test_constructorMadeTheLensAndTheWalletImplementation() public view {
        // The contract's first two creations: its nonce starts at 1.
        address lensAddress = sa.lens();
        address implementation = sa.walletImplementation();
        assertEq(lensAddress, vm.computeCreateAddress(address(sa), 1));
        assertEq(implementation, vm.computeCreateAddress(address(sa), 2));
        assertGt(lensAddress.code.length, 0);
        assertGt(implementation.code.length, 0);
        // Only an EIP-1167 clone of the implementation may send the contract plain ETH.
        assertEq(
            sa.walletCodehash(),
            keccak256(abi.encodePacked(hex"363d3d373d3d3d363d73", implementation, hex"5af43d82803e903d91602b57fd5bf3"))
        );

        // The lens answers directly and, through the contract's fallback, at the contract's address.
        IStakeAttestationLens direct = IStakeAttestationLens(lensAddress);
        assertEq(direct.host(), address(sa));
        assertEq(direct.verdikta(), address(aggregator));
        assertEq(lens.host(), address(sa));
    }

    function test_bothLibrariesAreLinked() public {
        // ClaimLogic: list() runs its check of the oracle settings.
        IStakeAttestation.ListParams memory p = _params();
        p.oracle.maxOracleFee = 0;
        vm.prank(maker);
        vm.expectRevert(bytes("bad oracle fee"));
        sa.list(p, LISTING_CID, DISPUTE_CID, new bytes32[](0));
        // RecordLogic: the record's reader, here of a hash nobody staked.
        bytes32 unknown = keccak256("no listing");
        IStakeAttestationLens.Record memory r = lens.recordByHash(unknown);
        assertEq(r.artifactHash, unknown);
        assertEq(r.listingCount, 0);
        assertEq(r.listings.length, 0);
    }

    function test_plainEthAndUnknownSelectorsAreRefused() public {
        vm.prank(stranger);
        (bool ok, bytes memory reason) = address(sa).call{value: 1 ether}("");
        assertFalse(ok);
        assertEq(reason, abi.encodeWithSignature("Error(string)", "plain ETH refused"));
        // A selector neither the contract nor the lens has reaches the lens's fallback.
        (ok, reason) = address(sa).call(abi.encodeWithSignature("noSuchFunction()"));
        assertFalse(ok);
        assertEq(reason, abi.encodeWithSignature("Error(string)", "unknown function"));
    }
}
