const els = {
  serverUrl:   document.getElementById('serverUrl'),
  bearerToken: document.getElementById('bearerToken'),
  save:        document.getElementById('save'),
  saved:       document.getElementById('saved'),
};

async function load() {
  const { serverUrl, bearerToken } = await chrome.storage.local.get(['serverUrl', 'bearerToken']);
  if (serverUrl)   els.serverUrl.value = serverUrl;
  if (bearerToken) els.bearerToken.value = bearerToken;
}

async function save() {
  const serverUrl   = els.serverUrl.value.trim();
  const bearerToken = els.bearerToken.value.trim();
  await chrome.storage.local.set({ serverUrl, bearerToken });
  els.saved.style.display = 'inline';
  setTimeout(() => { els.saved.style.display = 'none'; }, 1800);
}

els.save.addEventListener('click', save);
load();
