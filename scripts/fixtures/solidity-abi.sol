// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

interface Target {}

contract AbiFixture {
  enum Mode { A, B }
  type Price is uint128;
  struct Inner { string label; bytes4[3] tags; }
  struct Outer { uint8 id; Inner[] items; Mode mode; Price price; Target target; }

  error Denied(address who, Outer detail);
  error Empty();
  event Moved(string indexed name, Outer indexed key, uint256[2][] data);
  event Hidden(uint256 value) anonymous;

  function set(uint256 value) external {
    emit Hidden(value);
    if (value == 1) revert Empty();
  }
  function set(bytes32 value) external {}
  function set(Outer[2][] calldata orders, function(uint256) external callback) external returns (int24) {
    Outer memory key;
    uint256[2][] memory data;
    emit Moved("a", key, data);
    if (orders.length == 9) revert Denied(msg.sender, orders[0][0]);
    return 1;
  }
  function pay(address payable to, Price price) external payable returns (Outer memory result) {}
}
