import { z } from "zod";
import {
  cdpDomSnapshotSchema,
  cdpDomNodeSchema,
} from "./cdpObservationSchemas.js";

export const layoutElementLimitSchema = z.int().min(1).max(4096);

export const layoutValueLimit = 96;
const cssValue = (pattern: RegExp) =>
  z
    .string()
    .max(layoutValueLimit)
    .refine((value) => value.length <= layoutValueLimit && pattern.test(value));
const length = cssValue(/^\d+(?:\.\d+)?(?:px|%)$/u);
const margin = cssValue(/^(?:auto|-?\d+(?:\.\d+)?(?:px|%))$/u);
const radius = cssValue(/^\d+(?:\.\d+)?(?:px|%)(?: \d+(?:\.\d+)?(?:px|%))?$/u);
const color = cssValue(
  /^(?:rgb\(\d{1,3}, \d{1,3}, \d{1,3}\)|rgba\(\d{1,3}, \d{1,3}, \d{1,3}, (?:0(?:\.\d+)?|1)\))$/u,
);

const styles = z.strictObject({
  "font-size": length,
  "font-weight": cssValue(/^\d+(?:\.\d+)?$/u),
  "line-height": cssValue(/^(?:normal|\d+(?:\.\d+)?px)$/u),
  "letter-spacing": cssValue(/^(?:normal|-?\d+(?:\.\d+)?px)$/u),
  color,
  "background-color": color,
  opacity: cssValue(/^(?:0(?:\.\d+)?|1)$/u),
  "padding-top": length,
  "padding-right": length,
  "padding-bottom": length,
  "padding-left": length,
  "margin-top": margin,
  "margin-right": margin,
  "margin-bottom": margin,
  "margin-left": margin,
  "border-top-left-radius": radius,
  "border-top-right-radius": radius,
  "border-bottom-right-radius": radius,
  "border-bottom-left-radius": radius,
});

export const layoutProperties = styles.keyof();
export const layoutValues = styles.shape;

const bounds = z.strictObject({
  x: z.number(),
  y: z.number(),
  width: z.number().nonnegative(),
  height: z.number().nonnegative(),
});
export const layoutCoordinates = bounds.keyof();

const elementLayout = z.strictObject({
  bounds: bounds.nullable(),
  styles: styles.partial(),
});
export type ElementLayout = z.output<typeof elementLayout>;

const viewport = z.strictObject({
  width: z.number().positive(),
  height: z.number().positive(),
  page_x: z.number(),
  page_y: z.number(),
  scale: z.number().positive(),
  device_width: z.number().positive(),
  device_height: z.number().positive(),
});

const documentLayout = z.strictObject({
  frame_id: z.string().min(1),
  coordinate_space: z.literal("cdp-document"),
  element_limit: layoutElementLimitSchema,
  document_nodes: z.int().positive(),
  captured_elements: z.int().nonnegative(),
  scroll_x: z.number().nullable(),
  scroll_y: z.number().nullable(),
  viewport: viewport.nullable(),
});

export const isLayoutDocumentRoot = (
  node: z.output<typeof cdpDomNodeSchema> | undefined,
) => node?.index === 0 && node.node_type === 9 && node.parent_index === -1;

export const webDomSnapshotSchema = cdpDomSnapshotSchema.extend({
  layout: documentLayout.nullable().optional(),
  nodes: z.array(
    cdpDomNodeSchema.extend({
      layout: elementLayout.nullable().optional(),
    }),
  ),
});
