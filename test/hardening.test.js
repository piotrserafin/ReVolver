'use strict';
// Security audit #4 (no secrets in logs), #5 (input checks), #10 (refresh parsing).

var test = require('node:test');
var assert = require('node:assert');
var h = require('./harness');

var VIN = 'YV1ABCDEFGH123456';
var JWT = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln';

function expired(extra) {
  return h.loggedIn(Object.assign({ revolver_vin: VIN, revolver_expires_at: '0' }, extra));
}

function results(s) {
  return s.sent.filter(function (m) { return 'COMMAND_RESULT' in m; }).map(function (m) { return m.COMMAND_RESULT; });
}

function posts(s) {
  return s.reqs.filter(function (r) { return r.method === 'POST' && r.url.indexOf('api.volvocars.com') !== -1; });
}

// #10
test('refresh 200 with a broken body: status not stuck, tokens kept', function () {
  var s = h.load({ store: expired(), handler: function (x) { return x.method === 'POST' ? [200, '<html>'] : [200, '{"data":{}}']; } });
  return s.fire('ready').then(function () {
    var statuses = s.sent.filter(function (m) { return 'STATUS_MSG' in m; }).map(function (m) { return m.STATUS_MSG; });
    assert.strictEqual(statuses[0], 'Refreshing...');
    assert.ok(statuses.length > 1, 'status stayed on Refreshing...');
    assert.strictEqual(s.store.revolver_access_token, 'OLD');
    assert.strictEqual(s.store.revolver_refresh_token, 'RT1');
  });
});

test('refresh 200 without access_token: nothing stored as "undefined"', function () {
  var s = h.load({ store: expired(), handler: function (x) { return x.method === 'POST' ? [200, '{"expires_in":300}'] : [200, '{"data":{}}']; } });
  return s.fire('ready').then(function () {
    assert.strictEqual(s.store.revolver_access_token, 'OLD');
  });
});

// #4
test('logs never contain tokens or the VIN', function () {
  var s = h.load({
    store: expired({ revolver_commands: JSON.stringify(['lock']) }),
    handler: function (x) {
      if (x.url.indexOf('lambda') !== -1) return [200, JSON.stringify({ access_token: JWT, refresh_token: 'RT2', expires_in: 300, vcc_api_key: 'K' })];
      return x.method === 'POST' ? [500, '{"error":"boom ' + VIN + '"}'] : [200, '{"data":{}}'];
    }
  });
  return s.fire('ready')
    .then(function () { return s.fire('appmessage', { payload: { COMMAND: 'lock' } }); })
    .then(function () {
      var all = s.logs.join('\n');
      assert.ok(all.indexOf(VIN.slice(-4)) === -1, all); // no VIN, not even part of it
      assert.ok(all.indexOf(JWT) === -1, all);
      assert.ok(all.indexOf('RT2') === -1, all);
      assert.ok(s.logs.length > 0, 'no logs captured');
    });
});

// #5: commands
test('unknown or malformed commands never reach Volvo', function () {
  var s = h.load({ store: h.loggedIn({ revolver_vin: VIN }) });
  var bad = ['unlock/../../x', 'lock:1', 'engine-start:999', 'engine-start:abc', 'engine-start', 'toString'];
  return bad.reduce(function (p, cmd) {
    return p.then(function () { return s.fire('appmessage', { payload: { COMMAND: cmd } }); });
  }, Promise.resolve()).then(function () {
    assert.strictEqual(posts(s).length, 0, JSON.stringify(posts(s)));
    assert.strictEqual(results(s).length, bad.length);
    results(s).forEach(function (r) { assert.strictEqual(r, '-Not supported'); });
  });
});

test('engine start sends the minutes; VIN is URL-encoded', function () {
  var s = h.load({ store: h.loggedIn({ revolver_vin: VIN }) });
  return s.fire('appmessage', { payload: { COMMAND: 'engine-start:10' } }).then(function () {
    var p = posts(s);
    assert.strictEqual(p.length, 1);
    assert.strictEqual(p[0].url, 'https://api.volvocars.com/connected-vehicle/v2/vehicles/' + VIN + '/commands/engine-start');
    assert.deepStrictEqual(JSON.parse(p[0].body), { runtimeMinutes: 10 });
  });
});

// #5: settings
function closeSettings(s, response, settings) {
  if (settings) s.setSettings(settings);
  s.sent.length = 0;
  return s.fire('webviewclosed', { response: response }, 6);
}

test('VIN from settings: normalized, invalid one rejected', function () {
  var s = h.load({ store: h.loggedIn() });
  return closeSettings(s, 'x', { VIN: { value: ' yv1abcdefgh123456 ' } }).then(function () {
    assert.strictEqual(s.store.revolver_vin, VIN);
    return closeSettings(s, 'x', { VIN: { value: 'VIN/../x' } });
  }).then(function () {
    assert.strictEqual(s.store.revolver_vin, VIN);
    assert.deepStrictEqual(results(s), ['-Invalid VIN']);
  });
});

test('unknown quick action turns Quick Launch off', function () {
  var s = h.load({ store: h.loggedIn() });
  return closeSettings(s, 'x', { QUICK_ACTION: { value: 'unlock' } }).then(function () {
    assert.ok(s.sent.some(function (m) { return m.QUICK_ACTION === 'none'; }), JSON.stringify(s.sent));
    return closeSettings(s, 'x', { QUICK_ACTION: { value: 'engine-start:10' } });
  }).then(function () {
    assert.ok(s.sent.some(function (m) { return m.QUICK_ACTION === 'engine-start:10'; }), JSON.stringify(s.sent));
  });
});

test('malformed % in the settings response does not break the handler', function () {
  var s = h.load({ store: h.loggedIn() });
  return closeSettings(s, '%E0%A4%A', { VIBRATE: true }).then(function () {
    assert.ok(s.sent.some(function (m) { return m.VIBRATE === 1; }), JSON.stringify(s.sent));
  });
});

// #5: tokens from the settings webview
function loginResponse(token) {
  return encodeURIComponent(JSON.stringify({ ACCESS_TOKEN: token, REFRESH_TOKEN: 'RT9', EXPIRES_IN: 300, VCC_API_KEY: 'K9' }));
}

test('login payload ignored unless the settings page is open', function () {
  var s = h.load({ store: h.loggedIn() });
  return closeSettings(s, loginResponse(JWT)).then(function () {
    assert.strictEqual(s.store.revolver_access_token, 'OLD');
    return s.fire('showConfiguration', undefined, 6);
  }).then(function () {
    return closeSettings(s, loginResponse(JWT));
  }).then(function () {
    assert.strictEqual(s.store.revolver_access_token, JWT);
    assert.strictEqual(s.store.revolver_refresh_token, 'RT9');
  });
});

test('login payload with a malformed token is ignored', function () {
  var s = h.load({ store: h.loggedIn() });
  return s.fire('showConfiguration', undefined, 6).then(function () {
    return closeSettings(s, loginResponse('bad token<script>'));
  }).then(function () {
    assert.strictEqual(s.store.revolver_access_token, 'OLD');
  });
});

test('pair_start with a malformed code: no pairing link', function () {
  var s = h.load({
    store: h.loggedIn(),
    handler: function () { return [200, JSON.stringify({ code: "x' onclick='y", secret: 's', expires_in: 600 })]; }
  });
  return s.fire('showConfiguration', undefined, 6).then(function () {
    assert.ok(!('revolver_pairing' in s.store));
  });
});
