# Fleet HTTP Balancer

A streaming HTTP/1.1 reverse proxy for one or more application machines. Start with one backend, register additional machines while the proxy is live, and let request concurrency determine how many healthy backends take traffic.

## Run locally

Requires Node.js 24 or later. From the project directory, install dependencies and run the tests.

~~~sh
npm ci
npm test
~~~

For a quick trial, start this example backend in one terminal. It answers the default health check at `/healthz`.

~~~sh
node -e "require('node:http').createServer((req,res) => res.end(req.url === '/healthz' ? 'ok' : 'hello from app-1')).listen(9001, '127.0.0.1')"
~~~

In a second terminal start the balancer. In a third, send a request and inspect its routing state.

~~~sh
npm start
~~~

~~~sh
curl http://127.0.0.1:8080/
curl http://127.0.0.1:8081/v1/status
~~~

The public listener forwards application traffic, including requests to a backend's own `/healthz`. The separate management listener binds to loopback by default.

## Add machines as load grows

Point `balancer.json` at your running application servers. Each backend needs a unique ID and an HTTP or HTTPS origin. Each must return a 2xx status on the configured health path. For example, the following pool keeps at least one healthy machine active and targets eight simultaneous requests per active machine.

~~~json
{
  "strategy": "least-connections",
  "minActive": 1,
  "targetInFlight": 8,
  "scaleInDelayMs": 60000,
  "backends": [
    { "id": "app-1", "url": "http://10.0.1.11:9001" },
    { "id": "app-2", "url": "http://10.0.1.12:9001" },
    { "id": "app-3", "url": "http://10.0.1.13:9001" }
  ]
}
~~~

Write the updated file, then send `SIGHUP` to the **Node PID** printed in the startup log. For example, if the log shows `pid 12345`, run `kill -HUP 12345`. The process logs the new config generation on success. An invalid configuration leaves the prior generation serving. Removing or replacing a backend stops new assignments to the old origin while existing requests finish.

With the example configuration, arrivals that bring concurrency to 9 and 17 activate the second and third healthy backends, respectively. When demand stays lower for the cooldown period, idle excess backends return to standby on a health-check cycle. The target controls capacity activation. If all healthy machines are active, they continue to receive requests above the target. Set `minActive` to the pool size to keep all healthy machines participating at low traffic.

| Strategy | Routing decision |
| --- | --- |
| `round-robin` (default) | Rotate across active, healthy backends for each request. |
| `least-connections` | Choose the active, healthy backend with the fewest in-flight HTTP requests. Rotate ties. Idle keep-alive sockets carry no load in this calculation. |

Health checks run on standby machines too. A failed probe excludes that machine and a successful probe makes it eligible again. Requests with no healthy destination receive 503. Upstream connection failures produce 502 and timeouts produce 504 if response headers can still be sent. The proxy streams request and response bodies and makes one upstream attempt per request. Client-facing TLS can terminate at an ingress in front of the HTTP listener. The proxy reports its direct peer in the forwarding headers.

## Run multiple balancers

Run the same program on each balancer host and direct incoming traffic to the replicas through your ingress. Give each process a distinct `INSTANCE_ID`, such as `lb-east-1` and `lb-east-2`, to identify it across restarts. Distribute the backend configuration and signal each process when it changes. Health, request counts used for routing, and scaling decisions are local to each replica. An operator or infrastructure controller provisions the backend machines and supplies their addresses.

## OpenTelemetry metrics

To send metrics to an OpenTelemetry Collector with an OTLP/HTTP receiver, set the endpoint when starting each replica.

~~~sh
INSTANCE_ID=lb-east-1 \
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318 \
OTEL_METRIC_EXPORT_INTERVAL=10000 \
npm start
~~~

The exporter sends OTLP/HTTP JSON to `/v1/metrics` under the base endpoint. To specify the complete destination URL, use `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`. Setting `OTEL_METRICS_EXPORTER=otlp` alone uses the default local receiver. Export is opt-in, with a 60-second default interval. Set `OTEL_METRICS_EXPORTER=none` to explicitly disable it. Each export includes `service.name` (default `fleet-http-balancer`, configurable via `OTEL_SERVICE_NAME`) and `service.instance.id`.

| Instrument | Meaning |
| --- | --- |
| `lb.requests` | Completed requests, grouped by outcome status and by backend ID when assigned. |
| `lb.request.duration` | Histogram of request duration in seconds, with the same attributes. |
| `lb.requests.active` | Requests currently being handled by the replica. |
| `lb.backend.healthy` | Latest routing health for each configured backend, 0 or 1. |
| `lb.backend.active` | Whether each backend participates in routing, 0 or 1. |
| `lb.backend.in_flight` | Requests currently assigned to each configured backend. |

## Fleet dashboard

Run the dashboard alongside a local balancer with `npm run dashboard` and open [the dashboard](http://127.0.0.1:8090). To try it with two running replicas and sample traffic, use `npm run dashboard:demo` instead. The demo starts two balancers and two application servers on loopback, sends real HTTP requests through them, and shuts them down together on Ctrl-C. The traffic generator pauses after a minute without dashboard activity and resumes when you return.

To monitor an existing fleet, start a single dashboard process with a comma-separated list of management origins. Each target must run the dashboard-capable version of the balancer. Use a distinct `INSTANCE_ID` per replica.

~~~sh
DASHBOARD_TARGETS=http://lb-east.internal:8081,http://lb-west.internal:8081 \
npm run dashboard
~~~

The overview charts request throughput and mean latency for the last **5, 15, or 60 minutes**. Select an instance name to drill into its traffic, latency, routing strategy and backend health. The instance link can be bookmarked. Health is observed from each balancer's point of view, so a backend shared by two balancers contributes two health observations.

The dashboard server polls the configured management endpoints. The browser talks only to the dashboard. `DASHBOARD_HOST` and `DASHBOARD_PORT` default to `127.0.0.1` and `8090`. `DASHBOARD_TARGETS` defaults to `http://127.0.0.1:8081`. For remote machines, make their management interfaces reachable from the dashboard host through your private network or a tunnel. Use an authenticated gateway if sharing dashboard access beyond that network.

Each balancer records an hour of recent completions in memory. The charts use 10-second intervals. Fleet mean latency is total request duration divided by total completed requests, so a busy replica contributes proportionally. New replicas accumulate history from startup, and a restart clears that replica's history. Unreachable replicas are identified individually and are excluded from the current fleet totals. The dashboard works with OpenTelemetry export enabled or disabled. Use a Collector and a metrics store for longer retention.

### Management API

The read-only `GET /v1/dashboard-snapshot` adds traffic buckets to the current status. Each bucket carries the completed request count, 5xx outcomes and the sum of request durations in milliseconds. The original `GET /v1/status` remains available for routing state. The dashboard exposes its aggregate at `GET /api/fleet?minutes=5`; supported windows are 5, 15 and 60 minutes.

Example status response for one instance

~~~json
{
  "schemaVersion": 1,
  "instanceId": "lb-east-1",
  "startedAt": "2026-12-04T18:00:00.000Z",
  "generation": 1,
  "ready": true,
  "strategy": "round-robin",
  "scaling": { "minActive": 1, "targetInFlight": 16, "scaleInDelayMs": 60000 },
  "backends": [
    { "id": "app-1", "url": "http://127.0.0.1:9001", "healthy": true, "active": true, "inFlight": 2, "healthChecked": true }
  ]
}
~~~

`generation` starts at 1 on process startup and increments on each accepted reload. A newly configured backend starts with `healthChecked: false` until its first probe completes. The management listener also serves `GET /healthz` (process liveness) and `GET /readyz` (200 with a routable backend, otherwise 503). It serves operational data without authentication. Use a private management network or an authenticated gateway when granting a remote dashboard access.

## Process settings

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `BALANCER_CONFIG` | `balancer.json` | Pool configuration file read at startup and on SIGHUP. |
| `HOST`, `PORT` | `0.0.0.0`, `8080` | Public HTTP listener. |
| `ADMIN_HOST`, `ADMIN_PORT` | `127.0.0.1`, `8081` | Read-only management listener. |
| `INSTANCE_ID` | Hostname plus a generated UUID | Identity shared by the status API and telemetry. |
| `HEALTH_PATH` | `/healthz` | Backend path probed with GET. |
| `HEALTH_INTERVAL_MS` | `5000` | Delay between completed probe rounds. |
| `HEALTH_TIMEOUT_MS` | `2000` | Deadline for a probe to receive response headers. |
| `UPSTREAM_TIMEOUT_MS` | `30000` | Upstream connection and inactivity timeout. |
| `DRAIN_TIMEOUT_MS` | `30000` | Grace period for active connections on SIGTERM or SIGINT. |

Pool fields other than `backends` can be omitted. Their defaults are shown in the included `balancer.json`. Send SIGTERM or SIGINT to stop accepting connections, finish outstanding requests within the grace period and flush telemetry.
