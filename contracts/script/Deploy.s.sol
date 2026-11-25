// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Script.sol";
import "../src/EscrowHub.sol";

contract DeployScript is Script {
    function run() external {
        uint256 deployerPrivateKey = vm.envUint("PRIVATE_KEY");
        vm.startBroadcast(deployerPrivateKey);

        EscrowHub hub = new EscrowHub();

        // Optional hand-over, both take effect only on-chain from here:
        //   HUB_GUARDIAN  monitoring key that may pause (default: the deployer)
        //   HUB_OWNER     owner to propose; it must call acceptOwnership() itself
        address guardian = vm.envOr("HUB_GUARDIAN", address(0));
        if (guardian != address(0)) hub.setGuardian(guardian);
        address newOwner = vm.envOr("HUB_OWNER", address(0));
        if (newOwner != address(0)) hub.transferOwnership(newOwner);

        vm.stopBroadcast();

        console.log("EscrowHub deployed at:", address(hub));
        console.log("guardian:", hub.guardian());
        if (newOwner != address(0)) {
            console.log("ownership proposed to (must accept):", newOwner);
        }
    }
}
