// Logic một phòng cờ tướng online. Thuần JS, không phụ thuộc Cloudflare,
// nên test được bằng Node. Lớp Durable Object (room.js) chỉ lo kết nối và lưu trữ.
//
// Dữ liệu phòng (lưu nguyên vào storage của Durable Object):
//   seats:     { r: idNgườiChơi | null, b: ... }   (id là mã bí mật của từng trình duyệt)
//   game:      trạng thái ván cờ của shared/xiangqi.js
//   over:      null | { winner: 'r'|'b'|null, reason }
//   drawOffer: null | 'r' | 'b'   (bên đang xin hòa)
//   rematch:   { r: bool, b: bool }  (bên nào đã bấm "chơi lại")

import { INITIAL_FEN, createGame, applyMove, getResult } from '../public/shared/xiangqi.js';

const opp = (s) => (s === 'r' ? 'b' : 'r');
// Tương thích cả dữ liệu phòng cũ chưa lưu firstTurn.
function getFirstTurn(data) {
  if (data.firstTurn === 'r' || data.firstTurn === 'b') return data.firstTurn;
  return data.game.history.length % 2 === 0 ? data.game.turn : opp(data.game.turn);
}
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export const isValidId = (id) => typeof id === 'string' && ID_RE.test(id);

export function newRoomData() {
  return {
    v: 1,
    gameNo: 1,
    firstTurn: 'r',
    seats: { r: null, b: null },
    game: createGame(),
    over: null,
    drawOffer: null,
    rematch: { r: false, b: false },
  };
}

export function roleOf(data, id) {
  if (id && data.seats.r === id) return 'r';
  if (id && data.seats.b === id) return 'b';
  return 'spectator';
}

// Xếp chỗ cho người vừa vào phòng. Trả về 'r' | 'b' | 'spectator'.
//   want:  'r' | 'b' | khác (ngẫu nhiên) — chỉ có tác dụng khi cả hai chỗ còn trống.
//   opts.prev:      id cũ của cùng trình duyệt (để lấy lại chỗ khi mở lại bằng tab mới).
//   opts.connected: Set các id đang có kết nối (không được "cướp" chỗ của người đang online).
export function join(data, id, want, opts = {}) {
  const { prev = null, connected = new Set(), rand = Math.random } = opts;

  const existing = roleOf(data, id);
  if (existing !== 'spectator') return existing;

  if (isValidId(prev) && prev !== id && !connected.has(prev)) {
    const prevRole = roleOf(data, prev);
    if (prevRole !== 'spectator') {
      data.seats[prevRole] = id;
      return prevRole;
    }
  }

  const free = ['r', 'b'].filter((s) => !data.seats[s]);
  if (free.length === 0) return 'spectator';

  let seat;
  if (free.length === 1) seat = free[0];
  else if (want === 'r' || want === 'b') seat = want;
  else seat = rand() < 0.5 ? 'r' : 'b';

  data.seats[seat] = id;
  return seat;
}

export function snapshot(data, role, online) {
  const g = data.game;
  return {
    t: 'state',
    you: role,
    gameNo: data.gameNo,
    firstTurn: getFirstTurn(data),
    seats: { r: !!data.seats.r, b: !!data.seats.b },
    online,
    turn: g.turn,
    moves: g.history.map((h) => h.iccs),
    over: data.over,
    drawOffer: data.drawOffer,
    rematch: data.rematch,
  };
}

const isCell = (n) => Number.isInteger(n) && n >= 0 && n < 90;

export const CHAT_COUNT = 7; // số câu nhắn nhanh (nội dung nằm ở phía giao diện)

// Xử lý một tin nhắn từ người chơi. Trả về:
//   events:  các tin cần gửi cho mọi người trong phòng ({t:'snapshot'} = gửi lại toàn bộ trạng thái)
//   changed: dữ liệu phòng đã đổi (cần lưu)
//   error:   mã lỗi gửi riêng cho người gửi
//   resync:  gửi lại toàn bộ trạng thái riêng cho người gửi
export function handle(data, role, msg) {
  const out = { events: [], changed: false, error: null, resync: false };
  const fail = (code) => {
    out.error = code;
    return out;
  };
  const seated = role === 'r' || role === 'b';
  const bothSeated = !!(data.seats.r && data.seats.b);

  switch (msg.t) {
    case 'sync':
      out.resync = true;
      return out;

    case 'move': {
      if (!seated) return fail('spectator');
      if (data.over) return fail('game_over');
      if (!bothSeated) return fail('waiting');
      if (data.game.turn !== role) return fail('not_your_turn');
      if (!isCell(msg.from) || !isCell(msg.to)) return fail('bad_move');

      let next;
      try {
        next = applyMove(data.game, { from: msg.from, to: msg.to });
      } catch (e) {
        out.resync = true;
        return fail('illegal');
      }
      data.game = next;
      data.drawOffer = null;
      const res = getResult(next);
      if (res.over) data.over = { winner: res.winner, reason: res.reason };
      out.changed = true;
      out.events.push({
        t: 'move',
        n: next.history.length,
        from: msg.from,
        to: msg.to,
        turn: next.turn,
        over: data.over,
      });
      return out;
    }

    case 'resign':
      if (!seated) return fail('spectator');
      if (data.over) return fail('game_over');
      data.over = { winner: opp(role), reason: 'resign' };
      data.drawOffer = null;
      out.changed = true;
      out.events.push({ t: 'over', over: data.over });
      return out;

    case 'draw_offer':
      if (!seated) return fail('spectator');
      if (data.over) return fail('game_over');
      if (!bothSeated) return fail('waiting');
      if (data.drawOffer === role) return out;
      if (data.drawOffer === opp(role)) {
        // đối phương đã xin hòa trước: coi như đồng ý
        data.over = { winner: null, reason: 'draw-agreed' };
        data.drawOffer = null;
        out.changed = true;
        out.events.push({ t: 'over', over: data.over });
        return out;
      }
      data.drawOffer = role;
      out.changed = true;
      out.events.push({ t: 'draw_offer', by: role });
      return out;

    case 'draw_accept':
      if (!seated) return fail('spectator');
      if (data.over) return fail('game_over');
      if (data.drawOffer !== opp(role)) return fail('no_offer');
      data.over = { winner: null, reason: 'draw-agreed' };
      data.drawOffer = null;
      out.changed = true;
      out.events.push({ t: 'over', over: data.over });
      return out;

    case 'draw_decline':
      if (!seated) return fail('spectator');
      if (data.drawOffer !== opp(role)) return fail('no_offer');
      data.drawOffer = null;
      out.changed = true;
      out.events.push({ t: 'draw_declined' });
      return out;

    case 'chat': {
      // Câu nhắn nhanh: chỉ nhận mã câu (0..CHAT_COUNT-1), không lưu lịch sử, chuyển tiếp cho cả phòng.
      if (!seated) return fail('spectator');
      if (!Number.isInteger(msg.k) || msg.k < 0 || msg.k >= CHAT_COUNT) return fail('bad_chat');
      out.events.push({ t: 'chat', by: role, k: msg.k });
      return out;
    }

    case 'rematch':
      if (!seated) return fail('spectator');
      if (!data.over) return fail('not_over');
      data.rematch[role] = true;
      out.changed = true;
      if (data.rematch.r && data.rematch.b) {
        // Giữ nguyên màu quân. Người thua ván trước đi trước;
        // nếu hòa thì luân phiên người đi trước so với ván vừa rồi.
        const previousFirst = getFirstTurn(data);
        const nextFirst = data.over.winner ? opp(data.over.winner) : opp(previousFirst);
        data.firstTurn = nextFirst;
        const fen = INITIAL_FEN.replace(/ [wb]$/, nextFirst === 'r' ? ' w' : ' b');
        data.game = createGame(fen);
        data.over = null;
        data.drawOffer = null;
        data.rematch = { r: false, b: false };
        data.gameNo += 1;
        out.events.push({ t: 'snapshot' });
      } else {
        out.events.push({ t: 'rematch', rematch: data.rematch });
      }
      return out;

    default:
      return fail('unknown');
  }
}
