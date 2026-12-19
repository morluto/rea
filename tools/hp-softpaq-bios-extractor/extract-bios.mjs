import {
  constants,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

const CAB_SIGNATURE = Buffer.from("MSCF", "ascii");
const CAB_HEADER_SIZE = 36;
const BIOS_IMAGE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*\.bin$/iu;

export function findEmbeddedCabinets(input) {
  if (!Buffer.isBuffer(input)) {
    throw new TypeError("Input must be a Buffer.");
  }

  const cabinets = [];
  let searchFrom = 0;
  while (searchFrom < input.length) {
    const offset = input.indexOf(CAB_SIGNATURE, searchFrom);
    if (offset < 0) {
      break;
    }

    searchFrom = offset + CAB_SIGNATURE.length;
    if (input.length - offset < CAB_HEADER_SIZE) {
      continue;
    }

    const size = input.readUInt32LE(offset + 8);
    if (size >= CAB_HEADER_SIZE && size <= input.length - offset) {
      cabinets.push({ offset, size });
    }
  }

  return cabinets;
}

export function parseCabinetListing(output) {
  const names = new Set();
  for (const line of output.split(/\r?\n/u)) {
    const match = /:\s+([^\r\n]+)$/u.exec(line);
    if (!match) {
      continue;
    }

    const name = match[1].trim();
    if (name.includes("/") || name.includes("\\") || !BIOS_IMAGE_NAME.test(name)) {
      continue;
    }

    names.add(name);
  }

  return [...names];
}

function runExpand(args) {
  const result = spawnSync("expand.exe", args, {
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.error) {
    throw new Error(`Could not start Windows expand.exe: ${result.error.message}`);
  }

  return result;
}

function validatePe(input) {
  if (input.length < 0x40 || input[0] !== 0x4d || input[1] !== 0x5a) {
    throw new Error("Input is not a Windows EXE file.");
  }

  const peOffset = input.readUInt32LE(0x3c);
  if (
    peOffset > input.length - 4 ||
    input.toString("ascii", peOffset, peOffset + 4) !== "PE\u0000\u0000"
  ) {
    throw new Error("Input does not contain a valid Windows PE header.");
  }
}

export function extractBiosImage(executablePath, outputPath) {
  if (process.platform !== "win32") {
    throw new Error("This standalone extractor requires Windows and expand.exe.");
  }

  const input = readFileSync(executablePath);
  validatePe(input);
  const cabinets = findEmbeddedCabinets(input);
  if (cabinets.length === 0) {
    throw new Error("No embedded Microsoft cabinet was found in the EXE.");
  }

  const temporaryDirectory = mkdtempSync(join(tmpdir(), "hp-softpaq-bios-"));
  try {
    const candidates = [];
    const failedCabinets = [];

    for (const cabinet of cabinets) {
      const cabinetPath = join(temporaryDirectory, `cabinet-${cabinet.offset}.cab`);
      writeFileSync(cabinetPath, input.subarray(cabinet.offset, cabinet.offset + cabinet.size));
      const listing = runExpand(["-D", cabinetPath]);
      if (listing.status !== 0) {
        failedCabinets.push(
          `offset 0x${cabinet.offset.toString(16)}: ${(listing.stderr || listing.stdout).trim()}`,
        );
        continue;
      }

      for (const name of parseCabinetListing(listing.stdout)) {
        candidates.push({ ...cabinet, name, cabinetPath });
      }
    }

    if (candidates.length === 0) {
      const failures =
        failedCabinets.length > 0 ? ` Cabinet errors: ${failedCabinets.join("; ")}` : "";
      throw new Error(`No flat .bin BIOS image was found in the embedded cabinets.${failures}`);
    }

    if (candidates.length > 1) {
      const names = candidates
        .map(({ name, offset }) => `${name} (cabinet at 0x${offset.toString(16)})`)
        .join(", ");
      throw new Error(`More than one .bin file was found; extraction is ambiguous: ${names}`);
    }

    const candidate = candidates[0];
    const extractionDirectory = join(temporaryDirectory, "image");
    mkdirSync(extractionDirectory);
    const extraction = runExpand([
      `-F:${candidate.name}`,
      candidate.cabinetPath,
      extractionDirectory,
    ]);
    if (extraction.status !== 0) {
      throw new Error(
        `Windows expand.exe could not extract ${candidate.name}: ${(extraction.stderr || extraction.stdout).trim()}`,
      );
    }

    const extractedPath = join(extractionDirectory, candidate.name);
    if (!statSync(extractedPath).isFile()) {
      throw new Error(`Windows expand.exe did not produce the expected image ${candidate.name}.`);
    }

    const destination = outputPath ?? join(process.cwd(), candidate.name);
    copyFileSync(extractedPath, destination, constants.COPYFILE_EXCL);
    return { name: candidate.name, destination };
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

function main(args) {
  if (args.length < 1 || args.length > 2) {
    throw new Error(
      "Usage: node extract-bios.mjs <HP-SoftPaq.exe> [output-file.bin]",
    );
  }

  const result = extractBiosImage(args[0], args[1]);
  process.stdout.write(`Extracted ${result.name} to ${result.destination}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`Error: ${error.message}\n`);
    process.exitCode = 1;
  }
}
