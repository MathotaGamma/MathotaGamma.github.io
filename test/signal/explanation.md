## 0. 全体の流れ
1. `GET /health` を、`status: "ok"` が返るまで繰り返します(休止中は起動に1分ほどかかります)。
2. `POST /api/cid` で `cid` と `token` をもらいます。
3. `wss://.../ws/mesh/ルーム名?token=...` にWebSocketで接続します。
4. 受け取ったイベントに応じて処理します。
5. 10秒ごとに `ping` を送ります。

## 1. HTTP API

### サーバーの起動確認
```javascript
const res = await fetch("https://signaling-server-dman.onrender.com/health");
const body = await res.json(); // { status: "ok", rooms: 0 }
```
休止中は、失敗する、時間がかかる、エラーページが返る、のいずれかになります。`body.status === "ok"` になるまで2秒おきに繰り返してください。

### cidとtokenの取得
```javascript
const res = await fetch("https://signaling-server-dman.onrender.com/api/cid", { method: "POST" });
const { cid, token } = await res.json();
// cid:   参加者ID。他の参加者にも見えます
// token: 接続用の本人確認。他人には見せません。sessionStorage に保存しておくと、再読み込みしても同じcidで入れます
```

### 参加せずにルームを確認
```javascript
const res = await fetch("https://signaling-server-dman.onrender.com/api/room/mesh/1234");
const info = await res.json();
// { exists: true, count: 3, max: null, full: false, password: true }
```

## 2. WebSocketの接続

```javascript
const query = new URLSearchParams({ token, mode: "open", pw: "1111" });
const ws = new WebSocket(`wss://signaling-server-dman.onrender.com/ws/mesh/1234?${query}`);
```

| パラメータ | 内容 |
| --- | --- |
| `token` | 必須。`/api/cid` でもらったもの。偽物は拒否されます |
| `mode` | `open`=新規作成のみ(同名ルームがあるとエラー)、`join`=参加のみ(なければエラー)、省略=どちらでも可 |
| `pw` | 作成時は設定するパスワード、参加時は入力するパスワード。省略可 |

- ルームの種類は `/ws/mesh/` が人数無制限、`/ws/p2p/` が2人までです。
- 最初に入った人がホストになります。
- 1つのcidは同時に1つのルームにしか入れません。別のルームに入ると、古い方から自動で抜けます。

## 3. 受け取るイベント(サーバーから届く)

全部JSONで届くので、`JSON.parse(event.data)` して `msg.type` で分けます。

```javascript
ws.onmessage = (event) => {
  const msg = JSON.parse(event.data);
  switch (msg.type) {
    case "join":     /* 自分が入室した */ break;
    case "new_peer": /* 誰かが参加した */ break;
    case "leave":    /* 誰かが退室した */ break;
    case "host":     /* ホストが交代した */ break;
    case "left":     /* 自分が退室した */ break;
    case "pong":     /* pingの返事 */ break;
    case "members":  /* 参加者一覧 */ break;
    case "error":    /* 失敗 */ break;
    default:         /* 他の人が送ったデータ（4.の「データを送る」参照） */
  }
};
```

| type | 届くタイミング | 中身 |
| --- | --- | --- |
| `join` | 自分の入室に成功したとき。最初の1回 | `id`(自分のcid)、`list`(いまの全員のcid。自分を含む)、`host`(ホストのcid)、`room`(ルーム名)、`password`(あり/なし)、`count`(人数) |
| `new_peer` | 他の人が入ってきたとき(既存メンバーに届く) | `id`(入ってきた人のcid)、`count`(人数) |
| `leave` | 他の人が抜けたとき | `id`(抜けた人のcid)、`count`、`reason`(下の表) |
| `host` | ホストが抜けて交代したとき(残り全員に届く) | `id`(新ホストのcid)、`previous`(前ホストのcid)、`count` |
| `left` | 自分が抜けたとき。このあと接続が閉じます | `reason`(`leave` / `moved` / `replaced`)、`room` |
| `pong` | `ping` を送ったとき | `t`(送った値)、`count`(いまの人数) |
| `members` | `members` を送ったとき | `list`、`host`、`room`、`count` |
| `error` | 作成・参加に失敗したとき。このあと接続が閉じます | `message`、`code`(下の表) |

`leave` の `reason` と、`error` の `code` は次のとおりです。

| 種類 | 値 | 意味 |
| --- | --- | --- |
| `leave` の `reason` | `leave` | 本人が退室シグナルを送った |
| | `disconnect` | 通信が切れた(ブラウザを閉じた、回線が切れた) |
| | `timeout` | `ping` が45秒途絶えた(応答なし) |
| | `moved` | 別のルームに移動した |
| | `replaced` | 同じcidで入り直したため、古い接続が入れ替わった |
| `error` の `code` | `exists` | `mode: "open"` なのに、同名ルームに他の人がいる |
| | `not_found` | `mode: "join"` なのに、ルームがない |
| | `bad_password` | パスワードが違う |
| | `room_full` | 満員(p2pの3人目) |
| | `invalid_token` | tokenが偽物か無効(サーバー再起動後など) → `/api/cid` で取り直す |

WebSocket標準の `ws.onopen`(接続できた)と `ws.onclose`(接続が閉じた)も使えます。`onclose` が呼ばれたら再接続を考えます。

## 4. 送信の仕方(サーバーへ送る)

どれも `ws.send(JSON.stringify({...}))` です。

```javascript
// 退室する → left が返り、接続が閉じます
ws.send(JSON.stringify({ type: "leave" }));

// 生存確認 → pong が返ります。10秒おきに送ってください
ws.send(JSON.stringify({ type: "ping", t: Date.now() }));

// 参加者一覧がほしい → members が返ります
ws.send(JSON.stringify({ type: "members" }));
```

### データを送る(対局の指し手など)
上の3つ以外のJSONは、そのまま**自分以外の全員**に転送されます(自分には戻りません)。WebRTCを使わなくても、これだけで指し手を送れます。

```javascript
// 全員に送る
ws.send(JSON.stringify({ kind: "move", from: cid, move: "7g7f" }));

// 受け取る側（onmessage の default に来ます）
// msg = { kind: "move", from: "相手のcid", move: "7g7f" }
```

特定の人に送りたいときは、`to` を付けて、受け取った側が `msg.to === cid` のものだけ処理します。サーバーは宛先で絞らないので、全員に届きます。

```javascript
ws.send(JSON.stringify({ kind: "move", from: cid, to: "相手のcid", move: "7g7f" }));
// 受け取り側: if (msg.to && msg.to !== cid) return;
```

**注意**: 自分で作るメッセージには `type` を使わず、`kind` にしてください。`type` が `leave` / `ping` / `members` だと、サーバーが自分宛ての指示として処理してしまい、転送されません。

## 5. 守ってほしいこと
- 10秒ごとに `ping` を送ってください。`ping` を一度でも送ったあと45秒間何も送らないと、サーバーが切断扱いにして退室させます。他のメンバーには `leave`(`reason: "timeout"`)が届きます。
- スマホのスリープ復帰時にも、すぐ `ping` を送ると早く気づけます。
- 同じタブで入り直すと、他のメンバーには「`leave`(`replaced`)→ `new_peer`」の順で届きます。
- ホストが抜けると、次に古い参加者がホストになり、`host` が届きます。

ご希望なら、この説明を `explanation.md` のようなファイルにまとめたり、短くまとめた早見表を作ったりもできます。
