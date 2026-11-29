const assert = require('node:assert/strict');
const net = require('node:net');
const test = require('node:test');

const { getNativeWxLoginCode } = require('../dist/services/wx-login/native-protocol');

// 一条 MMTLS ServerHello 形状的坏帧：长度对得上，但 key-share 扩展是空的
// ⇒ 握手必然在 'invalid ServerHello key-share extension' 处快速失败。
const BAD_FRAME = Buffer.concat([
    Buffer.from([0x16, 0xF1, 0x03, 0x00, 0x2D]),   // record: type=0x16 REC=0xF103 len=45
    Buffer.from([0x00, 0x00, 0x00, 0x29, 0x16]),   // handshake: len+1=41 type=0x16
    Buffer.alloc(40),
]);

// 登录缓冲区是 protobuf：字段 1 = ticket、字段 2 = device（字段 3 = host 可选）。
function fakeLoginBuffer() {
    const ticket = Buffer.from('fake-ticket');
    const device = Buffer.from('fake-device');
    return Buffer.concat([
        Buffer.from([0x0A, ticket.length]), ticket,
        Buffer.from([0x12, device.length]), device,
    ]).toString('base64');
}

test('握手失败必须关掉 socket —— 否则连接留着，单独跑这个函数进程不退出', async (t) => {
    // 抓住建出去的 socket：判据看它有没有被 destroy，而不是看服务端有没有感觉到。
    const created = [];
    const originalCreate = net.createConnection;
    net.createConnection = (...args) => {
        const sock = originalCreate(...args);
        created.push(sock);
        return sock;
    };
    t.after(() => { net.createConnection = originalCreate; });

    const server = net.createServer();
    const serverSawClose = new Promise(resolve => {
        server.once('connection', sock => {
            sock.on('error', () => {});
            sock.resume();
            sock.write(BAD_FRAME);
            sock.on('close', () => resolve(true));
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    // 清理不能等 server.close()：连接泄漏时它永远不 resolve，测试会挂住而不是报红。
    t.after(() => {
        for (const sock of created) sock.destroy();
        server.closeAllConnections?.();
        server.close();
    });
    const port = server.address().port;

    const originalFetch = global.fetch;
    global.fetch = async () => ({
        json: async () => ({
            dns: {
                domainlist: [{
                    name: 'longcloud.weixin.com',
                    protocollist: [{ name: 'mmtlsovertcp', portlist: [port] }],
                    iplist: [{ ip: '127.0.0.1' }],
                }],
            },
        }),
    });
    t.after(() => { global.fetch = originalFetch; });

    await assert.rejects(
        () => getNativeWxLoginCode(fakeLoginBuffer(), 'wx5306c5978fdb76e4'),
        /Unable to establish WeChat protocol session/,
    );

    assert.equal(created.length, 1, '应当只建一个连接（假 DNS 只给一个目标）');
    assert.equal(created[0].destroyed, true, '握手失败后客户端必须 destroy 这个 socket，否则连接留着、进程不退出');

    const closed = await Promise.race([
        serverSawClose,
        new Promise(resolve => setTimeout(() => resolve(false), 1500)),
    ]);
    assert.equal(closed, true, '服务端应当看到连接被关闭');
});
