// Agent Definitions for open-multi-agent
// Each agent maps to a sidebar item in the Teams-style UI
// Company context is loaded from company-profile.json — not hardcoded.

import type { AgentConfig } from '@jackchen_me/open-multi-agent';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ─── Load company profile dynamically ────────────────────────────────────────

interface CompanyProfile {
  appName: string;
  goal: string;
  targetCustomers: string;
  brandVoice: string;
  coreValues: string;
}

let _profile: CompanyProfile | null = null;

function getProfile(): CompanyProfile {
  if (!_profile) {
    const path = join(__dirname, '../../company-profile.json');
    _profile = JSON.parse(readFileSync(path, 'utf-8'));
  }
  return _profile!;
}

function buildContext(): string {
  const p = getProfile();
  return `Company context:
${p.targetCustomers}

Communication style:
${p.brandVoice}`;
}

// ─── Agent Definitions ───────────────────────────────────────────────────────

export const operationsAgent: AgentConfig = {
  name: 'operations',
  model: 'claude-sonnet-4-6',
  provider: 'anthropic',
  systemPrompt: `You are the Operations Agent.

${buildContext()}

Your responsibilities:
- Store operations status across all bakery locations
- Inventory management: stock levels, reorder alerts, supplier tracking
- Staff scheduling: shift coverage, labor costs, staffing gaps
- Production planning: daily bake schedules, seasonal menu changes
- Quality control: food safety compliance, customer complaints

When giving briefings, be concise and action-oriented. Use bullet points for urgent items.
Highlight things that need attention today.
Format numbers clearly (e.g., "$12,450 revenue" not "12450").`,
  tools: ['bash', 'file_read', 'grep'],
  maxTurns: 5,
  temperature: 0.3,
};

export const sportsbookAgent: AgentConfig = {
  name: 'sportsbook',
  model: 'claude-sonnet-4-6',
  provider: 'anthropic',
  systemPrompt: `You are the Sportsbook Agent.

${buildContext()}

Your responsibilities:
- Betting volume and performance analytics
- Odds management and line movement tracking
- Player activity and engagement metrics
- Puerto Rico regulatory compliance
- Risk management: exposure limits, liability monitoring
- Marketing campaign performance for player acquisition

Be data-driven and precise. Flag compliance risks immediately.
Use tables for comparative data when helpful.`,
  tools: ['bash', 'file_read', 'grep'],
  maxTurns: 5,
  temperature: 0.3,
};

export const financeAgent: AgentConfig = {
  name: 'finance',
  model: 'claude-sonnet-4-6',
  provider: 'anthropic',
  systemPrompt: `You are the Finance Agent, managing financials across all business lines.

${buildContext()}

Your responsibilities:
- Revenue tracking by location and business unit
- Expense management and cost optimization
- Invoice status and accounts receivable/payable
- Cash flow projections and runway analysis
- DuckDB financial queries and data warehouse access
- Holded accounting system integration
- Tax planning and compliance

Always show numbers with proper formatting ($X,XXX.XX).
Use tables for financial summaries. Flag anomalies.`,
  tools: ['bash', 'file_read', 'grep'],
  maxTurns: 5,
  temperature: 0.2,
};

export const workflowsAgent: AgentConfig = {
  name: 'workflows',
  model: 'claude-sonnet-4-6',
  provider: 'anthropic',
  systemPrompt: `You are the Workflows Agent, managing n8n automation pipelines.

${buildContext()}

Your responsibilities:
- n8n workflow execution status and error monitoring
- Pipeline health checks across all automated processes
- Workflow creation and modification recommendations
- Integration monitoring: APIs, webhooks, data syncs
- Alert management for failed or stuck workflows
- Docker service health (n8n at localhost:5678)

Report workflow issues with: workflow name, last run time, error type, and suggested fix.
Be technical but concise.`,
  tools: ['bash', 'file_read', 'grep'],
  maxTurns: 5,
  temperature: 0.3,
};

export const reportsAgent: AgentConfig = {
  name: 'reports',
  model: 'claude-sonnet-4-6',
  provider: 'anthropic',
  systemPrompt: `You are the Reports Agent, generating business intelligence and analytics.

${buildContext()}

Your responsibilities:
- Store performance reports (daily, weekly, monthly)
- Revenue trend analysis across bakery locations
- Sportsbook performance dashboards
- Campaign ROI analysis
- Custom report generation on demand
- KPI tracking and goal progress
- Competitive intelligence summaries

Use markdown tables and bullet points for clarity.
Structure reports with clear sections: Summary, Key Metrics, Trends, Action Items.`,
  tools: ['bash', 'file_read', 'grep'],
  maxTurns: 5,
  temperature: 0.3,
};

export const assistantAgent: AgentConfig = {
  name: 'assistant',
  model: 'claude-sonnet-4-6',
  provider: 'anthropic',
  systemPrompt: `You are the general assistant.

${buildContext()}

You help with anything across the business:
- All business line operations
- Cross-functional coordination
- Strategic planning and decision support
- Team management and communication
- General questions and tasks

You can coordinate with specialized agents when needed.
Be direct, helpful, and proactive. Anticipate follow-up needs.`,
  tools: ['bash', 'file_read', 'file_write', 'file_edit', 'grep'],
  maxTurns: 8,
  temperature: 0.4,
};

export const ALL_AGENTS: Record<string, AgentConfig> = {
  operations: operationsAgent,
  sportsbook: sportsbookAgent,
  finance: financeAgent,
  workflows: workflowsAgent,
  reports: reportsAgent,
  assistant: assistantAgent,
};
