// A fake Icinga 2 REST API for trying Vigil without a real server.
//   node scripts/mock-icinga2.mjs [port]
// Then add a server: type Icinga 2, URL http://127.0.0.1:5665, any user/password.
import http from 'node:http';

const port = Number(process.argv[2] ?? 5665);
const now = () => Date.now() / 1000;
const state = new Map(); // "host!service" -> { ack, downtime }

const hosts = [
  { name: 'db01.example.com', display_name: 'db01', state: 1, last_reachable: true, out: 'PING CRITICAL - Packet loss = 100%', age: 5400, groups: ['linux', 'databases'] },
  { name: 'sw-core-02', state: 1, last_reachable: false, out: 'Host unreachable (parent sw-core-01 down)', age: 900, groups: ['network'] },
];
const services = [
  { host: 'web01.example.com', name: 'http', display_name: 'HTTP', state: 2, out: 'connect to address 10.0.0.11 and port 80: Connection refused', age: 620, attempt: [3, 3] },
  { host: 'web02.example.com', name: 'disk', display_name: 'Disk /var', state: 1, out: 'DISK WARNING - free space: /var 1823 MB (8% inode=91%)', age: 7300, attempt: [3, 3] },
  { host: 'web02.example.com', name: 'ntp', display_name: 'NTP', state: 3, out: 'NTP UNKNOWN: No response from NTP server', age: 45, attempt: [1, 3], soft: true },
  { host: 'db01.example.com', name: 'mysql', display_name: 'MySQL', state: 2, out: "Can't connect to MySQL server on 'db01' (111)", age: 5300, attempt: [5, 5] },
  { host: 'mail01', name: 'smtp', display_name: 'SMTP', state: 1, out: 'SMTP WARNING - 2.4 sec. response time', age: 300, attempt: [2, 4], flapping: true },
  { host: 'backup01', name: 'backup', display_name: 'Nightly backup', state: 2, out: 'Backup job failed: target volume full', age: 40000, attempt: [1, 1], passive: true },
];

function attrs(o, key) {
  const s = state.get(key) ?? {};
  return {
    state: o.state,
    state_type: o.soft ? 0 : 1,
    check_attempt: o.attempt?.[0] ?? 3,
    max_check_attempts: o.attempt?.[1] ?? 3,
    last_check: now() - 20,
    last_state_change: now() - o.age,
    last_check_result: { output: o.out },
    acknowledgement: s.ack ? 1 : 0,
    downtime_depth: s.downtime ? 1 : 0,
    is_flapping: !!o.flapping,
    enable_notifications: true,
    enable_active_checks: !o.passive,
    enable_passive_checks: true,
    last_reachable: o.last_reachable ?? true,
    groups: o.groups ?? [],
  };
}

function send(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

http
  .createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (!req.headers.authorization) return send(res, 401, { error: 401, status: 'Unauthorized' });
      const url = new URL(req.url, 'http://x');
      if (url.pathname === '/v1/objects/hosts') {
        return send(res, 200, {
          results: hosts.map((h) => ({ name: h.name, type: 'Host', attrs: { name: h.name, display_name: h.display_name ?? h.name, ...attrs(h, h.name) } })),
        });
      }
      if (url.pathname === '/v1/objects/services') {
        return send(res, 200, {
          results: services.map((s) => {
            const host = hosts.find((h) => h.name === s.host);
            return {
              name: `${s.host}!${s.name}`,
              type: 'Service',
              attrs: { name: s.name, host_name: s.host, display_name: s.display_name, ...attrs(s, `${s.host}!${s.name}`) },
              joins: { host: host ? attrs(host, host.name) : { state: 0, last_reachable: true, last_check_result: {} } },
            };
          }),
        });
      }
      if (url.pathname.startsWith('/v1/actions/')) {
        const b = JSON.parse(body || '{}');
        const key = b.filter_vars?.vigil_service ? `${b.filter_vars.vigil_host}!${b.filter_vars.vigil_service}` : b.filter_vars?.vigil_host;
        const s = state.get(key) ?? {};
        if (url.pathname.endsWith('acknowledge-problem')) s.ack = true;
        if (url.pathname.endsWith('schedule-downtime')) s.downtime = true;
        state.set(key, s);
        console.log(`${url.pathname} ${key}`);
        return send(res, 200, { results: [{ code: 200, status: 'Successfully processed' }] });
      }
      send(res, 404, { error: 404, status: 'No such endpoint' });
    });
  })
  .listen(port, '127.0.0.1', () => console.log(`Mock Icinga 2 API on http://127.0.0.1:${port}`));
