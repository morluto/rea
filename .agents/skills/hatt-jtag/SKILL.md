---
name: hatt-jtag
description: >
  Identifies a JTAG debug interface on an authorized hardware target, establishes
  a debug connection, enumerates the TAP, checks readout-protection status, and,
  where the device permits access, reads the flash image and records its SHA-256
  hash for analysis. Produces an interface map and an accessible, protected, or
  blocked outcome. Use when analyzing hardware with a visible or testable debug
  header.
metadata:
  version: "1"
---

# HATT: JTAG interface identification and memory read

Source: HardwareAllTheThings - JTAG

- Repo: https://github.com/swisskyrepo/HardwareAllTheThings
- Docs: https://swisskyrepo.github.io/HardwareAllTheThings/

## Preconditions

- Physical access to the target board
- Pinout identification (visual inspection or multimeter continuity)

## Chain

1. Locate the JTAG header or test points (TCK, TMS, TDI, TDO, GND, VCC). Record
   the pin-to-signal assignment.
2. Determine interface voltage level with a multimeter.
3. Connect a debug adapter (J-Link, FT2232H) at the measured voltage.
4. Enumerate the TAP and record the detected CPU/core ID.
5. Determine readout-protection status: query the device's protection
   configuration where documented, or attempt a bounded read of the flash region
   and record whether valid data is returned. Where neither establishes the
   status, record it as `unknown` and apply the stop rules.
6. Where memory is accessible as configured, read the flash image and record its
   SHA-256 hash. Where readout protection is active, record the protection
   finding and stop.

## Evidence per step

- Pinout map with pin-to-signal assignment
- Measured voltage per pin
- Adapter connection confirmed and target detected
- TAP ID / CPU ID string
- Protection status (accessible / protected / unknown)
- Flash image SHA-256, or protection finding

## Stop rules

Stop at the last step that produced a fact, and keep every artifact collected up
to it, when:

- the pinout cannot be established: no visible header and no continuity result;
- the TAP does not enumerate after connecting at the measured voltage;
- protection status stays `unknown` and the bounded read returns no valid data.

Do not retry past the step that failed, and do not substitute a guessed pinout or
an assumed voltage to keep going.

## Outcomes

Every run ends in exactly one outcome:

- `accessible` — protection established as open, flash image read and hashed.
- `protected` — readout protection confirmed; the finding is the result.
- `blocked` — the chain stopped early. Record the furthest completed step, why
  the next step could not run, and which of the evidence items above are absent.

A `blocked` run reports the interface work it did complete. It does not report
the interface as identified or the memory as read.

## Completion predicate

One outcome recorded with its evidence. `accessible` requires the interface map
and the hashed image. `protected` requires the interface map and the recorded
protection finding. `blocked` requires the artifacts collected up to the stop
step and the named reason for stopping.
