// R365 (Restaurant365) daily sales types

export interface R365DailySalesRow {
  location: string;
  date: string;           // YYYY-MM-DD
  netSales: number;
  grossSales: number;
  laborCost: number;
  laborPct: number;       // labor as % of net sales
  guestCount: number;
  checkAvg: number;
  voids: number;
  discounts: number;
  taxes: number;
}

export interface R365DailySalesResult {
  rows: R365DailySalesRow[];
  fetchedAt: string;
  reportDate: string;     // date the report was pulled for
  errors: string[];
}
