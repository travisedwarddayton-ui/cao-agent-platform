// R365 daily sales — all 20 columns from DSS export

export interface R365DailySalesRow {
  // Identity
  status:       string;   // Approved | In Progress
  location:     string;   // normalized to match Toast names
  name:         string;   // "Coral Way Monday, 4/13/2026"
  date:         string;   // YYYY-MM-DD (normalized on ingest for correct string sort)

  // Financials
  netSales:       number;
  laborCost:      number;   // Total Labor $ (0 if payroll not connected)
  laborHours:     number;   // Total Labor Hours
  laborPct:       number;   // Labor %
  totalDeposit:   number;
  overShort:      number;
  guestCount:     number;
  paidoutTotal?:   number;   // Cash paid out at register (comps, voids, petty cash)
  locationNumber?: string;   // R365 numeric location ID (e.g. "1", "21")

  // Audit
  createdBy:    string;
  createdOn:    string;
  modifiedBy:   string;
  modifiedOn:   string;
  completedBy:  string;
  completedOn:  string;
  approvedBy:   string;
  approvedOn:   string;
}

export interface R365DailySalesResult {
  rows:       R365DailySalesRow[];
  fetchedAt:  string;
  reportDate: string;
  totalRows:  number;   // total in R365 (may be > rows.length for recent-only pulls)
  errors:     string[];
}
