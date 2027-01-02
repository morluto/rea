// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

contract TransientStorageFixture {
  function roundTrip(uint256 value) external returns (uint256 result) {
    assembly {
      tstore(0, value)
      mstore(0, tload(0))
      mcopy(32, 0, 32)
      result := mload(32)
    }
  }
}
