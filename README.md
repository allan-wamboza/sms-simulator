# SMS Simulator

A fake SMS gateway for testing WSO2 API Manager notification flows (SMS OTP, alerts and so on).
It has no dependencies: you only need Node.js 18 or later.

```bash
npm start        # or: node server.js
```

| URL | What it is |
|-----|------------|
| http://localhost:8090/inbox | Three simulated phones. Each shows a compact list of received messages (refreshes every 3 s). Click a row to see the full message and details, then use **‹ Back** (or Esc) or **Delete** |
| http://localhost:8090/admin | All sent messages, counts, search, a clear button and a "send test SMS" form |
| http://localhost:8090/health | Health check |

Messages are stored as JSON Lines (one JSON object per line) in `data/messages.txt`.

## Running with Docker

```bash
docker compose up -d --build     # build and start
docker compose logs -f           # follow the SMS log
docker compose down              # stop
```

- `./data` is mounted into the container, so messages survive restarts and you can read `./data/messages.txt` on the host.
- `./config.json` is mounted read-only. After you edit it, run `docker compose restart`.
- To publish on a different host port, set `SMS_SIM_PORT`, for example `SMS_SIM_PORT=9090 docker compose up -d`.
- A container on the same Docker network reaches the simulator at `http://sms-simulator:8090`. The compose file creates a network called `sms-net`. To join an existing WSO2 network instead, set `external: true` and that network's `name` in `docker-compose.yml`.
- On a Linux host, the container runs as user `node` (uid 1000). If it can't write to `./data`, run `sudo chown 1000:1000 data`.

## Configuration (`config.json`)

- `port`, `host`, `storageFile`, `defaultSender`
- `auth.basic`: Basic auth users (default `wso2` / `wso2pass`)
- `auth.apiKeys`: API keys (default `sim-key-1234567890`)
- `recipients`: the three phones shown on the inbox page

You can also set these environment variables: `PORT`, `HOST`, `STORAGE_FILE`, `API_KEY`, `BASIC_USER` with `BASIC_PASS`.

## Authentication

Every `/api/*` and send endpoint accepts **any one** of the following:

| Method | Example |
|--------|---------|
| Basic | `Authorization: Basic d3NvMjp3c28ycGFzcw==` (`-u wso2:wso2pass`) |
| API key header | `X-API-Key: <key>`, `apikey: <key>` or `api-key: <key>` |
| API key in the Authorization header | `Authorization: ApiKey <key>` or `Authorization: Bearer <key>` |
| API key in the query string | `?api_key=<key>` or `?apikey=<key>` |

The inbox and admin pages are open and do not need a login. This simulator is for test use only.

## Send API

`POST` or `GET` to any of: `/api/sms/send`, `/api/v1/sms/send`, `/api/sms`, `/sms/send`, `/send`

The body can be JSON, `application/x-www-form-urlencoded`, `text/plain` (the whole body becomes the message), or query parameters. Field names are matched loosely and case-insensitively, so most gateway payload templates work without changes:

| Meaning | Accepted field names |
|---------|----------------------|
| Recipient | `to`, `mobile`, `msisdn`, `phone`, `phoneNumber`, `recipient(s)`, `destination`, `number`, `receiver`, `mobileNumber` |
| Text | `body`, `message`, `text`, `content`, `msg`, `sms`, `messageText` |
| Sender | `from`, `sender`, `senderId`, `senderAddress`, `source`, `originator` |

The GSMA OneAPI shape (`outboundSMSMessageRequest.address`, `.outboundSMSTextMessage.message`) is also understood.
To send to several recipients, use an array or a comma-separated list. A `tel:` prefix is stripped.
Phone numbers are normalised, so `0911000001`, `911000001`, `+251 911 000 001` and `251911000001` all reach the same inbox.

```bash
# API key + JSON
curl -X POST http://localhost:8090/api/sms/send \
  -H "X-API-Key: sim-key-1234567890" -H "Content-Type: application/json" \
  -d '{"to":"+251911000001","from":"WSO2","message":"Your OTP is 123456"}'

# Basic + form
curl -u wso2:wso2pass -X POST http://localhost:8090/api/sms/send -d "mobile=0911000002&body=Hello"

# GET-style gateway
curl "http://localhost:8090/sms/send?api_key=sim-key-1234567890&to=251911000003&text=Hi"
```

Response `201`:
```json
{ "status": "accepted", "count": 1,
  "messages": [{ "id": "…", "to": "+251911000001", "from": "WSO2", "status": "DELIVERED", "timestamp": "…" }] }
```

A request with no or wrong credentials gets `401`. A request missing the recipient or the text gets `400`, and the response lists the field names it accepts and echoes what it received, which helps when you are debugging a WSO2 payload template.

## Other API endpoints (need auth)

| Method & path | Purpose |
|---------------|---------|
| `GET /api/messages?phone=&q=&limit=` | List messages, newest first |
| `GET /api/messages/{id}` | Get one message |
| `DELETE /api/messages` | Delete all messages |
| `DELETE /api/messages/{id}` | Delete one message |
| `GET /api/recipients` | The configured recipients |
| `GET /api/stats` | Message counts |
| `GET /api/whoami` | Shows which auth method and principal were used |

## Postman collection

[postman/sms-simulator.postman_collection.json](postman/sms-simulator.postman_collection.json) contains 37 requests with tests, in these folders:
Send SMS (every auth method and payload style), Messages API, Inbox / UI endpoints, Negative tests (401/400/404), and Admin (destructive), which clears all messages.

In the Postman app, import the file and adjust the collection variables (`baseUrl`, `apiKey`, `basicUser`, `basicPass`, `phone1`–`phone3`).
To run it with the Postman CLI without clearing your messages, leave out the destructive folder:

```bash
postman collection run postman/sms-simulator.postman_collection.json \
  -i "Health check" -i "Send SMS" -i "Messages API" -i "Inbox / UI endpoints (no auth)" -i "Negative tests"
# to point it at another host, add: --env-var "baseUrl=http://<host>:8090"
```

## Connecting WSO2

Point the SMS provider or SMS OTP settings at the simulator. If WSO2 runs in Docker, use `host.docker.internal` (or the host's IP address) instead of `localhost`.
The exact screen depends on your WSO2 version, so check the field names against your version's documentation.

**Classic SMS OTP authenticator** (Identity Provider → Federated Authenticators → SMS OTP), which uses `$ctx.num` and `$ctx.msg`:
- SMS URL: `http://<sim-host>:8090/api/sms/send`
- HTTP Method: `POST`
- HTTP Headers: `X-API-Key: sim-key-1234567890,Content-Type: application/json`
- HTTP Payload: `{"to":"$ctx.num","message":"$ctx.msg","from":"WSO2"}`

Alternatively, use GET and put everything in the URL: `http://<sim-host>:8090/sms/send?api_key=sim-key-1234567890&to=$ctx.num&text=$ctx.msg`

**Notification channel / custom SMS provider** (newer IS and Key Manager versions):
- Provider URL: `http://<sim-host>:8090/api/sms/send`
- Content type: JSON
- Headers: `X-API-Key: sim-key-1234567890` (or set up Basic auth with `wso2` / `wso2pass`)
- Payload template: `{"to":"{{mobile}}","body":"{{body}}"}`
