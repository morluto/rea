import { z } from "zod";
import { boundedList } from "../boundedList.js";
import {
  fpgaBitstreamMetadataSchema,
  type FpgaBitstreamMetadata,
} from "../formatMetadata/fpgaBitstreamMetadata.js";
import { offset } from "../formatMetadata/primitives.js";

export const FPGA_SUMMARY_SAMPLE_LIMIT = 8;

/**
 * Compact root facts for an FPGA bitstream's summary view, replacing full
 * register-write, comment, overwritten-FAR, and MultiBoot arrays with exact
 * counts and bounded samples while complete details stay in retained Evidence.
 */
export const fpgaBitstreamSummaryMetadataSchema = fpgaBitstreamMetadataSchema
  .omit({
    comments: true,
    omitted_comments: true,
    packet_summary: true,
    frames: true,
    boot: true,
  })
  .extend({
    kind: z.literal("fpga-bitstream-summary"),
    comment_count: offset,
    comments_sample: z.array(z.string()).max(FPGA_SUMMARY_SAMPLE_LIMIT),
    omitted_comments: offset,
    packet_summary: fpgaBitstreamMetadataSchema.shape.packet_summary
      .omit({ register_writes: true, omitted_register_writes: true })
      .extend({
        register_write_count: offset,
        register_writes_sample: z
          .array(
            fpgaBitstreamMetadataSchema.shape.packet_summary.shape
              .register_writes.element,
          )
          .max(FPGA_SUMMARY_SAMPLE_LIMIT),
        omitted_register_writes: offset,
      }),
    frames: fpgaBitstreamMetadataSchema.shape.frames
      .omit({ overwritten_fars: true, omitted_overwritten_fars: true })
      .extend({
        overwritten_fars_sample: z
          .array(
            fpgaBitstreamMetadataSchema.shape.frames.shape.overwritten_fars
              .element,
          )
          .max(FPGA_SUMMARY_SAMPLE_LIMIT),
        omitted_overwritten_fars: offset,
      }),
    boot: fpgaBitstreamMetadataSchema.shape.boot
      .omit({ multiboot_targets: true, omitted_multiboot_targets: true })
      .extend({
        multiboot_target_count: offset,
        multiboot_targets_sample: z
          .array(
            fpgaBitstreamMetadataSchema.shape.boot.shape.multiboot_targets
              .element,
          )
          .max(FPGA_SUMMARY_SAMPLE_LIMIT),
        omitted_multiboot_targets: offset,
      }),
  });

/** Project compact FPGA bitstream root metadata for summary views. */
export const summarizeFpgaBitstream = (
  metadata: FpgaBitstreamMetadata,
): z.infer<typeof fpgaBitstreamSummaryMetadataSchema> => {
  const { comments, omitted_comments, packet_summary, frames, boot, ...rest } =
    metadata;
  const commentWindow = boundedList(comments, FPGA_SUMMARY_SAMPLE_LIMIT);
  const regWindow = boundedList(
    packet_summary.register_writes,
    FPGA_SUMMARY_SAMPLE_LIMIT,
  );
  const farWindow = boundedList(
    frames.overwritten_fars,
    FPGA_SUMMARY_SAMPLE_LIMIT,
  );
  const mbWindow = boundedList(
    boot.multiboot_targets,
    FPGA_SUMMARY_SAMPLE_LIMIT,
  );

  const {
    register_writes: _rw,
    omitted_register_writes: rwOmitted,
    ...packetRest
  } = packet_summary;
  const {
    overwritten_fars: _of,
    omitted_overwritten_fars: ofOmitted,
    ...framesRest
  } = frames;
  const {
    multiboot_targets: _mb,
    omitted_multiboot_targets: mbOmitted,
    ...bootRest
  } = boot;

  return {
    ...rest,
    kind: "fpga-bitstream-summary",
    comment_count: comments.length + omitted_comments,
    comments_sample: [...commentWindow.items],
    omitted_comments: commentWindow.omitted + omitted_comments,
    packet_summary: {
      ...packetRest,
      register_write_count: packet_summary.register_writes.length + rwOmitted,
      register_writes_sample: [...regWindow.items],
      omitted_register_writes: regWindow.omitted + rwOmitted,
    },
    frames: {
      ...framesRest,
      overwritten_fars_sample: [...farWindow.items],
      omitted_overwritten_fars: farWindow.omitted + ofOmitted,
    },
    boot: {
      ...bootRest,
      multiboot_target_count: boot.multiboot_targets.length + mbOmitted,
      multiboot_targets_sample: [...mbWindow.items],
      omitted_multiboot_targets: mbWindow.omitted + mbOmitted,
    },
  };
};
