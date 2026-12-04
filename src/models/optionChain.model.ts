import type { MarketSnapshotDto } from "./market.model.js";

export type OptionLegDto = Omit<MarketSnapshotDto, "underlyingPrice"> & {
  lotSize?: number;
  /** FEED = broker's IV, confirmed against the price; IMPLIED = solved from the option's own mid price (feed missing, wrong units, or inconsistent). */
  ivSource?: "FEED" | "IMPLIED";
};

export interface OptionChainRowDto {
  strike: number;
  call: OptionLegDto | null;
  put: OptionLegDto | null;
}

export interface OptionChainResponseDto {
  underlyingSymbol: string;
  expiry: string;
  underlyingPrice: number | null;
  rows: OptionChainRowDto[];
  /** Newest feed timestamp among the legs (null = no legs). */
  asOf: string | null;
  /** True when the underlying price or every leg is not live - the chain must not be traded off. */
  stale: boolean;
}

export interface OptionChainQuery {
  underlyingSymbol: string;
  expiry: string;
}
