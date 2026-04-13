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
        hint: 'Visual dashboards, charts, KPI analytics',
        greeting: null,
        autoBrief: "Show me an operations dashboard. Include charts for: 1) Email priority breakdown (pie chart), 2) Emails by category (bar chart), 3) Activity by hour (line chart). Use the data available and create clear, visually distinct charts. Lead with key metrics.",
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
        hint: 'Revenue, expenses, invoicing, and financial reporting',
        greeting: "I can pull financials — revenue by location, expense breakdowns, invoice status, and cash flow projections. What are you looking at?",
    },
    workflows: {
        name: 'Workflows',
        icon: '\u2699',
        hint: 'n8n automations, pipeline status, and workflow management',
        greeting: "I manage your n8n automation workflows — execution status, error logs, and pipeline health. What do you want to check?",
    },
    reports: {
        name: 'Reports',
        icon: '\uD83D\uDCCA',
        hint: 'Generate dashboards, business analytics, and performance reports',
        greeting: "I can generate reports on any part of the business — store performance, revenue trends, campaign ROI, and more. What report do you need?",
    },
    assistant: {
        name: 'Assistant',
        icon: '\u26A1',
        hint: 'General assistant',
        greeting: "I'm your general assistant. I can coordinate across all agents or help with anything else. What's on your mind?",
    },
};

let currentAgent = 'email';
let conversations = {};
let emailConversationHistory = [];
let agentThreads = {};       // preserve chat thread HTML per agent
let agentBriefed = {};       // track which agents have already been briefed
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

        const topbarUser = document.getElementById('topbar-user');
        if (topbarUser) {
            if (userPicture) {
                topbarUser.innerHTML = `<img src="${userPicture}" alt="" style="width:24px;height:24px;border-radius:50%;vertical-align:middle;margin-right:6px">${userName}`;
            } else {
                topbarUser.textContent = userName;
            }
        }

        // Session loaded — activate email agent and render CEO briefing
        const defaultAgent = document.querySelector('[data-agent="email"]');
        if (defaultAgent) switchAgent(defaultAgent);
        renderCEOBriefing();
        pollEmailBadge();
    } catch {
        window.location.href = '/';
    }
})();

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

    // Restore saved thread if we've been here before (must have real content)
    const hasSaved = agentThreads[agentId] && agentThreads[agentId].trim();
    console.log(`[switchAgent] ${agentId}: hasSaved=${!!hasSaved}, autoBrief=${!!agent.autoBrief}, briefed=${!!agentBriefed[agentId]}`);
    if (hasSaved) {
        thread.innerHTML = agentThreads[agentId];
    } else if (agentId === 'operations' && !agentBriefed[agentId]) {
        // Operations gets a direct chart dashboard
        thread.innerHTML = '';
        agentBriefed[agentId] = true;
        renderOpsDashboard();
    } else if (agent.autoBrief && !agentBriefed[agentId]) {
        // First visit + has autoBrief — run it once
        thread.innerHTML = '';
        agentBriefed[agentId] = true;
        console.log(`[switchAgent] Firing autoBrief for ${agentId}`);
        requestBriefing(agentId, agent.autoBrief);
    } else if (agent.greeting && !agentBriefed[agentId]) {
        // First visit + has greeting — show it once
        thread.innerHTML = `
            <div class="msg msg-agent">
                <div class="msg-avatar">${agent.icon}</div>
                <div class="msg-body">
                    <span class="msg-sender">${agent.name} Agent</span>
                    <p>${agent.greeting}</p>
                </div>
            </div>
        `;
        agentBriefed[agentId] = true;
    } else {
        thread.innerHTML = '';
    }

    thread.scrollTop = thread.scrollHeight;
    document.getElementById('chat-input').focus();
}

async function requestBriefing(agentId, prompt) {
    const agent = AGENTS[agentId];
    appendTyping();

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
        removeTyping();
        if (data.response || data.detail) {
            appendMessage('agent', data.response || data.detail);
        } else {
            appendMessage('agent', 'Could not load briefing.');
        }
    } catch (err) {
        console.error('[briefing] Error:', err);
        removeTyping();
        appendMessage('agent', 'Could not reach the server.');
    }
}

function appendMessage(role, text) {
    const thread = document.getElementById('chat-thread');
    const agent = AGENTS[currentAgent];

    if (role === 'user') {
        thread.innerHTML += `
            <div class="msg msg-user">
                <div class="msg-body">
                    <p>${escapeHtml(text)}</p>
                </div>
                <div class="msg-avatar msg-avatar-user">${userName[0].toUpperCase()}</div>
            </div>
        `;
    } else {
        thread.innerHTML += `
            <div class="msg msg-agent">
                <div class="msg-avatar">${agent.icon}</div>
                <div class="msg-body msg-body-md">
                    <span class="msg-sender">${agent.name} Agent</span>
                    ${formatMarkdown(text)}
                </div>
            </div>
        `;
    }
    thread.scrollTop = thread.scrollHeight;
}

function appendTyping() {
    const thread = document.getElementById('chat-thread');
    const agent = AGENTS[currentAgent];
    const el = document.createElement('div');
    el.className = 'msg msg-agent msg-typing';
    el.id = 'typing-indicator';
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
 * Render a Chart.js chart from JSON config into a canvas element.
 */
function renderChart(canvasId, jsonStr) {
    const canvas = document.getElementById(canvasId);
    if (!canvas || typeof Chart === 'undefined') return;

    try {
        const config = JSON.parse(jsonStr);
        const chartType = config.type || 'bar';

        new Chart(canvas.getContext('2d'), {
            type: chartType,
            data: {
                labels: config.labels || [],
                datasets: (config.datasets || []).map(ds => ({
                    label: ds.label || '',
                    data: ds.data || [],
                    backgroundColor: ds.backgroundColor || '#dd3333',
                    borderColor: ds.borderColor || ds.backgroundColor || '#dd3333',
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
    const thread = document.getElementById('chat-thread');
    if (!thread) return;

    // Show loading state
    thread.innerHTML = `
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

        thread.innerHTML = html;
        thread.scrollTop = thread.scrollHeight;

        // Save to agentThreads so switching away and back restores this
        agentThreads['email'] = html;
        agentBriefed['email'] = true;

    } catch (err) {
        console.error('[CEO briefing]', err);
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

/**
 * Operations Dashboard — renders charts from /api/ops/stats data.
 */
async function renderOpsDashboard() {
    const thread = document.getElementById('chat-thread');
    if (!thread) return;

    thread.innerHTML = `
        <div class="msg msg-agent">
            <div class="msg-avatar">\uD83C\uDFED</div>
            <div class="msg-body">
                <span class="msg-sender">Operations Agent</span>
                <div class="typing-dots"><span></span><span></span><span></span></div>
            </div>
        </div>`;

    try {
        const resp = await fetch('/api/ops/stats');
        if (!resp.ok) throw new Error('Failed to load ops stats');
        const data = await resp.json();

        const priorityId = `chart-ops-${_chartCounter++}`;
        const categoryId = `chart-ops-${_chartCounter++}`;
        const hourlyId = `chart-ops-${_chartCounter++}`;

        let html = `<div class="msg msg-agent"><div class="msg-avatar">\uD83C\uDFED</div><div class="msg-body msg-body-md"><span class="msg-sender">Operations Agent</span>`;

        html += `<div class="md-h2">Operations Dashboard — ${new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' })}</div>`;

        // KPI cards
        html += `<p>`;
        html += `<strong>${data.totalEmails}</strong> total emails &nbsp;|&nbsp; `;
        html += `<strong>${data.totalUnread}</strong> unread &nbsp;|&nbsp; `;
        html += `<strong style="color:#ff6b6b">${data.actionRequired}</strong> action required`;
        html += `</p>`;

        // Priority breakdown chart
        html += `<div class="md-h3">Priority Breakdown</div>`;
        html += `<div class="chart-container"><canvas id="${priorityId}" style="max-height:280px"></canvas></div>`;

        // Category breakdown chart
        html += `<div class="md-h3">By Category</div>`;
        html += `<div class="chart-container"><canvas id="${categoryId}" style="max-height:280px"></canvas></div>`;

        // Activity by hour chart
        const hours = Object.keys(data.activityByHour || {});
        if (hours.length > 0) {
            html += `<div class="md-h3">Activity Timeline</div>`;
            html += `<div class="chart-container"><canvas id="${hourlyId}" style="max-height:250px"></canvas></div>`;
        }

        html += `<hr class="md-hr"><p style="opacity:0.5">Ask me to drill into any metric, compare time periods, or generate a custom chart.</p>`;
        html += `</div></div>`;

        thread.innerHTML = html;
        thread.scrollTop = thread.scrollHeight;
        agentThreads['operations'] = html;

        // Render charts after DOM update
        setTimeout(() => {
            // Priority pie chart
            const pb = data.priorityBreakdown || {};
            new Chart(document.getElementById(priorityId).getContext('2d'), {
                type: 'doughnut',
                data: {
                    labels: ['Urgent', 'High', 'Normal', 'Low', 'Junk'],
                    datasets: [{
                        data: [pb.urgent || 0, pb.high || 0, pb.normal || 0, pb.low || 0, pb.junk || 0],
                        backgroundColor: ['#ff6b6b', '#f0a500', '#4a90d9', '#00b894', '#8b8b8b'],
                    }],
                },
                options: {
                    responsive: true, maintainAspectRatio: false,
                    plugins: {
                        title: { display: true, text: 'Email Priority Distribution', color: 'rgba(255,255,255,0.8)', font: { size: 14, family: 'Nunito', weight: '600' } },
                        legend: { labels: { color: 'rgba(255,255,255,0.6)', font: { family: 'Nunito' } } },
                    },
                },
            });

            // Category bar chart
            const cats = data.categoryBreakdown || {};
            const catLabels = Object.keys(cats).map(c => c.replace(/_/g, ' '));
            const catValues = Object.values(cats);
            new Chart(document.getElementById(categoryId).getContext('2d'), {
                type: 'bar',
                data: {
                    labels: catLabels,
                    datasets: [{
                        label: 'Emails',
                        data: catValues,
                        backgroundColor: '#dd3333',
                        borderRadius: 6,
                    }],
                },
                options: {
                    responsive: true, maintainAspectRatio: false,
                    plugins: {
                        title: { display: true, text: 'Emails by Category', color: 'rgba(255,255,255,0.8)', font: { size: 14, family: 'Nunito', weight: '600' } },
                        legend: { display: false },
                    },
                    scales: {
                        x: { ticks: { color: 'rgba(255,255,255,0.5)', font: { family: 'Nunito', size: 11 } }, grid: { color: 'rgba(255,255,255,0.06)' } },
                        y: { ticks: { color: 'rgba(255,255,255,0.5)', font: { family: 'Nunito' } }, grid: { color: 'rgba(255,255,255,0.06)' }, beginAtZero: true },
                    },
                },
            });

            // Hourly activity line chart
            if (hours.length > 0) {
                const sortedHours = Array.from({ length: 24 }, (_, i) => i);
                const hourLabels = sortedHours.map(h => `${h}:00`);
                const hourValues = sortedHours.map(h => data.activityByHour[h] || 0);
                new Chart(document.getElementById(hourlyId).getContext('2d'), {
                    type: 'line',
                    data: {
                        labels: hourLabels,
                        datasets: [{
                            label: 'Emails',
                            data: hourValues,
                            borderColor: '#4a90d9',
                            backgroundColor: 'rgba(74,144,217,0.1)',
                            fill: true,
                            tension: 0.4,
                            borderWidth: 2,
                            pointRadius: 3,
                            pointBackgroundColor: '#4a90d9',
                        }],
                    },
                    options: {
                        responsive: true, maintainAspectRatio: false,
                        plugins: {
                            title: { display: true, text: 'Email Activity by Hour', color: 'rgba(255,255,255,0.8)', font: { size: 14, family: 'Nunito', weight: '600' } },
                            legend: { display: false },
                        },
                        scales: {
                            x: { ticks: { color: 'rgba(255,255,255,0.5)', font: { family: 'Nunito', size: 10 }, maxRotation: 0 }, grid: { color: 'rgba(255,255,255,0.06)' } },
                            y: { ticks: { color: 'rgba(255,255,255,0.5)', font: { family: 'Nunito' }, stepSize: 1 }, grid: { color: 'rgba(255,255,255,0.06)' }, beginAtZero: true },
                        },
                    },
                });
            }
        }, 100);

    } catch (err) {
        console.error('[ops dashboard]', err);
        thread.innerHTML = `
            <div class="msg msg-agent">
                <div class="msg-avatar">\uD83C\uDFED</div>
                <div class="msg-body">
                    <span class="msg-sender">Operations Agent</span>
                    <p>Could not load operations data. Try sending a message.</p>
                </div>
            </div>`;
    }
}

// Default agent + badge poll are triggered inside loadSession() after auth is confirmed
document.getElementById('chat-input')?.focus();
