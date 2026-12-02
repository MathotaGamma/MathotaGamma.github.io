/**
 * manager.js
 * 将棋のルール処理と、やねうら王(WASM)による解析をまとめたクラス。
 *
 * 置き場所: /statics/shogi/manager.js
 * 使い方:
 *   import ShogiManager from '/statics/shogi/manager.js';
 *   const sm = new ShogiManager();
 *   sm.legalMoves(sfen);                 // ルール系は init() なしで使える
 *   await sm.init();                     // 解析を使うときだけ必要
 *   const r = await sm.analyze(sfen, { depth: 14, onProgress: (p) => {} });
 *
 * 局面は SFEN 文字列、手は USI 形式('7g7f' / '2b3a+' / 'P*5e')、座標は '2a' のように「筋 + 段(a〜i)」。
 * 解析には cross-origin isolated が必要(/statics/shogi/coi-serviceworker.js を <script src> で読み込むこと)。
 */

/* ======================= ルール(内部) ======================= */
const DR = [-1, -1, 0, 1, 1, 1, 0, -1],
  DF = [0, 1, 1, 1, 0, -1, -1, -1],
  FL = [4, 3, 2, 1, 0, 7, 6, 5];
const STEP = [0, 1, 0, 0, 171, 215, 0, 0, 255, 215, 215, 215, 215, 0, 85, 170];
const SLD = [0, 0, 1, 0, 0, 0, 170, 85, 0, 0, 0, 0, 0, 0, 170, 85];
const LETTER = ['', 'P', 'L', 'N', 'S', 'G', 'B', 'R', 'K'];
const START_SFEN = 'lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b - 1';

/* 盤の添字 = (筋-1)*9 + 段(0=a〜8=i)。駒 = 種類(1〜8, 成り+8) | 後手なら16 */
function gen(P) {
  const b = P.b,
    c = P.side,
    o = [],
    hd = P.h[c],
    pf = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  function ad(s, ts, t) {
    const r0 = s % 9,
      r1 = ts % 9,
      z0 = c ? r0 >= 6 : r0 <= 2,
      z1 = c ? r1 >= 6 : r1 <= 2,
      last = c ? 8 - r1 : r1;
    const pr = t <= 7 && t !== 5 && t !== 8 && (z0 || z1);
    const must = t === 1 || t === 2 ? last === 0 : t === 3 ? last <= 1 : 0;
    if (pr) o.push(s | (ts << 7) | (1 << 14));
    if (!must) o.push(s | (ts << 7));
  }
  for (let s = 0; s < 81; s++) {
    const p = b[s];
    if (!p || p >> 4 !== c) continue;
    const t = p & 15,
      f = (s / 9) | 0,
      r = s % 9;
    if (t === 1) pf[f] = 1;
    if (t === 3) {
      const kr = r + (c ? 2 : -2);
      if (kr >= 0 && kr < 9)
        for (let e = -1; e <= 1; e += 2) {
          const kf = f + e;
          if (kf >= 0 && kf < 9 && !(b[kf * 9 + kr] && b[kf * 9 + kr] >> 4 === c)) ad(s, kf * 9 + kr, t);
        }
    }
    for (let j = 0; j < 8; j++) {
      const sl = (SLD[t] >> j) & 1;
      if (!((STEP[t] >> j) & 1) && !sl) continue;
      const a = c ? FL[j] : j;
      let nf = f + DF[a],
        nr = r + DR[a];
      while (nf >= 0 && nf < 9 && nr >= 0 && nr < 9) {
        const q = b[nf * 9 + nr];
        if (q && q >> 4 === c) break;
        ad(s, nf * 9 + nr, t);
        if (q || !sl) break;
        nf += DF[a];
        nr += DR[a];
      }
    }
  }
  for (let d = 1; d < 8; d++) {
    if (!hd[d]) continue;
    for (let u = 0; u < 81; u++) {
      if (b[u]) continue;
      const uf = (u / 9) | 0,
        ur = u % 9,
        ul = c ? 8 - ur : ur;
      if ((d <= 2 && ul === 0) || (d === 3 && ul <= 1) || (d === 1 && pf[uf])) continue;
      o.push(81 | (u << 7) | (d << 15));
    }
  }
  return o;
}

/* マス s に、色 c の駒の利きがあるか */
function atk(P, s, c) {
  const b = P.b,
    f = (s / 9) | 0,
    r = s % 9,
    kr = r + (c ? -2 : 2);
  if (kr >= 0 && kr < 9) {
    for (let e = -1; e <= 1; e += 2) {
      const kf = f + e;
      if (kf >= 0 && kf < 9 && b[kf * 9 + kr] === (3 | (c << 4))) return 1;
    }
  }
  for (let i = 0; i < 8; i++) {
    const a = (i + 4) & 7,
      j = c ? FL[a] : a;
    let nf = f + DF[i],
      nr = r + DR[i],
      k = 1;
    while (nf >= 0 && nf < 9 && nr >= 0 && nr < 9) {
      const p = b[nf * 9 + nr];
      if (p) {
        if (p >> 4 === c) {
          const t = p & 15;
          if (((STEP[t] >> j) & 1 && k === 1) || (SLD[t] >> j) & 1) return 1;
        }
        break;
      }
      nf += DF[i];
      nr += DR[i];
      k++;
    }
  }
  return 0;
}

function make(P, m) {
  const f = m & 127,
    t = (m >> 7) & 127,
    pr = (m >> 14) & 1,
    d = m >> 15,
    c = P.side,
    b = P.b,
    cap = b[t];
  if (f === 81) {
    b[t] = d | (c << 4);
    P.h[c][d]--;
  } else {
    let p = b[f];
    b[f] = 0;
    if (pr) p += 8;
    b[t] = p;
    if ((p & 15) === 8) P.k[c] = t;
    if (cap) {
      const ct = cap & 15;
      P.h[c][ct > 8 ? ct - 8 : ct]++;
    }
  }
  P.side ^= 1;
  return cap;
}

function undo(P, m, cap) {
  const f = m & 127,
    t = (m >> 7) & 127,
    pr = (m >> 14) & 1,
    d = m >> 15,
    c = P.side ^ 1,
    b = P.b;
  if (f === 81) {
    b[t] = 0;
    P.h[c][d]++;
  } else {
    let p = b[t];
    if (pr) p -= 8;
    b[f] = p;
    b[t] = cap;
    if ((p & 15) === 8) P.k[c] = f;
    if (cap) {
      const ct = cap & 15;
      P.h[c][ct > 8 ? ct - 8 : ct]--;
    }
  }
  P.side = c;
}

function legal(P) {
  const ms = gen(P),
    o = [],
    c = P.side;
  for (let i = 0; i < ms.length; i++) {
    const m = ms[i],
      cap = make(P, m);
    let ok = !atk(P, P.k[c], c ^ 1);
    if (ok && m >> 15 === 1 && atk(P, P.k[c ^ 1], c) && !legal(P).length) ok = false; /* 打ち歩詰め */
    undo(P, m, cap);
    if (ok) o.push(m);
  }
  return o;
}

function inCheck(P) {
  return !!atk(P, P.k[P.side], P.side ^ 1);
}

/* ---- 手の表記(USI) ---- */
const sqName = (x) => ((x / 9) | 0) + 1 + 'abcdefghi'[x % 9];

function m2u(m) {
  const f = m & 127,
    t = (m >> 7) & 127;
  return (f === 81 ? 'PLNSGBR'[(m >> 15) - 1] + '*' : sqName(f)) + sqName(t) + ((m >> 14) & 1 ? '+' : '');
}

function u2m(u) {
  const sq = (i) => (u.charCodeAt(i) - 49) * 9 + (u.charCodeAt(i + 1) - 97);
  if (u[1] === '*') return 81 | (sq(2) << 7) | (('PLNSGBR'.indexOf(u[0]) + 1) << 15);
  return sq(0) | (sq(2) << 7) | (u.length > 4 ? 16384 : 0);
}

/* '2a' → 盤の添字(不正なら -1) */
function sqIndex(sq) {
  if (typeof sq !== 'string' || !/^[1-9][a-i]$/.test(sq)) return -1;
  return (sq.charCodeAt(0) - 49) * 9 + (sq.charCodeAt(1) - 97);
}

/* ---- SFEN ⇔ 局面 ---- */
function parseSfenRaw(sfen) {
  if (typeof sfen !== 'string') throw new Error('SFENが文字列ではありません');
  const parts = sfen.trim().replace(/^(sfen|position sfen)\s+/, '').split(/\s+/);
  if (parts.length < 3) throw new Error('SFENの形式が不正です');
  const rows = parts[0].split('/');
  if (rows.length !== 9) throw new Error('SFENの段の数が不正です');
  const P = { b: new Int8Array(81), h: [new Int8Array(8), new Int8Array(8)], side: 0, k: [-1, -1] };
  rows.forEach((row, r) => {
    let col = 0,
      promo = 0;
    for (const ch of row) {
      if (ch === '+') {
        promo = 8;
        continue;
      }
      if (/[1-9]/.test(ch)) {
        col += +ch;
        promo = 0;
        continue;
      }
      const t = LETTER.indexOf(ch.toUpperCase());
      if (t < 1 || col > 8 || (promo && (t === 5 || t === 8))) throw new Error('SFENの駒が不正です: ' + ch);
      const c = ch === ch.toUpperCase() ? 0 : 1,
        idx = (8 - col) * 9 + r;
      P.b[idx] = (t + promo) | (c << 4);
      if (t === 8) P.k[c] = idx;
      col++;
      promo = 0;
    }
    if (col !== 9) throw new Error('SFENの筋の数が不正です');
  });
  if (P.k[0] < 0 || P.k[1] < 0) throw new Error('玉が1枚ずつ必要です');
  if (parts[1] !== 'b' && parts[1] !== 'w') throw new Error('手番が不正です');
  P.side = parts[1] === 'w' ? 1 : 0;
  if (parts[2] !== '-') {
    let n = '';
    for (const ch of parts[2]) {
      if (/[0-9]/.test(ch)) {
        n += ch;
        continue;
      }
      const t = LETTER.indexOf(ch.toUpperCase());
      if (t < 1 || t > 7) throw new Error('SFENの持駒が不正です');
      P.h[ch === ch.toUpperCase() ? 0 : 1][t] += n ? +n : 1;
      n = '';
    }
  }
  return { P, ply: parts[3] ? Math.max(1, parseInt(parts[3], 10) || 1) : 1 };
}

function toSfenRaw(P, ply) {
  const rows = [];
  let hs = '';
  for (let r = 0; r < 9; r++) {
    let row = '',
      e = 0;
    for (let f = 8; f >= 0; f--) {
      const p = P.b[f * 9 + r];
      if (!p) {
        e++;
        continue;
      }
      if (e) {
        row += e;
        e = 0;
      }
      const t = p & 15,
        pro = t > 8,
        ch = LETTER[pro ? t - 8 : t];
      row += (pro ? '+' : '') + (p >> 4 ? ch.toLowerCase() : ch);
    }
    if (e) row += e;
    rows.push(row);
  }
  [0, 1].forEach((c) => {
    [7, 6, 5, 4, 3, 2, 1].forEach((t) => {
      const n = P.h[c][t];
      if (n) hs += (n > 1 ? n : '') + (c ? LETTER[t].toLowerCase() : LETTER[t]);
    });
  });
  return rows.join('/') + ' ' + (P.side ? 'w' : 'b') + ' ' + (hs || '-') + ' ' + (ply || 1);
}

/* ---- 詰み探索(攻め方は王手だけ、受け方は全合法手) ---- */
function mateSearch(P, plies, st) {
  /* 攻め方の手番。plies 手以内(奇数)で詰ませる手順を返す。なければ null */
  if (plies < 1) return null;
  const c = P.side,
    ms = legal(P);
  for (const m of ms) {
    const cap = make(P, m);
    if (!atk(P, P.k[c ^ 1], c)) {
      undo(P, m, cap);
      continue; /* 王手でない手は読まない */
    }
    if (++st.nodes > st.max) {
      undo(P, m, cap);
      st.truncated = true;
      return null;
    }
    const defs = legal(P);
    if (!defs.length) {
      undo(P, m, cap);
      return [m];
    }
    if (plies >= 3) {
      let all = true,
        longest = null;
      for (const d of defs) {
        const cap2 = make(P, d),
          sub = mateSearch(P, plies - 2, st);
        undo(P, d, cap2);
        if (!sub) {
          all = false;
          break;
        }
        if (!longest || sub.length + 1 > longest.length) longest = [d, ...sub];
      }
      if (all && longest) {
        undo(P, m, cap);
        return [m, ...longest];
      }
    }
    undo(P, m, cap);
    if (st.truncated) return null;
  }
  return null;
}

/* ======================= IndexedDB(エンジン・NNの保存) ======================= */
function idbOpen() {
  return new Promise((res, rej) => {
    const q = indexedDB.open('shogi-manager', 1);
    q.onupgradeneeded = () => q.result.createObjectStore('kv');
    q.onsuccess = () => res(q.result);
    q.onerror = () => rej(q.error);
  });
}
async function idbGet(k) {
  try {
    const d = await idbOpen();
    return await new Promise((res) => {
      const r = d.transaction('kv').objectStore('kv').get(k);
      r.onsuccess = () => res(r.result);
      r.onerror = () => res(undefined);
    });
  } catch (e) {
    return undefined;
  }
}
async function idbPut(k, v) {
  try {
    const d = await idbOpen();
    await new Promise((res) => {
      const t = d.transaction('kv', 'readwrite');
      t.objectStore('kv').put(v, k);
      t.oncomplete = res;
      t.onerror = res;
    });
  } catch (e) {}
}

/* 詰みの評価値の扱い */
const mateK = (s) => (s >= 29000 ? 2 : s <= -29000 ? 0 : 1);

/* ======================= クラス本体 ======================= */
export default class ShogiManager {
  static START_SFEN = START_SFEN;

  /**
   * @param {object} [o]
   * @param {string[]} [o.haoUrls]      hao.bin(評価関数)の取得先。上から順に試す
   * @param {string[]} [o.engineDirs]   やねうら王(.js/.worker.js/.wasm)があるフォルダ。上から順に試す
   * @param {number} [o.threads]        スレッド数(既定: CPUの半分、最大4)
   * @param {number} [o.hashMB]         ハッシュ(MB。既定128)
   * @param {(msg:string, pct:number)=>void} [o.onLoad]  init() の進捗(メッセージ, 0〜100)
   */
  constructor(o = {}) {
    const here = new URL('./', import.meta.url).href;
    this.haoUrls = o.haoUrls || [
      new URL('../shogi-nn/hao.bin', import.meta.url).href,
      'https://mathotagamma.github.io/statics/shogi-nn/hao.bin',
      'https://github.com/MathotaGamma/MathotaGamma.github.io/raw/main/statics/shogi-nn/hao.bin',
      'https://media.githubusercontent.com/media/MathotaGamma/MathotaGamma.github.io/main/statics/shogi-nn/hao.bin'
    ];
    this.engineDirs = o.engineDirs || [
      here,
      'https://unpkg.com/@mizarjp/yaneuraou.halfkp@7.6.2-alpha.2/lib/',
      'https://cdn.jsdelivr.net/npm/@mizarjp/yaneuraou.halfkp@7.6.2-alpha.2/lib/'
    ];
    this.threads = o.threads || Math.max(1, Math.min(4, ((navigator.hardwareConcurrency || 2) / 2) | 0 || 1));
    this.hashMB = o.hashMB || 128;
    this.onLoad = o.onLoad || (() => {});
    this.ready = false;
    this.netName = '';
    this._initP = null;
    this._mod = null;
    this._cur = null;
    this._queue = null;
    this._stopping = false;
    this._readyRes = null;
  }

  /* ---------------- ルール(init 不要) ---------------- */

  /** 合法手の一覧(USI形式) */
  legalMoves(sfen) {
    const { P } = parseSfenRaw(sfen);
    return legal(P).map(m2u);
  }

  /** SFENとして正しい局面か */
  isValidSfen(sfen) {
    try {
      parseSfenRaw(sfen);
      return true;
    } catch (e) {
      return false;
    }
  }

  /**
   * 局面を読み取る。
   * board[row][col]: row 0=1段目(a) 〜 8=9段目(i)、col 0=9筋 〜 8=1筋(SFENの並びと同じ)。
   * 駒は { color:'b'|'w', type:'P'|'L'|'N'|'S'|'G'|'B'|'R'|'K', promoted:boolean, sfen:'+p' など } か null。
   */
  parseSfen(sfen) {
    const { P, ply } = parseSfenRaw(sfen);
    const board = [];
    for (let r = 0; r < 9; r++) {
      const row = [];
      for (let col = 0; col < 9; col++) row.push(this._piece(P.b[(8 - col) * 9 + r]));
      board.push(row);
    }
    const hands = { b: {}, w: {} };
    [0, 1].forEach((c) => {
      for (let t = 7; t >= 1; t--) if (P.h[c][t]) hands[c ? 'w' : 'b'][LETTER[t]] = P.h[c][t];
    });
    return { board, hands, turn: P.side ? 'w' : 'b', ply, check: inCheck(P) };
  }

  /** 座標('2a' など)にある駒。なければ null */
  pieceAt(sfen, sq) {
    const i = sqIndex(sq);
    if (i < 0) throw new Error('座標が不正です: ' + sq);
    return this._piece(parseSfenRaw(sfen).P.b[i]);
  }

  /** 手を指した後の SFEN(不正な手は Error) */
  applyMove(sfen, move) {
    const { P, ply } = parseSfenRaw(sfen);
    const m = u2m(move);
    if (!legal(P).includes(m)) throw new Error('不正な手です: ' + move);
    make(P, m);
    return toSfenRaw(P, ply + 1);
  }

  /** 手番側が王手されているか */
  isCheck(sfen) {
    return inCheck(parseSfenRaw(sfen).P);
  }

  /** 手番側が詰まされているか(合法手がなく王手されている) */
  isCheckmate(sfen) {
    const { P } = parseSfenRaw(sfen);
    return inCheck(P) && !legal(P).length;
  }

  /**
   * 指定した手数(plies。奇数)まで読んで詰みを探す。エンジン不要。攻め方は王手だけを読む。
   * @returns {{found:boolean, plies:number, moves:string[], nodes:number, truncated:boolean}}
   *   found: 見つかったか / moves: 詰み手順(USI) / truncated: maxNodes で打ち切ったか
   */
  findMate(sfen, depth = 7, { maxNodes = 300000 } = {}) {
    const { P } = parseSfenRaw(sfen);
    const st = { nodes: 0, max: maxNodes, truncated: false };
    for (let d = 1; d <= depth; d += 2) {
      const pv = mateSearch(P, d, st);
      if (pv) return { found: true, plies: pv.length, moves: this._pvUsi(P, pv), nodes: st.nodes, truncated: false };
      if (st.truncated) break;
    }
    return { found: false, plies: 0, moves: [], nodes: st.nodes, truncated: st.truncated };
  }

  /* ---------------- 解析(やねうら王) ---------------- */

  /** エンジンと評価関数を読み込む。解析を使う前に1回だけ呼ぶ(何回呼んでも同じPromise) */
  init() {
    if (!this._initP)
      this._initP = this._init().catch((e) => {
        this._initP = null;
        throw e;
      });
    return this._initP;
  }

  /**
   * 局面を解析する。深さ・時間をどちらも指定しない(0)と、stop() するまで続く。
   * @param {string} sfen
   * @param {object} [o]
   * @param {number} [o.depth=0]    深さ(0=無制限)
   * @param {number} [o.time=0]     時間(ミリ秒。0=無制限)
   * @param {number} [o.multipv=0]  取得する順位の数(0=すべての合法手)
   * @param {(p:object)=>void} [o.onProgress]  途中経過(getProgress() と同じ形)を受け取る
   * @returns {Promise<object>} 結果:
   *   { sfen, turn, done, stopped, depth, eval, evalBlack, mate, bestmove,
   *     moves:[{ rank, move, score, mate, depth, pv }] }
   *   eval=手番側から見た評価値(cp)、evalBlack=先手から見た評価値、mate=詰みまでの手数(+:手番側が詰ます/-:詰まされる/null)
   *   moves は順位順。深さが浅い手や詰まされる手は下に並ぶ
   */
  async analyze(sfen, o = {}) {
    const { P, ply } = parseSfenRaw(sfen);
    await this.init();
    const n = legal(P).length,
      norm = toSfenRaw(P, ply);
    return new Promise((resolve) => {
      const run = {
        sfen: norm,
        turn: P.side ? 'w' : 'b',
        depth: o.depth | 0,
        time: o.time | 0,
        mpv: Math.max(1, Math.min(n || 1, o.multipv > 0 ? o.multipv | 0 : 300)),
        onProgress: o.onProgress,
        entries: new Map(),
        maxDepth: 0,
        bestmove: '',
        stopped: false,
        resolve
      };
      if (this._queue) this._finish(this._queue, false, true);
      if (this._cur) this._cur.stopped = true;
      this._queue = run;
      this._kick();
    });
  }

  /** 実行中の解析の、いまの途中経過(なければ null) */
  getProgress() {
    return this._cur ? this._snap(this._cur, false) : null;
  }

  /** 実行中の解析を止める。analyze() のPromiseは、そこまでの結果で完了する */
  stop() {
    if (this._queue) {
      this._finish(this._queue, false, true);
      this._queue = null;
    }
    if (this._cur) {
      this._cur.stopped = true;
      this._stopEngine();
    }
  }

  /** エンジンを終了する */
  destroy() {
    this.stop();
    try {
      this._send('quit');
      if (this._mod && this._mod.terminate) this._mod.terminate();
    } catch (e) {}
    this._mod = null;
    this.ready = false;
    this._initP = null;
  }

  /* ---------------- 内部 ---------------- */
  _piece(p) {
    if (!p) return null;
    const t = p & 15,
      pro = t > 8,
      base = LETTER[pro ? t - 8 : t],
      color = p >> 4 ? 'w' : 'b';
    return { color, type: base, promoted: pro, sfen: (pro ? '+' : '') + (color === 'w' ? base.toLowerCase() : base) };
  }

  _pvUsi(P, pv) {
    return pv.map(m2u);
  }

  _send(c) {
    if (this._mod) this._mod.postMessage(c);
  }

  async _fetchCached(key, names, dirs, asText, minBytes, label, size) {
    const c = await idbGet(key);
    if (c) return c;
    let err = '';
    for (const base of dirs) {
      for (const name of names) {
        try {
          const r = await fetch(base + name);
          if (!r.ok) throw new Error('HTTP ' + r.status);
          const tot = +r.headers.get('content-length') || size || 0,
            ch = [];
          let n = 0;
          const rd = r.body.getReader();
          for (;;) {
            const x = await rd.read();
            if (x.done) break;
            ch.push(x.value);
            n += x.value.length;
            if (!asText) this.onLoad(label + ' ' + (n / 1048576).toFixed(0) + 'MB', tot ? Math.min(95, (n * 95) / tot) : 50);
          }
          const u8 = new Uint8Array(n);
          let o = 0;
          ch.forEach((q) => {
            u8.set(q, o);
            o += q.length;
          });
          if (!asText && n < minBytes) throw new Error('サイズ不正');
          const val = asText ? new TextDecoder().decode(u8) : u8.buffer;
          idbPut(key, val);
          return val;
        } catch (e) {
          err += base + name + ': ' + e.message + ' ';
        }
      }
    }
    throw new Error(label + ' の取得に失敗: ' + err);
  }

  async _init() {
    if (!globalThis.crossOriginIsolated) throw new Error('このページは cross-origin isolated ではありません(/statics/shogi/coi-serviceworker.js を <script> で読み込み、初回は再読込してください)');
    const glue = await this._fetchCached('yoJs', ['yaneuraou.halfkp.js'], this.engineDirs, true, 0, 'エンジンJS'),
      wk = await this._fetchCached('yoWk', ['yaneuraou.halfkp.worker.js'], this.engineDirs, true, 0, 'エンジンWorker'),
      wasm = await this._fetchCached('yoWasm', ['yaneuraou.halfkp.wasm'], this.engineDirs, false, 1e6, 'やねうら王WASM', 61754225);
    this.onLoad('やねうら王を起動中…', 97);
    const jsUrl = URL.createObjectURL(new Blob([glue], { type: 'text/javascript' })),
      wkUrl = URL.createObjectURL(new Blob([wk], { type: 'text/javascript' }));
    await new Promise((res, rej) => {
      const sc = document.createElement('script');
      sc.src = jsUrl;
      sc.onload = res;
      sc.onerror = () => rej(new Error('エンジンJSの読込に失敗'));
      document.head.appendChild(sc);
    });
    const mod = await globalThis.YaneuraOu_HalfKP({
      wasmBinary: wasm,
      locateFile: (n) => (/worker/.test(n) ? wkUrl : n),
      mainScriptUrlOrBlob: jsUrl
    });
    this._mod = mod;
    mod.addMessageListener((l) => this._onLine(l));
    this._send('usi');
    this._send('setoption name Threads value ' + this.threads);
    this._send('setoption name USI_Hash value ' + this.hashMB);
    this._send('setoption name NetworkDelay value 0');
    this._send('setoption name NetworkDelay2 value 0');
    let net = null;
    try {
      net = await this._fetchCached('hao', [''], this.haoUrls.map((u) => u), false, 1e7, 'hao.bin', 64217066);
    } catch (e) {
      this.onLoad('hao.bin を取得できないため、内蔵の評価関数を使います', 98);
    }
    if (net) {
      mod.FS.writeFile('/hao.bin', new Uint8Array(net));
      this._send('setoption name EvalDir value .');
      this._send('setoption name EvalFile value hao.bin');
      this._send('setoption name FV_SCALE value 20');
      this.netName = 'hao.bin';
    } else this.netName = '内蔵';
    await new Promise((res) => {
      this._readyRes = res;
      this._send('isready');
    });
    this.ready = true;
    this.onLoad('準備完了', 100);
  }

  _kick() {
    if (!this.ready) return;
    if (this._cur) {
      this._stopEngine();
      return;
    }
    const run = this._queue;
    if (!run) return;
    this._queue = null;
    this._cur = run;
    this._stopping = false;
    this._send('setoption name MultiPV value ' + run.mpv);
    this._send('position sfen ' + run.sfen);
    this._send(run.time || run.depth ? 'go' + (run.time ? ' movetime ' + run.time : '') + (run.depth ? ' depth ' + run.depth : '') : 'go infinite');
  }

  _stopEngine() {
    if (this._stopping) return;
    this._stopping = true;
    this._send('stop');
  }

  _onLine(l) {
    if (l === 'readyok') {
      if (this._readyRes) this._readyRes();
      this._readyRes = null;
      return;
    }
    const run = this._cur;
    if (l.indexOf('bestmove') === 0) {
      this._cur = null;
      this._stopping = false;
      if (run) {
        run.bestmove = l.split(/\s+/)[1] || '';
        if (!run.entries.size && /^([1-9][a-i]|[PLNSGBR]\*)[1-9][a-i]\+?$/.test(run.bestmove)) run.entries.set(run.bestmove, { u: run.bestmove, s: 0, d: 0, k: 1, mate: null, pv: [run.bestmove] });
        this._finish(run, !run.stopped, false);
      }
      this._kick();
      return;
    }
    if (!run || l.indexOf('info ') !== 0 || l.indexOf('info string') === 0) return;
    if (l.indexOf(' lowerbound') > 0 || l.indexOf(' upperbound') > 0) return;
    const mp = /multipv (\d+)/.exec(l),
      sc = /score (cp|mate) (-?\d+)/.exec(l),
      pvA = / pv (.+)$/.exec(l),
      dp = /depth (\d+)/.exec(l);
    if (!sc || !pvA || !dp) return;
    const v = +sc[2];
    if (sc[1] === 'cp' && Math.abs(v) >= 29000) return; /* 詰み以外の異常値は無視 */
    const pv = pvA[1].trim().split(/\s+/),
      s = sc[1] === 'cp' ? v : v > 0 ? 30000 - v : -30000 - v;
    run.entries.set(pv[0], { u: pv[0], s, d: +dp[1], k: mp ? +mp[1] : 1, mate: sc[1] === 'mate' ? v : null, pv });
    run.maxDepth = Math.max(run.maxDepth, +dp[1]);
    if (run.onProgress) {
      try {
        run.onProgress(this._snap(run, false));
      } catch (e) {}
    }
  }

  _snap(run, done) {
    const md = run.maxDepth,
      list = [...run.entries.values()].sort((a, b) => {
        const ka = mateK(a.s),
          kb = mateK(b.s);
        if (ka !== kb) return kb - ka;
        if (ka === 1) return (b.d >= md - 1) - (a.d >= md - 1) || b.s - a.s || a.k - b.k;
        return b.s - a.s || a.k - b.k;
      }),
      moves = list.map((e, i) => ({ rank: i + 1, move: e.u, score: e.s, mate: e.mate, depth: e.d, pv: e.pv })),
      best = moves[0];
    return {
      sfen: run.sfen,
      turn: run.turn,
      done,
      stopped: run.stopped,
      depth: md,
      eval: best ? best.score : null,
      evalBlack: best ? best.score * (run.turn === 'w' ? -1 : 1) : null,
      mate: best ? best.mate : null,
      bestmove: run.bestmove,
      moves
    };
  }

  _finish(run, done, dropped) {
    if (run.finished) return;
    run.finished = true;
    if (dropped) run.stopped = true;
    run.resolve(this._snap(run, done));
  }
                                                 }
