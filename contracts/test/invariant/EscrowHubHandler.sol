// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import "../../src/EscrowHub.sol";

/// @notice Drives EscrowHub through random but valid-looking sequences of
/// calls and keeps ghost accounting of every wei that enters or leaves it.
/// Calls the hub rejects are fine (the invariants must hold either way); the
/// ghost variables only move when the hub call succeeded.
contract EscrowHubHandler is Test {
    EscrowHub public immutable hub;
    address public immutable owner;

    address[] internal payers;
    address[] internal payees;
    bytes32[] public escrowIds;

    // --- ghost accounting ---------------------------------------------------
    uint256 public ghostDeposited;
    uint256 public ghostDonated;
    uint256 public ghostPaidOut;
    uint256 public ghostRefunded;
    uint256 public ghostFees;
    uint256 public ghostSpent;

    mapping(bytes32 => bool) public closedByCall;
    mapping(bytes32 => uint256) public spentAtClose;
    mapping(bytes32 => uint256) public depositOf;

    mapping(bytes4 => uint256) public calls;

    /// First broken expectation seen inside an action. Handler reverts are
    /// swallowed by the invariant runner, so a failed check is recorded here
    /// and turned into a failure by an invariant.
    string public violation;

    function _expect(bool ok, string memory what) internal {
        if (!ok && bytes(violation).length == 0) violation = what;
    }

    constructor(EscrowHub _hub, address _owner) {
        hub = _hub;
        owner = _owner;
        for (uint160 i = 1; i <= 3; i++) {
            payers.push(address(0xA000 + i));
            payees.push(address(0xB000 + i));
        }
    }

    function escrowCount() external view returns (uint256) {
        return escrowIds.length;
    }

    function _escrow(uint256 seed) internal view returns (bytes32) {
        return escrowIds[seed % escrowIds.length];
    }

    struct Session {
        address payer;
        address payee;
        uint256 deposit;
        uint256 spent;
        bool active;
    }

    function _session(bytes32 id) internal view returns (Session memory session) {
        (address payer, address payee, uint256 deposit, , uint256 spent, , , , bool active, ) = hub.escrows(id);
        session = Session(payer, payee, deposit, spent, active);
    }

    function _fee(uint256 amount) internal view returns (uint256) {
        return (amount * hub.feePercent()) / 10000;
    }

    // --- actions ------------------------------------------------------------

    function openEscrow(uint256 payerSeed, uint256 payeeSeed, uint256 deposit, uint256 budget, uint256 ttl) external {
        calls[this.openEscrow.selector]++;
        address payer = payers[payerSeed % payers.length];
        address payee = payees[payeeSeed % payees.length];
        deposit = bound(deposit, 1, 100 ether);
        budget = bound(budget, 0, deposit * 2);
        ttl = bound(ttl, 1, 30 days);
        bytes32 id = keccak256(abi.encode("escrow", escrowIds.length));

        vm.deal(payer, payer.balance + deposit);
        vm.prank(payer);
        try hub.openEscrow{value: deposit}(id, payee, budget, false, ttl) {
            escrowIds.push(id);
            depositOf[id] = deposit;
            ghostDeposited += deposit;
        } catch {
            // only a paused hub refuses a fresh id with a deposit
            _expect(hub.paused(), "openEscrow reverted on an unpaused hub");
        }
    }

    function settleBatch(uint256 escrowSeed, uint256 amount) external {
        if (escrowIds.length == 0) return;
        calls[this.settleBatch.selector]++;
        bytes32 id = _escrow(escrowSeed);
        Session memory session = _session(id);
        address payee = session.payee;
        amount = bound(amount, 0, session.deposit + 1 ether);
        uint256 before = payee.balance;

        try hub.settleBatch(id, keccak256(abi.encode(id, session.spent)), amount) {
            uint256 fee = _fee(amount);
            ghostSpent += amount;
            ghostFees += fee;
            ghostPaidOut += amount - fee;
            _expect(payee.balance - before == amount - fee, "payee got something other than amount - fee");
        } catch {}
    }

    function claimStream(uint256 escrowSeed, uint256 delta) external {
        if (escrowIds.length == 0) return;
        calls[this.claimStream.selector]++;
        bytes32 id = _escrow(escrowSeed);
        Session memory session = _session(id);
        address payee = session.payee;
        delta = bound(delta, 0, session.deposit);
        uint256 before = payee.balance;

        vm.prank(payee);
        try hub.claimStream(id, delta) {
            uint256 fee = _fee(delta);
            ghostSpent += delta;
            ghostFees += fee;
            ghostPaidOut += delta - fee;
            _expect(payee.balance - before == delta - fee, "stream payout differs from delta - fee");
        } catch {}
    }

    function closeEscrow(uint256 escrowSeed) external {
        if (escrowIds.length == 0) return;
        calls[this.closeEscrow.selector]++;
        bytes32 id = _escrow(escrowSeed);
        Session memory session = _session(id);
        uint256 before = session.payer.balance;

        vm.prank(session.payer);
        try hub.closeEscrow(id) {
            _recordClose(id, session, before);
        } catch {}
    }

    function emergencyClose(uint256 escrowSeed) external {
        if (escrowIds.length == 0) return;
        calls[this.emergencyClose.selector]++;
        bytes32 id = _escrow(escrowSeed);
        Session memory session = _session(id);
        uint256 before = session.payer.balance;

        vm.prank(owner);
        try hub.emergencyClose(id) {
            _recordClose(id, session, before);
        } catch {}
    }

    function _recordClose(bytes32 id, Session memory session, uint256 before) internal {
        uint256 refund = session.deposit - session.spent;
        closedByCall[id] = true;
        spentAtClose[id] = session.spent;
        ghostRefunded += refund;
        _expect(session.payer.balance - before == refund, "refund differs from deposit - spent");
    }

    function freezeOnDispute(uint256 escrowSeed) external {
        if (escrowIds.length == 0) return;
        calls[this.freezeOnDispute.selector]++;
        try hub.freezeOnDispute(_escrow(escrowSeed)) {} catch {}
    }

    function togglePause(bool pauseIt) external {
        calls[this.togglePause.selector]++;
        vm.prank(owner);
        if (pauseIt) {
            try hub.pause() {} catch {}
        } else {
            try hub.unpause() {} catch {}
        }
    }

    function donate(uint256 amount) external {
        calls[this.donate.selector]++;
        amount = bound(amount, 0, 5 ether);
        address donor = address(0xD0D0);
        vm.deal(donor, amount);
        vm.prank(donor);
        (bool sent, ) = address(hub).call{value: amount}("");
        require(sent, "donation failed");
        ghostDonated += amount;
    }

    function warp(uint256 seconds_) external {
        calls[this.warp.selector]++;
        vm.warp(block.timestamp + bound(seconds_, 0, 7 days));
    }

    // --- views for the invariants -------------------------------------------

    /// Sum over open escrows of what is still owed to their payer or payee.
    function outstanding() external view returns (uint256 total) {
        for (uint256 i = 0; i < escrowIds.length; i++) {
            Session memory session = _session(escrowIds[i]);
            if (session.active) total += session.deposit - session.spent;
        }
    }
}
