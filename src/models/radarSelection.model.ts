import { z } from "zod";

/** Most underlyings one selection may hold - more than are tracked today, small enough to bound the row. */
export const MAX_RADAR_SELECTION = 500;

export const radarSelectionSchema = z.object({
  mode: z.enum(["ALL", "CUSTOM"]),
  /** Canonical instrument keys (Instrument.instrumentKey) - ignored for ALL. */
  instrumentKeys: z.array(z.string().trim().min(1).max(100)).max(MAX_RADAR_SELECTION).default([]),
});

export type RadarSelectionInput = z.infer<typeof radarSelectionSchema>;

/** One underlying the radar scans - what the stock picker lists. */
export interface RadarUniverseItemDto {
  instrumentKey: string;
  symbol: string;
  name: string;
  kind: "INDEX" | "STOCK";
}

export interface RadarSelectionDto {
  mode: "ALL" | "CUSTOM";
  instrumentKeys: string[];
  /** The selected underlyings' symbols, as the radar names its rows - resolved from the keys. */
  symbols: string[];
  /** Null until the user first saves a selection (the default is ALL). */
  updatedAt: string | null;
}
