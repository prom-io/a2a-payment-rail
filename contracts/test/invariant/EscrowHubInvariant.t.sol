// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import "../../src/EscrowHub.sol";
import "./EscrowHubHandler.sol";

/// @notice Balance conservation of EscrowHub under random call sequences.
///
/// Every wei the hub holds is accounted for by exactly one of: the unspent
/// part of an open escrow, a protocol fee kept from a payout, or ether sent
/// to it directly. Nothing is created, nothing leaks, and no escrow ever pays
/// out more than its deposit or its budget.
contract EscrowHubInvariantTest is Test {
    EscrowHub public hub;
    EscrowHubHandler public handler;

    function setUp() public {
        hub = new EscrowHub();
        handler = new EscrowHubHandler(hub, address(this));
        hub.setGuardian(address(handler));

        targetContract(address(handler));
        bytes4[] memory selectors = new bytes4[](10);
        selectors[0] = handler.openEscrow.selector;
        selectors[1] = handler.settleBatch.selector;
        selectors[2] = handler.claimStream.selector;
        selectors[3] = handler.closeEscrow.selector;
        selectors[4] = handler.emergencyClose.selector;
        selectors[5] = handler.freezeOnDispute.selector;
        selectors[6] = handler.togglePause.selector;
        selectors[7] = handler.donate.selector;
        selectors[8] = handler.warp.selector;
        // opening is weighted twice so there is usually something to settle
        selectors[9] = handler.openEscrow.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
    }

    /// The hub's balance is exactly what it owes plus what it has earned.
    function invariant_balanceEqualsOutstandingPlusFeesPlusDonations() public view {
        assertEq(
            address(hub).balance,
            handler.outstanding() + handler.ghostFees() + handler.ghostDonated(),
            "hub balance != open obligations + fees + donations"
        );
    }

    /// Money in equals money out plus money still inside.
    function invariant_conservation() public view {
        assertEq(
            handler.ghostDeposited() + handler.ghostDonated(),
            handler.ghostPaidOut() + handler.ghostRefunded() + address(hub).balance,
            "deposits + donations != payouts + refunds + balance"
        );
    }

    /// Spending is recorded once: payee payouts plus fees are what the escrows spent.
    function invariant_spentSplitsIntoPayoutAndFee() public view {
        assertEq(handler.ghostSpent(), handler.ghostPaidOut() + handler.ghostFees(), "spent != payout + fee");
    }

    function invariant_noEscrowSpendsBeyondDepositOrBudget() public view {
        uint256 count = handler.escrowCount();
        for (uint256 i = 0; i < count; i++) {
            (, , uint256 deposit, uint256 budget, uint256 spent, , , , , ) = hub.escrows(handler.escrowIds(i));
            assertLe(spent, deposit, "spent above deposit");
            assertLe(spent, budget, "spent above budget limit");
        }
    }

    /// A closed escrow is final: nothing is spent from it after the refund.
    function invariant_closedEscrowsStayClosed() public view {
        uint256 count = handler.escrowCount();
        for (uint256 i = 0; i < count; i++) {
            bytes32 id = handler.escrowIds(i);
            (, , , , uint256 spent, , , , bool active, ) = hub.escrows(id);
            if (handler.closedByCall(id)) {
                assertFalse(active, "closed escrow is active again");
                assertEq(spent, handler.spentAtClose(id), "closed escrow spent after close");
            }
        }
    }

    /// Each individual payout and refund matched the formula, see the handler.
    function invariant_everyTransferMatchedItsFormula() public view {
        assertEq(handler.violation(), "", "a payout or refund did not match its formula");
    }
}
