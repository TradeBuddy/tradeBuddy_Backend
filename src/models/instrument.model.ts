export type InstrumentType = "INDEX" | "EQUITY" | "FUTURE" | "OPTION";
export type OptionType = "CE" | "PE";

export interface InstrumentDto {
  id: string;
  instrumentKey: string;
  symbol: string;
  name: string;
  exchange: string;
  instrumentType: InstrumentType;
  underlyingSymbol: string | null;
  expiry: string | null;
  strike: number | null;
  optionType: OptionType | null;
  lotSize: number;
  tickSize: number;
}

export interface InstrumentSearchQuery {
  symbol?: string;
  underlyingSymbol?: string;
  instrumentType?: InstrumentType;
}
