// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import "../src/EscrowHub.sol";
import {ConcreteVerdictIntegration, MockVerdictRegistry} from "./VerdictIntegration.t.sol";

/// @notice Two-step ownership transfer, exercised on both contracts that use it.
contract OwnershipTest is Test {
    EscrowHub public hub;
    ConcreteVerdictIntegration public verdicts;
    MockVerdictRegistry public registry;

    address public deployer;
    address public multisig = address(0x5AFE);
    address public typo = address(0x5AF0);
    address public stranger = address(0xBAD);

    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event VerdictRegistryChanged(address indexed previousRegistry, address indexed newRegistry);

    function setUp() public {
        deployer = address(this);
        hub = new EscrowHub();
        registry = new MockVerdictRegistry();
        verdicts = new ConcreteVerdictIntegration(address(registry));
    }

    // --- EscrowHub -------------------------------------------------------------

    function test_deployerOwnsWithNothingPending() public view {
        assertEq(hub.owner(), deployer);
        assertEq(hub.pendingOwner(), address(0));
        assertEq(verdicts.owner(), deployer);
        assertEq(verdicts.pendingOwner(), address(0));
    }

    function test_transferOnlyProposes() public {
        vm.expectEmit(true, true, false, false);
        emit OwnershipTransferStarted(deployer, multisig);
        hub.transferOwnership(multisig);

        // nothing has moved yet: the deployer still holds every owner power
        assertEq(hub.owner(), deployer);
        assertEq(hub.pendingOwner(), multisig);
        hub.pause();
        hub.unpause();
    }

    function test_pendingOwnerAccepts() public {
        hub.transferOwnership(multisig);

        vm.expectEmit(true, true, false, false);
        emit OwnershipTransferred(deployer, multisig);
        vm.prank(multisig);
        hub.acceptOwnership();

        assertEq(hub.owner(), multisig);
        assertEq(hub.pendingOwner(), address(0));

        // the old owner has lost the role, the new one has it
        vm.expectRevert("Ownable2Step: not owner");
        hub.setGuardian(stranger);
        vm.prank(multisig);
        hub.setGuardian(stranger);
        assertEq(hub.guardian(), stranger);
    }

    function test_onlyThePendingOwnerCanAccept() public {
        hub.transferOwnership(multisig);

        vm.prank(stranger);
        vm.expectRevert("Ownable2Step: not pending owner");
        hub.acceptOwnership();

        vm.expectRevert("Ownable2Step: not pending owner");
        hub.acceptOwnership();
    }

    function test_aTypoIsRecoverable() public {
        hub.transferOwnership(typo);
        // nobody holds the key for `typo`; the owner simply names the right address
        hub.transferOwnership(multisig);
        assertEq(hub.pendingOwner(), multisig);

        vm.prank(typo);
        vm.expectRevert("Ownable2Step: not pending owner");
        hub.acceptOwnership();

        vm.prank(multisig);
        hub.acceptOwnership();
        assertEq(hub.owner(), multisig);
    }

    function test_zeroAddressCancels() public {
        hub.transferOwnership(multisig);
        hub.transferOwnership(address(0));

        assertEq(hub.pendingOwner(), address(0));
        vm.prank(multisig);
        vm.expectRevert("Ownable2Step: not pending owner");
        hub.acceptOwnership();
        assertEq(hub.owner(), deployer);
    }

    function test_cannotProposeTheCurrentOwner() public {
        vm.expectRevert("Ownable2Step: already owner");
        hub.transferOwnership(deployer);
    }

    function test_onlyOwnerProposes() public {
        vm.prank(stranger);
        vm.expectRevert("Ownable2Step: not owner");
        hub.transferOwnership(stranger);
    }

    function test_acceptingTwiceIsImpossible() public {
        hub.transferOwnership(multisig);
        vm.prank(multisig);
        hub.acceptOwnership();

        vm.prank(multisig);
        vm.expectRevert("Ownable2Step: not pending owner");
        hub.acceptOwnership();
    }

    function test_newOwnerControlsEmergencyClose() public {
        address payer = address(0x1);
        bytes32 id = keccak256("owned-escrow");
        vm.deal(payer, 1 ether);
        vm.prank(payer);
        hub.openEscrow{value: 1 ether}(id, address(0x2), 1 ether, false, 3600);

        hub.transferOwnership(multisig);
        vm.prank(multisig);
        hub.acceptOwnership();

        vm.expectRevert("Ownable2Step: not owner");
        hub.emergencyClose(id);
        vm.prank(multisig);
        hub.emergencyClose(id);
        assertEq(payer.balance, 1 ether);
    }

    function testFuzz_onlyNamedAddressAccepts(address candidate, address caller) public {
        assumeNotForgeAddress(candidate);
        assumeNotForgeAddress(caller);
        vm.assume(candidate != deployer && candidate != address(0) && caller != candidate);
        hub.transferOwnership(candidate);

        vm.prank(caller);
        vm.expectRevert("Ownable2Step: not pending owner");
        hub.acceptOwnership();

        vm.prank(candidate);
        hub.acceptOwnership();
        assertEq(hub.owner(), candidate);
    }

    // --- VerdictIntegration ----------------------------------------------------

    function test_verdictOwnershipMovesInTwoSteps() public {
        verdicts.transferOwnership(multisig);
        assertEq(verdicts.owner(), deployer);

        vm.prank(multisig);
        verdicts.acceptOwnership();
        assertEq(verdicts.owner(), multisig);
    }

    function test_onlyOwnerRepointsTheRegistry() public {
        MockVerdictRegistry next = new MockVerdictRegistry();

        vm.prank(stranger);
        vm.expectRevert("Ownable2Step: not owner");
        verdicts.setVerdictRegistry(address(next));

        vm.expectEmit(true, true, false, false);
        emit VerdictRegistryChanged(address(registry), address(next));
        verdicts.setVerdictRegistry(address(next));
        assertEq(verdicts.verdictRegistry(), address(next));

        // verdicts are now read from the new registry
        bytes32 session = keccak256("session");
        next.setVerdict(session, 1, 0.25 ether);
        (, uint256 amount) = verdicts.checkVerdict(session);
        assertEq(amount, 0.25 ether);
    }

    function test_registryCannotBeUnset() public {
        vm.expectRevert("VerdictIntegration: zero registry");
        verdicts.setVerdictRegistry(address(0));
    }

    function test_registryControlFollowsOwnership() public {
        verdicts.transferOwnership(multisig);
        vm.prank(multisig);
        verdicts.acceptOwnership();

        vm.expectRevert("Ownable2Step: not owner");
        verdicts.setVerdictRegistry(address(0x1234));
        vm.prank(multisig);
        verdicts.setVerdictRegistry(address(0x1234));
        assertEq(verdicts.verdictRegistry(), address(0x1234));
    }
}
