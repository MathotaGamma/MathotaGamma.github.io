# シグナリングサーバー 使い方

サーバー: `signaling-server-dman.onrender.com`

## 1. 全体像

1. サーバーを起こす(`GET /health`。休止中は1分ほどかかる)
2. `POST /api/cid` で `cid`(自分のID)と `token`(本人確認)をもらう
3. `wss://.../ws/mesh/ルーム名?token=...` にWebSocketで接続する
4. 届いたイベント(入室・退室・メッセージ)に応じて画面を更新する
5. 送りたいときは `ws.send(JSON.stringify({...}))`
6. 10秒ごとに `ping` を送る

データの送り方は2通りです。

| 方法 | 内容 | 向いている場面 |
| --- | --- | --- |
| A. wsだけで送る | サーバーが他の全員に転送する | 手軽に作りたい。まずここから |
| B. P2P(WebRTC) | 参加者同士が直接つながる。サーバーは最初の接続の仲介だけ | サーバーを通したくない。素早いやりとりが多い |

## 2. 手順ごとの詳細

### 2-1. サーバーを起こす
無料枠のサーバーは、しばらく使わないと休止します。`GET /health` が `{ "status": "ok" }` を返すまで、2秒おきに繰り返してください(休止中は失敗する、または1分ほどかかる)。

### 2-2. cidとtokenをもらう
```javascript
const res = await fetch("https://signaling-server-dman.onrender.com/api/cid", { method: "POST" });
const { cid, token } = await res.json();
```
- `cid`: 参加者ID。他の参加者にも見えます。メッセージの `id` や `from` に使います。
- `token`: 本人確認用。他人には見せません。
- `sessionStorage` に保存しておくと、再読み込みしても同じ `cid` で入れます。
- サーバーが再起動すると `token` が無効になります(`invalid_token`)。そのときは取り直します。

### 2-3. 接続する
```javascript
const query = new URLSearchParams({ token, mode: "open", pw: "1111" });
const ws = new WebSocket(`wss://signaling-server-dman.onrender.com/ws/mesh/1234?${query}`);
```

| パラメータ | 内容 |
| --- | --- |
| `token` | 必須。`/api/cid` でもらったもの |
| `mode` | `open`=新規作成のみ(同名ルームがあるとエラー)、`join`=参加のみ(なければエラー)、省略=どちらでも可 |
| `pw` | 作成時は設定するパスワード、参加時は入力するパスワード。省略可 |

- `/ws/mesh/` は人数無制限、`/ws/p2p/` は2人までです。
- 最初に入った人がホストです。
- 1つの `cid` は同時に1つのルームにしか入れません。別のルームに入ると、古い方から自動で抜けます。

### 2-4. 届いたイベントを処理する
`JSON.parse(event.data)` して、`msg.type` で分けます。

```javascript
ws.onmessage = (event) => {
  const msg = JSON.parse(event.data);
  switch (msg.type) {
    case "join":     /* 自分が入室した → msg.list, msg.host */ break;
    case "new_peer": /* 誰かが入室した → msg.id */ break;
    case "leave":    /* 誰かが退室した → msg.id, msg.reason */ break;
    case "host":     /* ホストが交代した → msg.id */ break;
    case "left":     /* 自分が退室した（接続は閉じる） */ break;
    case "pong":     /* ping の返事 */ break;
    case "members":  /* 参加者一覧 → msg.list */ break;
    case "error":    /* 失敗（接続は閉じる） → msg.code */ break;
    default:         /* 他の人が送ったデータ（msg.kind などで判断） */
  }
};
```

```javascript
let members = [];
let hostId = null;

// join: 自分の入室。参加者一覧とホストを覚える
members = msg.list;
hostId = msg.host;

// new_peer: 参加者を追加
if (!members.includes(msg.id)) members.push(msg.id);

// leave: 参加者を削除
members = members.filter((id) => id !== msg.id);

// host: ホスト交代
hostId = msg.id;
if (hostId === cid) { /* 自分が新しいホストになった */ }
```

### 2-5. wsで送信する
```javascript
// 退室する → left が返り、接続が閉じる
ws.send(JSON.stringify({ type: "leave" }));

// 生存確認 → pong が返る。10秒おきに送る
ws.send(JSON.stringify({ type: "ping", t: Date.now() }));

// 参加者一覧がほしい → members が返る
ws.send(JSON.stringify({ type: "members" }));

// メッセージ → 自分以外の全員に届く
ws.send(JSON.stringify({ kind: "chat", from: cid, text: "こんにちは" }));

// 特定の1人宛て → 全員に届くので、受け取り側で msg.to を確認する
ws.send(JSON.stringify({ kind: "chat", from: cid, to: "相手のcid", text: "こんにちは" }));
// 受け取り側: if (msg.to && msg.to !== cid) return;
```

**注意**: 自分で作るメッセージには `type` を使わず、`kind` にしてください。`type` が `leave` / `ping` / `members` だと、サーバーの指示として処理され、転送されません。

### 2-6. P2P(WebRTC)で送受信する

メッセージ本体はWebRTCのDataChannelで直接送ります。WebSocketは、つなぐための相談(offer / answer / ICE)を相手に届けるためだけに使います。接続は相手ごとに1本ずつ作るので、相手の `cid` をキーにして管理します。

```javascript
const peers = {}; // 相手の cid -> { pc, channel }
```

#### つながるまでの流れ
1. 新しい人が入室すると、**先にいた人全員**に `new_peer` が届きます。
2. 先にいた側が、`RTCPeerConnection` と DataChannel を作り、`offer` を作って相手に送ります。
3. 新しく入った側は `offer` を受け取り、`answer` を作って返します。
4. 両者が `ice`(接続候補)を送り合います。
5. DataChannel が開く(`channel.onopen`)と、直接の送受信ができます。

#### 届いたイベントとやること

| 届いたもの | 誰が受け取る | やること |
| --- | --- | --- |
| `type: "new_peer"` | 先にいた側 | 接続を作って `offer` を送る |
| `kind: "offer"` | 新しく入った側 | 接続を作って `answer` を返す |
| `kind: "answer"` | 先にいた側 | `setRemoteDescription` で受け取る |
| `kind: "ice"` | 両方 | `addIceCandidate` で追加する |
| `type: "leave"` | 全員 | その相手の接続を閉じて、`peers` から消す |

#### つなぐために送るメッセージの形
どれも、wsで特定の相手に送ります(`to` が自分のcidのものだけ処理します)。

```javascript
// offer（先にいた側 → 新しい人）
ws.send(JSON.stringify({ kind: "offer", from: cid, to: 相手のcid, sdp: pc.localDescription }));

// answer（新しい人 → 先にいた側）
ws.send(JSON.stringify({ kind: "answer", from: cid, to: 相手のcid, sdp: pc.localDescription }));

// ice（両方。候補が見つかるたびに送る）
ws.send(JSON.stringify({ kind: "ice", from: cid, to: 相手のcid, candidate: e.candidate }));
```

#### 接続を作る
```javascript
const ICE = { iceServers: [{ urls: "stun:stun.l.google.com:19302" }] };

function createPeer(peerId) {
  const pc = new RTCPeerConnection(ICE);
  peers[peerId] = { pc, channel: null };
  // ice の候補が見つかったら、相手に送る
  pc.onicecandidate = (e) => {
    if (e.candidate) sendSignal(peerId, { kind: "ice", candidate: e.candidate });
  };
  // offer を受け取った側は、ここで DataChannel を受け取る
  pc.ondatachannel = (e) => setupChannel(peerId, e.channel);
  return pc;
}
```

#### 先にいた側: offer を送る(`new_peer` を受け取ったとき)
```javascript
const pc = createPeer(msg.id);
setupChannel(msg.id, pc.createDataChannel("chat"));
await pc.setLocalDescription(await pc.createOffer());
sendSignal(msg.id, { kind: "offer", sdp: pc.localDescription });
```

#### 新しく入った側: answer を返す(`offer` を受け取ったとき)
```javascript
const pc = createPeer(msg.from);
await pc.setRemoteDescription(msg.sdp);
await pc.setLocalDescription(await pc.createAnswer());
sendSignal(msg.from, { kind: "answer", sdp: pc.localDescription });
```

#### answer と ice を受け取る
```javascript
await peers[msg.from].pc.setRemoteDescription(msg.sdp);       // kind: "answer"
await peers[msg.from]?.pc.addIceCandidate(msg.candidate);     // kind: "ice"
```

#### 送信と受信
```javascript
function setupChannel(peerId, channel) {
  peers[peerId].channel = channel;
  channel.onopen = () => { /* P2P接続できた。ここから送れる */ };
  channel.onmessage = (e) => { /* 受信: e.data */ };
}

// 全員に送る
for (const peer of Object.values(peers)) {
  if (peer.channel && peer.channel.readyState === "open") peer.channel.send("こんにちは");
}

// 特定の1人に送る
peers["相手のcid"].channel.send("こんにちは");

// オブジェクトを送るときは JSON にする
peers["相手のcid"].channel.send(JSON.stringify({ kind: "chat", text: "こんにちは" }));
// 受信側: const data = JSON.parse(e.data);
```

#### 注意
- 届いたシグナルは、**1つずつ順番に**処理してください。`async` の処理を並べて走らせると、ICEが `offer` / `answer` の設定前に届いて失敗することがあります。サンプルでは、Promiseの列(`queue`)で順番にしています。
- 2人専用にするなら、URLを `/ws/p2p/` にします(3人目は `room_full` で拒否されます)。3人以上なら `/ws/mesh/` のままで、参加者ごとに接続が1本ずつできます。
- P2Pがつながったあとも、wsの接続は保ってください。入退室・ホスト交代のイベントが届かなくなり、サーバーから退室扱いにされます(10秒ごとの `ping` が必要です)。
- wsが切れても、すでにできたP2P接続はそのまま続きます。
- 同じ `cid` で入り直すと、他の人には `leave` のあとに `new_peer` が届きます。`leave` で古い接続を閉じ、`new_peer` で新しく作り直されるので、上の手順のままで動きます。
- ネットワークによっては、STUNだけではつながらず、TURNサーバーが必要になることがあります。

### 2-7. 切れたときは再接続する
`ws.onclose` が呼ばれたら、同じ `token` で入り直します。再接続のときは、ルームが消えている可能性があるので `mode` は付けません(あればそのルームに入り、なければ作ります)。

```javascript
ws.onclose = () => {
  if (!wantToStay) return; // 自分で退室したときは再接続しない
  setTimeout(() => connect(room, "", password), 3000);
};
```

### 2-8. 参加せずにルームを確認する
```javascript
const res = await fetch("https://signaling-server-dman.onrender.com/api/room/mesh/1234");
const info = await res.json();
// { exists: true, count: 3, max: null, full: false, password: true }
```

## 3. サンプルコード

### 3-1. wsだけで送受信

```javascript
const SERVER = "signaling-server-dman.onrender.com";
let ws = null;
let cid = null;

// ================= 接続 =================
// mode: "open"=新規作成のみ / "join"=参加のみ / ""=どちらでも
async function connect(room, mode = "", password = "") {
  // サーバーが休止中なら、起きるまで待つ
  while (true) {
    try {
      const res = await fetch(`https://${SERVER}/health`, { signal: AbortSignal.timeout(8000) });
      if ((await res.json()).status === "ok") break;
    } catch (e) {}
    console.log("サーバーを起動しています。1分ほどお待ちください…");
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }

  // cid と token をもらう
  const res = await fetch(`https://${SERVER}/api/cid`, { method: "POST" });
  const identity = await res.json();
  cid = identity.cid;

  const query = new URLSearchParams({ token: identity.token, mode });
  if (password) query.set("pw", password);
  ws = new WebSocket(`wss://${SERVER}/ws/mesh/${encodeURIComponent(room)}?${query}`);

  ws.onmessage = (event) => receive(JSON.parse(event.data));
  ws.onclose = () => console.log("切断されました");
}

// ================= 受信 =================
function receive(msg) {
  switch (msg.type) {
    case "join":
      console.log("自分が入室", msg.list, "ホスト:", msg.host, msg.count + "人");
      break;
    case "new_peer":
      console.log("誰かが入室", msg.id);
      break;
    case "leave":
      console.log("誰かが退室", msg.id, msg.reason);
      break;
    case "host":
      console.log("ホスト交代", msg.previous, "→", msg.id);
      break;
    case "left":
      console.log("自分が退室", msg.reason); // このあと接続は閉じる
      break;
    case "pong":
      console.log("pong", Date.now() - msg.t + "ms");
      break;
    case "members":
      console.log("参加者一覧", msg.list, "ホスト:", msg.host);
      break;
    case "error":
      console.log("エラー", msg.code, msg.message); // このあと接続は閉じる
      break;
    default:
      // 他の人が送ったデータ
      if (msg.to && msg.to !== cid) return; // 自分宛てではない
      console.log("受信", msg);
  }
}

// ================= 送信 =================
function send(data) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
}

// 生存確認（10秒ごとに自動で送る）
setInterval(() => send({ type: "ping", t: Date.now() }), 10000);

// --- 送信の例（コメントを外して使う）---
// send({ kind: "chat", from: cid, text: "こんにちは" });                       // 自分以外の全員へ
// send({ kind: "chat", from: cid, to: "相手のcid", text: "こんにちは" });     // 特定の1人へ（受け取り側が to を見て判断する）
// send({ type: "members" });                                                   // 参加者一覧を取得 → members が返る
// send({ type: "ping", t: Date.now() });                                       // 生存確認 → pong が返る（上で自動送信している）
// send({ type: "leave" });                                                     // 退室 → left が返り、接続が閉じる

// --- 使い方 ---
// connect("1234", "open", "1111");   // ルームを作る（パスワード 1111）
// connect("1234", "join", "1111");   // ルームに参加する
```

### 3-2. P2P(WebRTC)で送受信

```javascript
const SERVER = "signaling-server-dman.onrender.com";
const ICE = { iceServers: [{ urls: "stun:stun.l.google.com:19302" }] };

let ws = null;
let cid = null;
const peers = {}; // 相手の cid -> { pc, channel }
let queue = Promise.resolve(); // 届いたシグナルを1つずつ順番に処理するための列

// ================= 接続 =================
async function connect(room, mode = "", password = "") {
  // サーバーが休止中なら、起きるまで待つ
  while (true) {
    try {
      const res = await fetch(`https://${SERVER}/health`, { signal: AbortSignal.timeout(8000) });
      if ((await res.json()).status === "ok") break;
    } catch (e) {}
    console.log("サーバーを起動しています。1分ほどお待ちください…");
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }

  const res = await fetch(`https://${SERVER}/api/cid`, { method: "POST" });
  const identity = await res.json();
  cid = identity.cid;

  const query = new URLSearchParams({ token: identity.token, mode });
  if (password) query.set("pw", password);
  ws = new WebSocket(`wss://${SERVER}/ws/mesh/${encodeURIComponent(room)}?${query}`);

  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    queue = queue.then(() => receive(msg)).catch(console.error); // 順番に処理する
  };
  ws.onclose = () => console.log("サーバーとの接続が切れました（P2P接続は続きます）");
}

// ================= wsで送る =================
function send(data) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
}

// つなぐための情報を、特定の相手に送る
function sendSignal(to, data) {
  send({ from: cid, to, ...data });
}

// 生存確認（10秒ごとに自動で送る。P2Pがつながったあとも必要）
setInterval(() => send({ type: "ping", t: Date.now() }), 10000);

// ================= P2Pの準備 =================
function createPeer(peerId) {
  const pc = new RTCPeerConnection(ICE);
  peers[peerId] = { pc, channel: null };
  pc.onicecandidate = (e) => {
    if (e.candidate) sendSignal(peerId, { kind: "ice", candidate: e.candidate });
  };
  pc.ondatachannel = (e) => setupChannel(peerId, e.channel); // offer を受け取った側はここで受け取る
  return pc;
}

function setupChannel(peerId, channel) {
  peers[peerId].channel = channel;
  channel.onopen = () => console.log("P2P接続しました", peerId);
  channel.onmessage = (e) => console.log("P2P受信", peerId, e.data); // P2Pの受信
}

// ================= 受信（wsから届いたもの）=================
async function receive(msg) {
  switch (msg.type) {
    case "join":
      console.log("自分が入室", msg.list, "ホスト:", msg.host);
      return;
    case "new_peer": {
      // 先にいた側: 接続を作って offer を送る
      const pc = createPeer(msg.id);
      setupChannel(msg.id, pc.createDataChannel("chat"));
      await pc.setLocalDescription(await pc.createOffer());
      sendSignal(msg.id, { kind: "offer", sdp: pc.localDescription });
      return;
    }
    case "leave":
      console.log("誰かが退室", msg.id, msg.reason);
      peers[msg.id]?.pc.close();
      delete peers[msg.id];
      return;
    case "host":
      console.log("ホスト交代", msg.previous, "→", msg.id);
      return;
    case "left":
      console.log("自分が退室", msg.reason);
      return;
    case "pong":
      console.log("pong", Date.now() - msg.t + "ms");
      return;
    case "members":
      console.log("参加者一覧", msg.list, "ホスト:", msg.host);
      return;
    case "error":
      console.log("エラー", msg.code, msg.message);
      return;
  }

  // ここから下は、他の人が送ってきたシグナル
  if (msg.to !== cid) return; // 自分宛てではない

  if (msg.kind === "offer") {
    // 新しく入った側: 接続を作って answer を返す
    const pc = createPeer(msg.from);
    await pc.setRemoteDescription(msg.sdp);
    await pc.setLocalDescription(await pc.createAnswer());
    sendSignal(msg.from, { kind: "answer", sdp: pc.localDescription });
  } else if (msg.kind === "answer") {
    await peers[msg.from].pc.setRemoteDescription(msg.sdp);
  } else if (msg.kind === "ice") {
    await peers[msg.from]?.pc.addIceCandidate(msg.candidate);
  }
}

// ================= P2Pで送る =================
function sendToAll(text) {
  for (const peer of Object.values(peers)) {
    if (peer.channel && peer.channel.readyState === "open") peer.channel.send(text);
  }
}

function sendToOne(peerId, text) {
  const channel = peers[peerId]?.channel;
  if (channel && channel.readyState === "open") channel.send(text);
}

// --- 送信の例（コメントを外して使う）---
// sendToAll("こんにちは");                                          // P2Pでつながっている全員へ
// sendToOne("相手のcid", "こんにちは");                              // P2Pで特定の1人へ
// sendToAll(JSON.stringify({ kind: "chat", text: "こんにちは" }));  // オブジェクトは JSON にして送る（受信側で JSON.parse）
// send({ type: "members" });                                        // 参加者一覧を取得 → members が返る
// send({ type: "ping", t: Date.now() });                            // 生存確認 → pong が返る（上で自動送信している）
// send({ type: "leave" });                                          // 退室 → left が返り、接続が閉じる
//
// --- つなぐための送信（コード内で自動的に送られる）---
// sendSignal("相手のcid", { kind: "offer", sdp: pc.localDescription });    // 先にいた側 → 新しい人
// sendSignal("相手のcid", { kind: "answer", sdp: pc.localDescription });   // 新しい人 → 先にいた側
// sendSignal("相手のcid", { kind: "ice", candidate: e.candidate });        // 両方

// --- 使い方 ---
// connect("1234", "open", "1111");   // ルームを作る
// connect("1234", "join", "1111");   // ルームに参加する
```

## 4. 早見表

### 受け取るイベント

| type | 届くタイミング | 中身 |
| --- | --- | --- |
| `join` | 自分の入室に成功したとき | `id`(自分のcid)、`list`(全員のcid)、`host`、`room`、`password`、`count` |
| `new_peer` | 他の人が入室したとき | `id`、`count` |
| `leave` | 他の人が退室したとき | `id`、`reason`、`count` |
| `host` | ホストが交代したとき | `id`(新ホスト)、`previous`、`count` |
| `left` | 自分が退室したとき(接続は閉じる) | `reason`、`room` |
| `pong` | `ping` の返事 | `t`、`count` |
| `members` | `members` の返事 | `list`、`host`、`room`、`count` |
| `error` | 作成・参加に失敗したとき(接続は閉じる) | `message`、`code` |

### `leave` の `reason`

| 値 | 意味 |
| --- | --- |
| `leave` | 本人が退室シグナルを送った |
| `disconnect` | 通信が切れた |
| `timeout` | `ping` が45秒途絶えた |
| `moved` | 別のルームに移動した |
| `replaced` | 同じcidで入り直した |

### `error` の `code`

| 値 | 意味 | 対処 |
| --- | --- | --- |
| `exists` | `mode: "open"` なのに、同名ルームがある | 別のルーム名にする |
| `not_found` | `mode: "join"` なのに、ルームがない | ルーム名を確認する |
| `bad_password` | パスワードが違う | 入力し直す |
| `room_full` | 満員(p2pの3人目) | 別のルームにする |
| `invalid_token` | tokenが無効(サーバー再起動後など) | `/api/cid` で取り直して、もう一度接続する |

## 5. 注意

- 10秒ごとに `ping` を送ってください。`ping` を送るようになったあと45秒間何も送らないと、サーバーが切断扱いにして退室させます。
- スマホのスリープ復帰時にも、すぐ `ping` を送ると早く気づけます。
- `token` と、パスワード(`pw`)は接続URLに付くため、サーバーのログに残る可能性があります。
- ルームの情報はサーバーのメモリ上にあります。サーバーが再起動すると、すべて消えます。
