const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { once } = require('node:events');

// 这两个模块都在 import 时拉起重依赖（middleware → models/store），测试里换成假件，
// 只跑真实的路由处理逻辑（mountWxLoginRoutes 里的 /code 处理器）。
const LOGIN_BUFFER = 'LOGIN-BUFFER-XYZ';
class FakeWxLoginService {
    async createQrSession() {
        return {
            session: { cookies: new Map(), uuid: 'uuid', openid: 'openid-value', nickname: 'wechat-nickname', loginBuffer: LOGIN_BUFFER },
            qr: Buffer.from('fake-qr'),
        };
    }
    async poll() { return 'authorized'; }
    async confirm(session) { session.openid = 'openid-value'; session.loginBuffer = LOGIN_BUFFER; return { openid: session.openid, loginBuffer: LOGIN_BUFFER }; }
    async issueCode() { return 'the-login-code'; }
    destroy() {}
}
const servicePath = require.resolve(path.join(__dirname, '../dist/services/wx-login/service'));
require.cache[servicePath] = { id: servicePath, filename: servicePath, loaded: true, exports: { WxLoginService: FakeWxLoginService } };
const middlewarePath = require.resolve(path.join(__dirname, '../dist/controllers/admin/middleware'));
require.cache[middlewarePath] = {
    id: middlewarePath, filename: middlewarePath, loaded: true,
    exports: { createAuthRequired: () => (req, res, next) => next() },
};

const express = require('express');
const { mountWxLoginRoutes } = require('../dist/controllers/admin/wx-login-routes');

test('/code 响应必须带 login_buffer（用来存回 1Password，库里的那份永远是旧的）', async (t) => {
    const app = express();
    app.use(express.json());
    mountWxLoginRoutes(app, { tokens: new Set(['test-token']), app: null, server: null, io: null, provider: null });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));

    const base = `http://127.0.0.1:${server.address().port}`;
    const headers = { 'content-type': 'application/json' };
    const post = async (path) => {
        const response = await fetch(`${base}${path}`, { method: 'POST', headers, body: '{}' });
        return { status: response.status, body: await response.json() };
    };

    const created = await post('/api/wx-login/tasks');
    assert.equal(created.status, 200);
    const taskId = created.body.data.task_id;
    assert.ok(taskId);

    const status = await fetch(`${base}/api/wx-login/tasks/${taskId}/status`, { headers });
    assert.equal((await status.json()).data.status, 'authorized');

    const confirmed = await post(`/api/wx-login/tasks/${taskId}/confirm`);
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.body.data.status, 'ready_for_code');

    const code = await post(`/api/wx-login/tasks/${taskId}/code`);
    assert.equal(code.status, 200);
    assert.equal(code.body.ok, true);
    assert.equal(code.body.data.code, 'the-login-code');
    assert.equal(code.body.data.openid, 'openid-value');
    assert.equal(code.body.data.login_buffer, LOGIN_BUFFER, 'login_buffer 必须回给调用方，否则存不回 1Password');
});
