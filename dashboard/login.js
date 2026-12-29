try { sessionStorage.removeItem('automod-grant-editor'); } catch { /* Storage is optional. */ }
const form = document.getElementById('login');
const signIn = document.getElementById('sign-in');
const status = document.getElementById('sign-in-status');

function showError(message) {
  status.textContent = message;
  status.hidden = !message;
}

if (new URLSearchParams(location.search).get('auth') === 'failed') {
  showError('Bluesky sign-in could not be completed. Try again.');
  history.replaceState(null, '', '/');
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  signIn.disabled = true;
  showError('');
  try {
    const response = await fetch('/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Automod-Request': '1' },
      body: JSON.stringify({ account: document.getElementById('account').value.trim() }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    // Keep a toolbar handoff in this tab across the OAuth round trip.
    try {
      if (location.hash) sessionStorage.setItem('automod-view', location.hash);
      else sessionStorage.removeItem('automod-view');
    } catch { /* Sign-in still works if browser storage is disabled. */ }
    window.location.assign(data.url);
  } catch (error) {
    showError(error.message);
    signIn.disabled = false;
  }
});
