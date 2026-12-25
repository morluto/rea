// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

string constant GREETING = unicode"Grüße 你好 🚀";

contract SourceMapFixture {
  struct Item { uint256 id; string label; }
  uint256 public immutable limit;
  address owner;
  Item[] items;

  constructor(uint256 value, string memory first) {
    limit = value;
    owner = msg.sender;
    items.push(Item(value, first));
  }

  modifier onlyOwner() { require(msg.sender == owner, unicode"nö"); _; }
  modifier capped(uint256 value) { if (value > limit) revert("cap"); _; }

  function add(Item calldata item) external onlyOwner capped(item.id) returns (uint256) {
    items.push(item);
    return tripled(items.length);
  }
  function tripled(uint256 value) internal pure returns (uint256) { return value * 3 + 1; }
  function all() external view returns (Item[] memory) { return items; }
  function big() external pure returns (uint256) {
    return 0xff00000000000000000000000000000000000000000000000000000000000001;
  }
}
