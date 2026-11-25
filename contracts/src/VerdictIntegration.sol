// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IVerdictRegistry {
    function getVerdict(
        bytes32 sessionId
    ) external view returns (uint8 outcome, uint256 payableAmount);
}

import "./Ownable2Step.sol";

abstract contract VerdictIntegration is Ownable2Step {
    address public verdictRegistry;

    event VerdictRegistryChanged(address indexed previousRegistry, address indexed newRegistry);

    enum Outcome {
        Accept,
        Partial,
        Reject
    }

    constructor(address _verdictRegistry) {
        verdictRegistry = _verdictRegistry;
        emit VerdictRegistryChanged(address(0), _verdictRegistry);
    }

    /// @notice Points verdict lookups at a new registry, e.g. after the
    /// verification network redeploys it. Owner only.
    function setVerdictRegistry(address newRegistry) external onlyOwner {
        require(newRegistry != address(0), "VerdictIntegration: zero registry");
        emit VerdictRegistryChanged(verdictRegistry, newRegistry);
        verdictRegistry = newRegistry;
    }

    function checkVerdict(
        bytes32 sessionId
    ) external view returns (Outcome, uint256 payableAmount) {
        (uint8 rawOutcome, uint256 amount) = IVerdictRegistry(verdictRegistry)
            .getVerdict(sessionId);
        require(rawOutcome <= uint8(Outcome.Reject), "VerdictIntegration: invalid outcome");
        return (Outcome(rawOutcome), amount);
    }

    function _freezeOnDispute(bytes32 escrowId) internal virtual;

    function freezeOnDispute(bytes32 escrowId) external {
        _freezeOnDispute(escrowId);
    }
}
