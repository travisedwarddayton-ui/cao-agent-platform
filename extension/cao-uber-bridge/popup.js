// Popup behavior. Reads stored config + last-sync status, drives the
// background script via chrome.runtime.sendMessage.

const els = {
  status:        document.getElementById('status'),
  sync:          document.getElementById('sync-btn'),
  openUem:       document.getElementById('open-uem'),
  openOptions:   document.getElementById('open-options'),
  openDashboard: document.getElementById('open-dashboard'),
};

function fmtAgo(at) {
  const sec = Math.max(0, Math.floor((Date.now() - at) / 1000));
  if (sec < 60)    return `${sec}s ago`;
  if (sec < 3600)  return `${Math.floor(sec / 60)}m ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
  return `${Math.floor(sec / 86400)}d ago`;
}

async function paintStatus() {
  const { lastSync, serverUrl, bearerToken } = await chrome.storage.local.get(['lastSync', 'serverUrl', 'bearerToken']);
  if (!serverUrl || !bearerToken) {
    els.status.className = 'status err';
    els.status.innerHTML = `Not configured. <a href="#" id="open-options-inline">Open options</a> to paste your CAO server URL and bearer token.`;
    document.getElementById('open-options-inline')?.addEventListener('click', (e) => {
      e.preventDefault();
      chrome.runtime.openOptionsPage();
    });
    return;
  }
  if (!lastSync) {
    els.status.className = 'status muted';
    els.status.innerHTML = `Ready. Sign into <b>merchants.ubereats.com</b> in this Chrome, then click <b>Sync to CAO</b>.`;
    return;
  }
  if (lastSync.ok) {
    els.status.className = 'status ok';
    const pop = lastSync.populate
      ? ` · ledger: ${lastSync.populate.rowsEnsured} ensured, ${lastSync.populate.rowsPromoted} promoted`
      : '';
    els.status.innerHTML = `<b>Connected</b> ${fmtAgo(lastSync.at)} · ${lastSync.cookieCount ?? 0} cookies${pop}`;
  } else {
    els.status.className = 'status err';
    const code = lastSync.reasonCode ? ` <code>[${lastSync.reasonCode}]</code>` : '';
    els.status.innerHTML = `<b>Last attempt failed</b> ${fmtAgo(lastSync.at)}${code}<br>${lastSync.reason ?? ''}`;
  }
}

async function syncNow() {
  els.sync.disabled = true;
  els.sync.textContent = 'Syncing…';
  els.status.className = 'status muted';
  els.status.textContent = 'Reading cookies + uploading to CAO…';
  try {
    await chrome.runtime.sendMessage({ type: 'sync-now' });
  } catch (err) {
    // sendMessage rejects if no listener; surface that distinctly
    console.error(err);
  }
  await paintStatus();
  els.sync.disabled = false;
  els.sync.textContent = 'Sync to CAO';
}

els.sync.addEventListener('click', syncNow);
els.openUem.addEventListener('click', () => {
  chrome.tabs.create({ url: 'https://merchants.ubereats.com/manager/' });
});
els.openOptions.addEventListener('click', (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});
els.openDashboard.addEventListener('click', async (e) => {
  e.preventDefault();
  const { serverUrl } = await chrome.storage.local.get(['serverUrl']);
  if (!serverUrl) {
    chrome.runtime.openOptionsPage();
    return;
  }
  chrome.tabs.create({ url: serverUrl.replace(/\/+$/, '') + '/dashboard.html' });
});

paintStatus();
