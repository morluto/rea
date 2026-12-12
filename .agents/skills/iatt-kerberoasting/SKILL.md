---
name: iatt-kerberoasting
description: >
  Analyzes Active Directory service-principal-name (SPN) exposure by enumerating
  accounts with SPNs set and requesting a service ticket for each to characterize
  its encryption type, age, and account posture. Produces a severity-ranked
  exposure report, complete or partial, naming each eligible account and the
  configuration change that reduces its exposure. Use when auditing an
  authorized AD environment.
metadata:
  version: "1"
---

# IATT: SPN exposure and service ticket characterization

Source: InternalAllTheThings - Active Directory

- Repo: https://github.com/swisskyrepo/InternalAllTheThings
- Docs: https://swisskyrepo.github.io/InternalAllTheThings/

## Preconditions

- Domain user credentials
- Network access to a domain controller (Kerberos, LDAP)

## Chain

1. Enumerate accounts with `servicePrincipalName` set (`GetUserSPNs.py`
   enumeration mode, or `setspn -T <domain> -Q */*`). Record account type: user
   account vs managed service account (gMSA/MSA).
2. Request a service ticket for each SPN-bearing account
   (`GetUserSPNs.py -request`). Record the ticket's encryption type (RC4 vs AES)
   and the requesting principal. Record an account whose request fails or returns
   no encryption type as `uncharacterized` with its failure, and continue with the
   remaining accounts.
3. Characterize exposure per account: SPN type, ticket encryption (RC4 on a user
   account indicates legacy configuration; on a gMSA/MSA record the type as
   context, since that account was never RC4-eligible), account password age, and
   privilege group membership. An `uncharacterized` account keeps its inventory
   facts and its gap.
4. Produce a severity-ranked exposure report stating, per account, the specific
   configuration creating the exposure and the remediation (rotate the password,
   migrate to gMSA, remove unnecessary SPN, enforce AES). Rank characterized
   accounts only, and list `uncharacterized` accounts separately.

## Evidence per step

- SPN inventory with account type
- Per-account TGS request result, encryption type, ticket validity window
- Exposure characterization table
- Prioritized exposure report with per-account remediation

## Stop rules

Stop the whole chain only when step 1 fails: no enumeration means no inventory to
rank. Record the principal used, the service that failed (LDAP vs Kerberos), and
the error.

A failed ticket request does not stop the chain. It downgrades that account to
`uncharacterized` and the run to `partial`. Do not retry the same account more
than once.

## Outcomes

Every run ends in exactly one outcome:

- `complete` — every SPN-bearing account characterized and ranked.
- `partial` — inventory produced, but at least one account `uncharacterized`. The
  report ranks the characterized accounts and names each gap with its failure.
- `blocked` — enumeration failed. Record the precondition that held, the failing
  service and error, and any accounts found before it.

A `partial` report states the count of `uncharacterized` accounts and does not
present them as unexposed.

## Completion predicate

One outcome recorded with its evidence. `complete` requires the ranked report
covering every enumerated account. `partial` requires the ranked report, the
named gaps, and their failures. `blocked` requires the recorded precondition and
error. An enumeration that finds no SPN-bearing account is `complete` with an
empty inventory.
