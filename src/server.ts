// Cao Holdings — Agent Platform Server
// Express server: serves Teams-style UI + /api/chat backed by open-multi-agent

import express from 'express';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import dotenv from 'dotenv';
import { handleChat, handleTeamTask } from './orchestrator.js';
import type { ChatRequest } from './orchestrator.js';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const app = express();
const PORT = parseInt(process.env.PORT || '3100', 10);

// Middleware
app.use(express.json());
app.use(express.static(join(__dirname, '..', 'public')));

// Health check
app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    platform: 'cao-agent-platform',
    agents: ['operations', 'sportsbook', 'finance', 'workflows', 'reports', 'assistant'],
  });
});

// Chat endpoint — single agent interaction
app.post('/api/chat', async (req, res) => {
  try {
    const { message, agent, conversation_id, user } = req.body as ChatRequest;

    if (!message || !agent) {
      res.status(400).json({ detail: 'message and agent are required' });
      return;
    }

    const result = await handleChat({
      message,
      agent,
      conversation_id: conversation_id || null,
      user: user || 'Carlos',
    });

    res.json(result);
  } catch (err: any) {
    console.error('[/api/chat] Error:', err.message);
    res.status(500).json({ detail: err.message });
  }
});

// Team task endpoint — multi-agent orchestration for complex goals
app.post('/api/team', async (req, res) => {
  try {
    const { goal, user } = req.body;

    if (!goal) {
      res.status(400).json({ detail: 'goal is required' });
      return;
    }

    const result = await handleTeamTask(goal, user || 'Carlos');
    res.json({ result });
  } catch (err: any) {
    console.error('[/api/team] Error:', err.message);
    res.status(500).json({ detail: err.message });
  }
});

// Catch-all: serve dashboard for any non-API route
app.get('*', (_req, res) => {
  res.sendFile(join(__dirname, '..', 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`\n  Cao Holdings — Agent Platform`);
  console.log(`  Running at http://localhost:${PORT}`);
  console.log(`  Agents: operations, sportsbook, finance, workflows, reports, assistant\n`);
});
