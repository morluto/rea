#include "private_dacl.hpp"

#include <cstdlib>
#include <initializer_list>
#include <iostream>
#include <string>
#include <utility>

namespace {

int failures = 0;

void expect(bool condition, const char* description) {
  if (condition) return;
  ++failures;
  std::cerr << "failed: " << description << '\n';
}

using AceMatch = std::pair<bool, bool>;

rea::PrivateDaclTrusteeOutcome evaluate(
    rea::PrivateDaclReadback readback,
    std::initializer_list<AceMatch> aces, bool root = false) {
  rea::PrivateDaclTrusteeVerifier verifier(readback);
  if (const auto admission = verifier.verifyAdmission(root); !admission.ok)
    return admission;
  for (const auto& [isUser, isSystem] : aces) {
    if (const auto step = verifier.observeAce(isUser, isSystem); !step.ok)
      return step;
  }
  return verifier.finish();
}

void testValidUserAndSystemPass() {
  const auto forward = evaluate({true, 2, true, false}, {{true, false}, {false, true}}, true);
  expect(forward.ok && forward.win32Code == 0 && forward.constraint.empty(),
         "current user + SYSTEM passes in forward order");

  const auto reverse = evaluate({true, 2, false, false}, {{false, true}, {true, false}});
  expect(reverse.ok && reverse.win32Code == 0 && reverse.constraint.empty(),
         "SYSTEM + current user passes in reverse order");

  const auto systemToken = evaluate({true, 2, true, true}, {{true, true}, {true, true}});
  expect(systemToken.ok && systemToken.win32Code == 0 && systemToken.constraint.empty(),
         "process user equal to SYSTEM satisfies both trustee flags");

  const auto coalesced = evaluate({true, 1, true, true}, {{true, true}}, true);
  expect(coalesced.ok && coalesced.win32Code == 0 && coalesced.constraint.empty(),
         "one SYSTEM grant satisfies both trustee flags for a SYSTEM token");
}

void testUnexpectedAceCountRefusals() {
  const auto single = evaluate({true, 1, true, false}, {{true, false}});
  expect(!single.ok && single.win32Code == rea::kPrivateDaclAccessDenied &&
             single.constraint ==
                 "Private DACL contains unexpected trustees; ace_count=1 protected=1 token_user_equals_system=0",
         "one grant cannot cover distinct user and SYSTEM trustees");

  const auto foreign = evaluate({true, 1, true, true}, {{false, false}});
  expect(!foreign.ok && foreign.win32Code == rea::kPrivateDaclAccessDenied &&
             foreign.constraint ==
                 "Private DACL permits an unrelated principal; ace_count=1 protected=1 token_user_equals_system=1",
         "a SYSTEM token does not admit a single unrelated trustee");

  const auto three = evaluate({true, 3, true, false}, {{true, false}, {false, true}, {false, false}});
  expect(!three.ok && three.win32Code == rea::kPrivateDaclAccessDenied &&
             three.constraint ==
                 "Private DACL contains unexpected trustees; ace_count=3 protected=1 token_user_equals_system=0",
         "three-ACE DACL reports observed ace_count=3 with ERROR_ACCESS_DENIED");

  const auto absent = evaluate({false, 0, false, false}, {});
  expect(!absent.ok && absent.win32Code == rea::kPrivateDaclAccessDenied &&
             absent.constraint ==
                 "Private object requires a present DACL; ace_count=absent protected=0 token_user_equals_system=0",
         "null DACL reports ace_count=absent with ERROR_ACCESS_DENIED");
}

void testUnprotectedRootRefusal() {
  const auto unprotected = evaluate({true, 2, false, false},
                                    {{true, false}, {false, true}}, true);
  expect(!unprotected.ok && unprotected.win32Code == rea::kPrivateDaclAccessDenied &&
             unprotected.constraint ==
                 "Private root DACL allows inheritance; ace_count=2 protected=0 token_user_equals_system=0",
         "an unprotected root reports the observed protection state even with both required trustees");
}

void testUnrelatedPrincipalRefusal() {
  const auto unrelatedSecond = evaluate({true, 2, true, false}, {{true, false}, {false, false}});
  expect(!unrelatedSecond.ok && unrelatedSecond.win32Code == rea::kPrivateDaclAccessDenied &&
             unrelatedSecond.constraint ==
                 "Private DACL permits an unrelated principal; ace_count=2 protected=1 token_user_equals_system=0",
         "unrelated second principal reports observed readback with ERROR_ACCESS_DENIED");

  const auto unrelatedFirst = evaluate({true, 2, false, false}, {{false, false}, {false, true}});
  expect(!unrelatedFirst.ok && unrelatedFirst.win32Code == rea::kPrivateDaclAccessDenied &&
             unrelatedFirst.constraint ==
                 "Private DACL permits an unrelated principal; ace_count=2 protected=0 token_user_equals_system=0",
         "unrelated first principal stops immediately with ERROR_ACCESS_DENIED");
}

void testMissingExpectedTrusteeRefusal() {
  const auto duplicateUser = evaluate({true, 2, true, false}, {{true, false}, {true, false}});
  expect(!duplicateUser.ok && duplicateUser.win32Code == rea::kPrivateDaclAccessDenied &&
             duplicateUser.constraint ==
                 "Private DACL must allow only current user and SYSTEM; ace_count=2 protected=1 token_user_equals_system=0",
         "missing SYSTEM trustee reports observed readback with ERROR_ACCESS_DENIED");

  const auto duplicateSystem = evaluate({true, 2, true, false}, {{false, true}, {false, true}});
  expect(!duplicateSystem.ok && duplicateSystem.win32Code == rea::kPrivateDaclAccessDenied &&
             duplicateSystem.constraint ==
                 "Private DACL must allow only current user and SYSTEM; ace_count=2 protected=1 token_user_equals_system=0",
         "missing current-user trustee reports observed readback with ERROR_ACCESS_DENIED");
}

void testCreatedPrivateDaclReadback() {
  struct Snapshot {
    rea::PrivateDaclReadback readback;
  };
  const auto run = [](rea::PrivateDaclReadback initial, rea::PrivateDaclReadback after,
                      int expectedRepairs) {
    int reads = 0;
    int repairs = 0;
    const auto observed = rea::readCreatedPrivateDacl(
        [&] {
          ++reads;
          return Snapshot{repairs == 0 ? initial : after};
        },
        [&] {
          expect(reads == 1, "repair follows the initial read");
          ++repairs;
        });
    expect(repairs == expectedRepairs, "only a present unprotected DACL needs a repair");
    expect(reads == 1 + expectedRepairs, "only a repair takes a second snapshot");
    return observed.readback;
  };
  const rea::PrivateDaclReadback protectedAcl{true, 2, true, false};
  const rea::PrivateDaclReadback inheriting{true, 3, false, false};
  const rea::PrivateDaclReadback absent{};
  expect(run(protectedAcl, absent, 0).protectedDacl, "keep the original protected snapshot");
  expect(!run(absent, protectedAcl, 0).hasAcl, "a missing DACL cannot trigger a repair");
  const auto repaired = run(inheriting, protectedAcl, 1);
  expect(repaired.protectedDacl && repaired.aceCount == 2, "verify the replacement DACL");
  expect(!run(inheriting, inheriting, 1).protectedDacl,
         "a failed repair is visible without a retry");
  expect(!run(inheriting, absent, 1).hasAcl,
         "a missing replacement DACL remains absent");
}

}

int main() {
  testValidUserAndSystemPass();
  testUnexpectedAceCountRefusals();
  testUnprotectedRootRefusal();
  testUnrelatedPrincipalRefusal();
  testMissingExpectedTrusteeRefusal();
  testCreatedPrivateDaclReadback();
  if (failures != 0) {
    std::cerr << failures << " assertion(s) failed\n";
    return EXIT_FAILURE;
  }
  return EXIT_SUCCESS;
}
