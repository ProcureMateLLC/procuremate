from __future__ import annotations

import hashlib
import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

from procuremate_agent.bridge.server import _SETUP_JS, _SETUP_PRIVACY_NOTE, _setup_page_html


def test_view_only_card_never_offers_counting_controls_even_with_stale_owner_data():
    _run_setup_js_test(r"""
const local = {key:'shared', view_only:true, view_authorized:true,
  connected:true, monitoring_configured:true,
  preview_ready:true, ip:'10.0.0.4'};
const html = api.cameraCard(local, {id:'stale-owner-row', status:'active', room_id:'room'},
  {rooms:[{id:'room', name:'Pantry'}]}, 'session', 'viewer');
assert.match(html, /View only on this computer/);
assert.match(html, /Inventory counting stays on the original computer/);
assert.match(html, /Close live view/);
assert.match(html, /data-preview-key='shared'/);
assert.doesNotMatch(html, /Start watching|Save watched area|Edit watched area/);
assert.doesNotMatch(html, /name='room_id'|start-button|reconnect-camera-button/);
""")


def test_view_action_uses_camera_scoped_grant_and_never_connects_or_reassigns():
    _run_setup_js_test(r"""
(async () => {
  const calls = [];
  const setup = {cameras:[], rooms:[], other_cameras:[{id:'shared', view_assertion:'signed-view'}]};
  sessionStorage.setItem('procuremate-camera-setup-session', 'session');
  sessionStorage.setItem('procuremate-camera-setup-data', JSON.stringify(setup));
  const error = {textContent:''};
  const card = {dataset:{key:'local'}, querySelector:() => error};
  const button = {disabled:false, dataset:{cameraId:'shared'}, closest:() => card};
  globalThis.fetch = async (path, options) => {
    calls.push({path, body:options.body && JSON.parse(options.body)});
    return {ok:true, json:async () => path === '/state'
      ? {agent_id:'viewer', paired:true, cameras:[{key:'local', view_only:true}]}
      : {ok:true}};
  };
  __test.listeners.click({target:{
    closest:selector => selector === '.view-only-button' ? button : null
  }});
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.deepEqual(calls.map(call => call.path), ['/view-only', '/state']);
  assert.deepEqual(calls[0].body, {key:'local', assertion:'signed-view'});
  assert.match(root.innerHTML, /View only on this computer/);
  assert.equal(window.location.href, '');
})();
""")


def test_setup_disclosure_names_cloud_clips_and_the_watched_area() -> None:
    assert b"Google Gemini" in _SETUP_JS
    assert b"hands or people near the shelf" in _SETUP_JS
    assert b"Continuous video stays on the facility computer." in _SETUP_JS
    assert b"Your camera login stays on this computer." in _SETUP_JS
    assert b"hands and product labels clearly visible" in _SETUP_JS
    assert b"analyzed only on this computer" not in _SETUP_JS
    assert b"only text describing" not in _SETUP_JS
    assert b"hosted Roboflow" not in _SETUP_JS


def test_helper_fallback_clip_consent_matches_issued_notice() -> None:
    match = re.search(r"var FALLBACK_CLIP_CONSENT = (\{.*?\});", _SETUP_JS.decode(), re.DOTALL)
    assert match is not None, "Helper must carry an issued fallback clip notice"
    fallback = json.loads(match.group(1))
    history = json.loads(
        (
            Path(__file__).resolve().parents[2] / "fixtures/camera/clip-consent-history.json"
        ).read_text(encoding="utf-8")
    )
    issued = history[fallback["version"]]
    for field in ("detail", "video_note"):
        assert hashlib.sha256(fallback[field].encode()).hexdigest() == issued[field + "_sha256"]


def test_setup_card_renders_supplied_clip_consent_as_text() -> None:
    _run_setup_js_test(r"""
const card = api.cameraCard({key:'local-1', preview_ready:true}, {id:'cloud-1'}, {
  rooms:[{id:'room-1', name:'Pantry'}],
  clip_consent:{version:'clips-next-2', detail:'<b>People & products</b>',
    video_note:'<img>Local only'}
}, 'session', 'agent');
assert.ok(card.includes('&lt;b&gt;People &amp; products&lt;/b&gt;'));
assert.match(card, /&lt;img&gt;Local only/);
assert.match(card, /data-consent-version='clips-next-2'/);
assert.doesNotMatch(card, /<b>|<img>Local only|Google Gemini/);
""")


def test_setup_card_uses_issued_fallback_for_malformed_clip_consent() -> None:
    _run_setup_js_test(r"""
const valid = {version:'clips-next-2', detail:'New notice', video_note:'Local video'};
for (const malformed of [null, 'notice', {},
  {...valid, version:'bad version'}, {...valid, version:'a'}, {...valid, version:'x'.repeat(65)},
  {...valid, version:42}, {...valid, detail:''}, {...valid, detail:42},
  {...valid, detail:'x'.repeat(1001)}, {...valid, video_note:undefined},
  {...valid, video_note:''}, {...valid, video_note:'x'.repeat(201)}]) {
  const card = api.cameraCard({key:'local-1', preview_ready:true}, {id:'cloud-1'}, {
    rooms:[{id:'room-1', name:'Pantry'}], clip_consent:malformed
  }, 'session', 'agent');
  assert.match(card, /Google Gemini/);
  assert.match(card, /hands or people near the shelf/);
  assert.match(card, /Continuous video stays on the facility computer/);
  assert.match(card, /data-consent-version='clips-gemini-2026-10'/);
}
""")


def test_camera_login_has_a_visible_timeout_and_tapo_account_guidance() -> None:
    assert b"new AbortController()" in _SETUP_JS
    assert b"}, 45000);" in _SETUP_JS
    assert b"The camera check took too long." in _SETUP_JS
    assert b"Tapo app\xe2\x80\x99s Camera Account setting" in _SETUP_JS


def test_desktop_pairing_stays_in_the_app() -> None:
    page = _setup_page_html(
        {"pairing_url": "https://example.test/camera/connect?pair=test", "version": "0.2.0"},
        desktop_managed=True,
    )
    assert "Finish sign-in in ProcureMate" in page
    assert "in your browser" not in page


@pytest.mark.parametrize(
    ("code", "message"),
    [
        (
            "helper_not_paired",
            "This computer is not linked to your ProcureMate workspace yet. "
            "Finish sign-in, then try again.",
        ),
        (
            "authorization_rejected",
            "ProcureMate could not confirm this setup link. Open camera setup again "
            "from ProcureMate while signed in as an owner or manager.",
        ),
        (
            "invalid_camera_id",
            "Camera setup sent an invalid camera. Reopen camera setup and try again.",
        ),
    ],
)
def test_setup_errors_explain_recovery_without_assuming_the_rejection_cause(
    code: str, message: str
) -> None:
    assert code.encode() in _SETUP_JS
    assert message.encode() in _SETUP_JS
    _run_setup_js_test(
        f"const code = {json.dumps(code)}; const message = {json.dumps(message)};\n"
        + r"""
(async () => {
  sessionStorage.setItem('procuremate-camera-setup-session', 'paired-session');
  const calls = [];
  globalThis.fetch = async (path, options) => {
    calls.push(path);
    assert.equal(options.headers['X-Bridge-Session'], 'paired-session');
    return {ok:false, json:async () => ({ok:false, error:code})};
  };
  const form = __test.submitLogin();
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.deepEqual(calls, ['/credentials']);
  assert.equal(form.error.textContent, message);
  assert.equal(form.button.disabled, false);
})()
"""
    )


_NODE_HARNESS = r"""
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
const listeners = {};
const windowListeners = {};
const storage = new Map();
const persistentStorage = new Map();
const previews = [];
const intervals = new Map();
const clearedIntervals = [];
const timeouts = new Map();
const clearedTimeouts = [];
let previewPresent = false;
let nextInterval = 0;
let nextTimeout = 0;

const root = {
  innerHTML: '',
  addEventListener(type, listener) { listeners[type] = listener; },
  querySelector(selector) {
    if (selector === '[data-preview-key]' && previewPresent) return previews[0] || {};
    if (selector === '[data-preview-waiting]' && this.innerHTML.includes('data-preview-waiting'))
      return {};
    return null;
  },
  querySelectorAll(selector) {
    return selector === '[data-preview-key]' ? previews : [];
  }
};
const sessionStorage = {
  getItem(key) { return storage.has(key) ? storage.get(key) : null; },
  setItem(key, value) { storage.set(key, String(value)); },
  removeItem(key) { storage.delete(key); }
};
const localStorage = {
  getItem(key) { return persistentStorage.has(key) ? persistentStorage.get(key) : null; },
  setItem(key, value) { persistentStorage.set(key, String(value)); },
  removeItem(key) { persistentStorage.delete(key); }
};
const windowObject = {
  addEventListener(type, listener) { windowListeners[type] = listener; },
  location: {
    hash: '', href: '',
    replace(value) { this.href = value; }
  },
  setInterval(listener, milliseconds) {
    nextInterval += 1;
    intervals.set(nextInterval, { listener, milliseconds });
    return nextInterval;
  },
  clearInterval(identifier) {
    clearedIntervals.push(identifier);
    intervals.delete(identifier);
  },
  setTimeout(listener, milliseconds) {
    nextTimeout += 1;
    timeouts.set(nextTimeout, { listener, milliseconds });
    return nextTimeout;
  },
  clearTimeout(identifier) {
    clearedTimeouts.push(identifier);
    timeouts.delete(identifier);
  }
};
const context = vm.createContext({
  crypto: require('node:crypto').webcrypto,
  AbortController,
  URLSearchParams,
  TextDecoder,
  TextEncoder,
  Uint8Array,
  atob,
  btoa,
  console,
  decodeURIComponent,
  document: {
    body: { dataset: { cloudUrl: 'https://example.test/camera/connect' } },
    getElementById() { return root; }
  },
  encodeURIComponent,
  FormData: function FormData(form) { this.get = function (name) { return form.values[name]; }; },
  history: { replaceState() {} },
  Map,
  Promise,
  URL,
  setTimeout,
  sessionStorage,
  localStorage,
  window: windowObject
});
context.globalThis = context;
context.assert = assert;
context.root = root;
context.sessionStorage = sessionStorage;
context.__test = {
  submitManual(host) {
    const button = { disabled: false };
    const error = { textContent: '' };
    const input = { value: host };
    const form = { querySelector(selector) {
      if (selector === 'button') return button;
      if (selector === '.form-error') return error;
      if (selector === "[name='host']") return input;
      throw new Error('Unexpected selector: ' + selector);
    } };
    listeners.submit({ preventDefault() {}, target: {
      closest(selector) { return selector === '.manual-camera-form' ? form : null; }
    } });
    return { button, error };
  },
  submitLogin() {
    const button = { disabled: false };
    const error = { textContent: '' };
    const form = {
      values: { username: 'camera-account', password: 'test-password' },
      closest() { return { dataset: { key: 'camera-1' } }; },
      querySelector(selector) {
        if (selector === "button[type='submit']") return button;
        if (selector === '.form-error') return error;
        throw new Error('Unexpected form selector: ' + selector);
      }
    };
    listeners.submit({
      preventDefault() {},
      target: { closest(selector) { return selector === '.login-form' ? form : null; } }
    });
    return { button, error };
  },
  clearedIntervals,
  clearedTimeouts,
  intervals,
  listeners,
  previews,
  timeouts,
  windowListeners,
  runNextTimeout() {
    const entry = timeouts.entries().next().value;
    if (!entry) return false;
    const [identifier, timeout] = entry;
    timeouts.delete(identifier);
    timeout.listener();
    return true;
  },
  setPreviewPresent(value) { previewPresent = value; }
};

const bootstrap = '  initialize().catch(renderError);';
const testHook = `  globalThis.__setupTestApi = {
    areaChoices,
    beginAreaEdit,
    cancelAreaEdit,
    areaStatusText,
    cameraCard,
    cameraName,
    clearAreaChoice,
    clearRoomChoice,
    drawnAreaProblem,
    drawnBoxFromDrag,
    initialize,
    navigate,
    otherHelperCamera,
    refreshWorkspaceIfIdle,
    rememberAreaChoice,
    rememberRoomChoice,
    renderCheck,
    renderComplete,
    renderError,
    renderLinking,
    renderPaused,
    renderState,
    scheduleDiscoveryRefresh,
    roomChoices,
    roomOptions,
    showLinking,
    startPreviewRefresh,
    stopPreviewRefresh,
    storedAreaChoice
  };`;
const source = payload.source.replace(bootstrap, testHook);
assert.notEqual(source, payload.source, 'setup application bootstrap hook was not found');
vm.runInContext(payload.before_initialize || '', context);
vm.runInContext(source, context, { filename: 'setup-app.js' });
context.api = context.__setupTestApi;
Promise.resolve(vm.runInContext(payload.test, context, { filename: 'setup-app.test.js' }))
  .catch(function (error) {
    console.error(error);
    process.exitCode = 1;
  });
"""


def _run_setup_js_test(test: str, *, before_initialize: str = "") -> None:
    node = shutil.which("node")
    if node is None:
        pytest.skip("Node.js is required to execute the embedded setup application")
    result = subprocess.run(  # noqa: S603
        [node, "-e", _NODE_HARNESS],
        check=False,
        capture_output=True,
        input=json.dumps(
            {"source": _SETUP_JS.decode(), "test": test, "before_initialize": before_initialize}
        ),
        text=True,
        encoding="utf-8",
    )
    assert result.returncode == 0, result.stderr or result.stdout


def test_cancelled_search_cannot_publish_a_late_result() -> None:
    _run_setup_js_test(r"""
(async () => {
  sessionStorage.setItem('procuremate-camera-setup-session', 'session-1');
  sessionStorage.setItem('procuremate-camera-setup-data',
    JSON.stringify({ cameras: [], rooms: [] }));
  let finish;
  globalThis.fetch = path => path === '/scan'
    ? new Promise(resolve => { finish = resolve; })
    : Promise.resolve({ ok: true, json: async () => ({ cameras: [], agent_id: 'agent-1' }) });
  __test.submitManual('192.168.1.50');
  __test.listeners.click({ target: { closest(selector) {
    return selector === '.cancel-search-button' ? {} : null;
  } } });
  finish({ ok: true, json: async () => ({ status: 'candidate_found',
    host: '192.168.1.50', camera_key: 'wrong-late-camera' }) });
  await new Promise(resolve => setTimeout(resolve, 0));
  api.renderState({ cameras: [], agent_id: 'agent-1' }, { cameras: [], rooms: [] }, 'session-1');
  assert.doesNotMatch(root.innerHTML, /A camera video service was found|wrong-late-camera/);
  assert.match(root.innerHTML, /value='192.168.1.50'/);
})();
""")


def test_hidden_cameras_have_an_explicit_restore_handoff_and_refresh_preserves_drafts() -> None:
    _run_setup_js_test(r"""
  const setup = { cameras: [{id:'saved', ip_address:'192.168.1.50', dismissed:true}],
    rooms: [], restore_token:'intent' };
  sessionStorage.setItem('procuremate-camera-setup-session', 'session-1');
  sessionStorage.setItem('procuremate-camera-setup-data', JSON.stringify(setup));
  api.rememberRoomChoice('ip:192.168.1.50', 'room');
  api.rememberAreaChoice('ip:192.168.1.50', {x:0.1,y:0.1,width:0.5,height:0.5});
  api.renderState({ cameras: [], agent_id:'agent' }, setup, 'session-1');
  assert.match(root.innerHTML, /Restore camera/);
  assert.match(root.innerHTML, /Refresh cameras and rooms/);
  const button = {dataset:{cameraId:'saved'}, disabled:false};
  __test.listeners.click({target:{closest(selector){
    return selector === '.restore-camera-button' ? button : null;
  }}});
  const url = new URL(window.location.href);
  const payload = JSON.parse(atob(url.searchParams.get('restore')
    .replace(/-/g,'+').replace(/_/g,'/')));
  assert.deepEqual(payload, {agent_id:'agent', camera_id:'saved', token:'intent'});
  assert.equal(api.roomChoices()['ip:192.168.1.50'], 'room');
  assert.equal(api.storedAreaChoice('ip:192.168.1.50').width, 0.5);
""")


def test_return_to_idle_setup_refreshes_cloud_snapshot_without_erasing_choices() -> None:
    _run_setup_js_test(r"""
  sessionStorage.setItem('procuremate-camera-agent-id', 'agent');
  sessionStorage.setItem('procuremate-camera-setup-session', 'session-1');
  api.rememberRoomChoice('camera', 'room');
  api.renderState({agent_id:'agent', cameras:[]}, {cameras:[], rooms:[]}, 'session-1');
  __test.windowListeners.pageshow({persisted:true});
  assert.equal(window.location.href, 'https://example.test/camera/connect?agent_id=agent');
  assert.equal(api.roomChoices().camera, 'room');
""")


@pytest.mark.parametrize("event", ["focus", "pageshow"])
@pytest.mark.parametrize("ready", [True, False])
def test_return_to_setup_preserves_live_or_opening_view(event: str, ready: bool) -> None:
    _run_setup_js_test(
        f"const event = {json.dumps(event)}; const ready = {json.dumps(ready)};"
        + r"""
(async () => {
  const requests = [];
  const setup = {cameras:[], rooms:[]};
  const camera = {key:'shared', view_only:true, view_authorized:true,
    preview_ready:ready, preview_starting:!ready};
  const state = {agent_id:'viewer', cameras:[camera]};
  sessionStorage.setItem('procuremate-camera-setup-session', 'session');
  sessionStorage.setItem('procuremate-camera-setup-data', JSON.stringify(setup));
  sessionStorage.setItem('procuremate-camera-setup-refreshed-at', String(Date.now() - 31000));
  globalThis.fetch = async (path) => {
    requests.push(path);
    return {ok:true, json:async () => state};
  };
  const preview = {dataset:{previewKey:'shared'}, src:'', style:{},
    complete:true, naturalWidth:640, removeAttribute() { this.src = ''; }};
  if (ready) {
    __test.previews.push(preview);
    __test.setPreviewPresent(true);
  }
  api.renderState(state, setup, 'session');
  const content = root.innerHTML;

  __test.windowListeners[event]({persisted:true});

  assert.equal(window.location.href, '', 'Returning focus must not replace an open live view');
  assert.deepEqual(requests, [], 'Returning focus must not stop or reauthorize the view');
  assert.equal(root.innerHTML, content);
  assert.equal(__test.timeouts.size, 1, 'Preview or discovery polling must remain active');
  if (ready) {
    __test.runNextTimeout();
    assert.match(preview.src, /^\/snapshot\/shared\?/);
    __test.windowListeners.pagehide();
    assert.deepEqual(requests, ['/preview/stop'], 'Leaving setup must still close the preview');
    assert.equal(__test.timeouts.size, 0);
  } else {
    camera.view_authorized = false;
    camera.preview_starting = false;
    __test.runNextTimeout();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    assert.deepEqual(requests, ['/state']);
    assert.match(root.innerHTML, /Open a new secure live view/);
    assert.doesNotMatch(root.innerHTML, /data-preview-key|data-preview-waiting/);
  }
})();
"""
    )


def test_ready_view_expiry_refreshes_state_once_and_stops_snapshot_retries() -> None:
    _run_setup_js_test(r"""
(async () => {
  const calls = [];
  const setup = {cameras:[], rooms:[]};
  const error = {textContent:''};
  const card = {querySelector:() => error};
  const preview = {dataset:{previewKey:'shared'}, src:'', style:{},
    complete:true, naturalWidth:640, removeAttribute() { this.src = ''; },
    closest(selector) { return selector === '.camera-card' ? card : this; }};
  __test.previews.push(preview);
  __test.setPreviewPresent(true);
  sessionStorage.setItem('procuremate-camera-setup-session', 'session');
  sessionStorage.setItem('procuremate-camera-setup-data', JSON.stringify(setup));
  sessionStorage.setItem('procuremate-camera-setup-refreshed-at', String(Date.now() - 31000));
  api.renderState({agent_id:'viewer', cameras:[{key:'shared', view_only:true,
    view_authorized:true, preview_ready:true}]}, setup, 'session');
  globalThis.fetch = async (path) => {
    calls.push(path);
    if (path === '/preview/start')
      return {ok:false, json:async () => ({error:'camera_view_rejected'})};
    assert.equal(path, '/state');
    // Model the DOM replacement when the server reports an expired grant.
    __test.previews.length = 0;
    __test.setPreviewPresent(false);
    return {ok:true, json:async () => ({agent_id:'viewer', cameras:[{
      key:'shared', view_only:true, view_authorized:false, preview_ready:false
    }]})};
  };

  for (let i = 0; i < 4; i++) {
    __test.listeners.error({target:preview});
    preview.onerror();
  }
  for (let i = 0; i < 40; i++) await Promise.resolve();

  assert.deepEqual(calls, ['/preview/start', '/state']);
  assert.match(root.innerHTML, /Open a new secure live view/);
  assert.doesNotMatch(root.innerHTML, /data-preview-key|data-preview-waiting/);
  assert.equal(__test.timeouts.size, 0, 'Expired views must stop snapshot retries');
  assert.equal(preview.src, '');
  __test.windowListeners.focus();
  assert.equal(window.location.href, 'https://example.test/camera/connect?agent_id=viewer');
})();
""")


def test_expired_view_during_login_returns_to_authorization_without_retrying_credentials() -> None:
    _run_setup_js_test(r"""
(async () => {
  const calls = [];
  const setup = {cameras:[], rooms:[]};
  sessionStorage.setItem('procuremate-camera-setup-session', 'session');
  sessionStorage.setItem('procuremate-camera-setup-data', JSON.stringify(setup));
  api.renderState({agent_id:'viewer', cameras:[{key:'shared', view_only:true,
    view_authorized:true, preview_ready:false}]}, setup, 'session');
  assert.match(root.innerHTML, /class='login-form'/);
  const error = {textContent:''};
  const button = {disabled:false, textContent:'See live view'};
  const card = {dataset:{key:'shared'}};
  const form = {
    values:{username:'camera-user', password:'new-pass'},
    closest:() => card,
    querySelector:selector => selector === '.form-error' ? error : button
  };
  globalThis.fetch = async (path) => {
    calls.push(path);
    if (path === '/credentials')
      return {ok:false, json:async () => ({error:'camera_view_rejected'})};
    assert.equal(path, '/state');
    return {ok:true, json:async () => ({agent_id:'viewer', cameras:[{
      key:'shared', view_only:true, view_authorized:false, preview_ready:false
    }]})};
  };

  __test.listeners.submit({preventDefault() {}, target:{closest:selector =>
    selector === '.login-form' ? form : null}});
  for (let i = 0; i < 40; i++) await Promise.resolve();

  assert.deepEqual(calls, ['/credentials', '/state']);
  assert.match(root.innerHTML, /Open a new secure live view/);
  assert.match(root.innerHTML, /Refresh camera status/);
  assert.doesNotMatch(root.innerHTML,
    /class='login-form'|camera_view_rejected|new-pass|Start watching|name='room_id'/);
  assert.equal(__test.timeouts.size, 0, 'No credential or snapshot retries after expiry');
  __test.windowListeners.focus();
  assert.equal(window.location.href, 'https://example.test/camera/connect?agent_id=viewer');
})();
""")


def test_hidden_search_names_removal_and_restores_only_the_matched_camera() -> None:
    _run_setup_js_test(r"""
(async () => {
  const hidden = {id:'removed', ip_address:'192.168.1.50', dismissed:true};
  const setup = {cameras:[hidden,
    {id:'other-removed', ip_address:'192.168.1.51', dismissed:true},
    {id:'visible', ip_address:'192.168.1.52'}], rooms:[], restore_token:'intent'};
  const state = {agent_id:'agent', cameras:[
    {key:'ip:192.168.1.50', ip:'192.168.1.50'},
    {key:'ip:192.168.1.51', ip:'192.168.1.51'},
    {key:'ip:192.168.1.52', ip:'192.168.1.52'}]};
  sessionStorage.setItem('procuremate-camera-setup-session', 'session-1');
  sessionStorage.setItem('procuremate-camera-setup-data', JSON.stringify(setup));
  api.rememberRoomChoice('ip:192.168.1.52', 'room');
  api.rememberAreaChoice('ip:192.168.1.52', {x:.1,y:.1,width:.5,height:.5});
  globalThis.fetch = async path => ({ok:true, json:async () => path === '/scan'
    ? {status:'candidate_found', host:'192.168.1.50', camera_key:'ip:192.168.1.50'}
    : state});
  __test.submitManual('192.168.1.50');
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.match(root.innerHTML, /This camera was removed/);
  assert.doesNotMatch(root.innerHTML, /A camera video service was found/);
  assert.match(root.innerHTML, /data-camera-id='removed'>Restore this camera<\/button>/);
  assert.equal((root.innerHTML.match(/class='camera-card'/g) || []).length, 1);
  assert.match(root.innerHTML, /Camera 1 of 1/);
  assert.match(root.innerHTML, /value='192.168.1.50'/);
  assert.match(root.innerHTML,
    /<details class='additional-camera' open><summary>Can't see another camera/);

  // Returning with a fresh authorized snapshot clears removal guidance; no
  // manual-result cache may keep the restored device hidden or erase drafts.
  hidden.dismissed = false;
  api.renderState(state, setup, 'session-1');
  assert.doesNotMatch(root.innerHTML, /This camera was removed|Restore this camera/);
  assert.match(root.innerHTML, /A camera video service was found/);
  assert.equal((root.innerHTML.match(/class='camera-card'/g) || []).length, 2);
  assert.equal(api.roomChoices()['ip:192.168.1.52'], 'room');
  assert.equal(api.storedAreaChoice('ip:192.168.1.52').width, .5);
})();
""")


@pytest.mark.parametrize("ambiguous", [False, True])
def test_hidden_search_does_not_offer_restore_for_unmatched_or_ambiguous_identity(
    ambiguous: bool,
) -> None:
    _run_setup_js_test(
        r"""
(async () => {
  const setup = {cameras:[
    {id:'removed', ip_address:ambiguous ? '192.168.1.50' : '192.168.1.51', dismissed:true},
    {id:'visible', ip_address:'192.168.1.50'}], rooms:[], restore_token:'intent'};
  sessionStorage.setItem('procuremate-camera-setup-session', 'session-1');
  sessionStorage.setItem('procuremate-camera-setup-data', JSON.stringify(setup));
  globalThis.fetch = async path => ({ok:true, json:async () => path === '/scan'
    ? {status:'candidate_found', host:'192.168.1.50', camera_key:'ip:192.168.1.50'}
    : {agent_id:'agent', cameras:[{key:'ip:192.168.1.50', ip:'192.168.1.50'}]}});
  __test.submitManual('192.168.1.50');
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.doesNotMatch(root.innerHTML, /This camera was removed|Restore this camera/);
  assert.match(root.innerHTML, /A camera video service was found/);
  assert.equal((root.innerHTML.match(/class='camera-card'/g) || []).length, 1);
})();
""",
        before_initialize=f"const ambiguous = {str(ambiguous).lower()};",
    )


def test_manual_search_preserves_address_and_reports_the_requested_target() -> None:
    _run_setup_js_test(r"""
(async () => {
  sessionStorage.setItem('procuremate-camera-setup-session', 'session-1');
  sessionStorage.setItem('procuremate-camera-setup-data',
    JSON.stringify({ cameras: [], rooms: [] }));
  let finish;
  let calls = 0;
  globalThis.fetch = (path) => {
    if (path === '/scan') {
      calls += 1;
      return new Promise(resolve => { finish = resolve; });
    }
    return Promise.resolve({ ok: true, json: async () => ({ cameras: [], agent_id: 'agent-1' }) });
  };
  __test.submitManual('192.168.1.50');
  __test.submitManual('192.168.1.50');
  assert.equal(calls, 1);
  api.renderState({ cameras: [], agent_id: 'agent-1' }, { cameras: [], rooms: [] }, 'session-1');
  assert.match(root.innerHTML, /value='192.168.1.50'/);
  assert.match(root.innerHTML, /Checking this camera/);
  finish({ ok: true, json: async () => ({ ok: true, host: '192.168.1.50',
    request_id: 'request-1', status: 'video_service_refused', camera_key: '' }) });
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.match(root.innerHTML, /value='192.168.1.50'/);
  assert.match(root.innerHTML, /video service refused/i);
  assert.match(root.innerHTML, /Camera Account/);
})()
""")


def test_saved_camera_does_not_claim_live_monitoring_without_frame_proof() -> None:
    _run_setup_js_test(
        r"""
const card = api.cameraCard(
  { key: 'local-1', connected: true, monitoring_configured: true },
  { id: 'cloud-1', status: 'active', room_name: 'Pantry' },
  { rooms: [] }, 'session-1', 'agent-1'
);
assert.match(card, /Setup saved/);
assert.doesNotMatch(card, /Connected and monitoring/);
assert.match(card, /Check live view/);
"""
    )


def test_discovery_does_not_replace_a_login_being_typed() -> None:
    _run_setup_js_test(
        r"""
(async function () {
  let requests = 0;
  globalThis.fetch = async function () { requests += 1; throw new Error('unexpected refresh'); };
  root.querySelectorAll = (selector) => selector.includes('.login-form input')
    ? [{ value: 'partly typed login' }] : [];
  api.scheduleDiscoveryRefresh('session-1', 1500);
  __test.runNextTimeout();
  for (let i = 0; i < 8; i += 1) await null;
  assert.equal(requests, 0);
  assert.equal(__test.timeouts.size, 1, 'discovery must resume, not stop permanently');
})()
"""
    )


def test_saved_manual_address_does_not_block_first_preview_frame() -> None:
    _run_setup_js_test(r"""
(async () => {
  const host = '192.168.1.50';
  const setup = {cameras:[{id:'saved', ip_address:host, status:'active',
    room_id:'room', room_name:'Pantry'}], rooms:[{id:'room', name:'Pantry'}]};
  const camera = {key:'ip:' + host, ip:host, connected:true,
    monitoring_configured:true, preview_starting:true};
  sessionStorage.setItem('procuremate-camera-setup-data', JSON.stringify(setup));
  sessionStorage.setItem('procuremate-camera-manual-address',
    JSON.stringify({agentId:'agent', host}));
  root.querySelectorAll = selector => selector.includes('.manual-camera-form input')
    ? [{value:host}] : [];
  let requests = 0;
  globalThis.fetch = async path => {
    assert.equal(path, '/state');
    requests += 1;
    return {ok:true, json:async () => ({agent_id:'agent', cameras:[
      {...camera, preview_starting:false, preview_ready:true}
    ]})};
  };
  api.renderState({agent_id:'agent', cameras:[camera]}, setup, 'session');
  assert.match(root.innerHTML, /Opening live view/);
  api.scheduleDiscoveryRefresh('session', 1500);
  __test.runNextTimeout();
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(requests, 1, 'a remembered address must not suspend state refresh');
  assert.match(root.innerHTML, /Live camera view with the saved monitoring area outlined/);
  assert.doesNotMatch(root.innerHTML, /Opening live view/);
  assert.match(root.innerHTML, /value='192.168.1.50'/, 'refresh must preserve the address');
})();
""")


def test_manual_address_typing_still_defers_background_refresh() -> None:
    _run_setup_js_test(r"""
(async () => {
  let requests = 0;
  globalThis.fetch = async () => { requests += 1; throw new Error('unexpected refresh'); };
  root.contains = () => true;
  document.activeElement = {closest:() => ({})};
  api.scheduleDiscoveryRefresh('session', 1500);
  __test.runNextTimeout();
  for (let i = 0; i < 8; i++) await Promise.resolve();
  assert.equal(requests, 0);
  assert.equal(__test.timeouts.size, 1, 'refresh should resume after editing finishes');
})();
""")


def test_manual_scan_refreshes_results_after_submitting_the_address() -> None:
    _run_setup_js_test(
        r"""
(async function () {
  sessionStorage.setItem('procuremate-camera-setup-session', 'session-1');
  sessionStorage.setItem('procuremate-camera-setup-data',
    JSON.stringify({ cameras: [], rooms: [] }));
  const calls = [];
  globalThis.fetch = async function (path) {
    calls.push(path);
    if (path === '/scan') return { ok: true, json: async () => ({ ok: true }) };
    if (path === '/state') return { ok: true, json: async () => ({
      paired: true, agent_id: 'agent-1', cameras: [], scan_requested: true
    }) };
    throw new Error('unexpected request: ' + path);
  };
  const input = { value: '192.168.1.44' };
  const button = { disabled: false };
  const error = { textContent: '' };
  root.querySelectorAll = (selector) => selector === '.login-form input, .manual-camera-form input'
    ? [input] : [];
  const manual = { querySelector: (selector) =>
    selector === 'button' ? button : selector === '.form-error' ? error : input };
  __test.listeners.submit({ preventDefault() {}, target: {
    closest: (selector) => selector === '.manual-camera-form' ? manual : null
  } });
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
  assert.deepEqual(calls, ['/scan', '/state']);
  assert.match(root.innerHTML, /Looking for cameras/);
  assert.equal(button.disabled, false);
})()
"""
    )


def test_start_watching_prevents_duplicate_submissions_and_allows_retry() -> None:
    _run_setup_js_test(
        r"""
(async function () {
  sessionStorage.setItem('procuremate-camera-setup-session', 'session-1');
  api.rememberAreaChoice('local-1', { x: 0.2, y: 0.2, width: 0.5, height: 0.4 });
  const error = { textContent: '' };
  const fields = {
    "[name='room_id']": { value: 'room-1' },
    "[name='privacy']": { checked: true, dataset: {consentVersion: 'clips-gemini-2026-10'} },
    '.form-error': error
  };
  const card = { dataset: { key: 'local-1', cameraId: 'cloud-1' },
    querySelector: (selector) => fields[selector] };
  const start = { disabled: false, textContent: 'Start watching',
    closest: (selector) => selector === '.camera-card' ? card : null };
  const target = { closest: (selector) => selector === '.start-button' ? start : null };
  let calls = 0;
  globalThis.fetch = async function () { calls += 1; throw new Error('Connection interrupted'); };
  __test.listeners.click({ target });
  __test.listeners.click({ target });
  assert.equal(calls, 1);
  assert.equal(start.disabled, true);
  assert.equal(start.textContent, 'Saving setup…');
  for (let i = 0; i < 12; i += 1) await null;
  assert.equal(start.disabled, false);
  assert.equal(start.textContent, 'Start watching');
  assert.match(error.textContent, /Connection interrupted/);
})()
"""
    )


def test_local_privacy_choice_survives_refresh_without_crossing_cameras() -> None:
    _run_setup_js_test(
        r"""
const privacy = { checked: true, closest: () => ({ dataset: { key: 'local-1' } }) };
const target = { closest: (selector) => selector === "input[name='privacy']" ? privacy : null };
__test.listeners.input({ target });
const setup = { rooms: [{ id: 'room-1', name: 'Pantry', camera_id: null }] };
const cloud = { id: 'cloud-1' };
const card = (key) => api.cameraCard(
  { key, preview_ready: true }, cloud, setup, 'session', 'agent');
assert.match(card('local-1'),
  /name='privacy' type='checkbox' checked/);
assert.doesNotMatch(card('local-2'),
  /name='privacy' type='checkbox' checked/);
privacy.checked = false;
__test.listeners.input({ target });
assert.doesNotMatch(card('local-1'),
  /name='privacy' type='checkbox' checked/);
"""
    )


def test_setup_app_names_follow_room_renames_and_assignment_without_custom_names() -> None:
    _run_setup_js_test(
        r"""
const local = { key: 'local-1', brand: 'Axis', model: 'P3265-LV', discovery_index: 2 };
const cloud = { id: 'cloud-1', room_id: 'room-1', label: 'Pantry' };
const room = { id: 'room-1', name: 'Pantry' };
const setup = { rooms: [room] };
assert.equal(sessionStorage.getItem('procuremate-camera-profile-names'), null);
assert.equal(localStorage.getItem('procuremate-camera-profile-names'), null);
assert.equal(api.roomChoices()['local-1'], 'room-1');
assert.deepEqual(api.storedAreaChoice('local-1'), { x: .1, y: .1, width: .5, height: .5 });
api.clearRoomChoice(local.key);
assert.equal(api.cameraName(local, cloud, setup), 'Pantry');
room.name = 'Supply room';
cloud.label = 'Supply room';
assert.equal(api.cameraName(local, cloud, setup), 'Supply room');
cloud.room_id = null;
assert.equal(api.cameraName(local, cloud, setup), 'Unassigned camera');
assert.equal(api.cameraName(local, null, setup), 'Camera 2');
assert.equal(api.cameraName({ key: 'unknown' }, null, setup), 'Camera 1');
api.rememberRoomChoice(local.key, room.id);
assert.equal(api.cameraName(local, cloud, setup), 'Supply room');
room.name = '<Fresh supplies>';
const card = api.cameraCard({ ...local, preview_ready: true }, cloud, setup, 'session', 'agent');
assert.match(card, /<h2 class='camera-name'>&lt;Fresh supplies&gt;<\/h2>/);
assert.doesNotMatch(card, /Name this camera|profile-name|Old custom name|Stale name/);
api.clearRoomChoice(local.key);
assert.equal(api.cameraName(local, cloud, setup), 'Unassigned camera');
""",
        before_initialize=r"""
sessionStorage.setItem('procuremate-camera-profile-names',
  JSON.stringify({ 'local-1': 'Stale name' }));
localStorage.setItem('procuremate-camera-profile-names',
  JSON.stringify({ 'local-1': 'Old custom name' }));
sessionStorage.setItem('procuremate-camera-room-choices', JSON.stringify({ 'local-1': 'room-1' }));
sessionStorage.setItem('procuremate-camera-area-choices',
  JSON.stringify({ 'local-1': { x: .1, y: .1, width: .5, height: .5 } }));
""",
    )


def test_saved_camera_uses_current_room_instead_of_a_previous_setup_choice() -> None:
    _run_setup_js_test(
        r"""
const local = { key: 'local-1', connected: true, monitoring_configured: true };
const cloud = { id: 'cloud-1', room_id: 'room-1', label: 'Current room 2', status: 'active' };
const setup = { rooms: [
  { id: 'room-1', name: 'Current room' },
  { id: 'room-2', name: 'Previous choice', camera_id: null }
] };
api.rememberRoomChoice(local.key, 'room-2');
const card = api.cameraCard(local, cloud, setup, 'session', 'agent');
assert.match(card, /<h2 class='camera-name'>Current room 2<\/h2>/);
assert.doesNotMatch(card, /Old room|Previous choice|Legacy name/);
// Removing the cloud assignment removes the room name too.
cloud.room_id = null;
assert.equal(api.cameraName(local, cloud, setup), 'Unassigned camera');
"""
    )


def test_setup_app_automatically_continues_to_cloud_without_a_stale_intermediate_page() -> None:
    _run_setup_js_test(
        r"""
document.body.dataset.autoCloudUrl = 'https://example.test/camera/connect?agent_id=agent-1';

api.initialize();

assert.equal(
  window.location.href,
  'https://example.test/camera/connect?agent_id=agent-1'
);
"""
    )


def test_setup_app_rechecks_startup_until_the_pairing_handoff_is_ready() -> None:
    _run_setup_js_test(
        r"""
api.initialize();

assert.equal(__test.timeouts.size, 1);
assert.equal(Array.from(__test.timeouts.values())[0].milliseconds, 1000);
assert.equal(__test.runNextTimeout(), true);
assert.equal(window.location.href, '/setup');
"""
    )


def test_reopening_desktop_setup_refreshes_even_a_recent_valid_snapshot() -> None:
    _run_setup_js_test(
        r"""
(async () => {
  sessionStorage.setItem('procuremate-camera-setup-session', 'valid-session');
  sessionStorage.setItem('procuremate-camera-setup-data', JSON.stringify({
    cameras: [{id:'removed-after-snapshot', ip_address:'192.168.1.50'}], rooms:[]
  }));
  sessionStorage.setItem('procuremate-camera-setup-refreshed-at', String(Date.now()));
  const addressDraft = JSON.stringify({agentId:'agent-1', host:'192.168.1.50'});
  sessionStorage.setItem('procuremate-camera-manual-address', addressDraft);
  api.rememberRoomChoice('camera', 'room');
  api.rememberAreaChoice('camera', {x:.1,y:.1,width:.5,height:.5});
  document.body.dataset.autoCloudUrl =
    'https://example.test/camera/connect?agent_id=agent-1';
  const requests = [];
  globalThis.fetch = async (url) => {
    requests.push(url);
    return {ok:true, json:async () => ({agent_id:'agent-1', cameras:[]})};
  };

  await api.initialize();

  assert.equal(window.location.href,
    'https://example.test/camera/connect?agent_id=agent-1');
  assert.deepEqual(requests, []);
  assert.equal(sessionStorage.getItem('procuremate-camera-setup-session'), null);
  assert.equal(sessionStorage.getItem('procuremate-camera-setup-data'), null);
  assert.equal(api.roomChoices().camera, 'room');
  assert.equal(api.storedAreaChoice('camera').width, .5);
  assert.equal(sessionStorage.getItem('procuremate-camera-manual-address'), addressDraft);
})()
"""
    )


def test_fresh_desktop_workspace_handoff_does_not_redirect_again() -> None:
    _run_setup_js_test(
        r"""
(async () => {
  sessionStorage.setItem('procuremate-camera-setup-session', 'valid-session');
  document.body.dataset.autoCloudUrl =
    'https://example.test/camera/connect?agent_id=agent-1';
  window.location.hash = '#setup=' + btoa(JSON.stringify({cameras:[], rooms:[]}));
  const requests = [];
  globalThis.fetch = async (url) => {
    requests.push(url);
    return {ok:true, json:async () => ({agent_id:'agent-1', cameras:[]})};
  };

  await api.initialize();

  assert.equal(window.location.href, '');
  assert.deepEqual(requests, ['/state']);
  assert.match(root.innerHTML, /No cameras found yet/);
  assert.equal(sessionStorage.getItem('procuremate-camera-setup-session'), 'valid-session');
})()
"""
    )


def test_setup_app_reauthorizes_instead_of_looping_on_an_expired_local_session() -> None:
    _run_setup_js_test(
        r"""
(async function () {
  sessionStorage.setItem('procuremate-camera-setup-session', 'expired-session');
  sessionStorage.setItem(
    'procuremate-camera-setup-data',
    JSON.stringify({ cameras: [], rooms: [] })
  );
  api.rememberRoomChoice('camera', 'room');
  api.rememberAreaChoice('camera', {x:.1,y:.1,width:.5,height:.5});
  document.body.dataset.autoCloudUrl =
    'https://example.test/camera/connect?agent_id=agent-1';
  globalThis.fetch = async function () {
    return {
      ok: false,
      json: async function () { return { ok: false, error: 'invalid_session' }; }
    };
  };

  await api.initialize();

  assert.equal(sessionStorage.getItem('procuremate-camera-setup-session'), null);
  assert.equal(sessionStorage.getItem('procuremate-camera-setup-data'), null);
  assert.equal(api.roomChoices().camera, 'room');
  assert.equal(api.storedAreaChoice('camera').width, .5);
  assert.equal(
    window.location.href,
    'https://example.test/camera/connect?agent_id=agent-1'
  );
})()
"""
    )


def test_setup_app_offers_a_manual_camera_address_when_automatic_scan_is_empty() -> None:
    _run_setup_js_test(
        r"""
api.renderState(
  { agent_id: 'agent-1', cameras: [], scanning: true },
  { rooms: [], cameras: [] },
  'session-1'
);

assert.match(root.innerHTML, /class='manual-camera-form'/);
assert.match(root.innerHTML, /name='host'/);
assert.match(root.innerHTML, /Find this camera/);
assert.equal(__test.timeouts.size, 1);
assert.equal(Array.from(__test.timeouts.values())[0].milliseconds, 1500);
"""
    )


def test_setup_app_can_find_another_camera_while_existing_cameras_are_visible() -> None:
    _run_setup_js_test(
        r"""
api.renderState(
  {
    agent_id: 'agent-1',
    cameras: [{
      key: 'ip:192.168.1.20',
      ip: '192.168.1.20',
      discovery_index: 1,
      discovery_total: 1,
      preview_ready: false
    }],
    scanning: false,
    scan_requested: true
  },
  { rooms: [], cameras: [] },
  'session-1'
);

assert.match(root.innerHTML, /Can.t see another camera/);
assert.match(root.innerHTML, /class='manual-camera-form'/);
assert.equal(__test.timeouts.size, 1);
assert.equal(Array.from(__test.timeouts.values())[0].milliseconds, 1500);

api.renderState(
  {
    agent_id: 'agent-1',
    cameras: [{
      key: 'ip:192.168.1.20',
      ip: '192.168.1.20',
      discovery_index: 1,
      discovery_total: 1,
      preview_ready: false
    }],
    scanning: false,
    scan_requested: false
  },
  { rooms: [], cameras: [] },
  'session-1'
);
assert.equal(__test.timeouts.size, 0);
"""
    )


def test_setup_app_requires_room_drawn_area_and_privacy_confirmation() -> None:
    _run_setup_js_test(
        r"""
sessionStorage.setItem('procuremate-camera-setup-session', 'session-1');

function clickStart({ room, accepted }) {
  const error = { textContent: '' };
  const fields = {
    "[name='room_id']": { value: room },
    "[name='privacy']": { checked: accepted, dataset: {consentVersion: 'clips-gemini-2026-10'} },
    '.form-error': error
  };
  const card = {
    dataset: { cameraId: 'cloud-1', key: 'local-1' },
    querySelector(selector) { return fields[selector]; }
  };
  const start = {
    closest(selector) { return selector === '.camera-card' ? card : null; }
  };
  const target = {
    closest(selector) {
      if (selector === '.scan-button') return null;
      return selector === '.start-button' ? start : null;
    }
  };
  __test.listeners.click({ target });
  return error.textContent;
}

assert.equal(
  clickStart({ room: '', accepted: true }),
  'Choose a room.'
);

// No box drawn yet: starting is refused before the privacy step.
assert.equal(
  clickStart({ room: 'room-1', accepted: true }),
  'Draw a box on the live view around the shelf you want watched.'
);

// A whole-frame box is the retired silent default, never a drawn area.
api.rememberAreaChoice('local-1', { x: 0, y: 0, width: 1, height: 1 });
assert.equal(
  clickStart({ room: 'room-1', accepted: true }),
  'That box covers the whole picture. Drag a box around just the shelf you want watched.'
);

// A sliver is a slip of the finger, not a shelf.
api.rememberAreaChoice('local-1', { x: 0.5, y: 0.5, width: 0.01, height: 0.4 });
assert.equal(
  clickStart({ room: 'room-1', accepted: true }),
  'That box is too small to watch. Drag a bigger box around the shelf.'
);

api.rememberAreaChoice('local-1', { x: 0.2, y: 0.25, width: 0.5, height: 0.4 });
assert.equal(
  clickStart({ room: 'room-1', accepted: false }),
  'Confirm how camera clips are used before starting.'
);
"""
    )


@pytest.mark.parametrize("replacement_room", [None, "room-1", "room-other"])
def test_setup_app_replaces_only_an_explicit_target_in_the_selected_room(
    replacement_room: str | None,
) -> None:
    _run_setup_js_test(
        r"""
(async function () {
  sessionStorage.setItem('procuremate-camera-setup-session', 'session-1');
  api.rememberAreaChoice('local-1', { x: 0.2, y: 0.25, width: 0.5, height: 0.4 });
  const replacementRoom = REPLACEMENT_ROOM;
  sessionStorage.setItem('procuremate-camera-setup-data', JSON.stringify({
    replace_camera_id: replacementRoom ? 'old-camera' : null,
    cameras: [{ id: 'old-camera', room_id: replacementRoom || 'room-1' }]
  }));
  globalThis.fetch = async function (path) {
    if (path === '/state') {
      return { ok: true, json: async () => ({ ok: true, agent_id: 'agent-1', cameras: [] }) };
    }
    throw new Error('unexpected fetch ' + path);
  };

  const fields = {
    "[name='room_id']": {
      value: 'room-1'
    },
    "[name='privacy']": { checked: true, dataset: {consentVersion: 'clips-gemini-2026-10'} },
    '.form-error': { textContent: '' }
  };
  const card = {
    dataset: { cameraId: 'cloud-1', key: 'local-1' },
    querySelector(selector) { return fields[selector]; }
  };
  const start = { closest(selector) { return selector === '.camera-card' ? card : null; } };
  const target = {
    closest(selector) {
      if (selector === '.scan-button') return null;
      return selector === '.start-button' ? start : null;
    }
  };
  __test.listeners.click({ target });
  for (let i = 0; i < 8; i += 1) await null;

  assert.match(window.location.href, /^https:\/\/example\.test\/camera\/connect\?finish=/);
  const encoded = decodeURIComponent(window.location.href.split('?finish=')[1]);
  const normalized = encoded.replaceAll('-', '+').replaceAll('_', '/');
  const payload = JSON.parse(
    new TextDecoder().decode(Uint8Array.from(atob(normalized), (c) => c.charCodeAt(0)))
  );
  assert.deepEqual(payload.monitoring_box, { x: 0.2, y: 0.25, width: 0.5, height: 0.4 });
  assert.equal(payload.room_id, 'room-1');
  assert.equal(Object.hasOwn(payload, 'label'), false);
  assert.equal(Object.hasOwn(payload, 'finish_token'), false);
  assert.equal(payload.consent_version, 'clips-gemini-2026-10');
  assert.equal(payload.replace_camera_id, replacementRoom === 'room-1' ? 'old-camera' : undefined);
})()
""".replace("REPLACEMENT_ROOM", json.dumps(replacement_room))
    )


def test_setup_app_drag_math_clamps_and_normalizes_any_direction() -> None:
    _run_setup_js_test(
        r"""
const frame = {
  getBoundingClientRect() { return { left: 100, top: 50, width: 600, height: 300 }; }
};

// A plain top-left → bottom-right drag.
const forward = api.drawnBoxFromDrag(
  { frame, startX: 220, startY: 125 },
  { clientX: 520, clientY: 245 }
);
assert.deepEqual(forward, { x: 0.2, y: 0.25, width: 0.5, height: 0.4 });

// The same box drawn bottom-right → top-left must come out identical: the
// stored box always keys off the min corner with positive dimensions.
const inverted = api.drawnBoxFromDrag(
  { frame, startX: 520, startY: 245 },
  { clientX: 220, clientY: 125 }
);
assert.deepEqual(inverted, forward);

// A drag that runs off the picture clamps to its edges instead of storing
// coordinates outside 0..1.
const overshoot = api.drawnBoxFromDrag(
  { frame, startX: 400, startY: 200 },
  { clientX: 9999, clientY: 9999 }
);
assert.deepEqual(overshoot, { x: 0.5, y: 0.5, width: 0.5, height: 0.5 });

// A detached frame (mid re-render) measures 0x0 and yields nothing rather
// than a divide-by-zero box.
const detached = {
  getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0 }; }
};
assert.equal(
  api.drawnBoxFromDrag({ frame: detached, startX: 1, startY: 1 }, { clientX: 2, clientY: 2 }),
  null
);
"""
    )


def test_setup_app_release_never_stores_a_box_start_watching_would_refuse() -> None:
    _run_setup_js_test(
        r"""
sessionStorage.setItem('procuremate-camera-setup-session', 'session-1');

function makeFrame() {
  const statusElement = { textContent: '' };
  const boxElement = { style: {}, removed: false, remove() { this.removed = true; } };
  let boxPresent = false;
  const card = {
    querySelector(selector) {
      if (selector === '.area-status') return statusElement;
      if (selector === '.form-error') return { textContent: '' };
      return null;
    }
  };
  const frame = {
    dataset: { areaKey: 'local-1' },
    getBoundingClientRect() { return { left: 0, top: 0, width: 600, height: 300 }; },
    setPointerCapture() {},
    closest(selector) { return selector === '.camera-card' ? card : null; },
    querySelector(selector) {
      return selector === '.area-box' && boxPresent ? boxElement : null;
    },
    appendChild() { boxPresent = true; }
  };
  const target = {
    closest(selector) { return selector === '.area-frame' ? frame : null; }
  };
  return { frame, target, statusElement, boxElement, markBoxPresent() { boxPresent = true; } };
}

function drag(fixture, startX, startY, endX, endY) {
  fixture.markBoxPresent();
  __test.listeners.pointerdown({
    target: fixture.target, clientX: startX, clientY: startY,
    pointerId: 1, preventDefault() {}
  });
  __test.windowListeners.pointerup({ clientX: endX, clientY: endY });
}

// A corner-to-corner "whole picture" drag is never stored — the status says
// why immediately instead of waiting for Start watching to refuse it.
const wholeFrame = makeFrame();
drag(wholeFrame, 0, 0, 600, 300);
assert.equal(api.storedAreaChoice('local-1'), null);
assert.equal(
  wholeFrame.statusElement.textContent,
  'That box covers the whole picture. Drag a box around just the shelf you want watched.'
);

// A real drag stores; a following tiny slip keeps it and explains itself.
const drawn = makeFrame();
drag(drawn, 120, 75, 420, 195);
assert.deepEqual(
  api.storedAreaChoice('local-1'),
  { x: 0.2, y: 0.25, width: 0.5, height: 0.4 }
);
const slip = makeFrame();
drag(slip, 300, 150, 303, 152);
assert.deepEqual(
  api.storedAreaChoice('local-1'),
  { x: 0.2, y: 0.25, width: 0.5, height: 0.4 }
);
// A stray tap must not read as "your area is broken" while a good area is
// still saved and Start watching would proceed — the status says both truths.
assert.equal(
  slip.statusElement.textContent,
  'Kept your saved area. That box is too small to watch. Drag a bigger box around the shelf.'
);
"""
    )


def test_setup_app_renders_the_drawing_surface_and_a_saved_area() -> None:
    _run_setup_js_test(
        r"""
const cloud = { id: 'cloud-1', label: 'Pantry', status: 'discovered' };
const local = {
  key: 'local-1', discovery_index: 1, discovery_total: 1,
  brand: 'Axis', ip: '10.0.0.11',
  connected: false, monitoring_configured: false,
  preview_available: true, preview_starting: false, preview_ready: true
};
const rooms = [{ id: 'room-1', name: 'Kitchen', camera_id: null }];

const undrawn = api.cameraCard(local, cloud, { rooms }, 'session-1', 'agent-1');
assert.match(undrawn, /Choose the shelf to watch/);
assert.match(undrawn, /class='area-frame' data-area-key='local-1'/);
assert.match(undrawn, /No area drawn yet\./);
assert.doesNotMatch(undrawn, /class='area-box'/);
// The retired promise must stay gone: nothing monitors "the entire view".
assert.doesNotMatch(undrawn, /entire view will be monitored/);

api.rememberAreaChoice('local-1', { x: 0.2, y: 0.25, width: 0.5, height: 0.4 });
const drawn = api.cameraCard(local, cloud, { rooms }, 'session-1', 'agent-1');
assert.match(
  drawn,
  /class='area-box' data-area-box='/
);
assert.match(drawn, /Watch area saved\. Drag again to change it\./);

// Junk in storage renders as "not drawn", never as a crash or a fake box.
api.rememberAreaChoice('local-1', { x: 'bad' });
const junk = api.cameraCard(local, cloud, { rooms }, 'session-1', 'agent-1');
assert.match(junk, /No area drawn yet\./);
assert.doesNotMatch(junk, /class='area-box'/);
"""
    )


def test_setup_app_renders_and_refreshes_multiple_identifiable_cameras() -> None:
    _run_setup_js_test(
        r"""
__test.previews.push({ dataset: { previewKey: 'local-1' }, src: '', style: {},
  complete: true, naturalWidth: 640, removeAttribute() { this.src = ''; } });
__test.setPreviewPresent(true);

const state = {
  agent_id: 'agent-1',
  cameras: [
    {
      key: 'local-1', discovery_index: 1, discovery_total: 2,
      brand: 'Axis', model: 'P3265-LV', ip: '10.0.0.11', mac: 'AA:BB:CC:DD:EE:01',
      connected: false, monitoring_configured: false, preview_ready: true
    },
    {
      key: 'local-2', discovery_index: 2, discovery_total: 2,
      brand: 'Reolink', model: 'RLC-810A', ip: '10.0.0.12', mac: 'AA:BB:CC:DD:EE:02',
      connected: false, monitoring_configured: false, preview_ready: true
    }
  ]
};
const setup = {
  rooms: [{ id: 'room-1', name: 'Kitchen', camera_id: null }],
  cameras: [
    { id: 'cloud-1', label: 'Kitchen pantry', device_info: { agent_identity: 'local-1' } },
    { id: 'cloud-2', label: 'Supply shelf', device_info: { agent_identity: 'local-2' } }
  ]
};

api.renderState(state, setup, 'session token');
assert.match(root.innerHTML, /Camera 1 of 2/);
assert.match(root.innerHTML, /Camera 2 of 2/);
// Network details never reach the person doing setup; they identify cameras by live view.
assert.doesNotMatch(root.innerHTML, /Network address/);
assert.doesNotMatch(root.innerHTML, /Device ID/);
assert.doesNotMatch(root.innerHTML, /10\.0\.0\.11/);
assert.doesNotMatch(root.innerHTML, /AA:BB:CC:DD:EE:02/);
assert.match(root.innerHTML, /Reolink RLC-810A/);
assert.doesNotMatch(root.innerHTML, /Kitchen pantry|Supply shelf|Name this camera/);
assert.match(root.innerHTML, /Unassigned camera/);
assert.equal(__test.timeouts.size, 1);
assert.equal(Array.from(__test.timeouts.values())[0].milliseconds, 125);
__test.runNextTimeout();
assert.match(__test.previews[0].src, /^\/snapshot\/local-1\?session=session%20token&t=\d+$/);
assert.equal(Array.from(__test.timeouts.values())[0].milliseconds, 3000);

api.renderState(state, setup, 'new session');
assert.equal(__test.timeouts.size, 1, 'rerender must replace, not duplicate, the timer');
__test.runNextTimeout();
assert.match(__test.previews[0].src, /session=new%20session/);

api.stopPreviewRefresh();
assert.equal(__test.timeouts.size, 0);
assert.equal(__test.previews[0].src, '');
"""
    )


def test_setup_app_hides_cameras_dismissed_on_the_cameras_page() -> None:
    """PM-545: a camera an admin hid on the Cameras page kept coming back here as
    another "Unassigned camera". Both lists now agree, and the numbering counts
    only the cameras shown."""
    _run_setup_js_test(
        r"""
const state = {
  agent_id: 'agent-1',
  cameras: [
    { key: 'local-1', discovery_index: 1, discovery_total: 3, brand: 'Axis', model: 'P3265-LV',
      connected: false, monitoring_configured: false },
    { key: 'local-2', discovery_index: 2, discovery_total: 3, brand: 'Hidden Cam', model: 'X1',
      connected: false, monitoring_configured: false },
    { key: 'local-3', discovery_index: 3, discovery_total: 3, brand: 'Reolink', model: 'RLC-810A',
      connected: false, monitoring_configured: false }
  ]
};
const setup = {
  rooms: [{ id: 'room-1', name: 'Kitchen' }],
  cameras: [
    { id: 'cloud-1', device_info: { agent_identity: 'local-1' }, dismissed: false },
    { id: 'cloud-2', device_info: { agent_identity: 'local-2' }, dismissed: true },
    { id: 'cloud-3', device_info: { agent_identity: 'local-3' }, dismissed: false }
  ]
};

api.renderState(state, setup, 'session-1');

assert.match(root.innerHTML, /Camera 1 of 2/);
assert.match(root.innerHTML, /Camera 2 of 2/);
assert.doesNotMatch(root.innerHTML, /of 3/);
assert.doesNotMatch(root.innerHTML, /Hidden Cam/);
assert.match(root.innerHTML, /Axis P3265-LV/);
assert.match(root.innerHTML, /Reolink RLC-810A/);
"""
    )


def test_setup_app_explains_when_every_camera_found_was_dismissed() -> None:
    _run_setup_js_test(
        r"""
const state = {
  agent_id: 'agent-1',
  cameras: [
    { key: 'local-1', discovery_index: 1, discovery_total: 1, connected: false }
  ]
};
const setup = {
  rooms: [],
  cameras: [{ id: 'cloud-1', device_info: { agent_identity: 'local-1' }, dismissed: true }]
};

api.renderState(state, setup, 'session-1');

assert.match(root.innerHTML, /No cameras to set up/);
assert.match(root.innerHTML, /Restore one there/);
assert.doesNotMatch(root.innerHTML, /Camera 1 of/);
assert.match(root.innerHTML, /Scan again/);
"""
    )


def test_setup_app_surfaces_preview_progress_recovery_and_missing_rooms() -> None:
    _run_setup_js_test(
        r"""
const cloud = { id: 'cloud-1', label: 'Pantry', status: 'discovered' };
const base = {
  key: 'local-1', discovery_index: 1, discovery_total: 1,
  brand: 'Axis', model: 'P3265-LV', ip: '10.0.0.11', mac: 'AA:BB:CC:DD:EE:01',
  connected: false, monitoring_configured: false
};

const opening = api.cameraCard(
  Object.assign({}, base, {
    preview_available: true, preview_starting: true, preview_ready: false
  }),
  cloud, { rooms: [] }, 'session-1', 'agent-1'
);
assert.match(opening, /Opening live view/);
assert.match(opening, /first real frame/);
assert.doesNotMatch(opening, /Live view used to identify/);

const stopped = api.cameraCard(
  Object.assign({}, base, {
    preview_available: true, preview_starting: false, preview_ready: false
  }),
  cloud, { rooms: [] }, 'session-1', 'agent-1'
);
assert.match(stopped, /Live view is not open/);
assert.match(stopped, /Restart live view/);

const noRooms = api.cameraCard(
  Object.assign({}, base, {
    preview_available: true, preview_starting: false, preview_ready: true
  }),
  cloud, { rooms: [] }, 'session-1', 'agent-1'
);
assert.match(noRooms, /Create a room before starting/);
assert.match(noRooms, /Manage rooms in ProcureMate/);
assert.match(noRooms, /https:\/\/example\.test\/locations/);
assert.doesNotMatch(noRooms, /class='primary start-button'/);
"""
    )


def test_occupied_rooms_allow_another_camera_without_replacing_the_existing_one() -> None:
    _run_setup_js_test(
        r"""
const local = { key: 'local-1', preview_ready: true };
const cloud = { id: 'cloud-new', status: 'discovered' };
const setup = {
  rooms: [{ id: 'room-1', name: 'Pantry' }],
  cameras: [{ id: 'cloud-old', room_id: 'room-1', label: 'Pantry' }],
  preferred_room_id: 'room-1'
};
const card = api.cameraCard(local, cloud, setup, 'session', 'agent');
assert.match(card, /value='room-1' selected/);
assert.match(card, /Start watching/);
assert.doesNotMatch(card, /Replace camera and start watching|Every room already has a camera/);
assert.match(card, /class='replacement-note' hidden/);
assert.match(card, /<h2 class='camera-name'>Pantry<\/h2>/);
const explicit = api.cameraCard(local, cloud,
  { ...setup, replace_camera_id: 'cloud-old' }, 'session', 'agent');
assert.match(explicit, /Replace camera and start watching/);
assert.doesNotMatch(explicit, /class='replacement-note' hidden/);
"""
    )


def test_setup_app_preselects_the_preferred_room_until_the_user_chooses() -> None:
    _run_setup_js_test(
        r"""
const cloud = { id: 'cloud-1', label: 'Pantry', status: 'discovered' };
const local = {
  key: 'local-1', discovery_index: 1, discovery_total: 1,
  brand: 'Axis', ip: '10.0.0.11',
  connected: false, monitoring_configured: false,
  preview_available: true, preview_starting: false, preview_ready: true
};
const rooms = [
  { id: 'room-1', name: 'Kitchen', camera_id: null },
  { id: 'room-2', name: 'Supply closet', camera_id: null }
];

const preferred = api.cameraCard(
  local, cloud, { rooms, preferred_room_id: 'room-2' }, 'session-1', 'agent-1'
);
assert.match(preferred, /value='room-2' selected/);
assert.doesNotMatch(preferred, /value='room-1' selected/);

// No preferred room in the payload: nothing is preselected.
const unbiased = api.cameraCard(local, cloud, { rooms }, 'session-1', 'agent-1');
assert.doesNotMatch(unbiased, /<option[^>]* selected/);

// A preferred room that is not in the payload's room list selects nothing.
const unknown = api.cameraCard(
  local, cloud, { rooms, preferred_room_id: 'room-9' }, 'session-1', 'agent-1'
);
assert.doesNotMatch(unknown, /<option[^>]* selected/);

// The user's own choice wins over the preferred room across re-renders.
api.rememberRoomChoice('local-1', 'room-1');
const chosen = api.cameraCard(
  local, cloud, { rooms, preferred_room_id: 'room-2' }, 'session-1', 'agent-1'
);
assert.match(chosen, /value='room-1' selected/);
assert.doesNotMatch(chosen, /value='room-2' selected/);

// An explicit reset back to "Choose a room" also wins over the preferred room.
api.rememberRoomChoice('local-1', '');
const cleared = api.cameraCard(
  local, cloud, { rooms, preferred_room_id: 'room-2' }, 'session-1', 'agent-1'
);
assert.doesNotMatch(cleared, /<option[^>]* selected/);

api.clearRoomChoice('local-1');
assert.equal(Object.keys(api.roomChoices()).length, 0);
"""
    )


@pytest.mark.parametrize("status", ["active", "paused"])
def test_reconnecting_camera_keeps_current_saved_room_and_area_as_defaults(status: str) -> None:
    _run_setup_js_test(
        r"""
const local = { key: 'local-1', preview_ready: true, connected: false };
const box = { x: .2, y: .25, width: .5, height: .4 };
const cloud = { id: 'cloud-1', status: STATUS, room_id: 'room-1', monitoring_box: box };
const setup = { cameras: [cloud], rooms: [{ id: 'room-1', name: 'Cabinet' }] };
const card = api.cameraCard(local, cloud, setup, 'session', 'agent');
assert.match(card, /value='room-1' selected/);
assert.match(card, /data-area-box=/);
assert.match(card, /Check your saved watched area/);
assert.match(card, /Confirm this is the same camera/);
assert.doesNotMatch(card, /No area drawn yet/);
assert.doesNotMatch(card, /name='privacy'[^>]* checked/);
// Rendering is only a default, not renewed consent or a persisted assignment.
assert.equal(api.storedAreaChoice(local.key), null);
assert.deepEqual(Object.keys(api.roomChoices()), []);
assert.equal(window.location.href, '');

// Deliberate local edits, including clearing the room, win on refresh.
api.rememberRoomChoice(local.key, '');
api.rememberAreaChoice(local.key, { x: .1, y: .1, width: .3, height: .3 });
const changed = api.cameraCard(local, cloud, setup, 'session', 'agent');
assert.doesNotMatch(changed, /value='room-1' selected/);
assert.match(changed, /&quot;x&quot;:0.1/);
""".replace("STATUS", json.dumps(status))
    )


def test_reconnect_defaults_follow_current_authorization_and_valid_area() -> None:
    _run_setup_js_test(
        r"""
const local = { key: 'local-1', preview_ready: true, connected: false };
const box = { x: .2, y: .25, width: .5, height: .4 };
const cloud = { id: 'cloud-1', status: 'active', room_id: 'room-1', monitoring_box: box };
const setup = { rooms: [{ id: 'room-1', name: 'Cabinet' }] };
for (const current of [
  { ...cloud, status: 'discovered' },
  { ...cloud, room_id: null },
  { ...cloud, dismissed: true }
]) {
  const card = api.cameraCard(local, current, setup, 'session', 'agent');
  assert.doesNotMatch(card, /value='room-1' selected|data-area-box=/);
}
const revoked = api.cameraCard(local, cloud,
  { rooms: [{ id: 'room-2', name: 'Other room' }] }, 'session', 'agent');
assert.doesNotMatch(revoked, /data-area-box=/);
for (const invalid of [null, {}, { ...box, x: -1 },
  { x: 0, y: 0, width: 1, height: 1 }, { ...box, width: .01 }]) {
  const card = api.cameraCard(local,
    { ...cloud, monitoring_box: invalid }, setup, 'session', 'agent');
  assert.match(card, /value='room-1' selected/);
  assert.doesNotMatch(card, /data-area-box=/);
  assert.match(card, /No area drawn yet/);
}
"""
    )


def test_reconnect_start_submits_the_saved_area_only_after_confirmation() -> None:
    _run_setup_js_test(
        r"""
(async function () {
  const box = { x: .2, y: .25, width: .5, height: .4 };
  const camera = { id: 'cloud-1', status: 'active', room_id: 'room-1', monitoring_box: box };
  sessionStorage.setItem('procuremate-camera-setup-session', 'session');
  sessionStorage.setItem('procuremate-camera-setup-data', JSON.stringify({
    cameras: [camera], rooms: [{ id: 'room-1', name: 'Cabinet' }], finish_token: 'intent-token'
  }));
  let reads = 0;
  globalThis.fetch = async (path) => {
    assert.equal(path, '/state');
    reads += 1;
    return { ok: true, json: async () => ({ ok: true, agent_id: 'agent-1' }) };
  };
  const fields = {
    "[name='room_id']": { value: 'room-1' },
    "[name='privacy']": { checked: false, dataset: {consentVersion: 'clips-next-2'} },
    '.form-error': { textContent: '' }
  };
  const card = { dataset: { cameraId: camera.id, key: 'local-1' },
    querySelector: (selector) => fields[selector] };
  const start = { closest: (selector) => selector === '.camera-card' ? card : null };
  const target = { closest: (selector) => selector === '.start-button' ? start : null };
  __test.listeners.click({ target });
  assert.equal(reads, 0);
  assert.match(fields['.form-error'].textContent, /Confirm how camera clips are used/);
  fields["[name='privacy']"].checked = true;
  __test.listeners.click({ target });
  for (let i = 0; i < 8; i += 1) await null;
  const encoded = decodeURIComponent(window.location.href.split('?finish=')[1]);
  const normalized = encoded.replaceAll('-', '+').replaceAll('_', '/');
  const payload = JSON.parse(new TextDecoder().decode(
    Uint8Array.from(atob(normalized), (c) => c.charCodeAt(0))));
  assert.deepEqual(payload, { agent_id: 'agent-1', camera_id: 'cloud-1', key: 'local-1',
    room_id: 'room-1', monitoring_box: box, consent_version: 'clips-next-2',
    finish_token: 'intent-token' });
})()
"""
    )


def test_setup_app_remembers_the_room_choice_when_the_select_changes() -> None:
    _run_setup_js_test(
        r"""
const error = { textContent: 'Choose a room.' };
const heading = { textContent: 'Unassigned camera' };
const card = {
  dataset: { key: 'local-1' },
  querySelector: (selector) => selector === '.form-error' ? error
    : selector === '.camera-name' ? heading : null
};
const select = {
  value: 'room-2',
  selectedOptions: [{ dataset: { roomName: 'Supply closet' },
    textContent: 'Supply closet' }],
  closest(selector) {
    if (selector === "select[name='room_id']") return select;
    return selector === '.camera-card' ? card : null;
  }
};
__test.listeners.input({ target: select });
assert.equal(api.roomChoices()['local-1'], 'room-2');
assert.equal(error.textContent, '');
assert.equal(heading.textContent, 'Supply closet');
select.value = '';
__test.listeners.input({ target: select });
assert.equal(heading.textContent, 'Unassigned camera');
"""
    )


def test_setup_app_explains_cameras_managed_by_another_helper() -> None:
    _run_setup_js_test(
        r"""
const local = {
  key: 'local-1', discovery_index: 1, discovery_total: 1,
  brand: 'Axis', ip: '10.0.0.11', mac: 'AA:BB:CC:DD:EE:01',
  connected: false, monitoring_configured: false, preview_ready: false
};

const online = api.cameraCard(
  local,
  null,
  {
    rooms: [],
    other_cameras: [
      { id: 'shared-camera', view_assertion: 'signed-view', ip_address: null,
        mac_address: 'aa-bb-cc-dd-ee-01', owner_online: true }
    ]
  },
  'session-1',
  'agent-1'
);
assert.match(online, /original computer keeps counting/);
assert.match(online, /View camera only/);
assert.doesNotMatch(online, /Start watching|Connect and assign|unlink that installation/);
assert.match(online, /Refresh camera status/);
assert.doesNotMatch(online, /Refresh workspace cameras/);

const offline = api.cameraCard(
  local,
  null,
  {
    rooms: [],
    other_cameras: [
      { ip_address: '10.0.0.11', mac_address: null, owner_online: false }
    ]
  },
  'session-1',
  'agent-1'
);
assert.match(offline, /original computer keeps counting/);
assert.match(offline, /href='https:\/\/example.test\/camera\/connect\?agent_id=agent-1'/);
assert.match(offline, /Refresh camera status/);
assert.doesNotMatch(offline, /Refresh workspace cameras/);

// Genuinely-unknown cameras keep the existing preparing state.
const unknown = api.cameraCard(
  local,
  null,
  {
    rooms: [],
    other_cameras: [
      { ip_address: '10.0.0.99', mac_address: 'AA:BB:CC:DD:EE:99', owner_online: false }
    ]
  },
  'session-1',
  'agent-1'
);
assert.match(unknown, /Preparing this camera in ProcureMate/);
assert.match(unknown, /Refresh workspace cameras/);
"""
    )


def test_setup_app_renders_the_step_checklist_with_journey_states() -> None:
    _run_setup_js_test(
        r"""
api.renderState(
  {
    agent_id: 'agent-1',
    cameras: [{
      key: 'local-1', ip: '10.0.0.11',
      discovery_index: 1, discovery_total: 1,
      connected: false, preview_ready: false
    }]
  },
  { rooms: [], cameras: [] },
  'session-1'
);

assert.match(root.innerHTML, /class='setup-steps'/);
assert.match(root.innerHTML, /Account linked/);
assert.match(root.innerHTML, /Find cameras/);
assert.match(root.innerHTML, /Set up camera/);
// Paired + discovered: steps 1-2 done, step 3 active.
assert.equal((root.innerHTML.match(/is-done/g) || []).length, 2);
assert.equal((root.innerHTML.match(/is-active/g) || []).length, 1);
// Only the completed step away from this screen is clickable.
assert.match(root.innerHTML, /data-step-target='1'/);
// An explicit Back control also navigates by step.
assert.match(root.innerHTML, /class='back-button' data-step-target='1'/);
"""
    )


def test_setup_app_back_returns_to_linking_without_clearing_state() -> None:
    _run_setup_js_test(
        r"""
(async function () {
  sessionStorage.setItem('procuremate-camera-setup-session', 'session-1');
  sessionStorage.setItem(
    'procuremate-camera-setup-data',
    JSON.stringify({ cameras: [], rooms: [] })
  );
  globalThis.fetch = async function (path, options) {
    assert.equal(path, '/state');
    assert.equal(options.headers['X-Bridge-Session'], 'session-1');
    return {
      ok: true,
      json: async function () {
        return { paired: true, agent_id: 'agent-1', cameras: [{ key: 'k', connected: true }] };
      }
    };
  };

  await api.navigate(1);

  assert.match(root.innerHTML, /This computer is linked/);
  assert.match(root.innerHTML, /Continue camera setup/);
  assert.match(root.innerHTML, /agent_id=agent-1/);
  // Going back never clears the browser-side setup state.
  assert.equal(sessionStorage.getItem('procuremate-camera-setup-session'), 'session-1');
  assert.notEqual(sessionStorage.getItem('procuremate-camera-setup-data'), null);
})()
"""
    )


def test_setup_app_step_click_navigates_to_the_linking_view() -> None:
    _run_setup_js_test(
        r"""
(async function () {
  sessionStorage.setItem('procuremate-camera-setup-session', 'session-1');
  globalThis.fetch = async function () {
    return {
      ok: true,
      json: async function () {
        return { paired: true, agent_id: 'agent-1', cameras: [] };
      }
    };
  };
  const stepButton = {
    dataset: { stepTarget: '1' },
    closest(selector) { return selector === '[data-step-target]' ? stepButton : null; }
  };

  __test.listeners.click({ target: stepButton });
  for (let i = 0; i < 20; i += 1) await Promise.resolve();

  assert.match(root.innerHTML, /Continue camera setup/);
})()
"""
    )


def test_setup_app_back_nav_degrades_to_linking_when_workspace_data_expired() -> None:
    _run_setup_js_test(
        r"""
(async function () {
  sessionStorage.setItem('procuremate-camera-setup-session', 'session-1');
  // No procuremate-camera-setup-data: load() cannot render the camera list.
  globalThis.fetch = async function () {
    return {
      ok: true,
      json: async function () {
        return { paired: true, agent_id: 'agent-1', cameras: [] };
      }
    };
  };

  await api.navigate(2);

  assert.match(root.innerHTML, /This computer is linked/);
  assert.doesNotMatch(root.innerHTML, /Setup needs attention/);
  assert.equal(sessionStorage.getItem('procuremate-camera-setup-session'), 'session-1');
})()
"""
    )


def test_setup_app_unpaired_linking_shows_the_claim_link_and_a_refresh_action() -> None:
    _run_setup_js_test(
        r"""
(async function () {
  globalThis.fetch = async function (path) {
    assert.equal(path, '/state');
    return {
      ok: true,
      json: async function () {
        return {
          paired: false,
          pairing_url: 'https://example.test/camera/connect?pair=agent-1',
          bridge_token: 'tok-1', cameras: []
        };
      }
    };
  };

  await api.showLinking(null);

  assert.match(root.innerHTML, /Finish sign-in in ProcureMate/);
  assert.match(root.innerHTML, /pair=agent-1/);
  assert.match(root.innerHTML, /refresh-code-button/);
  assert.match(root.innerHTML, /Get a fresh setup link/);
  assert.doesNotMatch(root.innerHTML, /pairing code/i);
})()
"""
    )


def test_setup_app_refresh_link_posts_with_bridge_token_and_rerenders() -> None:
    _run_setup_js_test(
        r"""
(async function () {
  let refreshCalls = 0;
  // The expired-attempt path: the refresh starts a whole new attempt, so the
  // claim URL that comes back names a different agent.
  let pairingUrl = 'https://example.test/camera/connect?pair=agent-old';
  globalThis.fetch = async function (path, options) {
    if (path === '/pairing/refresh') {
      refreshCalls += 1;
      assert.equal(options.method, 'POST');
      assert.equal(options.headers['X-Bridge-Token'], 'tok-1');
      pairingUrl = 'https://example.test/camera/connect?pair=agent-new';
      return { ok: true, json: async function () { return { ok: true }; } };
    }
    if (path === '/state') {
      return {
        ok: true,
        json: async function () {
          return {
            paired: false, pairing_url: pairingUrl, pairing_refreshing: false,
            bridge_token: 'tok-1', cameras: []
          };
        }
      };
    }
    throw new Error('unexpected fetch ' + path);
  };

  await api.showLinking(null);
  const button = {
    disabled: false,
    closest(selector) {
      if (selector === '[data-step-target]') return null;
      return selector === '.refresh-code-button' ? button : null;
    }
  };

  __test.listeners.click({ target: button });
  for (let i = 0; i < 30; i += 1) await Promise.resolve();

  assert.equal(refreshCalls, 1);
  assert.match(root.innerHTML, /pair=agent-new/);
  assert.doesNotMatch(root.innerHTML, /pair=agent-old/);
})()
"""
    )


def test_saved_camera_can_reopen_preview_with_its_saved_area() -> None:
    _run_setup_js_test(
        r"""
const local = { key: 'local-1', connected: true, monitoring_configured: true };
const cloud = {
  id: 'cloud-1', status: 'active', room_name: 'room1',
  monitoring_box: { x: 0.2, y: 0.25, width: 0.5, height: 0.4 }
};
let card = api.cameraCard(local, cloud, {}, 'session', 'agent');
assert.match(card, /data-key='local-1'/);
assert.match(card, /preview-start-button/);
assert.match(card, /Check live view/);
assert.doesNotMatch(card, /login-form|class='primary start-button'/);
card = api.cameraCard({ ...local, preview_starting: true }, cloud, {}, 'session', 'agent');
assert.match(card, /data-preview-waiting/);
api.rememberAreaChoice(local.key, { x: 0.1, y: 0.1, width: 0.1, height: 0.1 });
card = api.cameraCard({ ...local, preview_ready: true }, cloud, {}, 'session', 'agent');
assert.match(card, /data-preview-key='local-1'/);
assert.match(card, /data-area-box='/);
assert.doesNotMatch(card, /style=/);
assert.match(card, /data-area-readonly/);
assert.doesNotMatch(card, /login-form|class='primary start-button'/);
let prevented = false;
__test.listeners.pointerdown({
  target: { closest: () => ({ dataset: { areaReadonly: '' } }) },
  preventDefault() { prevented = true; }
});
assert.equal(prevented, false, 'checking a saved view must not start an area edit');
"""
    )


def test_saved_camera_preview_button_uses_saved_login_without_reconnecting() -> None:
    _run_setup_js_test(
        r"""
(async function () {
  sessionStorage.setItem('procuremate-camera-setup-session', 'session-1');
  sessionStorage.setItem('procuremate-camera-setup-data', JSON.stringify({
    cameras: [{ id: 'cloud-1', device_info: { agent_identity: 'local-1' }, status: 'active',
      monitoring_box: { x: 0.2, y: 0.25, width: 0.5, height: 0.4 } }], rooms: []
  }));
  const calls = [];
  globalThis.fetch = async function (path, options) {
    calls.push(path);
    assert.equal(options.headers['X-Bridge-Session'], 'session-1');
    if (path === '/preview/start') {
      assert.deepEqual(JSON.parse(options.body), { key: 'local-1' });
      return { ok: true, json: async () => ({ ok: true }) };
    }
    if (path === '/state') return { ok: true, json: async () => ({ paired: true,
      agent_id: 'agent-1', cameras: [{ key: 'local-1', connected: true,
        monitoring_configured: true, preview_ready: true }] }) };
    throw new Error('unexpected write: ' + path);
  };
  const error = { textContent: '' };
  const card = { dataset: { key: 'local-1' }, querySelector: () => error };
  const button = { disabled: false, closest: () => card };
  __test.listeners.click({ target: {
    closest: (selector) => selector === '.preview-start-button' ? button : null
  } });
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
  assert.deepEqual(calls, ['/preview/start', '/state']);
  assert.equal(button.disabled, false);
  assert.equal(error.textContent, '');
  assert.match(root.innerHTML, /data-preview-key='local-1'/);
  assert.match(root.innerHTML, /data-area-box='/);
  assert.match(root.innerHTML, /href='https:\/\/example.test\/camera'>Continue to Cameras/);
})()
"""
    )


def test_offline_saved_preview_keeps_login_and_allows_retry() -> None:
    _run_setup_js_test(
        r"""
(async function () {
  sessionStorage.setItem('procuremate-camera-setup-session', 'session-1');
  let attempts = 0;
  globalThis.fetch = async function (path) {
    if (path === '/preview/start') {
      attempts += 1;
      return { ok: false, json: async () => ({ error: 'saved_preview_unavailable' }) };
    }
    throw new Error('unexpected request: ' + path);
  };
  const error = { textContent: '' };
  const card = { dataset: { key: 'local-1' }, querySelector: () => error };
  const button = { disabled: false, closest: () => card };
  const click = () => __test.listeners.click({ target: {
    closest: (selector) => selector === '.preview-start-button' ? button : null
  } });
  click();
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
  assert.match(error.textContent, /power and network/);
  assert.doesNotMatch(error.textContent, /login no longer works|Enter.*login/);
  assert.equal(button.disabled, false);
  click();
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
  assert.equal(attempts, 2, 'the saved camera can retry without reconnecting');
  assert.equal(button.disabled, false);
})()
"""
    )


def test_a_refused_saved_login_offers_the_login_form_on_the_saved_camera() -> None:
    """PM-573: after a camera password changed, "Update camera login" led here and
    the saved card only retried the refused login. Only a definitive rejection
    asks for a login; an offline camera keeps the power-and-network guidance."""
    _run_setup_js_test(
        r"""
(async function () {
  sessionStorage.setItem('procuremate-camera-setup-session', 'session-1');
  sessionStorage.setItem('procuremate-camera-setup-data', JSON.stringify({
    cameras: [{ id: 'cloud-1', device_info: { agent_identity: 'local-1' }, status: 'active',
      monitoring_box: { x: 0.2, y: 0.25, width: 0.5, height: 0.4 } }], rooms: []
  }));
  const calls = [];
  let savedPreview = false;
  globalThis.fetch = async function (path, options) {
    calls.push(path);
    if (path === '/preview/start') return { ok: false, json: async () => ({
      ok: false, error: 'saved_preview_unavailable', reason: 'camera_auth_rejected' }) };
    if (path === '/credentials') {
      assert.deepEqual(JSON.parse(options.body),
        { key: 'local-1', username: 'camera-user', password: 'new-pass' });
      savedPreview = true;
      return { ok: true, json: async () => ({ ok: true, preview_started: true }) };
    }
    if (path === '/state') return { ok: true, json: async () => ({ paired: true,
      agent_id: 'agent-1', cameras: [{ key: 'local-1', connected: true,
        monitoring_configured: true, preview_ready: savedPreview }] }) };
    throw new Error('unexpected request: ' + path);
  };
  const error = { textContent: '' };
  const card = { dataset: { key: 'local-1' }, querySelector: () => error };
  const button = { disabled: false, closest: () => card };
  __test.listeners.click({ target: {
    closest: (selector) => selector === '.preview-start-button' ? button : null
  } });
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
  assert.deepEqual(calls, ['/preview/start', '/state']);
  assert.match(root.innerHTML, /class='login-form'/);
  assert.match(root.innerHTML, /refused its saved login/);
  // A locked camera refuses even its correct login: never a dead end.
  assert.match(root.innerHTML, /unplug the camera for 10 seconds/);
  assert.doesNotMatch(root.innerHTML, /power and network/);

  const formError = { textContent: '' };
  const submit = { disabled: false, textContent: 'See live view' };
  const form = {
    values: { username: 'camera-user', password: 'new-pass' },
    closest: () => card,
    querySelector: (selector) => selector === '.form-error' ? formError : submit
  };
  __test.listeners.submit({ preventDefault() {}, target: {
    closest: (selector) => selector === '.login-form' ? form : null
  } });
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
  assert.deepEqual(calls, ['/preview/start', '/state', '/credentials', '/state']);
  assert.match(root.innerHTML, /data-preview-key='local-1'/);
  assert.doesNotMatch(root.innerHTML, /class='login-form'/);
})()
"""
    )


@pytest.mark.parametrize("event", ["focus", "pageshow"])
@pytest.mark.parametrize("phase", ["pending", "refused"])
def test_focus_preserves_a_saved_login_check_and_its_refusal(event: str, phase: str) -> None:
    _run_setup_js_test(
        f"const event = {json.dumps(event)}; const phase = {json.dumps(phase)};"
        + r"""
(async () => {
  const setup = {cameras:[{id:'cloud-1', device_info:{agent_identity:'local-1'},
    status:'paused', room_id:'room-1',
    monitoring_box:{x:0.2, y:0.25, width:0.5, height:0.4}}],
    rooms:[{id:'room-1', name:'Pantry'}]};
  const state = {agent_id:'agent-1', paired:true, cameras:[{key:'local-1',
    connected:true, monitoring_configured:false, preview_ready:false}]};
  sessionStorage.setItem('procuremate-camera-setup-session', 'session');
  sessionStorage.setItem('procuremate-camera-setup-data', JSON.stringify(setup));
  sessionStorage.setItem('procuremate-camera-setup-refreshed-at', String(Date.now() - 31000));
  api.renderState(state, setup, 'session');
  const calls = [];
  let release;
  globalThis.fetch = async (path) => {
    calls.push(path);
    if (path === '/preview/start') {
      await new Promise(resolve => { release = resolve; });
      return {ok:false, json:async () => ({error:'saved_preview_unavailable',
        reason:'camera_auth_rejected'})};
    }
    assert.equal(path, '/state');
    return {ok:true, json:async () => state};
  };
  const error = {textContent:''};
  const card = {dataset:{key:'local-1'}, querySelector:() => error};
  const button = {disabled:false, closest:() => card};
  __test.listeners.click({target:{closest:selector =>
    selector === '.preview-start-button' ? button : null}});
  if (phase === 'pending') {
    __test.windowListeners[event]({persisted:true});
    assert.equal(window.location.href, '', 'Keep a pending saved-login check on this page');
  }
  release();
  for (let i=0; i<40; i++) await Promise.resolve();
  assert.match(root.innerHTML, /refused its saved login/);
  assert.match(root.innerHTML, /class='login-form'/);
  __test.windowListeners[event]({persisted:true});
  assert.equal(window.location.href, '', 'Keep the empty recovery form on this page');
  assert.deepEqual(calls, ['/preview/start', '/state'], 'Focus must not retry the refused login');
  assert.equal(button.disabled, false);
})();
"""
    )


def test_outgoing_focus_refresh_disables_camera_actions_before_navigation() -> None:
    _run_setup_js_test(r"""
const setup = {cameras:[], rooms:[]};
sessionStorage.setItem('procuremate-camera-setup-session', 'session');
sessionStorage.setItem('procuremate-camera-setup-refreshed-at', String(Date.now() - 31000));
api.renderState({agent_id:'agent-1', cameras:[]}, setup, 'session');
const buttons = [{disabled:false}, {disabled:false}];
const queryAll = root.querySelectorAll;
root.querySelectorAll = selector => selector === 'button' ? buttons : queryAll(selector);
window.location.replace = value => {
  assert.ok(buttons.every(button => button.disabled),
    'A click that focused the window must not start a camera check on the departing page');
  window.location.href = value;
};
__test.windowListeners.focus();
assert.equal(window.location.href, 'https://example.test/camera/connect?agent_id=agent-1');
""")


def test_a_refused_login_on_a_live_view_not_open_card_is_never_silent() -> None:
    """PM-573 review: a camera not yet saved re-rendered its "Live view is not
    open" card unchanged, with no message and no form, after a refusal."""
    _run_setup_js_test(
        r"""
(async function () {
  sessionStorage.setItem('procuremate-camera-setup-session', 'session-1');
  // Restored or newly found: in the workspace, login cached, not yet set up.
  sessionStorage.setItem('procuremate-camera-setup-data', JSON.stringify({
    cameras: [{ id: 'cloud-1', device_info: { agent_identity: 'local-1' },
      status: 'discovered' }], rooms: []
  }));
  const calls = [];
  globalThis.fetch = async function (path) {
    calls.push(path);
    if (path === '/preview/start') return { ok: false, json: async () => ({
      ok: false, error: 'saved_preview_unavailable', reason: 'camera_auth_rejected' }) };
    if (path === '/state') return { ok: true, json: async () => ({ paired: true,
      agent_id: 'agent-1', cameras: [{ key: 'local-1', preview_available: true,
        preview_ready: false }] }) };
    throw new Error('unexpected request: ' + path);
  };
  const error = { textContent: '' };
  const card = { dataset: { key: 'local-1' }, querySelector: () => error };
  const button = { disabled: false, closest: () => card };
  __test.listeners.click({ target: {
    closest: (selector) => selector === '.preview-start-button' ? button : null
  } });
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
  assert.deepEqual(calls, ['/preview/start', '/state']);
  assert.match(root.innerHTML, /class='login-form'/);
  assert.match(root.innerHTML, /refused its saved login/);
})()
"""
    )


def test_a_login_that_works_again_clears_the_login_prompt() -> None:
    """PM-573 review: after a power cycle the saved login worked, but a later
    offline moment still asked for a new login instead of "Check live view"."""
    _run_setup_js_test(
        r"""
(async function () {
  sessionStorage.setItem('procuremate-camera-setup-session', 'session-1');
  sessionStorage.setItem('procuremate-camera-setup-data', JSON.stringify({
    cameras: [{ id: 'cloud-1', device_info: { agent_identity: 'local-1' }, status: 'active',
      monitoring_box: { x: 0.2, y: 0.25, width: 0.5, height: 0.4 } }], rooms: []
  }));
  let refused = true;
  let previewReady = false;
  globalThis.fetch = async function (path) {
    if (path === '/preview/start') return refused
      ? { ok: false, json: async () => ({ ok: false, error: 'saved_preview_unavailable',
          reason: 'camera_auth_rejected' }) }
      : { ok: true, json: async () => ({ ok: true }) };
    if (path === '/state') return { ok: true, json: async () => ({ paired: true,
      agent_id: 'agent-1', cameras: [{ key: 'local-1', connected: true,
        monitoring_configured: true, preview_ready: previewReady }] }) };
    throw new Error('unexpected request: ' + path);
  };
  const error = { textContent: '' };
  const card = { dataset: { key: 'local-1' }, querySelector: () => error };
  const button = { disabled: false, closest: () => card };
  const click = (name) => __test.listeners.click({ target: {
    closest: (selector) => selector === name ? button : null
  } });
  click('.preview-start-button');
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
  assert.match(root.innerHTML, /class='login-form'/);

  refused = false;  // the camera was power-cycled
  previewReady = true;
  click('.edit-area-button');
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
  previewReady = false;  // later the camera goes offline
  click('.cancel-area-button');
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
  assert.doesNotMatch(root.innerHTML, /class='login-form'/);
  assert.match(root.innerHTML, /Check live view/);
})()
"""
    )


def test_setup_app_completion_marks_every_step_done_with_a_way_back() -> None:
    _run_setup_js_test(
        r"""
api.renderComplete(false);

assert.match(root.innerHTML, /Camera setup saved/);
assert.match(root.innerHTML, /check monitoring status/);
assert.doesNotMatch(root.innerHTML, /Camera is watching/);
assert.equal((root.innerHTML.match(/is-done/g) || []).length, 3);
assert.match(root.innerHTML, /class='back-button' data-step-target='2'/);
"""
    )


def test_setup_completion_leads_to_counting_the_cameras_shelf() -> None:
    _run_setup_js_test(
        r"""
api.renderComplete(false, false, 'cam/1');

assert.match(root.innerHTML, /Next, count what.s on the shelf/);
assert.match(
  root.innerHTML,
  /<a class='primary' href='[^']*\/camera\/cam%2F1\/starting-stock'>Count what.s on the shelf<\/a>/
);
assert.match(root.innerHTML, /<a class='secondary' href='[^']*\/camera'>Open Cameras/);

api.renderComplete(true, false, 'cam-2');
assert.match(root.innerHTML, /<a class='primary' href='\/setup'>Set up another camera/);
assert.match(root.innerHTML, /class='secondary' href='[^']*\/cam-2\/starting-stock'>Count what/);

api.renderComplete(false);
assert.doesNotMatch(root.innerHTML, /starting-stock/);
assert.match(root.innerHTML, /<a class='primary' href='[^']*\/camera'>Open Cameras/);
"""
    )


def test_the_room_picker_names_the_building_when_rooms_span_more_than_one() -> None:
    _run_setup_js_test(
        r"""
const split = api.roomOptions([
  {id: 'r1', name: 'Supply', building_name: 'North wing'},
  {id: 'r2', name: 'Supply', building_name: 'South wing'},
  {id: 'r3', name: 'Pantry', building_name: null},
], 'r2');
assert.match(split, /<option value='r1' data-room-name='Supply'>North wing · Supply<\/option>/);
assert.match(split, /value='r2' selected data-room-name='Supply'>South wing · Supply<\/option>/);
assert.match(split, /<option value='r3' data-room-name='Pantry'>Pantry<\/option>/);

const one = api.roomOptions([
  {id: 'r1', name: 'Supply', building_name: 'Main building'},
  {id: 'r2', name: 'Pantry', building_name: 'Main building'},
]);
assert.match(one, />Supply<\/option>/);
assert.doesNotMatch(one, /Main building/);

// An older server sends no building: the picker reads as before.
assert.match(api.roomOptions([{id: 'r1', name: 'Supply'}]), />Supply<\/option>/);
"""
    )


_COMPLETE_HASH_PRELUDE = r"""
function b64url(value) {
  return btoa(JSON.stringify(value))
    .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
function decodeB64url(value) {
  const normalized = value.replaceAll('-', '+').replaceAll('_', '/');
  const bytes = Uint8Array.from(atob(normalized), (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}
sessionStorage.setItem('procuremate-camera-setup-session', 'session-1');
sessionStorage.setItem(
  'procuremate-camera-setup-data',
  JSON.stringify({ cameras: [], rooms: [] })
);
window.location.hash = '#complete=' + b64url({
  key: 'local-1',
  camera_id: 'cloud-1',
  monitoring_box: { x: 0.2, y: 0.25, width: 0.5, height: 0.4 }
});
"""


@pytest.mark.parametrize("pending_path", ["/connect", "/state"])
@pytest.mark.parametrize("event", ["focus", "pageshow"])
def test_focus_cannot_replace_a_pending_camera_save(pending_path: str, event: str) -> None:
    _run_setup_js_test(
        _COMPLETE_HASH_PRELUDE
        + f"const pendingPath = {json.dumps(pending_path)}; const event = {json.dumps(event)};"
        + r"""
(async () => {
  sessionStorage.setItem('procuremate-camera-agent-id', 'agent-1');
  sessionStorage.setItem('procuremate-camera-setup-refreshed-at', String(Date.now() - 31000));
  let release;
  let started;
  const requestStarted = new Promise(resolve => { started = resolve; });
  const requests = [];
  globalThis.fetch = async (path) => {
    requests.push(path);
    if (path === pendingPath) await new Promise(resolve => { release = resolve; started(); });
    return {ok:true, json:async () => path === '/connect'
      ? {ok:true} : {agent_id:'agent-1', cameras:[]}};
  };

  const saving = api.initialize();
  await requestStarted;
  __test.windowListeners[event]({persisted:true});
  assert.equal(window.location.href, '', 'Focus must not replace an in-flight save');
  release();
  await saving;

  assert.deepEqual(requests, ['/connect', '/state', '/setup-check/start']);
  assert.match(root.innerHTML, /Last step: take one item off the shelf/);
  __test.windowListeners[event]({persisted:true});
  assert.equal(window.location.href, '', 'Focus must preserve the completion receipt');
})()
"""
    )


@pytest.mark.parametrize(
    "render", ["renderComplete(false)", "renderPaused()", "renderError('retry')"]
)
def test_focus_preserves_terminal_setup_screens(render: str) -> None:
    _run_setup_js_test(
        r"""
  sessionStorage.setItem('procuremate-camera-setup-session', 'session-1');
  api.renderState({agent_id:'agent', cameras:[]}, {cameras:[], rooms:[]}, 'session-1');
"""
        + f"  api.{render};"
        + r"""
  const receipt = root.innerHTML;
  __test.windowListeners.focus();
  __test.windowListeners.pageshow({persisted:true});
  assert.equal(window.location.href, '');
  assert.equal(root.innerHTML, receipt);
"""
    )


def test_setup_app_pauses_the_cloud_camera_when_the_local_commit_fails() -> None:
    _run_setup_js_test(
        _COMPLETE_HASH_PRELUDE
        + r"""
(async function () {
  globalThis.fetch = async function (path) {
    if (path === '/connect') {
      return { ok: false, json: async () => ({ ok: false, error: 'keychain_error' }) };
    }
    if (path === '/state') {
      return {
        ok: true,
        json: async () => ({
          agent_id: 'agent-1',
          cameras: [{ key: 'local-1', connected: false }]
        })
      };
    }
    throw new Error('unexpected fetch ' + path);
  };

  await api.initialize();

  assert.match(
    window.location.href,
    /^https:\/\/example\.test\/camera\/connect\?pause=/
  );
  const payload = decodeB64url(
    decodeURIComponent(window.location.href.split('?pause=')[1])
  );
  assert.deepEqual(payload, {
    agent_id: 'agent-1',
    camera_id: 'cloud-1',
    key: 'local-1'
  });
})()
"""
    )


def test_setup_app_treats_an_already_persisted_camera_as_complete() -> None:
    _run_setup_js_test(
        _COMPLETE_HASH_PRELUDE
        + r"""
(async function () {
  globalThis.fetch = async function (path) {
    if (path === '/connect') {
      return { ok: false, json: async () => ({ ok: false, error: 'lost_response' }) };
    }
    if (path === '/state') {
      return {
        ok: true,
        json: async () => ({
          agent_id: 'agent-1',
          cameras: [{ key: 'local-1', connected: true, monitoring_configured: true }]
        })
      };
    }
    throw new Error('unexpected fetch ' + path);
  };

  await api.initialize();

  assert.equal(window.location.href, '', 'must not navigate to the pause leg');
  assert.match(root.innerHTML, /Camera setup saved/);
  assert.doesNotMatch(root.innerHTML, /Set up another camera/);
})()
"""
    )


def test_setup_app_renders_a_truthful_paused_state_with_a_retry_action() -> None:
    _run_setup_js_test(
        r"""
(async function () {
  sessionStorage.setItem('procuremate-camera-setup-session', 'session-1');
  window.location.hash = '#paused=local-1';

  await api.initialize();

  assert.match(root.innerHTML, /Setup didn&#039;t finish/);
  assert.match(root.innerHTML, /paused in ProcureMate/);
  assert.match(root.innerHTML, /camera login is saved/);
  assert.match(root.innerHTML, /href='\/setup'>Try again/);
  assert.equal(window.location.href, '');
})()
"""
    )


def test_setup_app_offers_setting_up_another_camera_after_completion() -> None:
    _run_setup_js_test(
        _COMPLETE_HASH_PRELUDE
        + r"""
(async function () {
  globalThis.fetch = async function (path) {
    if (path === '/connect') {
      return { ok: true, json: async () => ({ ok: true }) };
    }
    if (path === '/state') {
      return {
        ok: true,
        json: async () => ({
          agent_id: 'agent-1',
          cameras: [
            { key: 'local-1', connected: true, monitoring_configured: true },
            { key: 'local-2', ip: '10.0.0.12', connected: false }
          ]
        })
      };
    }
    throw new Error('unexpected fetch ' + path);
  };

  await api.initialize();

  assert.match(root.innerHTML, /Camera setup saved/);
  assert.match(root.innerHTML, /href='\/setup'>Set up another camera/);
  assert.match(root.innerHTML, /Open Cameras/);
})()
"""
    )


def test_setup_app_completion_skips_cameras_owned_by_another_helper() -> None:
    _run_setup_js_test(
        _COMPLETE_HASH_PRELUDE
        + r"""
(async function () {
  sessionStorage.setItem(
    'procuremate-camera-setup-data',
    JSON.stringify({
      cameras: [],
      rooms: [],
      other_cameras: [{ ip_address: '10.0.0.12', mac_address: null, owner_online: true }]
    })
  );
  globalThis.fetch = async function (path) {
    if (path === '/connect') {
      return { ok: true, json: async () => ({ ok: true }) };
    }
    if (path === '/state') {
      return {
        ok: true,
        json: async () => ({
          agent_id: 'agent-1',
          cameras: [
            { key: 'local-1', connected: true, monitoring_configured: true },
            { key: 'local-2', ip: '10.0.0.12', connected: false }
          ]
        })
      };
    }
    throw new Error('unexpected fetch ' + path);
  };

  await api.initialize();

  assert.match(root.innerHTML, /Camera setup saved/);
  assert.doesNotMatch(root.innerHTML, /Set up another camera/);
})()
"""
    )


def test_setup_app_completion_skips_cameras_dismissed_on_the_cameras_page() -> None:
    _run_setup_js_test(
        _COMPLETE_HASH_PRELUDE
        + r"""
(async function () {
  sessionStorage.setItem(
    'procuremate-camera-setup-data',
    JSON.stringify({
      cameras: [{ id: 'cloud-2', device_info: { agent_identity: 'local-2' }, dismissed: true }],
      rooms: []
    })
  );
  globalThis.fetch = async function (path) {
    if (path === '/connect') {
      return { ok: true, json: async () => ({ ok: true }) };
    }
    if (path === '/state') {
      return {
        ok: true,
        json: async () => ({
          agent_id: 'agent-1',
          cameras: [
            { key: 'local-1', connected: true, monitoring_configured: true },
            { key: 'local-2', connected: false }
          ]
        })
      };
    }
    throw new Error('unexpected fetch ' + path);
  };

  await api.initialize();

  assert.match(root.innerHTML, /Camera setup saved/);
  assert.doesNotMatch(root.innerHTML, /Set up another camera/);
})()
"""
    )


def test_login_rejection_shows_actionable_guidance_and_allows_retry() -> None:
    _run_setup_js_test(r"""
(async function () {
  globalThis.fetch = async function () {
    return { ok: true, json: async () => ({ ok: false, error: 'camera_login_unavailable' }) };
  };
  const form = __test.submitLogin();
  assert.equal(form.button.disabled, true);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.match(form.error.textContent, /Camera Account/);
  assert.equal(form.button.disabled, false);
  assert.equal(__test.timeouts.size, 0);
})();
""")


@pytest.mark.parametrize("phase", ["credentials", "state", "response_body"])
def test_login_recovers_when_connection_or_state_refresh_stalls(phase: str) -> None:
    _run_setup_js_test(
        "const stalledPhase = "
        + json.dumps(phase)
        + ";"
        + r"""
(async function () {
  const calls = [];
  const stalled = (signal) => new Promise((resolve, reject) => {
    if (signal) signal.addEventListener('abort', () => {
      const error = new Error('aborted'); error.name = 'AbortError'; reject(error);
    });
  });
  globalThis.fetch = function (path, options) {
    calls.push(path);
    if (stalledPhase === 'response_body') {
      return Promise.resolve({ ok: true, json: () => stalled(options.signal) });
    }
    if (stalledPhase === 'state' && path === '/credentials') {
      return Promise.resolve({ ok: true, json: async () => ({ ok: true }) });
    }
    return stalled(options.signal);
  };
  const form = __test.submitLogin();
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(form.button.disabled, true);
  if (stalledPhase === 'state') assert.deepEqual(calls, ['/credentials', '/state']);
  assert.equal(__test.runNextTimeout(), true);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(form.button.disabled, false);
  assert.match(form.error.textContent, /took too long/);
  assert.equal(__test.timeouts.size, 0);
})();
"""
    )


def test_setup_matches_an_adopted_camera_discovered_by_ip() -> None:
    _run_setup_js_test(
        r"""
const local = { key: 'ip:10.0.0.20', ip: '10.0.0.20', connected: false };
const camera = {
  id: 'cloud-1', label: 'Supply cabinet', ip_address: '10.0.0.20',
  mac_address: 'AA:BB:CC:DD:EE:FF',
  device_info: { agent_identity: 'onvif:stable-camera' }
};
const state = { paired: true, agent_id: 'agent-1', cameras: [local] };
api.renderState(state, { cameras: [camera], rooms: [] }, 'session');
assert.match(root.innerHTML, /login-form/);
assert.doesNotMatch(root.innerHTML, /Preparing this camera/);
const ambiguous = {
  ...camera, id: 'cloud-2', device_info: { agent_identity: 'onvif:another-camera' }
};
api.renderState(state, { cameras: [camera, ambiguous], rooms: [] }, 'session');
assert.doesNotMatch(root.innerHTML, /login-form/);
assert.match(root.innerHTML, /Preparing this camera/);
"""
    )


def test_paused_saved_camera_offers_its_login_after_monitoring_config_is_cleared() -> None:
    _run_setup_js_test(r"""
const local = {key:'local-1', connected:true, monitoring_configured:false};
const cloud = {id:'cloud-1', status:'paused', room_id:'room-1',
  monitoring_box:{x:.2, y:.2, width:.5, height:.6}};
const setup = {cameras:[cloud], rooms:[{id:'room-1', name:'Pantry'}]};
const card = api.cameraCard(local, cloud, setup, 'session', 'agent');
assert.match(card, /Setup saved/);
assert.match(card, /Check live view/);
assert.match(card, /Edit watched area/);
assert.doesNotMatch(card, /login-form|Start watching|Connected and monitoring/);

// A local connection alone must not restore a removed or incomplete assignment.
for (const changed of [
  {...cloud, dismissed:true}, {...cloud, room_id:null},
  {...cloud, room_id:'other-room'}, {...cloud, monitoring_box:null},
  {...cloud, monitoring_box:{x:0, y:0, width:1, height:1}},
  {...cloud, status:'discovered'}
]) {
  const incomplete = api.cameraCard(local, changed, setup, 'session', 'agent');
  assert.doesNotMatch(incomplete, /Setup saved|Edit watched area|Check live view/);
}
const disconnected = api.cameraCard({...local, connected:false}, cloud, setup, 'session', 'agent');
assert.doesNotMatch(disconnected, /Setup saved|Edit watched area|Check live view/);
const viewer = api.cameraCard({...local, view_only:true, view_authorized:true},
  cloud, setup, 'session', 'agent');
assert.match(viewer, /View only on this computer/);
assert.doesNotMatch(viewer, /Setup saved|Edit watched area|Start watching/);
""")


def test_saved_area_can_be_edited_or_canceled_without_repeating_setup() -> None:
    _run_setup_js_test(
        r"""
const local = { key: 'local-1', connected: true, monitoring_configured: true, preview_ready: true };
const box = { x: .2, y: .2, width: .5, height: .6 };
const cloud = { id: 'cloud-1', status: 'active', monitoring_box: box, room_id: 'room-1' };
const setup = { cameras: [cloud], rooms: [] };
let card = api.cameraCard(local, cloud, setup, 'session', 'agent');
assert.match(card, /Edit watched area/);
api.beginAreaEdit(local.key, cloud);
assert.deepEqual(JSON.parse(JSON.stringify(api.storedAreaChoice(local.key))), box);
card = api.cameraCard(local, cloud, setup, 'session', 'agent');
assert.match(card, /data-area-key='local-1'/);
assert.match(card, /Save watched area/);
assert.match(card, /stock to watch, ends included/);
assert.match(card, /hands and product labels clearly visible/);
assert.doesNotMatch(card, /data-area-readonly|login-form|name='room_id'|name='privacy'/);
api.rememberAreaChoice(local.key, { x: .1, y: .1, width: .7, height: .7 });
api.cancelAreaEdit(local.key);
card = api.cameraCard(local, cloud, setup, 'session', 'agent');
assert.match(card, /data-area-readonly/);
assert.equal(api.storedAreaChoice(local.key), null);
api.beginAreaEdit(local.key, cloud);
card = api.cameraCard(local, { ...cloud, status: 'paused' }, setup, 'session', 'agent');
assert.match(card, /Save watched area/);
assert.match(card, /stays paused/);
"""
    )


@pytest.mark.parametrize("status", ["active", "paused"])
def test_edit_area_opens_saved_preview_without_camera_activation(status: str) -> None:
    _run_setup_js_test(
        f"const status = {json.dumps(status)};\n"
        + r"""
(async function () {
  sessionStorage.setItem('procuremate-camera-setup-session', 'session-1');
  sessionStorage.setItem('procuremate-camera-setup-data', JSON.stringify({
    cameras: [{ id: 'cloud-1', device_info: { agent_identity: 'local-1' }, status,
      room_id: 'room-1', monitoring_box: { x: 0.2, y: 0.25, width: 0.5, height: 0.4 } }],
    rooms: [{ id: 'room-1', name: 'Pantry' }]
  }));
  const calls = [];
  globalThis.fetch = async function (path, options) {
    calls.push(path);
    assert.equal(options.headers['X-Bridge-Session'], 'session-1');
    if (path === '/preview/start') {
      assert.deepEqual(JSON.parse(options.body), { key: 'local-1' });
      return { ok: true, json: async () => ({ ok: true }) };
    }
    if (path === '/state') return { ok: true, json: async () => ({ paired: true,
      agent_id: 'agent-1', cameras: [{ key: 'local-1', connected: true,
        monitoring_configured: status === 'active', preview_ready: true }] }) };
    throw new Error('unexpected write: ' + path);
  };
  const error = { textContent: '' };
  const card = { dataset: { key: 'local-1' }, querySelector: () => error };
  const button = { disabled: false, closest: () => card };
  __test.listeners.click({ target: {
    closest: (selector) => selector === '.edit-area-button' ? button : null
  } });
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
  assert.deepEqual(calls, ['/preview/start', '/state']);
  assert.equal(button.disabled, false);
  assert.equal(error.textContent, '');
  assert.match(root.innerHTML, /data-preview-key='local-1'/);
  assert.match(root.innerHTML, /Save watched area/);
  if (status === 'paused') assert.match(root.innerHTML, /This camera stays paused/);
  assert.doesNotMatch(root.innerHTML, /data-area-readonly/);
  if (status === 'active') {
    assert.match(root.innerHTML, /href='https:\/\/example.test\/camera'>Continue to Cameras/);
  }
})()
"""
    )


def test_area_save_return_refreshes_outline_without_reconnecting() -> None:
    _run_setup_js_test(
        r"""
(async function () {
  const box = { x: .1, y: .2, width: .7, height: .6 };
  const cloud = { id: 'cloud-1', device_info: { agent_identity: 'local-1' }, status: 'active',
    monitoring_box: { x: .1, y: .1, width: .2, height: .2 } };
  sessionStorage.setItem('procuremate-camera-setup-session', 'session-1');
  sessionStorage.setItem('procuremate-camera-setup-data',
    JSON.stringify({ cameras: [cloud], rooms: [] }));
  window.location.hash = '#area_saved=' + btoa(JSON.stringify({
    camera_id: cloud.id, key: 'local-1', monitoring_box: box
  }));
  const calls = [];
  globalThis.fetch = async function (path) {
    calls.push(path);
    assert.equal(path, '/state');
    return { ok: true, json: async () => ({ cameras: [
      { key: 'local-1', connected: true, monitoring_configured: true }
    ] }) };
  };
  await api.initialize();
  const saved = JSON.parse(sessionStorage.getItem('procuremate-camera-setup-data'));
  assert.deepEqual(saved.cameras[0].monitoring_box, box);
  assert.deepEqual(calls, ['/state']);
  assert.equal(api.storedAreaChoice('local-1'), null);
})()
"""
    )


def test_reconnect_handoff_requires_preview_confirmation() -> None:
    _run_setup_js_test(r"""
(async () => {
  const saved = {id:'saved', label:'Pantry', room_name:'Pantry', status:'paused',
    ip_address:'192.168.1.2', reconnect_allowed:true,
    reconnect_snapshot:{ip_address:'192.168.1.2'}};
  const candidate = {id:'candidate', status:'discovered', room_id:null,
    reconnect_snapshot:{ip_address:'192.168.1.9'}};
  const setup = {cameras:[saved,candidate],rooms:[],reconnect_token:'intent'};
  const local = {key:'ip:192.168.1.9', ip:'192.168.1.9', preview_ready:true};
  assert.match(api.cameraCard(local,candidate,setup,'session','agent'), /This is the same camera/);
  assert.doesNotMatch(api.cameraCard({...local,preview_ready:false},candidate,setup,'session','agent'),
    /reconnect-camera-button/);
  sessionStorage.setItem('procuremate-camera-setup-data',JSON.stringify(setup));
  sessionStorage.setItem('procuremate-camera-agent-id','agent');
  sessionStorage.setItem('procuremate-camera-setup-session','session');
  const target = {ip:'192.168.1.9',identity_key:local.key};
  globalThis.fetch = async (path, options) => {
    assert.equal(path,'/reconnect/prepare');
    assert.equal(options.headers['X-Bridge-Session'],'session');
    assert.deepEqual(JSON.parse(options.body),{key:local.key});
    return {ok:true,json:async()=>({ok:true,local_connection:target})};
  };
  const card = {dataset:{key:local.key,cameraId:'candidate'},querySelector(selector){
    return selector.includes('reconnect_camera_id') ? {value:'saved'} : {textContent:''};
  }};
  const button = {disabled:false,closest(){return card;}};
  __test.listeners.click({target:{closest(selector){
    return selector === '.reconnect-camera-button' ? button : null;
  }}});
  await new Promise(resolve=>setTimeout(resolve,0));
  const url = new URL(window.location.href);
  const encoded = url.searchParams.get('reconnect').replace(/-/g,'+').replace(/_/g,'/');
  const command = JSON.parse(atob(encoded));
  assert.equal(command.saved_camera_id,'saved');
  assert.equal(command.candidate_camera_id,'candidate');
  assert.equal(command.token,'intent');
  assert.deepEqual(command.local_connection,target);
  assert.equal(command.expected_saved.ip_address,'192.168.1.2');
  assert.ok(command.request_id);
  assert.equal(button.disabled,true);
})();
""")


@pytest.mark.parametrize("paired", [False, True])
@pytest.mark.parametrize("desktop_managed", [False, True])
def test_setup_privacy_note_names_cloud_clips_before_and_after_linking(
    paired: bool, desktop_managed: bool
) -> None:
    page = _setup_page_html(
        {"paired": paired, "agent_id": "agent-1", "pairing_url": "https://example.test/pair"},
        desktop_managed=desktop_managed,
    )
    assert _SETUP_PRIVACY_NOTE in page
    assert "live previews stay on this computer" not in page
    assert _SETUP_PRIVACY_NOTE.encode("utf-8") in _SETUP_JS
    assert b"live previews stay on this computer" not in _SETUP_JS


_CHECK_PRELUDE = r"""
sessionStorage.setItem('procuremate-camera-setup-session', 'session');
sessionStorage.setItem('procuremate-camera-setup-data', JSON.stringify({
  cameras:[{id:'cloud', device_info:{agent_identity:'local'}, status:'active'}], rooms:[]
}));
const calls = [];
let answer = {ok:true, verdict:'waiting', reason:null, elapsed_s:0, fault:null};
globalThis.fetch = async (path, options) => {
  calls.push({path, body:options.body && JSON.parse(options.body)});
  return {ok:true, status:200, json:async () => path === '/setup-check/start' ? {ok:true} : answer};
};
async function tick() { __test.runNextTimeout(); for(let i=0;i<30;i++) await Promise.resolve(); }
function clickCheck(action) {
  __test.listeners.click({target:{closest:selector => selector === '[data-check-action]'
    ? {dataset:{checkAction:action}} : null}});
}
"""


def test_setup_check_seen_stops_polling_and_offers_completion():
    _run_setup_js_test(
        _CHECK_PRELUDE
        + r"""
(async () => {
  await api.renderCheck('local', 'cloud', true);
  assert.match(root.innerHTML, /Last step: take one item off the shelf/);
  assert.match(root.innerHTML, /role='status'/);
  assert.deepEqual(calls, [{path:'/setup-check/start', body:{camera_id:'cloud'}}]);
  assert.equal([...__test.timeouts.values()][0].milliseconds, 1500);
  answer.verdict = 'seen';
  await tick();
  assert.match(root.innerHTML, /It works.*Needs review/);
  assert.match(root.innerHTML, /class='primary' href='[^']*\/cloud\/starting-stock'>Count what/);
  assert.match(root.innerHTML, /Open Cameras/);
  assert.match(root.innerHTML, /Set up another camera/);
  assert.doesNotMatch(root.innerHTML, /style=/);
  assert.equal(__test.timeouts.size, 0);
})();
"""
    )


@pytest.mark.parametrize("leaving", ["skip", "pagehide", "navigate"])
def test_setup_check_leaving_ignores_late_response(leaving):
    _run_setup_js_test(
        _CHECK_PRELUDE
        + "const leaving = "
        + json.dumps(leaving)
        + ";"
        + r"""
(async () => {
  await api.renderCheck('local', 'cloud', false);
  let finish;
  globalThis.fetch = async () => new Promise(resolve => {finish=resolve;});
  __test.runNextTimeout();
  if(leaving === 'skip') clickCheck('skip');
  else if(leaving === 'pagehide') __test.windowListeners.pagehide();
  else api.navigate(1);
  const html = root.innerHTML;
  finish({ok:true, json:async () => ({ok:true, verdict:'seen'})});
  for(let i=0;i<30;i++) await Promise.resolve();
  if(leaving !== 'navigate') assert.equal(root.innerHTML, html);
  if(leaving === 'skip') {
    assert.match(html, /Camera setup saved/);
    assert.match(html, /You can run this check later from camera setup/);
  }
  assert.equal(__test.timeouts.size, 0);
})();
"""
    )


def test_setup_check_failed_start_and_repeated_missing_check_finish_setup():
    _run_setup_js_test(
        _CHECK_PRELUDE
        + r"""
(async () => {
  globalThis.fetch = async () => ({ok:false, status:503,
    json:async () => ({error:'check_unavailable'})});
  await api.renderCheck('local', 'cloud', false);
  assert.match(root.innerHTML, /Camera setup saved/);
  let starts = 0;
  globalThis.fetch = async path => path === '/setup-check/start'
    ? (starts++, {ok:true, json:async () => ({ok:true})})
    : {ok:false, status:404, json:async () => ({error:'no_check'})};
  await api.renderCheck('local', 'cloud', false);
  await tick();
  assert.equal(starts, 2);
  await tick();
  assert.equal(starts, 2);
  assert.match(root.innerHTML, /Camera setup saved/);
  assert.equal(__test.timeouts.size, 0);
})();
"""
    )


def test_setup_check_copy_retry_and_redraw():
    _run_setup_js_test(
        _CHECK_PRELUDE
        + r"""
(async () => {
  await api.renderCheck('local', 'cloud', false);
  answer = {ok:true, verdict:'read_failed', reason:'ai_credit_exhausted'};
  await tick();
  assert.match(root.innerHTML, /This month’s AI credit is used up/);
  assert.match(root.innerHTML, /Try again/);
  clickCheck('retry');
  for(let i=0;i<30;i++) await Promise.resolve();
  assert.equal(calls.filter(x => x.path === '/setup-check/start').length, 2);
  answer.reason = 'not-listed';
  await tick();
  assert.match(root.innerHTML, /ProcureMate could not read that shelf action/);
  answer = {ok:true, verdict:'not_ready', fault:'<img>Update Desktop'};
  await tick();
  assert.match(root.innerHTML, /&lt;img&gt;Update Desktop/);
  answer = {ok:true, verdict:'not_deep_enough'};
  await tick();
  assert.match(root.innerHTML, /Redraw the shelf area/);
  const box = {x:0.1,y:0.1,width:0.5,height:0.5};
  const setup = {cameras:[{id:'cloud', device_info:{agent_identity:'local'},
    monitoring_box:box, status:'active'}], rooms:[]};
  sessionStorage.setItem('procuremate-camera-setup-data', JSON.stringify(setup));
  globalThis.fetch = async path => {
    calls.push({path});
    return {ok:true, json:async () => path === '/state'
      ? {agent_id:'ag', cameras:[{key:'local', connected:true,
        monitoring_configured:true, preview_ready:true}]}
      : {ok:true}};
  };
  clickCheck('redraw');
  for(let i=0;i<70;i++) await Promise.resolve();
  assert.deepEqual(JSON.parse(sessionStorage.getItem('procuremate-camera-check-return')),
    {key:'local',camera_id:'cloud'});
  assert.match(root.innerHTML, /Edit watched area/);
  assert.ok(calls.some(x => x.path === '/preview/start'));
})();
"""
    )


@pytest.mark.parametrize("matches", [True, False])
def test_area_saved_returns_to_only_the_matching_setup_check(matches):
    _run_setup_js_test(
        _CHECK_PRELUDE
        + "const matches = "
        + json.dumps(matches)
        + ";"
        + r"""
(async () => {
  const box = {x:0.1,y:0.1,width:0.5,height:0.5};
  sessionStorage.setItem('procuremate-camera-check-return',
    JSON.stringify({key:'local',camera_id:matches?'cloud':'other'}));
  window.location.hash = '#area_saved=' + btoa(JSON.stringify(
    {key:'local',camera_id:'cloud',monitoring_box:box}));
  globalThis.fetch = async (path, options) => {
    calls.push({path});
    return {ok:true, json:async () => path === '/state' ? {cameras:[]} : {ok:true}};
  };
  await api.initialize();
  assert.equal(calls.some(x => x.path === '/setup-check/start'), matches);
  if(matches) {
    assert.match(root.innerHTML, /Last step: take one item/);
    assert.equal(sessionStorage.getItem('procuremate-camera-check-return'), null);
  } else assert.equal(calls[0].path, '/state');
})();
"""
    )


def test_complete_saves_local_cloud_snapshot_and_starts_check():
    _run_setup_js_test(
        _CHECK_PRELUDE
        + r"""
(async () => {
  const box = {x:0.1,y:0.1,width:0.5,height:0.5};
  window.location.hash = '#complete=' + btoa(JSON.stringify(
    {key:'local',camera_id:'cloud',monitoring_box:box}));
  await api.initialize();
  assert.match(root.innerHTML, /Last step: take one item off the shelf/);
  const saved = JSON.parse(sessionStorage.getItem('procuremate-camera-setup-data')).cameras[0];
  assert.deepEqual(saved.monitoring_box, box);
  assert.equal(saved.status, 'active');
  assert.equal(calls.filter(x => x.path === '/setup-check/start').length, 1);
})();
"""
    )


def test_saved_camera_offers_check_only_when_active_and_counting():
    _run_setup_js_test(r"""
const local = {key:'local', connected:true, monitoring_configured:true};
for (const status of ['active', 'paused']) {
  const html = api.cameraCard(local, {id:'cloud', status}, {rooms:[]}, 'session', 'ag');
  assert.equal(html.includes('Try a shelf action'), status === 'active');
}
const html = api.cameraCard({...local, view_only:true, view_authorized:true},
  {id:'cloud', status:'active'}, {rooms:[]}, 'session', 'ag');
assert.doesNotMatch(html, /Try a shelf action/);
""")


def test_setup_check_expiry_and_pending_start_never_prevent_skip():
    _run_setup_js_test(
        _CHECK_PRELUDE
        + r"""
(async () => {
  await api.renderCheck('local', 'cloud', false);
  answer.verdict = 'expired';
  await tick();
  assert.match(root.innerHTML, /check stopped after 10 minutes/);
  assert.match(root.innerHTML, /Try again/);
  assert.equal(__test.timeouts.size, 0);
  let finish;
  globalThis.fetch = () => new Promise(resolve => {finish=resolve;});
  const starting = api.renderCheck('local', 'cloud', false);
  clickCheck('skip');
  finish({ok:true, json:async () => ({ok:true})});
  await starting;
  assert.match(root.innerHTML, /Camera setup saved/);
  assert.equal(__test.timeouts.size, 0);
})();
"""
    )


def test_desktop_check_copy_and_markup_use_existing_classes():
    from procuremate_agent.bridge.server import _DESKTOP_SETUP_JS

    check = (
        _DESKTOP_SETUP_JS.decode()
        .split("async function renderCheck", 1)[1]
        .split("function renderPaused", 1)[0]
    )
    assert "Camera Helper" not in check
    assert "style=" not in check
    assert "class='completion-actions'" in check


def test_unchanged_check_poll_preserves_keyboard_focus_in_actions():
    _run_setup_js_test(
        _CHECK_PRELUDE
        + r"""
(async () => {
  await api.renderCheck('local', 'cloud', false);
  await tick();
  let writes = 0;
  let html = root.innerHTML;
  Object.defineProperty(root, 'innerHTML', {
    get() {return html;}, set(value) {writes++; html=value;}
  });
  await tick();
  assert.equal(writes, 0, 'An unchanged poll must not replace focused buttons');
})();
"""
    )


def test_stop_viewing_is_available_with_and_without_current_preview_grant():
    _run_setup_js_test(r"""
for (const authorized of [false, true]) {
  const html = api.cameraCard({key:'shared', view_only:true, view_authorized:authorized},
    null, {other_cameras:[]}, 'session', 'viewer');
  assert.match(html, /Stop viewing here/);
  assert.match(html, /Disconnect runtime/);
  assert.doesNotMatch(html, /Start watching/);
}
for (const online of [true, false, undefined]) {
  const html = api.cameraCard({key:'local', mac:'02:00:00:00:00:04'}, null,
    {other_cameras:[{id:'shared', mac_address:'02:00:00:00:00:04', owner_online:online}]},
    'session', 'viewer');
  assert.equal(html.includes('has not connected recently'), online === false);
}
""")


def test_stop_viewing_posts_authenticated_release_and_reloads_cards():
    _run_setup_js_test(r"""
(async () => {
  sessionStorage.setItem('procuremate-camera-setup-session', 'session');
  const calls = [], error = {textContent:''};
  const card = {dataset:{key:'local'}, querySelector:() => error};
  const button = {disabled:false, closest:() => card};
  globalThis.fetch = async (path, options) => {
    calls.push({path, options});
    return {ok:true, json:async () => path === '/state'
      ? {agent_id:'viewer', paired:true, cameras:[]} : {ok:true}};
  };
  __test.listeners.click({target:{
    closest:selector => selector === '.view-only-release-button' ? button : null
  }});
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.deepEqual(calls.map(call => call.path), ['/view-only/release', '/state']);
  assert.deepEqual(JSON.parse(calls[0].options.body), {key:'local'});
  assert.ok(Object.values(calls[0].options.headers).includes('session'));
})();
""")


def test_view_errors_have_one_shared_message_mapping():
    view_handler = _SETUP_JS.split(b"var viewOnly = event.target", 1)[1].split(
        b"var stopPreview", 1
    )[0]
    assert b"var messages = {" not in view_handler
    for code in (b"camera_view_busy:", b"camera_view_pending_evidence:", b"camera_view_rejected:"):
        assert _SETUP_JS.count(code) == 1
    assert b"release_unavailable:" in _SETUP_JS


def test_requested_camera_opens_its_area_editor_without_another_setup_click() -> None:
    _run_setup_js_test(r"""
(async () => {
  const setup = {edit_camera_id:'chosen', cameras:[
    {id:'other', ip_address:'192.168.1.51', status:'active'},
    {id:'chosen', ip_address:'192.168.1.50', status:'active',
     monitoring_box:{x:.1,y:.1,width:.5,height:.5}}
  ], rooms:[]};
  sessionStorage.setItem('procuremate-camera-setup-session', 'session');
  sessionStorage.setItem('procuremate-camera-setup-data', JSON.stringify(setup));
  let preview = false;
  const calls = [];
  globalThis.fetch = async (path) => {
    calls.push(path);
    if (path === '/preview/start') preview = true;
    return {ok:true, json:async () => path === '/state' ? {
      agent_id:'agent', cameras:[
        {key:'ip:192.168.1.51', ip:'192.168.1.51', connected:true, monitoring_configured:true},
        {key:'ip:192.168.1.50', ip:'192.168.1.50', connected:true,
         monitoring_configured:true, preview_ready:preview}
      ]
    } : {ok:true}};
  };
  await api.initialize();
  assert.ok(calls.includes('/preview/start'));
  assert.match(root.innerHTML, /<h2>Edit watched area<\/h2>/);
  assert.match(root.innerHTML, /data-camera-id='chosen'/);
  assert.equal(api.storedAreaChoice('ip:192.168.1.50').width, .5);
})();
""")


def test_direct_area_edit_refuses_a_camera_owned_by_another_computer() -> None:
    _run_setup_js_test(r"""
(async () => {
  sessionStorage.setItem('procuremate-camera-setup-session', 'session');
  sessionStorage.setItem('procuremate-camera-setup-data', JSON.stringify({
    edit_camera_id:'other',
    cameras:[{id:'other', ip_address:'192.168.1.50', status:'active'}], rooms:[]
  }));
  const calls=[];
  globalThis.fetch=async path=>{
    calls.push(path);
    return {ok:true,json:async()=>({agent_id:'viewer',cameras:[{
      key:'ip:192.168.1.50',ip:'192.168.1.50',view_only:true,preview_ready:true
    }]})};
  };
  await assert.rejects(api.initialize(), /not available to edit on this computer/);
  assert.deepEqual(calls,['/state']);
  assert.equal(api.storedAreaChoice('ip:192.168.1.50'), null);
})();
""")


def test_area_editor_only_enlarges_after_an_explicit_click() -> None:
    _run_setup_js_test(r"""
const local = {key:'local', connected:true, preview_ready:true, monitoring_configured:true};
const cloud = {id:'camera', status:'active', monitoring_box:{x:.1,y:.1,width:.5,height:.5}};
api.beginAreaEdit(local.key, cloud);
let markup = api.cameraCard(local, cloud, {rooms:[]}, 'session', 'agent');
assert.doesNotMatch(markup, /is-enlarged/);
assert.match(markup, /aria-expanded='false'>Enlarge/);
const classes = new Set();
const frame = {classList:{toggle(name,on){if(on)classes.add(name);else classes.delete(name)}}};
const card = {dataset:{key:local.key},querySelector:()=>frame};
const button = {closest:()=>card,setAttribute(){},textContent:''};
function click(){__test.listeners.click({target:{closest:selector=>
  selector === '.area-size-button' ? button : null}})}
click();
assert.ok(classes.has('is-enlarged'));
assert.equal(button.textContent, 'Normal size');
markup = api.cameraCard(local, cloud, {rooms:[]}, 'session', 'agent');
assert.match(markup, /class='area-frame is-enlarged'/);
click();
assert.ok(!classes.has('is-enlarged'));
assert.equal(button.textContent, 'Enlarge');
assert.equal(window.location.href, '');
""")
