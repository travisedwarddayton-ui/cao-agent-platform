// R365 daily sales types — columns from /react/sales-and-forecasting/daily-sales

export interface R365DailySalesRow {
  location:   string;   // normalized to match Toast location names
  date:       string;   // MM/DD/YYYY as shown in R365
  status:     string;   // Approved | In Progress
  netSales:   number;
  laborCost:  number;   // Total Labor $ (0 if payroll not connected)
  laborHours: number;
  laborPct:   number;   // Labor % (0 if payroll not connected)
  deposit:    number;   // Total Deposit
  overShort:  number;   // Over/Short
  guestCount: number;
}

export interface R365DailySalesResult {
  rows:       R365DailySalesRow[];
  fetchedAt:  string;
  reportDate: string;
  errors:     string[];
}
