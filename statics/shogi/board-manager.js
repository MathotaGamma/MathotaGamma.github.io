/**
 * board-manager.js
 * 将棋盤を canvas に描き、タッチ・クリック・ドラッグの操作も受け持つクラス。
 * 合法手は /statics/shogi/manager.js から取り出す(エンジンの読込は不要)。
 *
 * 置き場所: /activities/shogi/board-manager.js
 * 使い方:
 *   import ShogiBoard from '/activities/shogi/board-manager.js';
 *   const board = new ShogiBoard(document.querySelector('canvas'), {
 *     sfen: 'startpos 相当は省略',
 *     onMove: (sfen, move) => { console.log(sfen, move); }   // sfen=指した後の局面, move='2a2b' など(USI)
 *   });
 *
 * 画面の大きさは canvas の CSS サイズ(width/height)に合わせる。盤・持駒・座標が収まるよう自動で縮尺する。
 */
import ShogiManager from '/statics/shogi/manager.js';

const KANJI = { P: '歩', L: '香', N: '桂', S: '銀', G: '金', B: '角', R: '飛', K: '玉' };
const KANJI_PRO = { P: 'と', L: '杏', N: '圭', S: '全', B: '馬', R: '龍' };
const HAND_ORDER = ['R', 'B', 'G', 'S', 'N', 'L', 'P'];
const RANKS = 'abcdefghi';
const ZEN = '１２３４５６７８９';
const KAN = '一二三四五六七八九';

const DEFAULT_THEME = {
  bg: 'transparent',
  board: '#e3b36a',
  line: '#5b3a12',
  piece: '#f6dca0',
  pieceEdge: '#5b3a12',
  text: '#222',
  promoted: '#c0201c',
  hand: 'rgba(255,255,255,0.08)',
  coord: '#bbb',
  last: 'rgba(255,215,0,0.40)',
  select: 'rgba(60,150,255,0.45)',
  target: 'rgba(0,130,40,0.60)',
  check: 'rgba(255,0,0,0.45)',
  arrow: 'rgba(0,120,255,0.65)'
};

export default class ShogiBoard {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {object} [o]
   * @param {string}  [o.sfen]            最初の局面(省略時は平手)
   * @param {(sfen:string, move:string)=>(void|boolean|Promise<void|boolean>)} [o.onMove]
   *        指したあとに呼ばれる。sfen=指した後の局面、move=指した手(USI。'2a2b' / '2b3a+' / 'P*5e')。
   *        false を返す(Promiseも可)と、その手は取り消されて元の局面に戻る
   * @param {ShogiManager} [o.manager]    使い回すマネージャー(省略時は新規。エンジンは読み込まない)
   * @param {boolean} [o.flipped=false]   後手を下にして表示
   * @param {boolean} [o.interactive=true] 操作を受け付けるか
   * @param {'b'|'w'|null} [o.playerColor=null] 操作できる側(null=手番の側。'b'なら先手の番のときだけ操作可)
   * @param {boolean} [o.showCoords=true] 筋・段の数字を出すか
   * @param {object}  [o.theme]           色の上書き(DEFAULT_THEME のキー)
   */
  constructor(canvas, o = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.manager = o.manager || new ShogiManager();
    this.onMove = o.onMove || null;
    this.flipped = !!o.flipped;
    this.interactive = o.interactive !== false;
    this.playerColor = o.playerColor || null;
    this.showCoords = o.showCoords !== false;
    this.theme = { ...DEFAULT_THEME, ...(o.theme || {}) };
    this.lastMove = null;
    this.arrows = [];
    this._sel = null;
    this._drag = null;
    this._promo = null;
    this._hits = [];
    this._moves = [];
    this.setSfen(o.sfen || ShogiManager.START_SFEN, { redraw: false });

    canvas.style.touchAction = 'none';
    this._down = (e) => this._onDown(e);
    this._move = (e) => this._onMove(e);
    this._up = (e) => this._onUp(e);
    canvas.addEventListener('pointerdown', this._down);
    canvas.addEventListener('pointermove', this._move);
    canvas.addEventListener('pointerup', this._up);
    canvas.addEventListener('pointercancel', this._up);
    if (typeof ResizeObserver !== 'undefined') {
      this._ro = new ResizeObserver(() => this.resize());
      this._ro.observe(canvas);
    }
    this.resize();
  }

  /* ------------------------ 公開メソッド ------------------------ */

  /** 局面を設定する(不正なSFENは Error)。lastMove を渡すと、その手を強調する */
  setSfen(sfen, { lastMove = null, redraw = true } = {}) {
    this._info = this.manager.parseSfen(sfen);
    this.sfen = sfen;
    this._moves = this.manager.legalMoves(sfen);
    this.lastMove = lastMove;
    this._sel = null;
    this._promo = null;
    this._drag = null;
    if (redraw) this.render();
  }

  getSfen() {
    return this.sfen;
  }

  /** 手番側の合法手(USI) */
  getLegalMoves() {
    return this._moves.slice();
  }

  /** 後手を下にするか */
  setFlipped(b) {
    this.flipped = !!b;
    this.render();
  }

  flip() {
    this.setFlipped(!this.flipped);
  }

  /** 操作を受け付けるか */
  setInteractive(b) {
    this.interactive = !!b;
    this._sel = null;
    this._drag = null;
    this._promo = null;
    this.render();
  }

  /** 操作できる側('b' / 'w' / null=手番の側) */
  setPlayerColor(c) {
    this.playerColor = c || null;
    this._sel = null;
    this.render();
  }

  /** 直前の手の強調('7g7f' など。null で消す) */
  setLastMove(move) {
    this.lastMove = move || null;
    this.render();
  }

  /** 矢印を描く。例: [{ move: '7g7f', color: 'rgba(255,0,0,.6)' }]。空配列で消す */
  setArrows(arrows) {
    this.arrows = arrows || [];
    this.render();
  }

  /** 手を指す(プログラムから)。silent=true なら onMove を呼ばない */
  applyMove(move, { silent = false } = {}) {
    const prev = this.sfen,
      next = this.manager.applyMove(prev, move);
    this._commit(prev, next, move, silent);
  }

  /** 大きさが変わったときに呼ぶ(ResizeObserver があれば自動) */
  resize() {
    const r = this.canvas.getBoundingClientRect(),
      W = r.width || this.canvas.width,
      H = r.height || this.canvas.height,
      dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(W * dpr);
    this.canvas.height = Math.round(H * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.W = W;
    this.H = H;
    const pad = 4,
      c = Math.max(10, Math.min((W - pad * 2) / 9.5, (H - pad * 2) / 11.8));
    this.c = c;
    this.hh = c * 1.15;
    this.bx = (W - 9.5 * c) / 2;
    const y0 = (H - 11.8 * c) / 2;
    this.topY = y0;
    this.by = y0 + this.hh + 0.5 * c;
    this.botY = this.by + 9 * c;
    this.render();
  }

  /** 後片付け(イベントを外す) */
  destroy() {
    this.canvas.removeEventListener('pointerdown', this._down);
    this.canvas.removeEventListener('pointermove', this._move);
    this.canvas.removeEventListener('pointerup', this._up);
    this.canvas.removeEventListener('pointercancel', this._up);
    if (this._ro) this._ro.disconnect();
  }

  /* ------------------------ 座標の変換 ------------------------ */

  /* 盤の(row, col)[SFENの並び] → 画面上の中心座標 */
  _center(row, col) {
    const dr = this.flipped ? 8 - row : row,
      dc = this.flipped ? 8 - col : col;
    return { x: this.bx + (dc + 0.5) * this.c, y: this.by + (dr + 0.5) * this.c };
  }

  _sqCenter(sq) {
    return this._center(RANKS.indexOf(sq[1]), 9 - +sq[0]);
  }

  _hitAt(x, y) {
    for (const h of this._hits) if (x >= h.x && x < h.x + h.w && y >= h.y && y < h.y + h.h) return h;
    const c = this.c,
      dc = Math.floor((x - this.bx) / c),
      dr = Math.floor((y - this.by) / c);
    if (dc < 0 || dc > 8 || dr < 0 || dr > 8) return null;
    const row = this.flipped ? 8 - dr : dr,
      col = this.flipped ? 8 - dc : dc;
    return { kind: 'sq', sq: 9 - col + RANKS[row] };
  }

  /* ------------------------ 操作 ------------------------ */

  _turnColor() {
    return this.playerColor || this._info.turn;
  }

  _canMove() {
    return this.interactive && (!this.playerColor || this.playerColor === this._info.turn);
  }

  _targets() {
    const s = this._sel;
    if (!s) return [];
    const set = new Set();
    this._moves.forEach((m) => {
      if (s.kind === 'sq' ? m.slice(0, 2) === s.sq : m.slice(0, 2) === s.type + '*') set.add(m.slice(2, 4));
    });
    return [...set];
  }

  _pos(e) {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  _onDown(e) {
    if (!this.interactive) return;
    const p = this._pos(e);
    if (this._promo) {
      this._promoClick(p);
      return;
    }
    const h = this._hitAt(p.x, p.y);
    if (!h || !this._canMove()) return;
    const turn = this._info.turn;
    if (this._sel && h.kind === 'sq' && this._targets().includes(h.sq)) {
      this._tryMove(h.sq);
      return;
    }
    let own = false;
    if (h.kind === 'sq') {
      const pc = this.manager.pieceAt(this.sfen, h.sq);
      own = !!pc && pc.color === turn;
      if (own) this._sel = { kind: 'sq', sq: h.sq };
    } else if (h.kind === 'hand') {
      own = h.color === turn && h.n > 0;
      if (own) this._sel = { kind: 'drop', type: h.type };
    }
    if (!own) this._sel = null;
    else {
      this._drag = { x: p.x, y: p.y, sx: p.x, sy: p.y, moved: false, sel: this._sel };
      try {
        this.canvas.setPointerCapture(e.pointerId);
      } catch (er) {}
    }
    this.render();
  }

  _onMove(e) {
    if (!this._drag) return;
    const p = this._pos(e);
    this._drag.x = p.x;
    this._drag.y = p.y;
    if (Math.hypot(p.x - this._drag.sx, p.y - this._drag.sy) > 6) this._drag.moved = true;
    this.render();
  }

  _onUp(e) {
    const d = this._drag;
    if (!d) return;
    this._drag = null;
    if (d.moved) {
      const p = this._pos(e),
        h = this._hitAt(p.x, p.y);
      if (h && h.kind === 'sq' && this._sel && this._targets().includes(h.sq)) {
        this._tryMove(h.sq);
        return;
      }
    }
    this.render();
  }

  /* 選択中の駒を to へ。成・不成の両方が可能なら選ばせる */
  _tryMove(to) {
    const s = this._sel,
      base = s.kind === 'sq' ? s.sq : s.type + '*',
      cand = this._moves.filter((m) => m.slice(0, 2) === base && m.slice(2, 4) === to);
    if (!cand.length) return;
    if (cand.length > 1) {
      this._promo = { to, plain: cand.find((m) => !m.endsWith('+')), plus: cand.find((m) => m.endsWith('+')), from: s };
      this.render();
      return;
    }
    this.applyMove(cand[0]);
  }

  _promoRects() {
    const pr = this._promo,
      c = this._sqCenter(pr.to),
      s = this.c * 1.1,
      up = c.y > this.by + 4.5 * this.c ? -1 : 1,
      y = c.y + up * this.c * 1.1 - s / 2;
    let x = Math.min(Math.max(c.x - s, this.bx), this.bx + 9 * this.c - 2 * s);
    return [
      { x, y, w: s, h: s, move: pr.plus },
      { x: x + s, y, w: s, h: s, move: pr.plain }
    ];
  }

  _promoClick(p) {
    const hit = this._promoRects().find((r) => p.x >= r.x && p.x < r.x + r.w && p.y >= r.y && p.y < r.y + r.h);
    this._promo = null;
    if (hit) this.applyMove(hit.move);
    else this.render();
  }

  _commit(prev, next, move, silent) {
    const prevLast = this.lastMove;
    this.setSfen(next, { lastMove: move, redraw: true });
    if (silent || !this.onMove) return;
    const undo = () => {
      this.setSfen(prev, { lastMove: prevLast });
    };
    let r;
    try {
      r = this.onMove(next, move);
    } catch (e) {
      console.error(e);
      return;
    }
    if (r === false) undo();
    else if (r && typeof r.then === 'function')
      r.then((v) => {
        if (v === false && this.sfen === next) undo();
      }).catch((e) => console.error(e));
  }

  /* ------------------------ 描画 ------------------------ */

  render() {
    const g = this.ctx,
      t = this.theme,
      c = this.c;
    if (!g || !c) return;
    g.clearRect(0, 0, this.W, this.H);
    if (t.bg && t.bg !== 'transparent') {
      g.fillStyle = t.bg;
      g.fillRect(0, 0, this.W, this.H);
    }
    /* 盤 */
    g.fillStyle = t.board;
    g.fillRect(this.bx, this.by, 9 * c, 9 * c);
    /* 強調(直前の手・選択・王手) */
    const fill = (sq, col) => {
      const p = this._sqCenter(sq);
      g.fillStyle = col;
      g.fillRect(p.x - c / 2, p.y - c / 2, c, c);
    };
    if (this.lastMove) {
      if (this.lastMove[1] !== '*') fill(this.lastMove.slice(0, 2), t.last);
      fill(this.lastMove.slice(2, 4), t.last);
    }
    if (this._info.check) {
      for (let r = 0; r < 9; r++)
        for (let col = 0; col < 9; col++) {
          const pc = this._info.board[r][col];
          if (pc && pc.type === 'K' && pc.color === this._info.turn) fill(9 - col + RANKS[r], t.check);
        }
    }
    if (this._sel && this._sel.kind === 'sq') fill(this._sel.sq, t.select);
    /* 罫線 */
    g.strokeStyle = t.line;
    g.lineWidth = 1;
    g.beginPath();
    for (let i = 0; i <= 9; i++) {
      g.moveTo(this.bx + i * c, this.by);
      g.lineTo(this.bx + i * c, this.by + 9 * c);
      g.moveTo(this.bx, this.by + i * c);
      g.lineTo(this.bx + 9 * c, this.by + i * c);
    }
    g.stroke();
    g.fillStyle = t.line;
    [3, 6].forEach((a) =>
      [3, 6].forEach((b) => {
        g.beginPath();
        g.arc(this.bx + a * c, this.by + b * c, c * 0.07, 0, Math.PI * 2);
        g.fill();
      })
    );
    /* 座標 */
    if (this.showCoords) {
      g.fillStyle = t.coord;
      g.font = Math.round(c * 0.32) + 'px sans-serif';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      for (let i = 0; i < 9; i++) {
        const file = this.flipped ? i + 1 : 9 - i,
          rank = this.flipped ? 8 - i : i;
        g.fillText(ZEN[file - 1], this.bx + (i + 0.5) * c, this.by - c * 0.25);
        g.fillText(KAN[rank], this.bx + 9 * c + c * 0.25, this.by + (i + 0.5) * c);
      }
    }
    /* 駒 */
    const dragSq = this._drag && this._drag.moved && this._sel && this._sel.kind === 'sq' ? this._sel.sq : null;
    for (let r = 0; r < 9; r++)
      for (let col = 0; col < 9; col++) {
        const pc = this._info.board[r][col];
        if (!pc || 9 - col + RANKS[r] === dragSq) continue;
        const p = this._center(r, col);
        this._piece(p.x, p.y, c * 0.94, pc, (pc.color === 'w') !== this.flipped);
      }
    /* 指せる場所 */
    this._targets().forEach((sq) => {
      const p = this._sqCenter(sq),
        cap = this.manager.pieceAt(this.sfen, sq);
      g.strokeStyle = g.fillStyle = t.target;
      g.lineWidth = c * 0.08;
      g.beginPath();
      g.arc(p.x, p.y, cap ? c * 0.42 : c * 0.13, 0, Math.PI * 2);
      cap ? g.stroke() : g.fill();
    });
    /* 持駒 */
    this._hits = [];
    this._hands('b');
    this._hands('w');
    /* 矢印 */
    this.arrows.forEach((a) => this._arrow(a));
    /* ドラッグ中の駒 */
    if (this._drag && this._drag.moved) {
      const s = this._sel;
      let pc;
      if (s.kind === 'sq') pc = this.manager.pieceAt(this.sfen, s.sq);
      else pc = { color: this._info.turn, type: s.type, promoted: false };
      if (pc) this._piece(this._drag.x, this._drag.y, c * 1.05, pc, (pc.color === 'w') !== this.flipped);
    }
    /* 成・不成の選択 */
    if (this._promo) {
      g.fillStyle = 'rgba(0,0,0,0.45)';
      g.fillRect(0, 0, this.W, this.H);
      const base = this.manager.pieceAt(this.sfen, this._promo.from.sq) || { color: this._info.turn, type: this._promo.from.type, promoted: false },
        rs = this._promoRects();
      rs.forEach((r, i) => {
        g.fillStyle = '#fff';
        g.fillRect(r.x, r.y, r.w, r.h);
        this._piece(r.x + r.w / 2, r.y + r.h / 2, r.w * 0.9, { ...base, promoted: i === 0 }, base.color === 'w' !== this.flipped);
      });
    }
  }

  _hands(color) {
    const g = this.ctx,
      c = this.c,
      hand = this._info.hands[color],
      bottom = (color === 'b') !== this.flipped,
      y = bottom ? this.botY + 0.05 * c : this.topY,
      cw = c * 1.05;
    g.fillStyle = this.theme.hand;
    g.fillRect(this.bx, y, 9 * c, this.hh);
    let x = this.bx + 0.1 * c;
    for (const type of HAND_ORDER) {
      const n = hand[type] || 0;
      if (!n) continue;
      const cx = x + cw / 2,
        cy = y + this.hh / 2;
      this._piece(cx, cy, c * 0.9, { color, type, promoted: false }, (color === 'w') !== this.flipped);
      if (n > 1) {
        g.fillStyle = '#fff';
        g.font = 'bold ' + Math.round(c * 0.34) + 'px sans-serif';
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillText('×' + n, cx + c * 0.1, y + this.hh - c * 0.1);
      }
      if (this._sel && this._sel.kind === 'drop' && this._sel.type === type && color === this._info.turn) {
        g.strokeStyle = '#4af';
        g.lineWidth = 2;
        g.strokeRect(x, y + 2, cw, this.hh - 4);
      }
      this._hits.push({ kind: 'hand', color, type, n, x, y, w: cw, h: this.hh });
      x += cw;
    }
  }

  _piece(x, y, size, pc, rotate) {
    const g = this.ctx,
      t = this.theme,
      s = size;
    g.save();
    g.translate(x, y);
    if (rotate) g.rotate(Math.PI);
    g.beginPath();
    g.moveTo(0, -0.46 * s);
    g.lineTo(0.34 * s, -0.3 * s);
    g.lineTo(0.4 * s, 0.44 * s);
    g.lineTo(-0.4 * s, 0.44 * s);
    g.lineTo(-0.34 * s, -0.3 * s);
    g.closePath();
    g.fillStyle = t.piece;
    g.fill();
    g.strokeStyle = t.pieceEdge;
    g.lineWidth = Math.max(1, s * 0.03);
    g.stroke();
    const ch = pc.promoted ? KANJI_PRO[pc.type] : pc.type === 'K' && pc.color === 'w' ? '王' : KANJI[pc.type];
    g.fillStyle = pc.promoted ? t.promoted : t.text;
    g.font = 'bold ' + Math.round(s * 0.55) + 'px "Hiragino Mincho ProN","Yu Mincho","MS Mincho",serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(ch, 0, s * 0.08);
    g.restore();
  }

  _arrow(a) {
    const g = this.ctx,
      m = a.move;
    if (!m) return;
    const to = this._sqCenter(m.slice(2, 4));
    let from;
    if (m[1] === '*') {
      const hit = this._hits.find((h) => h.kind === 'hand' && h.type === m[0] && h.color === this._info.turn);
      if (!hit) return;
      from = { x: hit.x + hit.w / 2, y: hit.y + hit.h / 2 };
    } else from = this._sqCenter(m.slice(0, 2));
    const ang = Math.atan2(to.y - from.y, to.x - from.x),
      hl = this.c * 0.35,
      w = a.width || this.c * 0.14,
      ex = to.x - Math.cos(ang) * hl * 0.6,
      ey = to.y - Math.sin(ang) * hl * 0.6;
    g.strokeStyle = g.fillStyle = a.color || this.theme.arrow;
    g.lineWidth = w;
    g.lineCap = 'round';
    g.beginPath();
    g.moveTo(from.x, from.y);
    g.lineTo(ex, ey);
    g.stroke();
    g.beginPath();
    g.moveTo(to.x, to.y);
    g.lineTo(to.x - Math.cos(ang - 0.45) * hl, to.y - Math.sin(ang - 0.45) * hl);
    g.lineTo(to.x - Math.cos(ang + 0.45) * hl, to.y - Math.sin(ang + 0.45) * hl);
    g.closePath();
    g.fill();
  }
}
