// Cao Holdings — Command Center Chat Logic

const AGENTS = {
    email: {
        name: 'Email',
        icon: '\u2709',
        hint: 'Unified inbox across all 6 accounts — triaged, prioritized, searchable',
        greeting: null,
        autoBrief: "Give me an inbox summary: how many unread, what's urgent, and what needs my attention today. Group by business line.",
        useEmailApi: true,
    },
    operations: {
        name: 'Operations',
        icon: '\uD83C\uDFED',
        hint: 'Store operations, inventory, scheduling across all locations',
        greeting: null,
        autoBrief: "Give me a quick status briefing on bakery operations: what needs attention today, any inventory alerts, and staffing gaps across locations. Be concise.",
    },
    sportsbook: {
        name: 'Sportsbook',
        icon: '\uD83C\uDFC6',
        hint: 'Winin analytics, betting performance, Puerto Rico operations',
        greeting: "I track Winin sportsbook performance — odds analysis, betting volume, player activity, and Puerto Rico compliance. What do you need?",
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
        name: 'Carlos AI',
        icon: '\u26A1',
        hint: 'General assistant for Cao Holdings',
        greeting: "I'm your general assistant for Cao Holdings. I can coordinate across all agents or help with anything else. What's on your mind?",
    },
};

let currentAgent = 'operations';
let conversations = {};
let emailConversationHistory = [];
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
    } catch {
        window.location.href = '/';
    }
})();

function switchAgent(btn) {
    document.querySelectorAll('.agent-item').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');

    const agentId = btn.dataset.agent;
    currentAgent = agentId;
    const agent = AGENTS[agentId];

    document.getElementById('chat-agent-icon').textContent = agent.icon;
    document.getElementById('chat-agent-name').textContent = agent.name;
    document.getElementById('chat-agent-hint').textContent = agent.hint;

    const thread = document.getElementById('chat-thread');

    if (agent.greeting) {
        thread.innerHTML = `
            <div class="msg msg-agent">
                <div class="msg-avatar">${agent.icon}</div>
                <div class="msg-body">
                    <span class="msg-sender">${agent.name} Agent</span>
                    <p>${agent.greeting}</p>
                </div>
            </div>
        `;
    } else {
        thread.innerHTML = '';
        if (agent.autoBrief) {
            requestBriefing(agentId, agent.autoBrief);
        }
    }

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

function formatMarkdown(text) {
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
    return html;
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

// Auto-brief operations agent on load
document.getElementById('chat-input')?.focus();
if (AGENTS.operations.autoBrief) {
    requestBriefing('operations', AGENTS.operations.autoBrief);
}

// Silently load email badge count
pollEmailBadge();
