// Schema Enforcer — prevents drift in Neo4j graph structure
// Defines the canonical schema and validates all writes at the application layer.
// Neo4j Community doesn't support property existence or node key constraints,
// so enforcement happens here before any Cypher hits the database.

// ─── Schema Definitions ──────────────────────────────────────────────────────

export interface NodeSchema {
  label: string;
  required: string[];
  optional: string[];
  uniqueKey: string | null;  // the property with a UNIQUE constraint
}

export interface RelationshipSchema {
  type: string;
  fromLabels: string[];
  toLabels: string[];
}

// ─── Canonical Node Schemas ──────────────────────────────────────────────────

export const NODE_SCHEMAS: Record<string, NodeSchema> = {
  // ── Core ──
  User: {
    label: 'User',
    required: ['userId'],
    optional: ['email', 'name', 'picture', 'createdAt', 'lastLoginAt'],
    uniqueKey: 'userId',
  },
  LOB: {
    label: 'LOB',
    required: ['name'],
    optional: ['description', 'phase', 'status', 'updatedAt'],
    uniqueKey: 'name',
  },

  // ── Bakery ──
  Store: {
    label: 'Store',
    required: ['storeNumber'],
    optional: ['name', 'address', 'active', 'updatedAt'],
    uniqueKey: 'storeNumber',
  },
  Transaction: {
    label: 'Transaction',
    required: ['date', 'storeNumber', 'posNetSales', 'r365NetSales'],
    optional: ['variance', 'status', 'createdAt'],
    uniqueKey: null,
  },
  UberOrder: {
    label: 'UberOrder',
    required: ['date', 'storeNumber', 'grossSales'],
    optional: ['commission', 'ads', 'marketing', 'netSales', 'bankDeposit', 'discrepancy', 'createdAt'],
    uniqueKey: null,
  },
  Lease: {
    label: 'Lease',
    required: ['leaseId'],
    optional: ['landlord', 'startDate', 'endDate', 'notificationDeadline', 'status', 'updatedAt'],
    uniqueKey: 'leaseId',
  },
  Milestone: {
    label: 'Milestone',
    required: ['type', 'triggerDate'],
    optional: ['notified', 'createdAt'],
    uniqueKey: null,
  },
  Employee: {
    label: 'Employee',
    required: ['employeeId'],
    optional: ['name', 'role'],
    uniqueKey: 'employeeId',
  },
  FinancialReport: {
    label: 'FinancialReport',
    required: ['period', 'type'],
    optional: ['source', 'generatedAt'],
    uniqueKey: null,
  },

  // ── Sportsbook ──
  Customer: {
    label: 'Customer',
    required: ['accountId'],
    optional: ['name', 'phone', 'updatedAt'],
    uniqueKey: 'accountId',
  },
  Deposit: {
    label: 'Deposit',
    required: ['depositId', 'amount'],
    optional: ['timestamp', 'method', 'phone', 'status', 'verifiedAt', 'reviewedBy', 'createdAt'],
    uniqueKey: 'depositId',
  },
  ValidationRule: {
    label: 'ValidationRule',
    required: ['ruleId', 'type'],
    optional: ['description'],
    uniqueKey: 'ruleId',
  },
  OpsLog: {
    label: 'OpsLog',
    required: ['date'],
    optional: ['depositsProcessed', 'autoApproved', 'flagged', 'createdAt'],
    uniqueKey: null,
  },

  // ── Email (global, top-level) ──
  EmailAccount: {
    label: 'EmailAccount',
    required: ['accountId'],
    optional: ['address', 'provider', 'label', 'businessLine'],
    uniqueKey: 'accountId',
  },
  Email: {
    label: 'Email',
    required: ['uid'],
    optional: [
      'subject', 'from', 'fromName', 'receivedAt', 'urgency', 'category',
      'businessLine', 'actionRequired', 'summary', 'isRead', 'embedding',
      'hasAttachments', 'snippet', 'tags', 'notifyWhatsApp', 'updatedAt',
    ],
    uniqueKey: 'uid',
  },
  Attachment: {
    label: 'Attachment',
    required: ['filename'],
    optional: ['type', 'extractedTo', 'createdAt'],
    uniqueKey: null,
  },
  Notification: {
    label: 'Notification',
    required: ['channel'],
    optional: ['sentAt', 'escalated'],
    uniqueKey: null,
  },

  // ── Executive Operations ──
  TriageRule: {
    label: 'TriageRule',
    required: ['ruleId'],
    optional: ['category', 'urgencyLevel', 'action'],
    uniqueKey: 'ruleId',
  },

  // ── Property Management ──
  Property: {
    label: 'Property',
    required: ['propertyId'],
    optional: ['address', 'type', 'units', 'updatedAt'],
    uniqueKey: 'propertyId',
  },
  Tenant: {
    label: 'Tenant',
    required: ['tenantId'],
    optional: ['name', 'leaseStart', 'leaseEnd', 'rentAmount', 'updatedAt'],
    uniqueKey: 'tenantId',
  },
  RentPayment: {
    label: 'RentPayment',
    required: ['amount', 'dueDate'],
    optional: ['paidDate', 'status', 'createdAt'],
    uniqueKey: null,
  },
  PropertyLease: {
    label: 'PropertyLease',
    required: ['leaseId'],
    optional: ['startDate', 'endDate', 'renewalStatus', 'updatedAt'],
    uniqueKey: 'leaseId',
  },
  Alert: {
    label: 'Alert',
    required: ['type', 'triggerDate'],
    optional: ['resolved'],
    uniqueKey: null,
  },

  // ── Fitness Studios ──
  StudioLocation: {
    label: 'StudioLocation',
    required: ['locationId'],
    optional: ['name', 'address', 'updatedAt'],
    uniqueKey: 'locationId',
  },
  Member: {
    label: 'Member',
    required: ['memberId'],
    optional: ['name', 'joinDate', 'plan', 'status', 'churnRisk', 'updatedAt'],
    uniqueKey: 'memberId',
  },
  Subscription: {
    label: 'Subscription',
    required: ['planId'],
    optional: ['plan', 'price', 'billingCycle', 'updatedAt'],
    uniqueKey: 'planId',
  },
  ConversionMetric: {
    label: 'ConversionMetric',
    required: ['period'],
    optional: ['trials', 'conversions', 'churnRate', 'createdAt'],
    uniqueKey: null,
  },

  // ── Conversations (semantic memory) ──
  Conversation: {
    label: 'Conversation',
    required: ['id', 'userId', 'agent'],
    optional: ['createdAt', 'lastTurnAt', 'turnCount', 'summary', 'summaryEmbedding'],
    uniqueKey: 'id',
  },
  ConversationTurn: {
    label: 'ConversationTurn',
    required: ['id', 'conversationId', 'turn', 'role', 'text'],
    optional: ['thinking', 'toolCalls', 'createdAt', 'embedding'],
    uniqueKey: 'id',
  },
  LocationMention: {
    label: 'LocationMention',
    required: ['name'],
    optional: [],
    uniqueKey: 'name',
  },
};

// ─── Canonical Relationship Schemas ──────────────────────────────────────────

export const RELATIONSHIP_SCHEMAS: RelationshipSchema[] = [
  // Bakery
  { type: 'HAS_STORE', fromLabels: ['LOB'], toLabels: ['Store'] },
  { type: 'HAS_TRANSACTION', fromLabels: ['Store'], toLabels: ['Transaction'] },
  { type: 'HAS_UBER_ORDER', fromLabels: ['Store'], toLabels: ['UberOrder'] },
  { type: 'HAS_LEASE', fromLabels: ['Store', 'Property'], toLabels: ['Lease', 'PropertyLease'] },
  { type: 'HAS_MILESTONE', fromLabels: ['Lease'], toLabels: ['Milestone'] },
  { type: 'HAS_EMPLOYEE', fromLabels: ['LOB'], toLabels: ['Employee'] },
  { type: 'HAS_REPORT', fromLabels: ['LOB'], toLabels: ['FinancialReport'] },

  // Sportsbook
  { type: 'HAS_CUSTOMER', fromLabels: ['LOB'], toLabels: ['Customer'] },
  { type: 'MADE_DEPOSIT', fromLabels: ['Customer'], toLabels: ['Deposit'] },
  { type: 'HAS_DEPOSIT_RULE', fromLabels: ['LOB'], toLabels: ['ValidationRule'] },
  { type: 'HAS_OPERATIONS_LOG', fromLabels: ['LOB'], toLabels: ['OpsLog'] },

  // User → EmailAccount ownership
  { type: 'OWNS_ACCOUNT', fromLabels: ['User'], toLabels: ['EmailAccount'] },

  // Email (global)
  { type: 'HAS_EMAIL', fromLabels: ['EmailAccount'], toLabels: ['Email'] },
  { type: 'RELATES_TO', fromLabels: ['Email'], toLabels: ['LOB'] },
  { type: 'HAS_ATTACHMENT', fromLabels: ['Email'], toLabels: ['Attachment'] },
  { type: 'TRIGGERED', fromLabels: ['Email'], toLabels: ['Notification'] },

  // Executive Operations
  { type: 'HAS_TRIAGE_RULE', fromLabels: ['LOB'], toLabels: ['TriageRule'] },
  { type: 'HAS_NOTIFICATION', fromLabels: ['LOB'], toLabels: ['Notification'] },

  // Property Management
  { type: 'HAS_PROPERTY', fromLabels: ['LOB'], toLabels: ['Property'] },
  { type: 'HAS_TENANT', fromLabels: ['Property'], toLabels: ['Tenant'] },
  { type: 'MADE_PAYMENT', fromLabels: ['Tenant'], toLabels: ['RentPayment'] },
  { type: 'HAS_ALERT', fromLabels: ['LOB'], toLabels: ['Alert'] },

  // Fitness Studios
  { type: 'HAS_LOCATION', fromLabels: ['LOB'], toLabels: ['StudioLocation'] },
  { type: 'HAS_MEMBER', fromLabels: ['StudioLocation'], toLabels: ['Member'] },
  { type: 'HAS_SUBSCRIPTION', fromLabels: ['LOB'], toLabels: ['Subscription'] },
  { type: 'HAS_METRIC', fromLabels: ['LOB'], toLabels: ['ConversionMetric'] },

  // Conversations (semantic memory) — turns hang off a conversation root and
  // CITE_* edges stitch each turn into the operational graph (Email / Toast
  // orders / R365 day summaries) so dialogue is searchable by *noun*, not
  // just by similarity.
  { type: 'HAS_TURN',          fromLabels: ['Conversation'],     toLabels: ['ConversationTurn'] },
  { type: 'CITES_EMAIL',       fromLabels: ['ConversationTurn'], toLabels: ['Email'] },
  { type: 'CITES_ORDER',       fromLabels: ['ConversationTurn'], toLabels: ['ToastOrder'] },
  { type: 'CITES_R365',        fromLabels: ['ConversationTurn'], toLabels: ['R365DaySummary'] },
  { type: 'MENTIONS_LOCATION', fromLabels: ['ConversationTurn'], toLabels: ['LocationMention'] },
];

// ─── Lookup indexes ──────────────────────────────────────────────────────────

const ALLOWED_LABELS = new Set(Object.keys(NODE_SCHEMAS));

const ALLOWED_REL_TYPES = new Set(RELATIONSHIP_SCHEMAS.map(r => r.type));

const REL_INDEX = new Map<string, RelationshipSchema>();
for (const r of RELATIONSHIP_SCHEMAS) {
  REL_INDEX.set(r.type, r);
}

// ─── Validation Functions ────────────────────────────────────────────────────

export class SchemaViolationError extends Error {
  constructor(message: string) {
    super(`[SCHEMA VIOLATION] ${message}`);
    this.name = 'SchemaViolationError';
  }
}

/**
 * Validate that a node label is allowed in the schema.
 */
export function validateLabel(label: string): void {
  if (!ALLOWED_LABELS.has(label)) {
    throw new SchemaViolationError(
      `Unknown node label "${label}". Allowed: ${[...ALLOWED_LABELS].join(', ')}`,
    );
  }
}

/**
 * Validate that a node has all required properties and no unknown properties.
 */
export function validateNodeProperties(label: string, properties: Record<string, any>): void {
  const schema = NODE_SCHEMAS[label];
  if (!schema) {
    throw new SchemaViolationError(`No schema defined for label "${label}"`);
  }

  // Check required properties
  for (const req of schema.required) {
    if (properties[req] === undefined || properties[req] === null) {
      throw new SchemaViolationError(
        `Node :${label} missing required property "${req}". Required: ${schema.required.join(', ')}`,
      );
    }
  }

  // Check for unknown properties
  const allAllowed = new Set([...schema.required, ...schema.optional]);
  for (const key of Object.keys(properties)) {
    if (!allAllowed.has(key)) {
      throw new SchemaViolationError(
        `Node :${label} has unknown property "${key}". Allowed: ${[...allAllowed].join(', ')}`,
      );
    }
  }
}

/**
 * Validate that a relationship type is allowed between the given node labels.
 */
export function validateRelationship(relType: string, fromLabel: string, toLabel: string): void {
  if (!ALLOWED_REL_TYPES.has(relType)) {
    throw new SchemaViolationError(
      `Unknown relationship type "${relType}". Allowed: ${[...ALLOWED_REL_TYPES].join(', ')}`,
    );
  }

  const schema = REL_INDEX.get(relType)!;

  if (!schema.fromLabels.includes(fromLabel)) {
    throw new SchemaViolationError(
      `Relationship [:${relType}] cannot originate from :${fromLabel}. Allowed from: ${schema.fromLabels.join(', ')}`,
    );
  }

  if (!schema.toLabels.includes(toLabel)) {
    throw new SchemaViolationError(
      `Relationship [:${relType}] cannot point to :${toLabel}. Allowed to: ${schema.toLabels.join(', ')}`,
    );
  }
}

/**
 * Full validation: validate a node creation/update.
 */
export function validateNode(label: string, properties: Record<string, any>): void {
  validateLabel(label);
  validateNodeProperties(label, properties);
}

/**
 * Print the full schema summary for debugging.
 */
export function getSchemaReport(): string {
  const lines: string[] = ['=== Neo4j Schema Report ===', ''];

  lines.push('── Node Labels ──');
  for (const [label, schema] of Object.entries(NODE_SCHEMAS)) {
    const unique = schema.uniqueKey ? ` [unique: ${schema.uniqueKey}]` : '';
    lines.push(`  :${label}${unique}`);
    lines.push(`    required: ${schema.required.join(', ') || '(none)'}`);
    lines.push(`    optional: ${schema.optional.join(', ') || '(none)'}`);
  }

  lines.push('', '── Relationships ──');
  for (const rel of RELATIONSHIP_SCHEMAS) {
    lines.push(`  [:${rel.type}]  ${rel.fromLabels.join('|')} → ${rel.toLabels.join('|')}`);
  }

  return lines.join('\n');
}
