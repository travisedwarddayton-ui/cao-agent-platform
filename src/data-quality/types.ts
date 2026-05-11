// Data Quality test framework types
//
// Five dimensions, three tests each = 15 tests. Each returns a numeric
// score (0..1, higher = healthier) plus structured observations the
// agents can be given as tool output.

export type DQDimension =
  | 'coherence'      // rows/sources internally consistent
  | 'validity'       // values in expected ranges, types correct
  | 'timeliness'     // current relative to expected cadence
  | 'centrality'     // distributions sane (mean/median/stdev plausible)
  | 'completeness';  // required fields filled, no time-series gaps

export type DQStatus = 'pass' | 'warn' | 'fail';

export interface DQResult {
  id:               string;
  name:             string;
  dimension:        DQDimension;
  status:           DQStatus;
  score:            number;                   // 0..1
  metrics:          Record<string, number | string>;
  observations:     string[];
  recommendation:   string;
  affectsRevenue?:  boolean;                  // does this affect revenue answers?
  affectsCash?:     boolean;                  // does this affect cash-handling answers?
  affectsLabor?:    boolean;
  affectsEmail?:    boolean;
}

export interface DQReport {
  runAt:    string;
  windowDays: number;
  results:  DQResult[];
  summary: {
    pass:           number;
    warn:           number;
    fail:           number;
    overallScore:   number;
    byDimension:    Record<DQDimension, { tests: number; passRate: number; avgScore: number }>;
  };
  /** Human-readable single paragraph the agents should quote when asked */
  headline: string;
}
