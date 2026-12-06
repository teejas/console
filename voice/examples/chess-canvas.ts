type Board = (string | null)[][];
type Coords = { row: number; col: number };
interface ChessData {
  fen?: string;
  gameId?: string;
  ply?: number;
  turn?: string;
  playerSide?: string;
  moves?: string[];
  lastEventId?: string | null;
  appliedActionId?: string | null;
  [key: string]: unknown;
}
interface ChessMove {
  from: string;
  to: string;
  gameId?: string;
  ply?: number;
  eventId?: string;
  promotion?: string | null;
}
interface FenBoard {
  board: Board;
  turn: string;
  castling?: string;
  enPassant?: string;
  halfmove?: number;
  fullmove?: number;
}

export const INITIAL_CHESS_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

export const CHESS_INTERACTIONS_CONFIG = Object.freeze({
  enabled: true,
  allowedTypes: Object.freeze(['chess.move']),
  mode: 'single_pending',
});

const FILES = 'abcdefgh';
const SQUARE_RE = /^[a-h][1-8]$/;

export function createInitialChessData({ gameId = 'game-1', playerSide = 'w' } = {}) {
  return {
    gameId,
    fen: INITIAL_CHESS_FEN,
    ply: 0,
    turn: 'w',
    playerSide: playerSide === 'b' ? 'b' : 'w',
    moves: [] as string[],
    lastMove: null,
    lastEventId: null,
    appliedActionId: null,
    rejectedEventId: null,
    rejectedReason: null,
  };
}

function squareToCoords(sq: unknown) {
  if (typeof sq !== 'string' || !SQUARE_RE.test(sq)) return null;
  const col = FILES.indexOf(sq[0]);
  const row = 8 - Number(sq[1]);
  return { row, col };
}

function coordsToSquare(row: number, col: number) {
  return `${FILES[col]}${8 - row}`;
}

export function parseFenBoard(fen: unknown) {
  if (typeof fen !== 'string') return null;
  const parts = fen.trim().split(/\s+/);
  if (parts.length < 2) return null;
  const ranks = parts[0].split('/');
  if (ranks.length !== 8) return null;
  const board: Board = [];
  for (const rank of ranks) {
    const row: (string | null)[] = [];
    for (const ch of rank) {
      if (ch >= '1' && ch <= '8') {
        for (let i = 0; i < Number(ch); i++) row.push(null);
      } else if (/^[prnbqkPRNBQK]$/.test(ch)) {
        row.push(ch);
      } else {
        return null;
      }
    }
    if (row.length !== 8) return null;
    board.push(row);
  }
  const turn = parts[1] === 'b' ? 'b' : parts[1] === 'w' ? 'w' : null;
  if (!turn) return null;
  return {
    board,
    turn,
    castling: parts[2] || '-',
    enPassant: parts[3] || '-',
    halfmove: Number(parts[4] || 0),
    fullmove: Number(parts[5] || 1),
  };
}

export function serializeFenBoard({ board, turn, castling = '-', enPassant = '-', halfmove = 0, fullmove = 1 }: FenBoard) {
  const ranks = board.map(row => {
    let out = '';
    let empty = 0;
    for (const cell of row) {
      if (!cell) {
        empty += 1;
      } else {
        if (empty > 0) { out += String(empty); empty = 0; }
        out += cell;
      }
    }
    if (empty > 0) out += String(empty);
    return out;
  });
  return `${ranks.join('/')} ${turn} ${castling} ${enPassant} ${halfmove} ${fullmove}`;
}

const pieceSide = (piece: string | null) => (piece ? (piece === piece.toUpperCase() ? 'w' : 'b') : null);

function isPathClear(board: Board, r1: number, c1: number, r2: number, c2: number) {
  const dr = Math.sign(r2 - r1);
  const dc = Math.sign(c2 - c1);
  let r = r1 + dr;
  let c = c1 + dc;
  while (r !== r2 || c !== c2) {
    if (board[r][c] !== null) return false;
    r += dr;
    c += dc;
  }
  return true;
}

function canPieceAttack(board: Board, r1: number, c1: number, r2: number, c2: number) {
  const piece = board[r1][c1];
  if (!piece || (r1 === r2 && c1 === c2)) return false;
  const side = pieceSide(piece);
  const target = board[r2][c2];
  if (target && pieceSide(target) === side) return false;
  const dr = r2 - r1;
  const dc = c2 - c1;
  const adr = Math.abs(dr);
  const adc = Math.abs(dc);
  const kind = piece.toLowerCase();
  if (kind === 'p') {
    const dir = side === 'w' ? -1 : 1;
    return dr === dir && adc === 1;
  }
  if (kind === 'n') return (adr === 2 && adc === 1) || (adr === 1 && adc === 2);
  if (kind === 'b') return adr === adc && isPathClear(board, r1, c1, r2, c2);
  if (kind === 'r') return (dr === 0 || dc === 0) && isPathClear(board, r1, c1, r2, c2);
  if (kind === 'q') return (dr === 0 || dc === 0 || adr === adc) && isPathClear(board, r1, c1, r2, c2);
  if (kind === 'k') return adr <= 1 && adc <= 1;
  return false;
}

function isKingInCheck(board: Board, side: string) {
  const king = side === 'w' ? 'K' : 'k';
  let kr = -1;
  let kc = -1;
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      if (board[r][c] === king) { kr = r; kc = c; }
    }
  }
  if (kr === -1) return false;
  const enemy = side === 'w' ? 'b' : 'w';
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      if (pieceSide(board[r][c]) === enemy && canPieceAttack(board, r, c, kr, kc)) {
        return true;
      }
    }
  }
  return false;
}

function isPseudoLegalMove(board: Board, side: string, from: Coords, to: Coords) {
  const piece = board[from.row][from.col];
  if (!piece || pieceSide(piece) !== side) return false;
  const target = board[to.row][to.col];
  if (target && pieceSide(target) === side) return false;
  const dr = to.row - from.row;
  const dc = to.col - from.col;
  const kind = piece.toLowerCase();
  if (kind === 'p') {
    const dir = side === 'w' ? -1 : 1;
    const startRow = side === 'w' ? 6 : 1;
    if (dc === 0 && !target) {
      if (dr === dir) return true;
      if (from.row === startRow && dr === 2 * dir && !board[from.row + dir][from.col]) return true;
      return false;
    }
    if (Math.abs(dc) === 1 && dr === dir && target && pieceSide(target) !== side) {
      return true;
    }
    return false;
  }
  return canPieceAttack(board, from.row, from.col, to.row, to.col);
}

export function validateAndApplyChessMove(data: ChessData | null | undefined, move: ChessMove, { actionId = null }: { actionId?: string | null } = {}) {
  const base = data && typeof data === 'object' ? data : null;
  const parsed = parseFenBoard(base?.fen);
  const reject = (reason: string) => ({
    ok: false,
    reason,
    rejectedData: {
      ...(base || {}),
      rejectedEventId: move?.eventId ?? null,
      rejectedReason: reason,
    },
  });
  if (!base || !parsed) return reject('invalid_board');
  if (typeof move?.gameId === 'string' && typeof base.gameId === 'string' && move.gameId !== base.gameId) {
    return reject('stale_game');
  }
  if (Number.isSafeInteger(move?.ply) && Number.isSafeInteger(base.ply) && move.ply !== base.ply) {
    return reject('stale_ply');
  }
  const from = squareToCoords(move?.from);
  const to = squareToCoords(move?.to);
  if (!from || !to) return reject('invalid_squares');
  const side = parsed.turn;
  if (!isPseudoLegalMove(parsed.board, side, from, to)) {
    return reject('illegal_move');
  }
  const nextBoard = parsed.board.map(row => [...row]);
  const moving = nextBoard[from.row][from.col]!;
  const captured = nextBoard[to.row][to.col];
  nextBoard[from.row][from.col] = null;
  let placed = moving;
  if (moving.toLowerCase() === 'p' && (to.row === 0 || to.row === 7)) {
    const promo = ['q', 'r', 'b', 'n'].includes(move.promotion!) ? move.promotion! : 'q';
    placed = side === 'w' ? promo.toUpperCase() : promo;
  }
  nextBoard[to.row][to.col] = placed;
  if (isKingInCheck(nextBoard, side)) {
    return reject('leaves_king_in_check');
  }
  const nextTurn = side === 'w' ? 'b' : 'w';
  const nextFen = serializeFenBoard({
    board: nextBoard,
    turn: nextTurn,
    castling: parsed.castling,
    enPassant: '-',
    halfmove: (moving.toLowerCase() === 'p' || captured) ? 0 : parsed.halfmove! + 1,
    fullmove: side === 'b' ? parsed.fullmove! + 1 : parsed.fullmove,
  });
  const notation = `${move.from}${move.to}${placed !== moving ? placed.toLowerCase() : ''}`;
  const moves = Array.isArray(base.moves) ? [...base.moves, notation] : [notation];
  return {
    ok: true,
    nextData: {
      ...base,
      fen: nextFen,
      ply: (Number.isSafeInteger(base.ply) ? base.ply! : 0) + 1,
      turn: nextTurn,
      moves,
      lastMove: { from: move.from, to: move.to, side, notation },
      lastEventId: move.eventId ?? base.lastEventId ?? null,
      appliedActionId: actionId ?? base.appliedActionId ?? null,
      rejectedEventId: null,
      rejectedReason: null,
    },
  };
}

export function listLegalMoves(data: ChessData | null | undefined) {
  const parsed = parseFenBoard(data?.fen);
  if (!parsed) return [];
  const moves = [];
  for (let r1 = 0; r1 < 8; r1++) {
    for (let c1 = 0; c1 < 8; c1++) {
      if (pieceSide(parsed.board[r1][c1]) !== parsed.turn) continue;
      for (let r2 = 0; r2 < 8; r2++) {
        for (let c2 = 0; c2 < 8; c2++) {
          if (r1 === r2 && c1 === c2) continue;
          const from = coordsToSquare(r1, c1);
          const to = coordsToSquare(r2, c2);
          const res = validateAndApplyChessMove(data, { from, to, promotion: null });
          if (res.ok) moves.push({ from, to, promotion: null });
        }
      }
    }
  }
  return moves;
}

const PREFERRED_REPLIES = [
  { from: 'e7', to: 'e5' },
  { from: 'd7', to: 'd5' },
  { from: 'g8', to: 'f6' },
  { from: 'b8', to: 'c6' },
  { from: 'c7', to: 'c5' },
];

export function chooseLegalReplyMove(data: ChessData | null | undefined) {
  const legal = listLegalMoves(data);
  if (!legal.length) return null;
  for (const preferred of PREFERRED_REPLIES) {
    const match = legal.find(m => m.from === preferred.from && m.to === preferred.to);
    if (match) return match;
  }
  return legal[0];
}

export function buildChessCanvasHtml() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Console Chess</title>
<style>
  :root { color-scheme: dark; font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
  body { margin: 0; padding: 16px; background: #14171c; color: #e8edf2; display: flex; flex-direction: column; align-items: center; gap: 12px; }
  .header { width: 100%; max-width: 416px; display: flex; justify-content: space-between; align-items: baseline; }
  .title { font-size: 15px; font-weight: 600; }
  .meta { font-size: 12px; color: #9aa6b2; }
  .status { width: 100%; max-width: 416px; padding: 8px 10px; border-radius: 6px; background: #1e232b; border: 1px solid #2e3642; font-size: 13px; min-height: 18px; }
  .status[data-phase="uncertain"] { border-color: #c79a2b; color: #f3d27a; }
  .status[data-phase="rejected"], .status[data-phase="expired"], .status[data-phase="superseded"] { border-color: #c44b4b; color: #f3a1a1; }
  .board { display: grid; grid-template-columns: repeat(8, 52px); grid-template-rows: repeat(8, 52px); border: 1px solid #39424f; border-radius: 4px; overflow: hidden; }
  .sq { width: 52px; height: 52px; border: 0; padding: 0; margin: 0; font-size: 30px; line-height: 52px; cursor: pointer; display: flex; align-items: center; justify-content: center; }
  .sq.light { background: #d9cbb6; color: #16181c; }
  .sq.dark { background: #8f7054; color: #16181c; }
  .sq.selected { outline: 3px solid #4ea1ff; outline-offset: -3px; }
  .sq.last { box-shadow: inset 0 0 0 3px rgba(240, 200, 75, 0.75); }
  .sq:disabled { cursor: default; opacity: 0.92; }
  .moves { width: 100%; max-width: 416px; font-size: 12px; color: #9aa6b2; word-break: break-word; }
</style>
</head>
<body>
  <div class="header">
    <div class="title">Chess</div>
    <div class="meta" id="meta">Ply 0 · White to move</div>
  </div>
  <div class="status" id="status" data-phase="idle">Your move</div>
  <div class="board" id="board" role="grid" aria-label="Chess board"></div>
  <div class="moves" id="moves"></div>
<script>
(function () {
  'use strict';
  var GLYPHS = { K:'\\u2654', Q:'\\u2655', R:'\\u2656', B:'\\u2657', N:'\\u2658', P:'\\u2659', k:'\\u265A', q:'\\u265B', r:'\\u265C', b:'\\u265D', n:'\\u265E', p:'\\u265F' };
  var FILES = 'abcdefgh';
  var state = { data: null, dataRevision: 0, selected: null, pendingEventId: null, resolvedEvents: Object.create(null), phase: 'idle', slowTimer: null };
  var boardEl = document.getElementById('board');
  var statusEl = document.getElementById('status');
  var metaEl = document.getElementById('meta');
  var movesEl = document.getElementById('moves');

  function makeUuidV4() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = Math.floor(Math.random() * 16);
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  function clearSlowTimer() {
    if (state.slowTimer) { clearTimeout(state.slowTimer); state.slowTimer = null; }
  }

  function setStatus(phase, text) {
    state.phase = phase;
    statusEl.setAttribute('data-phase', phase);
    statusEl.textContent = text;
  }

  function parseFen(fen) {
    var rows = [];
    var ranks = String(fen || '').split(' ')[0].split('/');
    for (var r = 0; r < 8; r++) {
      var row = [];
      var rank = ranks[r] || '';
      for (var i = 0; i < rank.length; i++) {
        var ch = rank[i];
        if (ch >= '1' && ch <= '8') {
          for (var k = 0; k < Number(ch); k++) row.push(null);
        } else {
          row.push(ch);
        }
      }
      while (row.length < 8) row.push(null);
      rows.push(row);
    }
    return rows;
  }

  function isPlayerPiece(piece, playerSide) {
    if (!piece) return false;
    return playerSide === 'w' ? piece === piece.toUpperCase() : piece === piece.toLowerCase();
  }

  function isLocked() {
    if (!state.data) return true;
    if (state.pendingEventId) return true;
    if (state.phase === 'pending' || state.phase === 'queued' || state.phase === 'delivered' || state.phase === 'uncertain') return true;
    return state.data.turn !== state.data.playerSide;
  }

  function renderBoard() {
    var data = state.data;
    if (!data) return;
    var rows = parseFen(data.fen);
    var locked = isLocked();
    boardEl.innerHTML = '';
    for (var r = 0; r < 8; r++) {
      for (var c = 0; c < 8; c++) {
        var sq = FILES[c] + String(8 - r);
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'sq ' + ((r + c) % 2 === 0 ? 'light' : 'dark');
        if (state.selected === sq) btn.className += ' selected';
        if (data.lastMove && (data.lastMove.from === sq || data.lastMove.to === sq)) btn.className += ' last';
        btn.setAttribute('data-square', sq);
        btn.setAttribute('aria-label', sq);
        btn.disabled = locked;
        btn.textContent = rows[r][c] ? (GLYPHS[rows[r][c]] || '') : '';
        (function (square, piece) {
          btn.addEventListener('click', function () { onSquareClick(square, piece); });
        })(sq, rows[r][c]);
        boardEl.appendChild(btn);
      }
    }
    var sideLabel = data.turn === 'w' ? 'White to move' : 'Black to move';
    metaEl.textContent = 'Ply ' + String(data.ply || 0) + ' · ' + sideLabel;
    movesEl.textContent = Array.isArray(data.moves) && data.moves.length ? ('Moves: ' + data.moves.join(' ')) : '';
  }

  function onSquareClick(sq, piece) {
    if (isLocked() || !state.data) return;
    if (!state.selected) {
      if (isPlayerPiece(piece, state.data.playerSide)) {
        state.selected = sq;
        renderBoard();
      }
      return;
    }
    if (state.selected === sq) {
      state.selected = null;
      renderBoard();
      return;
    }
    if (isPlayerPiece(piece, state.data.playerSide)) {
      state.selected = sq;
      renderBoard();
      return;
    }
    var from = state.selected;
    state.selected = null;
    var eventId = makeUuidV4();
    state.pendingEventId = eventId;
    setStatus('pending', 'Sending move…');
    clearSlowTimer();
    state.slowTimer = setTimeout(function () {
      if (state.pendingEventId === eventId) {
        setStatus(state.phase, 'Orch is still processing…');
      }
    }, 5000);
    renderBoard();
    var baseRev = (window.consoleCanvas && typeof window.consoleCanvas.getDataRevision === 'function')
      ? window.consoleCanvas.getDataRevision()
      : state.dataRevision;
    var ok = window.consoleCanvas && window.consoleCanvas.emit({
      v: 1,
      type: 'chess.move',
      eventId: eventId,
      gameId: state.data.gameId,
      ply: state.data.ply,
      baseDataRevision: baseRev,
      from: from,
      to: sq,
      promotion: null,
    });
    if (!ok) {
      clearSlowTimer();
      state.pendingEventId = null;
      setStatus('rejected', 'Move rejected');
      renderBoard();
    }
  }

  window.addEventListener('canvas:data', function (event) {
    var next = event.detail;
    if (!next || typeof next !== 'object') return;
    var prevGameId = state.data ? state.data.gameId : null;
    state.data = next;
    state.dataRevision = Number.isSafeInteger(next.dataRevision) ? next.dataRevision : (state.dataRevision + 1);
    if (next.rejectedEventId) state.resolvedEvents[next.rejectedEventId] = true;
    if (next.canceledEventId) state.resolvedEvents[next.canceledEventId] = true;
    if (next.lastEventId) state.resolvedEvents[next.lastEventId] = true;
    if (next.rejectedEventId && next.rejectedEventId === state.pendingEventId) {
      clearSlowTimer();
      state.pendingEventId = null;
      setStatus('rejected', 'Move rejected');
    } else if (state.pendingEventId && ((next.canceledEventId && next.canceledEventId === state.pendingEventId)
        || (prevGameId && typeof next.gameId === 'string' && next.gameId !== prevGameId))) {
      state.resolvedEvents[state.pendingEventId] = true;
      clearSlowTimer();
      state.pendingEventId = null;
      setStatus('canceled', 'Move canceled; game updated');
    } else if (state.pendingEventId && next.lastEventId === state.pendingEventId) {
      clearSlowTimer();
      state.pendingEventId = null;
      setStatus('idle', next.turn === next.playerSide ? 'Your move' : 'Waiting for reply…');
    } else if (!state.pendingEventId) {
      setStatus('idle', next.turn === next.playerSide ? 'Your move' : 'Waiting for reply…');
    }
    renderBoard();
  });

  window.addEventListener('canvas:action-status', function (event) {
    var st = event.detail;
    if (!st || typeof st !== 'object') return;
    if (st.eventId && state.resolvedEvents[st.eventId]
        && (st.status === 'pending' || st.status === 'queued' || st.status === 'delivered' || st.status === 'uncertain')) {
      return;
    }
    if (st.eventId && !state.pendingEventId && (st.status === 'queued' || st.status === 'delivered' || st.status === 'uncertain')) {
      state.pendingEventId = st.eventId;
    }
    if (st.status === 'pending') setStatus('pending', 'Sending move…');
    else if (st.status === 'queued') setStatus('queued', 'Move queued');
    else if (st.status === 'delivered') setStatus('delivered', 'Orch received the move');
    else if (st.status === 'uncertain') setStatus('uncertain', 'Checking move status…');
    else if (st.status === 'applied') {
      if (st.eventId) state.resolvedEvents[st.eventId] = true;
      clearSlowTimer(); state.pendingEventId = null; setStatus('idle', 'Your move');
    } else if (st.status === 'rejected' || st.status === 'unavailable') {
      if (st.eventId) state.resolvedEvents[st.eventId] = true;
      clearSlowTimer();
      state.pendingEventId = null;
      setStatus('rejected', st.reason ? ('Move rejected: ' + st.reason) : 'Move rejected');
    } else if (st.status === 'expired' || st.status === 'superseded' || st.status === 'canceled') {
      if (st.eventId) state.resolvedEvents[st.eventId] = true;
      clearSlowTimer();
      state.pendingEventId = null;
      setStatus(st.status, st.status === 'canceled' ? 'Move canceled; game updated' : 'Move expired / replaced; reconcile game before next move');
    }
    renderBoard();
  });
})();
</script>
</body>
</html>`;
}
