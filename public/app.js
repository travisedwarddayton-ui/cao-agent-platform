// Agent Platform — Command Center Chat Logic

const AGENTS = {
    email: {
        name: 'Email',
        icon: '\u2709',
        hint: 'Unified inbox — triaged, prioritized, searchable',
        greeting: null,
        autoBrief: "Proactively brief me. Show: 1) Total unread count and urgent count. 2) My top 5 highest priority emails with sender, subject, and what action I need to take — ranked by urgency. 3) Any emails requiring a response today. 4) Key stats: emails by category, attachment count. Be direct — lead with what matters most, not a greeting.",
        useEmailApi: true,
    },
    operations: {
        name: 'Operations',
        icon: '\uD83C\uDFED',
        hint: 'Observations, recommendations & impact — all 15 locations',
        greeting: null,
        autoBrief: null, // renderOpsDashboard handles briefing
    },
    sportsbook: {
        name: 'Sportsbook',
        icon: '\uD83C\uDFC6',
        hint: 'Betting analytics, performance, compliance',
        greeting: "I'm the Sportsbook Agent. I track betting performance, odds analysis, player activity, and regulatory compliance. What do you need?",
    },
    finance: {
        name: 'Finance',
        icon: '\uD83D\uDCB0',
        hint: 'Revenue, expenses & labor — all 15 locations',
        greeting: null,
    },
    reports: {
        name: 'Reports',
        icon: '\uD83D\uDCCA',
        hint: 'Topic insights, sender intelligence, trend analysis',
        greeting: null,
    },
    assistant: {
        name: 'Assistant',
        icon: '\u26A1',
        hint: 'General assistant',
        greeting: "I'm your general assistant. I can coordinate across all agents or help with anything else. What's on your mind?",
    },
};

let currentAgent = null;
let conversations = {};
let emailConversationHistory = [];
let agentThreads = {};       // preserve chat thread HTML per agent
let agentBriefed = {};       // track which agents have already been briefed
let agentChartData = {};     // preserve chart configs per agent for re-rendering
let agentRendering = {};     // true while a background render is in-flight for that agent
let _financeRefreshScheduled = false;  // prevent duplicate auto-refresh timers
let userName = 'User';
let userPicture = null;

// Load user session from server
(async function loadSession() {
    try {
        const resp = await fetch('/api/me');
        if (!resp.ok) {
            window.location.href = '/';
            return;
        }
        const data = await resp.json();
        userName = data.user.name;
        userPicture = data.user.picture || null;

        // Pre-populate static agents immediately — no API call needed
        for (const [id, agent] of Object.entries(AGENTS)) {
            if (agent.greeting) {
                agentThreads[id] = `
                    <div class="msg msg-agent">
                        <div class="msg-avatar">${agent.icon}</div>
                        <div class="msg-body">
                            <span class="msg-sender">${agent.name} Agent</span>
                            <p>${agent.greeting}</p>
                        </div>
                    </div>`;
                agentBriefed[id] = true;
            }
        }

        const topbarUser = document.getElementById('topbar-user');
        if (topbarUser) {
            if (userPicture) {
                topbarUser.innerHTML = `<img src="${userPicture}" alt="" style="width:24px;height:24px;border-radius:50%;vertical-align:middle;margin-right:6px">${userName}`;
            } else {
                topbarUser.textContent = userName;
            }
        }

        // Session loaded — Finance is the default view; everything else pre-loads in background
        loadAccountMenu();
        const defaultAgent = document.querySelector('[data-agent="finance"]');
        if (defaultAgent) switchAgent(defaultAgent);
        pollEmailBadge();

        // Pre-load all other agent dashboards silently into agentThreads
        backgroundWarmup();
    } catch {
        window.location.href = '/';
    }
})();

// ─── Account menu ────────────────────────────────────────────────────────────

function toggleAccountMenu() {
    const menu = document.getElementById('account-menu');
    if (menu) menu.classList.toggle('open');
}

// Close menu when clicking outside
document.addEventListener('click', (e) => {
    const menu = document.getElementById('account-menu');
    const trigger = document.getElementById('topbar-account');
    if (menu && trigger && !trigger.contains(e.target)) {
        menu.classList.remove('open');
    }
});

async function editAccountLabel(accountId, el) {
    const bizEl = el.querySelector('.account-menu-item-biz');
    if (!bizEl) return;
    const current = bizEl.textContent;
    const newLabel = prompt('Business line label for this inbox:', current);
    if (!newLabel || newLabel === current) return;

    try {
        const resp = await fetch(`/api/email/accounts/${accountId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ businessLine: newLabel }),
        });
        if (resp.ok) {
            bizEl.textContent = newLabel;
        }
    } catch (err) {
        console.error('[accounts] Update failed:', err);
    }
}

async function loadAccountMenu() {
    try {
        const resp = await fetch('/api/email/accounts');
        if (!resp.ok) return;
        const data = await resp.json();
        const accounts = data.accounts || [];

        const list = document.getElementById('account-list');
        if (!list) return;

        if (accounts.length === 0) {
            list.innerHTML = '<div class="account-menu-empty">No accounts connected</div>';
        } else {
            list.innerHTML = accounts.map(a => {
                const connected = a.hasToken !== false;
                return `<div class="account-menu-item ${connected ? 'account-menu-item-connected' : ''}" onclick="event.stopPropagation(); editAccountLabel('${a.id}', this)">
                    <div class="account-menu-item-icon">${connected ? '&#9993;' : '&#10060;'}</div>
                    <div class="account-menu-item-info">
                        <div class="account-menu-item-label">${a.label || a.email}</div>
                        <div class="account-menu-item-email">${a.email}</div>
                        <div class="account-menu-item-biz">${a.businessLine || 'General'}</div>
                    </div>
                    <span class="account-menu-item-status ${connected ? 'connected' : 'disconnected'}">${connected ? 'Active' : 'No token'}</span>
                </div>`;
            }).join('');
        }

        // Set the add account URL
        const addBtn = document.getElementById('add-account-btn');
        if (addBtn && data.addAccountUrl) {
            addBtn.href = data.addAccountUrl;
        }
    } catch (err) {
        console.error('[accounts] Failed to load:', err);
    }
}

function switchAgent(btn) {
    const thread = document.getElementById('chat-thread');

    // Save current agent's thread before switching (only if it has content)
    if (currentAgent && thread.innerHTML.trim()) {
        agentThreads[currentAgent] = thread.innerHTML;
    }

    document.querySelectorAll('.agent-item').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');

    const agentId = btn.dataset.agent;
    currentAgent = agentId;
    const agent = AGENTS[agentId];

    document.getElementById('chat-agent-icon').textContent = agent.icon;
    document.getElementById('chat-agent-name').textContent = agent.name;
    document.getElementById('chat-agent-hint').textContent = agent.hint;

    // Remove any stale typing indicator from a previous agent's async request
    const staleTyping = document.getElementById('typing-indicator');
    if (staleTyping && staleTyping.dataset.agentId !== agentId) staleTyping.remove();

    // Restore saved thread if we've been here before (must have real content)
    const hasSaved = agentThreads[agentId] && agentThreads[agentId].trim();
    if (hasSaved) {
        thread.innerHTML = agentThreads[agentId];
        reRenderCharts(agentId);
    } else if (agentRendering[agentId]) {
        // Render already in-flight from backgroundWarmup — show spinner and let it land
        thread.innerHTML = `
            <div class="msg msg-agent">
                <div class="msg-avatar">${agent.icon}</div>
                <div class="msg-body">
                    <span class="msg-sender">${agent.name} Agent</span>
                    <div class="typing-dots"><span></span><span></span><span></span></div>
                </div>
            </div>`;
    } else if (agentId === 'operations' && !agentBriefed[agentId]) {
        thread.innerHTML = '';
        agentBriefed[agentId] = true;
        renderOpsDashboard();
    } else if (agentId === 'finance' && !agentBriefed[agentId]) {
        thread.innerHTML = '';
        agentBriefed[agentId] = true;
        renderFinanceDashboard();
    } else if (agentId === 'reports' && !agentBriefed[agentId]) {
        thread.innerHTML = '';
        agentBriefed[agentId] = true;
        renderReportsDashboard();
    } else if (agent.autoBrief && !agentBriefed[agentId]) {
        thread.innerHTML = '';
        agentBriefed[agentId] = true;
        requestBriefing(agentId, agent.autoBrief);
    } else {
        thread.innerHTML = '';
    }

    thread.scrollTop = thread.scrollHeight;
    document.getElementById('chat-input').focus();
}

async function requestBriefing(agentId, prompt) {
    const agent = AGENTS[agentId];
    // Only touch the DOM if this agent is still active
    const isActive = () => currentAgent === agentId;

    if (isActive()) appendTyping();

    try {
        let data;
        if (agent.useEmailApi) {
            const resp = await fetch('/api/email/chat', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ message: prompt, history: [] }),
            });
            data = await resp.json();
            if (resp.ok) {
                emailConversationHistory.push({ role: 'user', content: prompt });
                emailConversationHistory.push({ role: 'assistant', content: data.response });
                updateEmailBadge(data.urgentCount);
            }
        } else {
            const resp = await fetch('/api/chat', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    message: prompt,
                    agent: agentId,
                    conversation_id: conversations[agentId] || null,
                    user: userName,
                }),
            });
            data = await resp.json();
            if (resp.ok) conversations[agentId] = data.conversation_id;
        }

        if (isActive()) removeTyping();
        const text = data.response || data.detail || 'Could not load briefing.';
        if (isActive()) {
            appendMessage('agent', text);
            // Re-render any chart blocks injected by the agent response
            setTimeout(() => reRenderCharts(agentId), 80);
        } else {
            // User switched away — cache silently so it's ready when they return
            const icon = agent.icon;
            const name = agent.name;
            agentThreads[agentId] = (agentThreads[agentId] || '') + `
                <div class="msg msg-agent">
                    <div class="msg-avatar">${icon}</div>
                    <div class="msg-body msg-body-md">
                        <span class="msg-sender">${name} Agent</span>
                        ${formatMarkdown(text)}
                    </div>
                </div>`;
        }
    } catch (err) {
        console.error('[briefing] Error:', err);
        if (isActive()) {
            removeTyping();
            appendMessage('agent', 'Could not reach the server.');
        }
    }
}

function appendMessage(role, text) {
    const thread = document.getElementById('chat-thread');
    const agent = AGENTS[currentAgent];

    // Use insertAdjacentHTML to avoid destroying existing canvas elements (chart.js)
    if (role === 'user') {
        thread.insertAdjacentHTML('beforeend', `
            <div class="msg msg-user">
                <div class="msg-body">
                    <p>${escapeHtml(text)}</p>
                </div>
                <div class="msg-avatar msg-avatar-user">${userName[0].toUpperCase()}</div>
            </div>
        `);
    } else {
        thread.insertAdjacentHTML('beforeend', `
            <div class="msg msg-agent">
                <div class="msg-avatar">${agent.icon}</div>
                <div class="msg-body msg-body-md">
                    <span class="msg-sender">${agent.name} Agent</span>
                    ${formatMarkdown(text)}
                </div>
            </div>
        `);
    }
    thread.scrollTop = thread.scrollHeight;
}

function appendTyping(forAgentId) {
    const agentId = forAgentId || currentAgent;
    if (agentId !== currentAgent) return; // don't inject into wrong panel
    const thread = document.getElementById('chat-thread');
    const agent = AGENTS[agentId];
    const el = document.createElement('div');
    el.className = 'msg msg-agent msg-typing';
    el.id = 'typing-indicator';
    el.dataset.agentId = agentId;
    el.innerHTML = `
        <div class="msg-avatar">${agent.icon}</div>
        <div class="msg-body">
            <span class="msg-sender">${agent.name} Agent</span>
            <div class="typing-dots"><span></span><span></span><span></span></div>
        </div>
    `;
    thread.appendChild(el);
    thread.scrollTop = thread.scrollHeight;
}

function removeTyping() {
    const el = document.getElementById('typing-indicator');
    if (el) el.remove();
}

function escapeHtml(text) {
    const d = document.createElement('div');
    d.textContent = text;
    return d.innerHTML;
}

// Global chart counter for unique canvas IDs
let _chartCounter = 0;

function formatMarkdown(text) {
    // Extract chart blocks before processing markdown
    const chartPlaceholders = [];
    text = text.replace(/```chart\s*\n([\s\S]*?)```/g, (match, json) => {
        const id = `chart-${_chartCounter++}`;
        chartPlaceholders.push({ id, json: json.trim() });
        return `<!--CHART:${id}-->`;
    });

    const lines = text.split('\n');
    let html = '';
    let inTable = false;
    let tableRows = [];

    function flushTable() {
        if (tableRows.length < 2) {
            html += tableRows.map(r => `<p>${r}</p>`).join('');
            tableRows = [];
            inTable = false;
            return;
        }
        const headers = tableRows[0].split('|').map(c => c.trim()).filter(Boolean);
        const dataRows = tableRows.slice(2);
        html += '<div class="md-table-wrap"><table class="md-table"><thead><tr>';
        headers.forEach(h => { html += `<th>${inlineFormat(h)}</th>`; });
        html += '</tr></thead><tbody>';
        dataRows.forEach(row => {
            const cells = row.split('|').map(c => c.trim()).filter(Boolean);
            html += '<tr>';
            cells.forEach(c => { html += `<td>${inlineFormat(c)}</td>`; });
            html += '</tr>';
        });
        html += '</tbody></table></div>';
        tableRows = [];
        inTable = false;
    }

    for (const line of lines) {
        const trimmed = line.trim();

        // Chart placeholder
        const chartMatch = trimmed.match(/<!--CHART:(chart-\d+)-->/);
        if (chartMatch) {
            if (inTable) flushTable();
            html += `<div class="chart-container"><canvas id="${chartMatch[1]}" style="max-height:300px"></canvas></div>`;
            continue;
        }

        if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
            inTable = true;
            tableRows.push(trimmed);
            continue;
        } else if (inTable) {
            flushTable();
        }

        if (!trimmed) { html += '<div class="md-spacer"></div>'; continue; }
        if (trimmed.startsWith('#### ')) { html += `<h4 class="md-h4">${inlineFormat(trimmed.slice(5))}</h4>`; continue; }
        if (trimmed.startsWith('### ')) { html += `<h3 class="md-h3">${inlineFormat(trimmed.slice(4))}</h3>`; continue; }
        if (trimmed.startsWith('## ')) { html += `<h2 class="md-h2">${inlineFormat(trimmed.slice(3))}</h2>`; continue; }
        if (trimmed === '---' || trimmed === '***') { html += '<hr class="md-hr">'; continue; }
        if (trimmed.startsWith('> ')) { html += `<blockquote class="md-quote">${inlineFormat(trimmed.slice(2))}</blockquote>`; continue; }
        if (trimmed.startsWith('- ') || trimmed.startsWith('* ')) {
            html += `<div class="md-li">${inlineFormat(trimmed.slice(2))}</div>`;
            continue;
        }
        const numMatch = trimmed.match(/^(\d+)\.\s+(.*)$/);
        if (numMatch) {
            html += `<div class="md-li"><span class="md-num">${numMatch[1]}.</span> ${inlineFormat(numMatch[2])}</div>`;
            continue;
        }
        html += `<p>${inlineFormat(trimmed)}</p>`;
    }
    if (inTable) flushTable();

    // Schedule chart rendering after DOM update
    if (chartPlaceholders.length > 0) {
        setTimeout(() => {
            for (const { id, json } of chartPlaceholders) {
                renderChart(id, json);
            }
        }, 50);
    }

    return html;
}

/**
 * Re-render all charts for an agent after restoring saved thread HTML.
 * Chart.js instances are destroyed when innerHTML is replaced — this rebuilds them.
 */
function reRenderCharts(agentId) {
    const configs = agentChartData[agentId];
    if (!configs) return;

    setTimeout(() => {
        for (const [canvasId, config] of Object.entries(configs)) {
            const canvas = document.getElementById(canvasId);
            if (!canvas || typeof Chart === 'undefined') continue;

            renderChartFromConfig(canvas, config);
        }
    }, 50);
}

/**
 * Render a Chart.js chart from a parsed config object onto a canvas.
 */
function renderChartFromConfig(canvas, config) {
    const chartType = config.type || 'bar';

    new Chart(canvas.getContext('2d'), {
        type: chartType,
        data: {
            labels: config.labels || [],
            datasets: (config.datasets || []).map(ds => ({
                label: ds.label || '',
                data: ds.data || [],
                backgroundColor: ds.backgroundColor || '#4f8ff7',
                borderColor: ds.borderColor || ds.backgroundColor || '#4f8ff7',
                borderWidth: ds.borderWidth || (chartType === 'line' ? 2 : 0),
                fill: ds.fill !== undefined ? ds.fill : (chartType === 'line' ? false : undefined),
                tension: ds.tension || 0.3,
                borderRadius: ds.borderRadius || 0,
                pointRadius: ds.pointRadius || 3,
                pointBackgroundColor: ds.pointBackgroundColor || ds.borderColor || '#4f8ff7',
            })),
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                title: {
                    display: !!config.title,
                    text: config.title || '',
                    color: 'rgba(255,255,255,0.8)',
                    font: { size: 14, family: 'Nunito', weight: '600' },
                },
                legend: {
                    display: (config.datasets || []).length > 1 || ['pie', 'doughnut', 'polarArea'].includes(chartType),
                    labels: { color: 'rgba(255,255,255,0.6)', font: { family: 'Nunito' } },
                },
            },
            scales: ['pie', 'doughnut', 'polarArea', 'radar'].includes(chartType) ? {} : {
                x: {
                    ticks: { color: 'rgba(255,255,255,0.5)', font: { family: 'Nunito' } },
                    grid: { color: 'rgba(255,255,255,0.06)' },
                },
                y: {
                    ticks: { color: 'rgba(255,255,255,0.5)', font: { family: 'Nunito' }, ...(config.yOptions?.ticks || {}) },
                    grid: { color: 'rgba(255,255,255,0.06)' },
                    beginAtZero: true,
                    ...(config.yOptions ? { suggestedMin: config.yOptions.suggestedMin, suggestedMax: config.yOptions.suggestedMax } : {}),
                },
            },
        },
    });
}

/**
 * Render a Chart.js chart from JSON config into a canvas element.
 */
function renderChart(canvasId, jsonStr) {
    const canvas = document.getElementById(canvasId);
    if (!canvas || typeof Chart === 'undefined') return;

    try {
        const config = JSON.parse(jsonStr);

        // Save config for re-rendering when switching back to this agent
        if (!agentChartData[currentAgent]) agentChartData[currentAgent] = {};
        agentChartData[currentAgent][canvasId] = config;
        const chartType = config.type || 'bar';

        new Chart(canvas.getContext('2d'), {
            type: chartType,
            data: {
                labels: config.labels || [],
                datasets: (config.datasets || []).map(ds => ({
                    label: ds.label || '',
                    data: ds.data || [],
                    backgroundColor: ds.backgroundColor || '#4f8ff7',
                    borderColor: ds.borderColor || ds.backgroundColor || '#4f8ff7',
                    borderWidth: ds.borderWidth || (chartType === 'line' ? 2 : 0),
                    fill: ds.fill !== undefined ? ds.fill : (chartType === 'line' ? false : undefined),
                    tension: ds.tension || 0.3,
                })),
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                plugins: {
                    title: {
                        display: !!config.title,
                        text: config.title || '',
                        color: 'rgba(255,255,255,0.8)',
                        font: { size: 14, family: 'Nunito', weight: '600' },
                    },
                    legend: {
                        display: (config.datasets || []).length > 1 || ['pie', 'doughnut', 'polarArea'].includes(chartType),
                        labels: { color: 'rgba(255,255,255,0.6)', font: { family: 'Nunito' } },
                    },
                },
                scales: ['pie', 'doughnut', 'polarArea', 'radar'].includes(chartType) ? {} : {
                    x: {
                        ticks: { color: 'rgba(255,255,255,0.5)', font: { family: 'Nunito' } },
                        grid: { color: 'rgba(255,255,255,0.06)' },
                    },
                    y: {
                        ticks: { color: 'rgba(255,255,255,0.5)', font: { family: 'Nunito' } },
                        grid: { color: 'rgba(255,255,255,0.06)' },
                        beginAtZero: true,
                    },
                },
            },
        });
    } catch (err) {
        console.error(`[chart] Failed to render ${canvasId}:`, err);
        canvas.parentElement.innerHTML = `<p style="color:#ff6b6b;font-size:0.85rem">Chart render error</p>`;
    }
}

function inlineFormat(text) {
    return text
        .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
        .replace(/`(.+?)`/g, '<code>$1</code>');
}

async function sendMessage(e) {
    e.preventDefault();
    const input = document.getElementById('chat-input');
    const msg = input.value.trim();
    if (!msg) return;

    input.value = '';
    appendMessage('user', msg);
    appendTyping();

    const sendBtn = document.getElementById('chat-send');
    sendBtn.disabled = true;

    try {
        const agent = AGENTS[currentAgent];
        let data;

        if (agent.useEmailApi) {
            // Email agent uses its own endpoint with rolling history
            emailConversationHistory.push({ role: 'user', content: msg });
            const resp = await fetch('/api/email/chat', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    message: msg,
                    history: emailConversationHistory.slice(-10),
                }),
            });
            data = await resp.json();
            if (resp.ok) {
                emailConversationHistory.push({ role: 'assistant', content: data.response });
                updateEmailBadge(data.urgentCount);
            }
        } else {
            const resp = await fetch('/api/chat', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    message: msg,
                    agent: currentAgent,
                    conversation_id: conversations[currentAgent] || null,
                    user: userName,
                }),
            });
            data = await resp.json();
            if (resp.ok) conversations[currentAgent] = data.conversation_id;
        }

        removeTyping();
        if (data.response) {
            appendMessage('agent', data.response);
        } else {
            appendMessage('agent', `Error: ${data.detail || 'Something went wrong.'}`);
        }
    } catch (err) {
        removeTyping();
        appendMessage('agent', 'Could not reach the server. Please try again.');
    } finally {
        sendBtn.disabled = false;
        input.focus();
    }
}

function triggerSync() {
    const badge = document.getElementById('sync-badge');
    badge.className = 'sync-badge sync-syncing';
    badge.textContent = 'syncing';
    // Simulate sync completion
    setTimeout(() => {
        badge.className = 'sync-badge sync-complete';
        badge.textContent = 'ready';
    }, 2000);
}

function updateEmailBadge(urgentCount) {
    const badge = document.getElementById('email-badge');
    if (!badge) return;
    if (urgentCount > 0) {
        badge.textContent = urgentCount;
        badge.style.display = 'inline-flex';
    } else {
        badge.style.display = 'none';
    }
}

// Poll inbox stats silently on load to show badge
async function pollEmailBadge() {
    try {
        const resp = await fetch('/api/email/inbox');
        if (resp.ok) {
            const data = await resp.json();
            updateEmailBadge(data.urgentCount || 0);
        }
    } catch { /* silent */ }
}

/**
 * CEO Briefing — auto-renders on load with 3-tier priority system.
 * Fetches inbox summary directly (no LLM call) for instant display,
 * then fires the AI briefing in the background for deeper analysis.
 */
async function renderCEOBriefing() {
    const agentId = 'email';
    const isActive = () => currentAgent === agentId;
    const thread = document.getElementById('chat-thread');
    if (!thread) return;
    if (agentRendering[agentId]) return;  // already in-flight
    agentRendering[agentId] = true;

    if (isActive()) thread.innerHTML = `
        <div class="msg msg-agent">
            <div class="msg-avatar">\u2709</div>
            <div class="msg-body">
                <span class="msg-sender">Email Agent</span>
                <div class="typing-dots"><span></span><span></span><span></span></div>
            </div>
        </div>`;

    try {
        const resp = await fetch('/api/email/inbox?refresh=true');
        if (!resp.ok) throw new Error('Failed to load inbox');
        const data = await resp.json();

        const high = data.urgent || [];
        const medium = data.high || [];
        const totalUnread = data.totalUnread || 0;
        const urgentCount = data.urgentCount || 0;
        const highCount = data.highCount || 0;
        const normalCount = data.normalCount || 0;

        updateEmailBadge(urgentCount);

        // Build the 3-tier briefing
        let html = `<div class="msg msg-agent"><div class="msg-avatar">\u2709</div><div class="msg-body msg-body-md"><span class="msg-sender">Email Agent</span>`;

        // Stats bar
        html += `<div class="md-h2">Dashboard — ${new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' })}</div>`;
        html += `<p><strong>${totalUnread}</strong> unread &nbsp;|&nbsp; <strong style="color:#ff6b6b">${urgentCount}</strong> urgent &nbsp;|&nbsp; <strong>${highCount}</strong> high &nbsp;|&nbsp; <strong>${normalCount}</strong> normal</p>`;

        // Tier 1: HIGH PRIORITY (urgent)
        html += `<div class="md-h3" style="color:#ff6b6b">HIGH PRIORITY — Action Required Today</div>`;
        if (high.length > 0) {
            high.forEach((e, i) => {
                html += `<div class="md-li"><strong>${i+1}. ${e.subject}</strong><br><span style="opacity:0.6">From: ${e.fromName || e.from} &nbsp;|&nbsp; ${e.accountLabel}</span><br>${e.summary || ''} ${e.actionNeeded && e.actionNeeded !== 'None' ? '<br><strong>Action:</strong> ' + e.actionNeeded : ''}</div>`;
            });
        } else {
            html += `<p style="opacity:0.5">No urgent items.</p>`;
        }

        // Tier 2: MEDIUM PRIORITY (high)
        html += `<div class="md-h3" style="color:#f0a500">MEDIUM PRIORITY — Needs Attention</div>`;
        if (medium.length > 0) {
            medium.forEach((e, i) => {
                html += `<div class="md-li"><strong>${i+1}. ${e.subject}</strong><br><span style="opacity:0.6">From: ${e.fromName || e.from} &nbsp;|&nbsp; ${e.accountLabel}</span><br>${e.summary || ''}</div>`;
            });
        } else {
            html += `<p style="opacity:0.5">Nothing at medium priority.</p>`;
        }

        // Tier 3: LOW PRIORITY (summary only)
        html += `<div class="md-h3" style="color:#00b894">LOW PRIORITY — Informational</div>`;
        html += `<p>${normalCount} normal emails in queue. Ask me to summarize or search for specifics.</p>`;

        // Accounts summary
        if (data.byAccount) {
            html += `<div class="md-h3">By Account</div>`;
            for (const [id, acct] of Object.entries(data.byAccount)) {
                const a = acct;
                html += `<div class="md-li">${a.label}: <strong>${a.unread}</strong> unread / ${a.total} total</div>`;
            }
        }

        html += `<hr class="md-hr"><p style="opacity:0.5">Ask me to draft a reply, search for a sender, or dig into any email above.</p>`;
        html += `</div></div>`;

        agentThreads['email'] = html;
        agentBriefed['email'] = true;
        agentRendering['email'] = false;

        if (isActive()) {
            thread.innerHTML = html;
            thread.scrollTop = thread.scrollHeight;
        }

    } catch (err) {
        console.error('[CEO briefing]', err);
        agentRendering['email'] = false;
        if (isActive()) {
            thread.innerHTML = `
                <div class="msg msg-agent">
                    <div class="msg-avatar">\u2709</div>
                    <div class="msg-body">
                        <span class="msg-sender">Email Agent</span>
                        <p>Could not load inbox. Try sending a message.</p>
                    </div>
                </div>`;
        }
    }
}

/**
 * Operations Dashboard — KPI cards, revenue trend, location ranking, email intel, then AI analysis.
 */
async function renderOpsDashboard() {
    const agentId = 'operations';
    const isActive = () => currentAgent === agentId;
    const thread = document.getElementById('chat-thread');
    if (!thread) return;
    if (agentRendering[agentId]) return;
    agentRendering[agentId] = true;

    if (isActive()) thread.innerHTML = `
        <div class="msg msg-agent">
            <div class="msg-avatar">\uD83C\uDFED</div>
            <div class="msg-body">
                <span class="msg-sender">Operations Agent</span>
                <div class="typing-dots"><span></span><span></span><span></span></div>
            </div>
        </div>`;

    try {
        const resp = await fetch('/api/ops/dashboard');
        if (!resp.ok) throw new Error('Failed to load ops dashboard');
        const data = await resp.json();

        const toast  = data.toast  || {};
        const email  = data.email  || {};
        const r365   = data.r365   || {};
        const ranking = toast.ranking || [];
        const trend   = toast.trend   || [];

        const trendId    = `chart-ops-${_chartCounter++}`;
        const rankingId  = `chart-ops-${_chartCounter++}`;
        const laborId    = `chart-ops-${_chartCounter++}`;
        const priorityId = `chart-ops-${_chartCounter++}`;

        const fmt = v => v != null ? '$' + Number(v).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 }) : '—';
        const pct = v => v != null ? v.toFixed(1) + '%' : '—';
        const delta = (now, prev) => {
            if (now == null || prev == null || prev === 0) return '';
            const d = ((now - prev) / prev) * 100;
            const sign = d >= 0 ? '▲' : '▼';
            const color = d >= 0 ? '#00b894' : '#ff6b6b';
            return ` <span style="color:${color};font-size:0.78rem">${sign}${Math.abs(d).toFixed(1)}%</span>`;
        };

        // Total 7d revenue across all locations
        const total7d = toast.totalRevenue7d || ranking.reduce((s, r) => s + (r.totalRevenue || 0), 0);
        const totalOrders7d = ranking.reduce((s, r) => s + (r.totalOrders || 0), 0);
        const avgCheck7d = totalOrders7d > 0 ? total7d / totalOrders7d : null;
        const todayRev = toast.todayRevenue;
        const yestRev  = toast.yesterdayRevenue;

        let html = `<div class="msg msg-agent"><div class="msg-avatar">\uD83C\uDFED</div><div class="msg-body msg-body-md"><span class="msg-sender">Operations Agent</span>`;
        html += `<div class="md-h2">Operations — ${new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' })}</div>`;

        // ── KPI metric cards ──
        html += `<div style="display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin:12px 0">`;

        // Today's revenue
        html += `<div style="background:rgba(255,255,255,0.06);border-radius:10px;padding:14px 16px">
            <div style="font-size:0.7rem;text-transform:uppercase;letter-spacing:.06em;opacity:.5;margin-bottom:4px">Today Revenue</div>
            <div style="font-size:1.35rem;font-weight:700">${fmt(todayRev)}${delta(todayRev, yestRev)}</div>
            <div style="font-size:0.72rem;opacity:.45;margin-top:3px">vs. yesterday</div>
        </div>`;

        // 7-day total
        html += `<div style="background:rgba(255,255,255,0.06);border-radius:10px;padding:14px 16px">
            <div style="font-size:0.7rem;text-transform:uppercase;letter-spacing:.06em;opacity:.5;margin-bottom:4px">7-Day Revenue</div>
            <div style="font-size:1.35rem;font-weight:700">${fmt(total7d)}</div>
            <div style="font-size:0.72rem;opacity:.45;margin-top:3px">${totalOrders7d.toLocaleString()} orders</div>
        </div>`;

        // Avg check
        html += `<div style="background:rgba(255,255,255,0.06);border-radius:10px;padding:14px 16px">
            <div style="font-size:0.7rem;text-transform:uppercase;letter-spacing:.06em;opacity:.5;margin-bottom:4px">Avg Check (7d)</div>
            <div style="font-size:1.35rem;font-weight:700">${avgCheck7d != null ? '$' + avgCheck7d.toFixed(2) : '—'}</div>
            <div style="font-size:0.72rem;opacity:.45;margin-top:3px">${ranking.length} locations</div>
        </div>`;

        // Action emails
        const urgentCount = email.urgent || 0;
        const actionCount = email.actionRequired || 0;
        const emailColor  = urgentCount > 0 ? '#ff6b6b' : actionCount > 0 ? '#f0a500' : 'inherit';
        html += `<div style="background:rgba(255,255,255,0.06);border-radius:10px;padding:14px 16px">
            <div style="font-size:0.7rem;text-transform:uppercase;letter-spacing:.06em;opacity:.5;margin-bottom:4px">Action Emails</div>
            <div style="font-size:1.35rem;font-weight:700;color:${emailColor}">${actionCount}</div>
            <div style="font-size:0.72rem;opacity:.45;margin-top:3px">${urgentCount} urgent</div>
        </div>`;

        html += `</div>`; // end KPI grid

        // ── Action items (if any) ──
        if (email.actionItems && email.actionItems.length > 0) {
            html += `<div class="md-h3">Action Required</div>`;
            html += `<div style="display:flex;flex-direction:column;gap:6px;margin-bottom:14px">`;
            for (const item of email.actionItems) {
                const prioColor = item.priority === 'urgent' ? '#ff6b6b' : item.priority === 'high' ? '#f0a500' : '#4a90d9';
                html += `<div style="background:rgba(255,255,255,0.04);border-left:3px solid ${prioColor};border-radius:6px;padding:8px 12px;font-size:0.82rem">
                    <span style="font-weight:600">${item.subject || '(no subject)'}</span>
                    <span style="opacity:.5;margin-left:8px">${item.category || ''} · ${item.from || ''}</span>
                </div>`;
            }
            html += `</div>`;
        }

        // ── Revenue trend chart ──
        if (trend.length > 0) {
            html += `<div class="md-h3">7-Day Revenue Trend</div>`;
            html += `<div class="chart-container"><canvas id="${trendId}" style="max-height:240px"></canvas></div>`;
        }

        // ── Location ranking chart ──
        if (ranking.length > 0) {
            html += `<div class="md-h3">Location Performance (7-day revenue)</div>`;
            html += `<div class="chart-container"><canvas id="${rankingId}" style="max-height:320px"></canvas></div>`;
        }

        // ── Labor % chart ──
        const laborData = r365.laborByLocation?.filter(l => l.laborPct != null && l.laborPct > 0) || [];
        if (laborData.length > 0) {
            html += `<div class="md-h3">Labor % by Location <span style="opacity:.5;font-size:.8rem">Target: &lt;35%</span></div>`;
            html += `<div class="chart-container"><canvas id="${laborId}" style="max-height:320px"></canvas></div>`;
        }

        // ── Email priority chart ──
        const pb = email.priorityBreakdown || {};
        if ((pb.urgent || 0) + (pb.high || 0) + (pb.normal || 0) + (pb.low || 0) > 0) {
            html += `<div class="md-h3">Email Priority</div>`;
            html += `<div class="chart-container"><canvas id="${priorityId}" style="max-height:220px"></canvas></div>`;
        }

        html += `<hr class="md-hr"><p style="opacity:0.4;font-size:0.82rem">Analyzing operations — observations loading below...</p>`;
        html += `</div></div>`;

        // ── Build chart configs ──
        agentChartData['operations'] = {};

        if (trend.length > 0) {
            agentChartData['operations'][trendId] = {
                type: 'line',
                title: '7-Day Revenue Trend',
                labels: trend.map(t => {
                    const s = String(t.date);
                    return `${s.slice(4,6)}/${s.slice(6,8)}`;
                }),
                datasets: [{
                    label: 'Revenue',
                    data: trend.map(t => t.revenue || 0),
                    borderColor: '#4f8ff7',
                    backgroundColor: 'rgba(79,143,247,0.12)',
                    fill: true,
                    tension: 0.35,
                    borderWidth: 2.5,
                    pointRadius: 4,
                    pointBackgroundColor: trend.map((t, i) => i === trend.length - 1 ? '#f0a500' : '#4f8ff7'),
                }],
            };
        }

        if (ranking.length > 0) {
            const sortedRanking = [...ranking].sort((a, b) => (b.totalRevenue || 0) - (a.totalRevenue || 0));
            agentChartData['operations'][rankingId] = {
                type: 'bar',
                title: 'Revenue by Location (7 days)',
                labels: sortedRanking.map(r => r.location),
                datasets: [{
                    label: 'Revenue',
                    data: sortedRanking.map(r => r.totalRevenue || 0),
                    backgroundColor: sortedRanking.map((_, i) => i === 0 ? '#00b894' : i >= sortedRanking.length - 2 ? '#ff6b6b' : '#4f8ff7'),
                    borderRadius: 5,
                }],
            };
        }

        if (laborData.length > 0) {
            agentChartData['operations'][laborId] = {
                type: 'bar',
                title: 'Labor % (7-day avg)',
                labels: laborData.map(l => l.location),
                datasets: [{
                    label: 'Labor %',
                    data: laborData.map(l => l.laborPct),
                    backgroundColor: laborData.map(l => (l.laborPct || 0) > 35 ? '#ff6b6b' : (l.laborPct || 0) > 28 ? '#f0a500' : '#00b894'),
                    borderRadius: 5,
                }],
                yOptions: { suggestedMin: 0, suggestedMax: 50, ticks: { callback: v => v + '%' } },
            };
        }

        if ((pb.urgent || 0) + (pb.high || 0) + (pb.normal || 0) + (pb.low || 0) > 0) {
            agentChartData['operations'][priorityId] = {
                type: 'doughnut',
                title: 'Email Priority Distribution',
                labels: ['Urgent', 'High', 'Normal', 'Low'],
                datasets: [{
                    data: [pb.urgent || 0, pb.high || 0, pb.normal || 0, pb.low || 0],
                    backgroundColor: ['#ff6b6b', '#f0a500', '#4a90d9', '#00b894'],
                }],
            };
        }

        agentThreads['operations'] = html;
        agentRendering['operations'] = false;
        if (!isActive()) return;
        thread.innerHTML = html;
        thread.scrollTop = thread.scrollHeight;
        setTimeout(() => reRenderCharts('operations'), 100);

        // ── AI Analysis — observations + recommendations ──
        const topLoc   = ranking.length > 0 ? ranking[0]?.location : null;
        const botLoc   = ranking.length > 0 ? ranking[ranking.length - 1]?.location : null;
        const highLabor = laborData.filter(l => (l.laborPct || 0) > 35).map(l => `${l.location} ${l.laborPct?.toFixed(1)}%`);

        const brief = [
            `Today: ${new Date().toISOString().slice(0, 10)} (${new Date().toLocaleDateString('en-US', { weekday: 'long' })}).`,
            `7-day chain revenue: ${fmt(total7d)} across ${ranking.length} locations, ${totalOrders7d.toLocaleString()} orders, avg check ${avgCheck7d != null ? '$' + avgCheck7d.toFixed(2) : 'unknown'}.`,
            todayRev != null ? `Today so far: ${fmt(todayRev)}${yestRev != null ? ` (yesterday was ${fmt(yestRev)})` : ''}.` : '',
            topLoc ? `Top performer: ${topLoc} (${fmt(ranking[0]?.totalRevenue)}). Lowest: ${botLoc} (${fmt(ranking[ranking.length-1]?.totalRevenue)}).` : '',
            highLabor.length > 0 ? `CRITICAL — labor > 35%: ${highLabor.join(', ')}.` : 'No labor overruns detected.',
            email.actionRequired > 0 ? `${email.actionRequired} action-required emails, ${email.urgent} urgent.` : 'No urgent emails.',
        ].filter(Boolean).join(' ');

        requestBriefing('operations', brief);

    } catch (err) {
        console.error('[ops dashboard]', err);
        agentRendering['operations'] = false;
        if (isActive()) thread.innerHTML = `
            <div class="msg msg-agent">
                <div class="msg-avatar">\uD83C\uDFED</div>
                <div class="msg-body">
                    <span class="msg-sender">Operations Agent</span>
                    <p>Could not load operations data. Try sending a message.</p>
                </div>
            </div>`;
    }
}

/**
 * Reports Dashboard — auto-discovers topics, renders as interactive cards.
 * Adapts based on detected user role (executive vs individual).
 */
async function renderReportsDashboard() {
    const agentId = 'reports';
    const isActive = () => currentAgent === agentId;
    const thread = document.getElementById('chat-thread');
    if (!thread) return;
    if (agentRendering[agentId]) return;  // already in-flight
    agentRendering[agentId] = true;

    if (isActive()) thread.innerHTML = `
        <div class="msg msg-agent">
            <div class="msg-avatar">\uD83D\uDCCA</div>
            <div class="msg-body">
                <span class="msg-sender">Reports Agent</span>
                <div class="typing-dots"><span></span><span></span><span></span></div>
            </div>
        </div>`;

    try {
        const resp = await fetch('/api/reports/topics');
        if (!resp.ok) throw new Error('Failed to load reports');
        const data = await resp.json();

        const roleLabels = { executive: 'Executive View', manager: 'Manager View', individual: 'Personal View' };
        const roleColors = { executive: '#f0a500', manager: '#4a90d9', individual: '#00b894' };

        let html = `<div class="msg msg-agent"><div class="msg-avatar">\uD83D\uDCCA</div><div class="msg-body msg-body-md"><span class="msg-sender">Reports Agent</span>`;

        // Role badge + header
        html += `<div class="md-h2">Intelligence Report — ${new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' })}</div>`;
        html += `<p><span style="background:${roleColors[data.userRole] || '#8b8b8b'};color:#000;padding:2px 10px;border-radius:12px;font-size:0.8rem;font-weight:700">${roleLabels[data.userRole] || 'User'}</span> &nbsp; ${data.totalEmails} emails analyzed &nbsp;|&nbsp; ${data.totalUnread} unread &nbsp;|&nbsp; ${(data.inboxes || []).length} inboxes</p>`;

        // Trend alerts
        if (data.trends && data.trends.length > 0) {
            html += `<div class="md-h3">Alerts & Trends</div>`;
            for (const t of data.trends) {
                const icon = t.type === 'alert' ? '\uD83D\uDED1' : t.type === 'warning' ? '\u26A0\uFE0F' : '\u2139\uFE0F';
                const color = t.type === 'alert' ? '#ff6b6b' : t.type === 'warning' ? '#f0a500' : '#4a90d9';
                html += `<div style="background:rgba(255,255,255,0.04);border-left:3px solid ${color};padding:8px 12px;margin:6px 0;border-radius:0 8px 8px 0">${icon} <strong>${t.label}</strong> — ${t.detail}</div>`;
            }
        }

        // ── Per-inbox cards ──
        const inboxColors = ['#4f8ff7', '#34d399', '#f0a500', '#a78bfa', '#f87171', '#22d3ee'];
        const inboxes = data.inboxes || [];

        if (inboxes.length > 0) {
            html += `<div class="md-h3">Inboxes</div>`;
            html += `<div style="display:grid;grid-template-columns:repeat(auto-fill, minmax(300px, 1fr));gap:14px;margin:12px 0">`;

            for (let i = 0; i < inboxes.length; i++) {
                const inbox = inboxes[i];
                const color = inboxColors[i % inboxColors.length];
                const hasUrgent = inbox.urgent > 0;
                const hasActions = inbox.actionRequired > 0;

                html += `<div style="background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);border-left:4px solid ${color};border-radius:12px;padding:16px 18px;cursor:pointer" onclick="drillIntoInbox('${inbox.id}')">`;

                // Header: label + counts
                html += `<div style="display:flex;align-items:center;gap:8px;margin-bottom:10px">`;
                html += `<div style="width:36px;height:36px;border-radius:10px;background:${color}22;color:${color};display:flex;align-items:center;justify-content:center;font-size:1.1rem;flex-shrink:0">&#9993;</div>`;
                html += `<div style="flex:1;min-width:0">`;
                html += `<div style="font-weight:700;font-size:0.95rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${inbox.label}</div>`;
                html += `<div style="font-size:0.72rem;opacity:0.4">${inbox.businessLine}</div>`;
                html += `</div>`;
                if (hasUrgent) html += `<span style="background:#ff6b6b;color:#000;padding:2px 8px;border-radius:10px;font-size:0.65rem;font-weight:700">${inbox.urgent} URGENT</span>`;
                html += `</div>`;

                // Stats row
                html += `<div style="display:flex;gap:12px;font-size:0.78rem;margin-bottom:10px">`;
                html += `<span style="opacity:0.6">${inbox.count} emails</span>`;
                html += `<span style="opacity:0.6">${inbox.unread} unread</span>`;
                if (inbox.high > 0) html += `<span style="color:#f0a500">${inbox.high} high</span>`;
                if (hasActions) html += `<span style="color:#ff6b6b">${inbox.actionRequired} actions</span>`;
                html += `</div>`;

                // Category mini-breakdown
                const cats = inbox.categories || {};
                const catEntries = Object.entries(cats).sort((a, b) => b[1] - a[1]).slice(0, 4);
                if (catEntries.length > 0) {
                    html += `<div style="display:flex;gap:4px;flex-wrap:wrap;margin-bottom:8px">`;
                    for (const [cat, count] of catEntries) {
                        const catName = cat.replace(/_/g, ' ');
                        html += `<span style="background:rgba(255,255,255,0.06);padding:2px 8px;border-radius:8px;font-size:0.68rem;opacity:0.5">${catName}: ${count}</span>`;
                    }
                    html += `</div>`;
                }

                // Top senders
                if (inbox.topSenders && inbox.topSenders.length > 0) {
                    html += `<div style="font-size:0.72rem;opacity:0.35">Top: ${inbox.topSenders.map(s => s.name).join(', ')}</div>`;
                }

                // Latest email
                if (inbox.latestSubject) {
                    html += `<div style="font-size:0.75rem;opacity:0.4;margin-top:6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">Latest: ${inbox.latestSubject}</div>`;
                }

                html += `</div>`;
            }
            html += `</div>`;
        }

        // ── Key Topics (below inboxes) ──
        if (data.topics && data.topics.length > 0) {
            html += `<div class="md-h3">Key Topics (across all inboxes)</div>`;
            html += `<div style="display:grid;grid-template-columns:repeat(auto-fill, minmax(260px, 1fr));gap:12px;margin:12px 0">`;

            for (const topic of data.topics) {
                const urgencyColors = { urgent: '#ff6b6b', high: '#f0a500', normal: '#4a90d9', low: '#00b894' };
                const borderColor = urgencyColors[topic.urgency] || '#8b8b8b';
                const urgencyBadge = topic.urgency === 'urgent' || topic.urgency === 'high'
                    ? `<span style="background:${borderColor};color:#000;padding:1px 8px;border-radius:10px;font-size:0.7rem;font-weight:700;margin-left:6px">${topic.urgency.toUpperCase()}</span>`
                    : '';

                html += `<div class="report-card" style="background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);border-top:3px solid ${borderColor};border-radius:12px;padding:14px 16px;cursor:pointer" onclick="drillIntoTopic('${topic.id}', '${topic.name}')">`;
                html += `<div style="font-weight:700;font-size:0.95rem;margin-bottom:6px">${topic.name}${urgencyBadge}</div>`;
                html += `<div style="display:flex;gap:16px;font-size:0.8rem;opacity:0.6;margin-bottom:8px">`;
                html += `<span>${topic.count} emails</span>`;
                if (topic.unread > 0) html += `<span>${topic.unread} unread</span>`;
                if (topic.actionRequired > 0) html += `<span style="color:#ff6b6b">${topic.actionRequired} action</span>`;
                html += `</div>`;
                if (topic.latestSubject) {
                    html += `<div style="font-size:0.8rem;opacity:0.5;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-bottom:6px">${topic.latestSubject}</div>`;
                }
                if (topic.tags && topic.tags.length > 0) {
                    html += `<div style="margin-top:6px;display:flex;gap:4px;flex-wrap:wrap">`;
                    for (const tag of topic.tags.slice(0, 4)) {
                        html += `<span style="background:rgba(255,255,255,0.06);padding:2px 8px;border-radius:8px;font-size:0.7rem;opacity:0.5">${tag}</span>`;
                    }
                    html += `</div>`;
                }
                html += `</div>`;
            }
            html += `</div>`;
        }

        // Top senders
        if (data.topSenders && data.topSenders.length > 0) {
            html += `<div class="md-h3">Top Senders</div>`;
            html += `<div style="display:grid;grid-template-columns:repeat(auto-fill, minmax(200px, 1fr));gap:8px;margin:8px 0">`;
            for (const s of data.topSenders) {
                html += `<div style="background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.06);border-radius:10px;padding:10px 14px">`;
                html += `<div style="font-weight:600;font-size:0.85rem">${s.name}</div>`;
                html += `<div style="font-size:0.8rem;opacity:0.5">${s.count} emails${s.urgent > 0 ? ` · <span style="color:#ff6b6b">${s.urgent} urgent</span>` : ''}</div>`;
                html += `</div>`;
            }
            html += `</div>`;
        }

        html += `<hr class="md-hr"><p style="opacity:0.5">Click any inbox or topic card to drill in. Ask me to compare periods, generate a PDF, or analyze a specific sender.</p>`;
        html += `</div></div>`;

        agentThreads['reports'] = html;
        agentBriefed['reports'] = true;
        agentRendering['reports'] = false;
        if (!isActive()) return;
        thread.innerHTML = html;
        thread.scrollTop = thread.scrollHeight;

    } catch (err) {
        console.error('[reports dashboard]', err);
        agentRendering['reports'] = false;
        if (!isActive()) return;
        thread.innerHTML = `
            <div class="msg msg-agent">
                <div class="msg-avatar">\uD83D\uDCCA</div>
                <div class="msg-body">
                    <span class="msg-sender">Reports Agent</span>
                    <p>Could not load reports. Try sending a message.</p>
                </div>
            </div>`;
    }
}

/**
 * Drill into a topic card — sends a chat message to the Reports agent.
 */
function drillIntoTopic(topicId, topicName) {
    if (currentAgent !== 'reports') return;
    const input = document.getElementById('chat-input');
    const msg = `Deep dive into "${topicName}" — show me all emails in this topic, key senders, urgency breakdown, and any patterns. Include a chart.`;
    input.value = '';
    appendMessage('user', msg);
    appendTyping();

    fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            message: msg,
            agent: 'reports',
            conversation_id: conversations['reports'] || null,
            user: userName,
        }),
    })
    .then(r => r.json())
    .then(data => {
        removeTyping();
        if (data.conversation_id) conversations['reports'] = data.conversation_id;
        appendMessage('agent', data.response || data.detail || 'No response.');
    })
    .catch(() => {
        removeTyping();
        appendMessage('agent', 'Could not load topic details.');
    });
}

function drillIntoInbox(inboxId) {
    if (currentAgent !== 'reports') return;
    const input = document.getElementById('chat-input');
    const msg = `Deep dive into the "${inboxId}" inbox — show me a full breakdown: priority distribution, top categories, key senders, action items, and any patterns. Include charts.`;
    input.value = '';
    appendMessage('user', msg);
    appendTyping();

    fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            message: msg,
            agent: 'reports',
            conversation_id: conversations['reports'] || null,
            user: userName,
        }),
    })
    .then(r => r.json())
    .then(data => {
        removeTyping();
        if (data.conversation_id) conversations['reports'] = data.conversation_id;
        appendMessage('agent', data.response || data.detail || 'No response.');
    })
    .catch(() => {
        removeTyping();
        appendMessage('agent', 'Could not load inbox details.');
    });
}

// ─── Background warmup — fires on login, no user interaction needed ──────────

async function backgroundWarmup() {
    // Finance is already rendering as the active default agent.
    // Pre-render everything else into agentThreads so tab switches are instant.
    renderCEOBriefing().catch(() => {});
    renderOpsDashboard().catch(() => {});
    renderReportsDashboard().catch(() => {});
}

// ─── Finance Dashboard ────────────────────────────────────────────────────────

async function renderFinanceDashboard() {
    const agentId = 'finance';
    const isActive = () => currentAgent === agentId;
    const thread = document.getElementById('chat-thread');
    if (!thread) return;
    if (agentRendering[agentId]) return;  // already in-flight
    agentRendering[agentId] = true;

    if (isActive()) thread.innerHTML = `
        <div class="msg msg-agent">
            <div class="msg-avatar">\uD83D\uDCB0</div>
            <div class="msg-body">
                <span class="msg-sender">Finance Agent</span>
                <div class="typing-dots"><span></span><span></span><span></span></div>
            </div>
        </div>`;

    try {
        const [resp, insightsResp] = await Promise.all([
            fetch('/api/finance/dashboard'),
            fetch('/api/finance/insights').catch(() => null),
        ]);
        if (!resp.ok) throw new Error('Failed to load finance data');
        const [data, insights] = await Promise.all([
            resp.json(),
            insightsResp?.ok ? insightsResp.json() : Promise.resolve(null),
        ]);

        const s = data.summary || {};
        const isR365Only = data.dataSource === 'r365';
        const isLiveToast = data.dataSource === 'live-toast';
        const fmt = (n) => n == null ? '—' : '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        const fmtN = (n) => n == null ? '—' : Number(n).toLocaleString('en-US');
        const fmtPct = (n) => n == null ? '—' : Number(n).toFixed(1) + '%';
        const laborColor = (pct) => pct == null ? '#8b8b8b' : pct > 35 ? '#ff6b6b' : pct > 30 ? '#f0a500' : '#00b894';

        const today = new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' });

        const fetchedLabel = data.fetchedAt ? new Date(data.fetchedAt).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }) : '';

        let html = `<div class="msg msg-agent"><div class="msg-avatar">\uD83D\uDCB0</div><div class="msg-body msg-body-md"><span class="msg-sender">Finance Agent</span>`;
        html += `<div class="md-h2">Financial Dashboard — ${today}</div>`;
        html += `<p style="opacity:0.45;font-size:0.8rem">CAO Bakery &amp; Cafe · 15 locations · Last 7 days${fetchedLabel ? ' &nbsp;·&nbsp; updated ' + fetchedLabel : ''}</p>`;

        // Banner when showing R365-only data (Toast Neo4j still loading from backfill)
        if (isR365Only) {
            html += `<div style="background:rgba(240,165,0,0.1);border:1px solid rgba(240,165,0,0.3);border-radius:10px;padding:8px 14px;margin-bottom:12px;font-size:0.8rem;color:#f0a500">
                ⏳ <strong>R365 data</strong> — Toast POS syncing in background. Order counts and tips will appear shortly.
            </div>`;
        }
        // Banner when live Toast API data used (both databases were empty on first load)
        if (isLiveToast) {
            html += `<div style="background:rgba(74,144,217,0.1);border:1px solid rgba(74,144,217,0.3);border-radius:10px;padding:8px 14px;margin-bottom:12px;font-size:0.8rem;color:#4a90d9">
                ⚡ <strong>Live data</strong> — Pulled directly from Toast POS. Background sync in progress — labor % and trends will populate shortly.
            </div>`;
        }

        // ── KPI tiles ─────────────────────────────────────────────────────────
        html += `<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:12px;margin:16px 0">`;

        const tiles = [
            { label: isR365Only ? 'Net Sales (R365)' : isLiveToast ? 'Revenue (Live)' : 'Total Revenue', value: fmt(s.totalRevenue), color: '#00b894', icon: '💰' },
            { label: 'Total Orders',  value: fmtN(s.totalOrders),  color: '#4a90d9', icon: '🧾' },
            { label: 'Avg Check',     value: fmt(s.avgCheck),      color: '#a78bfa', icon: '📊' },
            { label: 'Total Tips',    value: fmt(s.totalTips),     color: '#34d399', icon: '⭐' },
            { label: 'Avg Labor %',   value: fmtPct(s.avgLaborPct), color: laborColor(s.avgLaborPct), icon: '👥' },
            { label: 'Locations',     value: s.locations || 15,    color: '#f0a500', icon: '📍' },
        ];

        for (const t of tiles) {
            html += `
            <div style="background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);border-top:3px solid ${t.color};border-radius:12px;padding:14px 16px">
                <div style="font-size:1.2rem;margin-bottom:6px">${t.icon}</div>
                <div style="font-size:1.4rem;font-weight:800;color:${t.color};letter-spacing:-0.5px">${t.value}</div>
                <div style="font-size:0.72rem;opacity:0.45;margin-top:4px">${t.label}</div>
            </div>`;
        }
        html += `</div>`;

        // ── Revenue by location chart ─────────────────────────────────────────
        const ranking = (data.ranking || []).slice(0, 15);
        const revChartId = 'fin-rev-' + Date.now();
        html += `<div class="md-h3">Revenue by Location (7-day)</div>`;
        html += `<div class="chart-container"><canvas id="${revChartId}" style="max-height:300px"></canvas></div>`;

        // ── Labor % by location ───────────────────────────────────────────────
        // Only render when at least one location has real (> 0) labor data from R365
        const laborData = ranking.filter(r => r.laborPct !== null && r.laborPct > 0);
        const laborChartId = 'fin-labor-' + Date.now();
        if (laborData.length > 0) {
            html += `<div class="md-h3">Labor % by Location <span style="font-size:0.75rem;opacity:0.5;font-weight:400">(target &lt; 35%)</span></div>`;
            html += `<div class="chart-container"><canvas id="${laborChartId}" style="max-height:260px"></canvas></div>`;
        } else {
            html += `<div class="md-h3">Labor % by Location <span style="font-size:0.75rem;opacity:0.5;font-weight:400">(target &lt; 35%)</span></div>`;
            html += `<p style="opacity:0.4;font-size:0.85rem;margin:4px 0 16px">R365 labor data not yet available — syncing...</p>`;
        }

        // ── Revenue trend ─────────────────────────────────────────────────────
        const trend = data.trend || [];
        const trendChartId = 'fin-trend-' + Date.now();
        if (trend.length > 1) {
            html += `<div class="md-h3">Daily Revenue Trend</div>`;
            html += `<div class="chart-container"><canvas id="${trendChartId}" style="max-height:240px"></canvas></div>`;
        }

        // ── Top items ─────────────────────────────────────────────────────────
        const topItems = data.topItems || [];
        if (topItems.length > 0) {
            const itemChartId = 'fin-items-' + Date.now();
            html += `<div class="md-h3">Top Selling Items</div>`;
            html += `<div class="chart-container"><canvas id="${itemChartId}" style="max-height:260px"></canvas></div>`;

            agentChartData['finance'] = agentChartData['finance'] || {};
            agentChartData['finance'][itemChartId] = {
                type: 'bar',
                title: 'Top Items',
                labels: topItems.map(i => i.item),
                datasets: [{ label: 'Units Sold', data: topItems.map(i => i.totalQty), backgroundColor: '#a78bfa', borderRadius: 6 }],
                options: { indexAxis: 'y' },
            };
        }

        // ── Location performance table ────────────────────────────────────────
        html += `<div class="md-h3">Location Performance</div>`;
        html += `<div style="overflow-x:auto;margin:8px 0"><table style="width:100%;border-collapse:collapse;font-size:0.82rem">`;
        html += `<thead><tr style="border-bottom:1px solid rgba(255,255,255,0.1)">
            <th style="text-align:left;padding:8px 10px;opacity:0.5;font-weight:600">Location</th>
            <th style="text-align:right;padding:8px 10px;opacity:0.5;font-weight:600">Revenue</th>
            <th style="text-align:right;padding:8px 10px;opacity:0.5;font-weight:600">Orders</th>
            <th style="text-align:right;padding:8px 10px;opacity:0.5;font-weight:600">Avg Check</th>
            <th style="text-align:right;padding:8px 10px;opacity:0.5;font-weight:600">Labor %</th>
        </tr></thead><tbody>`;

        for (let i = 0; i < ranking.length; i++) {
            const r = ranking[i];
            const lc = laborColor(r.laborPct);
            const stripe = i % 2 === 0 ? 'rgba(255,255,255,0.02)' : 'transparent';
            html += `<tr style="background:${stripe};border-bottom:1px solid rgba(255,255,255,0.04)">
                <td style="padding:7px 10px;font-weight:600">${i + 1}. ${r.location}</td>
                <td style="padding:7px 10px;text-align:right;color:#00b894">${fmt(r.totalRevenue)}</td>
                <td style="padding:7px 10px;text-align:right;opacity:0.7">${fmtN(r.totalOrders)}</td>
                <td style="padding:7px 10px;text-align:right;opacity:0.7">${fmt(r.avgCheck)}</td>
                <td style="padding:7px 10px;text-align:right;color:${lc};font-weight:700">${fmtPct(r.laborPct)}</td>
            </tr>`;
        }
        html += `</tbody></table></div>`;

        // ── AI Semantic Insights ──────────────────────────────────────────────
        if (insights) {
            html += `<div class="md-h3">🧠 AI Semantic Insights</div>`;
            html += `<p style="opacity:0.4;font-size:0.78rem;margin-top:-8px">VoyageAI vector search across R365 daily summaries and Toast orders</p>`;
            html += `<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin:12px 0">`;

            // Labor concern card
            if (insights.laborAlerts && insights.laborAlerts.length > 0) {
                html += `<div style="background:rgba(255,107,107,0.08);border:1px solid rgba(255,107,107,0.2);border-top:3px solid #ff6b6b;border-radius:12px;padding:14px 16px">`;
                html += `<div style="font-weight:700;font-size:0.85rem;color:#ff6b6b;margin-bottom:8px">⚠️ Labor Concerns (R365)</div>`;
                for (const r of insights.laborAlerts.slice(0, 3)) {
                    const lp = r.laborPct ? r.laborPct.toFixed(1) + '%' : '—';
                    const score = r.score ? Math.round(r.score * 100) + '%' : '';
                    html += `<div style="font-size:0.78rem;padding:4px 0;border-bottom:1px solid rgba(255,255,255,0.06)">`;
                    html += `<span style="font-weight:600">${r.location}</span> <span style="opacity:0.5">${r.date}</span>`;
                    html += `<span style="float:right;color:#ff6b6b">${lp} labor</span>`;
                    html += `</div>`;
                }
                html += `</div>`;
            }

            // Revenue patterns card
            if (insights.revenuePatterns && insights.revenuePatterns.length > 0) {
                html += `<div style="background:rgba(0,184,148,0.08);border:1px solid rgba(0,184,148,0.2);border-top:3px solid #00b894;border-radius:12px;padding:14px 16px">`;
                html += `<div style="font-weight:700;font-size:0.85rem;color:#00b894;margin-bottom:8px">📈 Strong Order Patterns (Toast)</div>`;
                for (const r of insights.revenuePatterns.slice(0, 3)) {
                    html += `<div style="font-size:0.78rem;padding:4px 0;border-bottom:1px solid rgba(255,255,255,0.06)">`;
                    html += `<span style="font-weight:600">${r.location}</span> <span style="opacity:0.5">${r.date}</span>`;
                    html += `<span style="float:right;color:#00b894">$${Number(r.revenue).toFixed(0)}</span>`;
                    html += `</div>`;
                }
                html += `</div>`;
            }

            // R365 best performers card
            if (insights.bestDays && insights.bestDays.length > 0) {
                html += `<div style="background:rgba(74,144,217,0.08);border:1px solid rgba(74,144,217,0.2);border-top:3px solid #4a90d9;border-radius:12px;padding:14px 16px">`;
                html += `<div style="font-weight:700;font-size:0.85rem;color:#4a90d9;margin-bottom:8px">🏆 High Guest-Count Days (R365)</div>`;
                for (const r of insights.bestDays.slice(0, 3)) {
                    html += `<div style="font-size:0.78rem;padding:4px 0;border-bottom:1px solid rgba(255,255,255,0.06)">`;
                    html += `<span style="font-weight:600">${r.location}</span> <span style="opacity:0.5">${r.date}</span>`;
                    html += `<span style="float:right;color:#4a90d9">${r.guestCount} guests</span>`;
                    html += `</div>`;
                }
                html += `</div>`;
            }

            // High-tip orders card
            if (insights.topOrderPatterns && insights.topOrderPatterns.length > 0) {
                html += `<div style="background:rgba(167,139,250,0.08);border:1px solid rgba(167,139,250,0.2);border-top:3px solid #a78bfa;border-radius:12px;padding:14px 16px">`;
                html += `<div style="font-weight:700;font-size:0.85rem;color:#a78bfa;margin-bottom:8px">💡 High-Value Orders (Toast)</div>`;
                for (const r of insights.topOrderPatterns.slice(0, 3)) {
                    const items = (r.items || []).slice(0, 2).join(', ');
                    html += `<div style="font-size:0.78rem;padding:4px 0;border-bottom:1px solid rgba(255,255,255,0.06)">`;
                    html += `<span style="font-weight:600">${r.location}</span> <span style="opacity:0.5">${items}</span>`;
                    html += `<span style="float:right;color:#a78bfa">$${Number(r.revenue).toFixed(0)}</span>`;
                    html += `</div>`;
                }
                html += `</div>`;
            }

            html += `</div>`;
        }

        html += `<hr class="md-hr"><p style="opacity:0.45;font-size:0.8rem">Ask me to compare locations, drill into a specific date range, or analyze labor trends.</p>`;
        html += `</div></div>`;

        // Build all chart configs before early return so re-render works after tab switch
        agentChartData['finance'] = agentChartData['finance'] || {};
        const revColors = ranking.map((_, i) => `hsl(${(i * 23) % 360}, 65%, 55%)`);
        agentChartData['finance'][revChartId] = {
            type: 'bar',
            title: 'Revenue by Location (7-day)',
            labels: ranking.map(r => r.location),
            datasets: [{ label: 'Revenue', data: ranking.map(r => r.totalRevenue || 0), backgroundColor: revColors, borderRadius: 6 }],
        };
        if (laborData.length > 0) {
            agentChartData['finance'][laborChartId] = {
                type: 'bar',
                title: 'Labor % by Location',
                labels: laborData.map(r => r.location),
                datasets: [{
                    label: 'Labor %',
                    data: laborData.map(r => r.laborPct),
                    backgroundColor: laborData.map(r => laborColor(r.laborPct)),
                    borderRadius: 6,
                }],
                yOptions: { suggestedMin: 0, suggestedMax: 50, ticks: { callback: v => v + '%' } },
            };
        }
        if (trend.length > 1) {
            const trendLabels = trend.map(t => {
                const s = String(t.date);
                return `${s.slice(4,6)}/${s.slice(6,8)}`;
            });
            agentChartData['finance'][trendChartId] = {
                type: 'line',
                title: 'Daily Revenue',
                labels: trendLabels,
                datasets: [{
                    label: 'Revenue',
                    data: trend.map(t => Number(t.revenue)),
                    borderColor: '#00b894',
                    backgroundColor: 'rgba(0,184,148,0.1)',
                    fill: true,
                    tension: 0.4,
                    borderWidth: 2,
                    pointRadius: 4,
                    pointBackgroundColor: '#00b894',
                }],
            };
        }

        agentThreads['finance'] = html;
        agentRendering['finance'] = false;
        if (!isActive()) return;
        thread.innerHTML = html;
        thread.scrollTop = thread.scrollHeight;

        setTimeout(() => reRenderCharts('finance'), 100);

        // Silent background refresh — trigger server-side syncs, then re-render once with fresh data
        if (!_financeRefreshScheduled) {
            _financeRefreshScheduled = true;
            if (!isR365Only && !isLiveToast) {
                // Full Toast data — trigger background syncs for freshness
                fetch('/api/toast/sync', { method: 'POST' }).catch(() => {});
                fetch('/api/r365/sync',  { method: 'POST' }).catch(() => {});
            }
            if (isLiveToast) {
                // Live Toast pulled — kick off background ingest so Neo4j gets populated
                fetch('/api/toast/sync', { method: 'POST' }).catch(() => {});
            }
            // live-toast: re-render in 15s (cache TTL) — ingest should be populating Neo4j now
            // R365-only: re-render in 20s — Toast backfill should be done by then
            // Full Toast data: re-render in 45s
            const delay = isLiveToast ? 15000 : isR365Only ? 20000 : (ranking.length > 0 ? 45000 : 15000);
            setTimeout(() => {
                _financeRefreshScheduled = false;
                agentThreads['finance'] = '';
                agentBriefed['finance'] = false;
                if (currentAgent === 'finance') renderFinanceDashboard().catch(() => {});
            }, delay);
        }

    } catch (err) {
        console.error('[finance dashboard]', err);
        agentRendering['finance'] = false;
        if (isActive()) thread.innerHTML = `
            <div class="msg msg-agent">
                <div class="msg-avatar">\uD83D\uDCB0</div>
                <div class="msg-body">
                    <span class="msg-sender">Finance Agent</span>
                    <p>Could not load financial data. Try sending a message.</p>
                </div>
            </div>`;
    }
}


// Default agent + badge poll are triggered inside loadSession() after auth is confirmed
document.getElementById('chat-input')?.focus();
