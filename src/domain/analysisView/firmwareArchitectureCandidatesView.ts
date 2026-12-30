import { z } from "zod";
import {
  elfDynamicLoadBaseCandidateSchema,
  elfDynamicTableSchema,
  firmwareArchitectureCandidatesSchema,
} from "../firmware/firmwareArchitectureCandidates.js";
import { completeSummaryView } from "./analysisViewBase.js";
import { artifactReportContext } from "./analysisViewCoverage.js";
import { createSummaryReportProjector } from "./analysisViewParent.js";

const reportShape = firmwareArchitectureCandidatesSchema.shape;
const baseShape = elfDynamicLoadBaseCandidateSchema.shape;

export const firmwareArchitectureCandidatesSummarySchema =
  firmwareArchitectureCandidatesSchema
    .pick({
      artifact: true,
      status: true,
      coverage: true,
      detectors: true,
      candidates: true,
    })
    .extend({
      uimage_header_count: reportShape.uimage_headers.shape.total,
      elf_census: reportShape.elf_census.omit({
        tallies: true,
        omitted_tallies: true,
      }),
      instruction_census: reportShape.instruction_census.omit({
        profiles: true,
      }),
      elf_dynamic_tables: reportShape.elf_dynamic_tables.extend({
        items: z.array(
          elfDynamicTableSchema.omit({ entries: true }).extend({
            entry_count: z.int().nonnegative(),
            load_base_candidates: z.array(
              elfDynamicLoadBaseCandidateSchema.extend({
                symbols: baseShape.symbols.omit({ items: true }),
                relocations: baseShape.relocations.omit({ items: true }),
              }),
            ),
          }),
        ),
      }),
    });

export const projectFirmwareArchitectureCandidatesView =
  createSummaryReportProjector(
    firmwareArchitectureCandidatesSchema,
    "Firmware architecture candidate Evidence supports summary; use evidence-json to read dynamic symbols, relocations and census rows.",
    (parent, view, report) => {
      const { tallies, omitted_tallies, ...elfCensus } = report.elf_census;
      const { profiles, ...instructionCensus } = report.instruction_census;
      return completeSummaryView(
        {
          ...artifactReportContext(
            parent,
            "inspect_firmware_architecture_candidates",
            report,
          ),
          unknowns: [
            "Candidates come from static bytes; the CPU the image runs on is not established.",
          ],
        },
        view,
        {
          artifact: report.artifact,
          status: report.status,
          coverage: report.coverage,
          detectors: report.detectors,
          candidates: report.candidates,
          uimage_header_count: report.uimage_headers.total,
          elf_census: elfCensus,
          instruction_census: instructionCensus,
          elf_dynamic_tables: {
            ...report.elf_dynamic_tables,
            items: report.elf_dynamic_tables.items.map(
              ({ entries, load_base_candidates, ...table }) => ({
                ...table,
                entry_count: entries.length,
                load_base_candidates: load_base_candidates.map(
                  ({ symbols, relocations, ...base }) => ({
                    ...base,
                    symbols: { total: symbols.total, omitted: symbols.omitted },
                    relocations: {
                      total: relocations.total,
                      omitted: relocations.omitted,
                      unread_tables: relocations.unread_tables,
                    },
                  }),
                ),
              }),
            ),
          },
        },
      );
    },
  );
