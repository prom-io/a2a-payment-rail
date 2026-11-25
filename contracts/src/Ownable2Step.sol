// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Ownership that moves in two steps: the owner proposes, the new
/// owner accepts. A typo in the address, or an address nobody holds the key
/// for, leaves the ownership where it was instead of losing it for good.
///
/// There is deliberately no renounce: the contracts using this need an owner
/// to unpause, to close escrows in an emergency and to repoint the registry.
abstract contract Ownable2Step {
    address public owner;
    address public pendingOwner;

    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    modifier onlyOwner() {
        require(msg.sender == owner, "Ownable2Step: not owner");
        _;
    }

    constructor() {
        _transferOwnership(msg.sender);
    }

    /// @notice Step one: name the next owner. Nothing changes until they accept.
    /// Calling it again replaces the candidate; the zero address cancels.
    function transferOwnership(address newOwner) external onlyOwner {
        require(newOwner != owner, "Ownable2Step: already owner");
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    /// @notice Step two: the named address takes over.
    function acceptOwnership() external {
        require(msg.sender == pendingOwner, "Ownable2Step: not pending owner");
        _transferOwnership(msg.sender);
    }

    function _transferOwnership(address newOwner) internal {
        address previousOwner = owner;
        owner = newOwner;
        delete pendingOwner;
        emit OwnershipTransferred(previousOwner, newOwner);
    }
}
