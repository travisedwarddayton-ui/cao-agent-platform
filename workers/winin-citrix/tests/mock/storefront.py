"""
Mock Citrix StoreFront + HTML5 IWCS session.

Mirrors the flow we'd hit at https://10.101.116.41/Citrix/StoreWeb/ :
  GET  /Citrix/StoreWeb/           -> login page
  POST /Citrix/StoreWeb/login      -> sets session cookie, redirects to /apps
  GET  /Citrix/StoreWeb/apps       -> published app tiles (IWCS, Dispatcher, etc.)
  GET  /Citrix/StoreWeb/launch/iwcs -> HTML5 canvas "session" rendering a fake
                                       IWCS wallet UI. Clicks/keys serialized
                                       to the server over /session/events,
                                       just like real HDX-over-WebSocket.

Correct credentials for the POC:
  username = a.moving
  password = Agents123!
"""
from flask import Flask, request, redirect, render_template_string, session, jsonify
import secrets, time

app = Flask(__name__)
app.secret_key = secrets.token_hex(16)

VALID_USER = "a.moving"
VALID_PASS = "Agents123!"

# In-memory "session event" log so the agent can assert it reached the canvas
SESSION_EVENTS = []

LOGIN_HTML = """
<!doctype html><html><head><title>Citrix StoreFront</title></head>
<body style="font-family:Arial;background:#2a0040;color:#fff;padding:40px">
  <h1 style="color:#c9a9e9">citrix | StoreFront (mock)</h1>
  <form method="POST" action="/Citrix/StoreWeb/login" style="max-width:340px">
    <p>Username: <input name="username" id="username" style="width:100%"></p>
    <p>Password: <input name="password" id="password" type="password" style="width:100%"></p>
    <button id="login-btn" type="submit" style="padding:8px 24px">Log On</button>
    {% if error %}<p style="color:#f66">{{ error }}</p>{% endif %}
  </form>
</body></html>
"""

APPS_HTML = """
<!doctype html><html><head><title>StoreFront — Apps</title></head>
<body style="font-family:Arial;background:#2a0040;color:#fff;padding:40px">
  <h1>Welcome {{ user }}!</h1>
  <h2>Favorites</h2>
  <div style="display:flex;gap:16px;flex-wrap:wrap">
    {% for app in apps %}
      <a href="/Citrix/StoreWeb/launch/{{ app.slug }}" id="tile-{{ app.slug }}"
         style="display:block;padding:24px;background:#fff;color:#222;width:160px;text-align:center;text-decoration:none;border-radius:8px">
        <div style="font-size:40px">🌐</div>
        <div style="font-weight:bold">{{ app.name }}</div>
      </a>
    {% endfor %}
  </div>
</body></html>
"""

# HTML5 canvas page that simulates an ICA session streaming IWCS pixels.
# Real Citrix Receiver renders pixels from the server to a <canvas>;
# clicks/keys are serialized over WebSocket. We simulate with XHR POSTs.
CANVAS_HTML = r"""
<!doctype html><html><head><title>IWCS :: HTML5 Session</title></head>
<body style="margin:0;background:#000">
  <canvas id="session" width="1024" height="640"
          style="display:block;margin:20px auto;background:#fff"></canvas>
  <script>
    const c = document.getElementById('session');
    const ctx = c.getContext('2d');

    // Draw a fake IWCS "Integrated Wallet" UI on the canvas.
    function render(state, buf) {
      ctx.fillStyle = '#1a2030'; ctx.fillRect(0,0,c.width,c.height);
      ctx.fillStyle = '#fff';
      ctx.font = 'bold 28px Arial';
      ctx.fillText('INTEGRATED WALLET (mock HTML5 session)', 40, 50);
      ctx.font = '18px Arial';
      // Show the current input buffer live — mirrors how a real IWCS phone
      // field displays keystrokes as they arrive, so the agent gets visual
      // feedback it's typing into the right place.
      var inputLabel = 'Input: ' + (buf && buf.length ? buf + '_' : '_');
      ctx.fillStyle = '#ffe';
      ctx.fillText(inputLabel, 40, 90);
      ctx.fillStyle = '#fff';
      ctx.fillText('Phone: ' + (state.phone||'________'), 40, 130);
      ctx.fillText('Customer: ' + (state.customer||'(not found)'), 40, 170);
      ctx.fillText('Balance: $' + (state.balance??'—'), 40, 210);
      // Search button
      ctx.fillStyle = '#3a7'; ctx.fillRect(40, 250, 140, 40);
      ctx.fillStyle = '#fff'; ctx.fillText('Search', 80, 277);
      // Adjust button
      ctx.fillStyle = '#37a'; ctx.fillRect(200, 250, 180, 40);
      ctx.fillText('Adjust Balance', 220, 277);
      // Status line
      ctx.fillStyle = '#aaf'; ctx.font = '14px monospace';
      ctx.fillText('session_state=' + JSON.stringify(state), 40, 580);
    }

    let state = { phone:null, customer:null, balance:null };
    let buf = '';
    render(state, buf);

    async function sendEvent(ev) {
      const r = await fetch('/session/events', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify(ev)
      });
      const reply = await r.json();
      if (reply.state) { state = reply.state; render(state, buf); }
    }

    c.addEventListener('click', (e) => {
      const r = c.getBoundingClientRect();
      const x = Math.round(e.clientX - r.left);
      const y = Math.round(e.clientY - r.top);
      sendEvent({type:'click', x, y});
    });
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        sendEvent({type:'submit_phone', phone: buf});
        buf = '';
      } else if (e.key === 'Backspace') {
        buf = buf.slice(0,-1);
        render(state, buf);                               // immediate visual update
      } else if (e.key.length === 1) {
        buf += e.key;
        render(state, buf);                               // show new char instantly
        sendEvent({type:'key', key:e.key, buffer:buf});
      }
    });
  </script>
</body></html>
"""

@app.get("/Citrix/StoreWeb/")
def login_page():
    return render_template_string(LOGIN_HTML, error=None)

@app.post("/Citrix/StoreWeb/login")
def login_submit():
    u = request.form.get("username"); p = request.form.get("password")
    if u == VALID_USER and p == VALID_PASS:
        session["user"] = u
        return redirect("/Citrix/StoreWeb/apps")
    return render_template_string(LOGIN_HTML, error="Invalid credentials")

@app.get("/Citrix/StoreWeb/apps")
def apps_page():
    if "user" not in session: return redirect("/Citrix/StoreWeb/")
    apps = [
        {"slug":"dispatcher","name":"PR-ST-Dispatcher"},
        {"slug":"cdu3","name":"PR-ST-CDU3"},
        {"slug":"iwcs","name":"PR-ST-IWCS"},
        {"slug":"kiosk","name":"PR-ST-KIOSK"},
        {"slug":"prism","name":"PR-ST-Prism"},
    ]
    return render_template_string(APPS_HTML, user=session["user"], apps=apps)

@app.get("/Citrix/StoreWeb/launch/<slug>")
def launch_app(slug):
    if "user" not in session: return redirect("/Citrix/StoreWeb/")
    # Launching an app resets both the event log and the canvas session state
    # so each launch starts from a clean wallet UI — mirrors how a real
    # published Citrix app opens in its initial state.
    SESSION_EVENTS.clear()
    SESSION_STATE.update(phone=None, customer=None, balance=None)
    return CANVAS_HTML

# Simulated wallet store
WALLET = {
    "7875551234": {"customer": "Yamil Moreli", "balance": 45.00},
    "7875559999": {"customer": "Ana Rivera",    "balance": 0.00},
}

# Canvas session state per-process (fine for POC)
SESSION_STATE = {"phone": None, "customer": None, "balance": None}

@app.post("/session/events")
def session_event():
    ev = request.get_json() or {}
    SESSION_EVENTS.append({"t": time.time(), **ev})
    # Simulate UI behavior:
    if ev.get("type") == "submit_phone":
        phone = ev.get("phone","").replace("-","").replace(" ","")
        entry = WALLET.get(phone)
        if entry:
            SESSION_STATE.update(phone=phone, customer=entry["customer"], balance=entry["balance"])
        else:
            SESSION_STATE.update(phone=phone, customer="(not found)", balance=None)
    elif ev.get("type") == "click":
        # Click on "Adjust Balance" button area → simulate a $130 top-up
        x, y = ev.get("x",0), ev.get("y",0)
        if 200 <= x <= 380 and 240 <= y <= 280 and SESSION_STATE["customer"] and SESSION_STATE["customer"] != "(not found)":
            SESSION_STATE["balance"] = (SESSION_STATE["balance"] or 0) + 130
    return jsonify({"ok": True, "state": SESSION_STATE})

@app.get("/session/events")
def dump_events():
    """POC observability: lets the test harness verify what the agent actually did."""
    return jsonify({"events": SESSION_EVENTS, "state": SESSION_STATE})

if __name__ == "__main__":
    app.run(host="127.0.0.1", port=5858, debug=False)
