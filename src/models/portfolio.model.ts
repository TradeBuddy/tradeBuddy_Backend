export interface HoldingDto {
  symbol: string;
  instrumentKey: string;
  quantity: number;
  avgPrice: number;
  ltp: number;
  pnl: number;
  currentValue: number;
}

export interface PositionDto {
  symbol: string;
  instrumentKey: string;
  side: "LONG" | "SHORT";
  quantity: number;
  avgPrice: number;
  ltp: number | null;
  pnl: number | null;
  product: string;
}

export interface OrderDto {
  orderId: string;
  symbol: string;
  instrumentKey: string;
  side: "BUY" | "SELL";
  orderType: string;
  quantity: number;
  price: number;
  status: string;
  placedAt: string;
}

export interface FundsDto {
  availableMargin: number;
  usedMargin: number;
  totalMargin: number;
}

export interface MarginDto {
  instrumentKey: string;
  requiredMargin: number;
}
