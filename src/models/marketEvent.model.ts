import { z } from "zod";

export type EventRiskLevel = "LOW" | "MEDIUM" | "HIGH";

export const marketEventCategories = [
  "RBI_POLICY",
  "UNION_BUDGET",
  "INFLATION_DATA",
  "GDP",
  "IIP",
  "ELECTIONS",
  "GOVERNMENT_ANNOUNCEMENT",
  "SEBI_ANNOUNCEMENT",
  "EXCHANGE_OPERATIONAL",
  "CORPORATE_RESULTS",
  "US_FED",
  "US_CPI",
  "US_EMPLOYMENT",
  "CRUDE_OIL",
  "GEOPOLITICAL",
  "CENTRAL_BANK_OTHER",
  "OTHER",
] as const;

export type MarketEventCategory = (typeof marketEventCategories)[number];

export interface MarketEventDto {
  id: string;
  name: string;
  category: MarketEventCategory;
  startDate: string;
  endDate: string;
  riskLevel: EventRiskLevel;
  marketsAffected: string[];
  description: string | null;
}

export const createMarketEventSchema = z.object({
  name: z.string().min(1).max(200),
  category: z.enum(marketEventCategories).default("OTHER"),
  startDate: z.string().datetime().or(z.string().min(1)),
  endDate: z.string().datetime().or(z.string().min(1)),
  riskLevel: z.enum(["LOW", "MEDIUM", "HIGH"]),
  marketsAffected: z.array(z.string().min(1)).default([]),
  description: z.string().max(2000).optional(),
});

export type CreateMarketEventInput = z.infer<typeof createMarketEventSchema>;

export const listMarketEventsQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(365).default(30),
});

export type ListMarketEventsQuery = z.infer<typeof listMarketEventsQuerySchema>;
