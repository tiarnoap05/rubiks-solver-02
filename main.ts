// rubiks-solver-02 — a 3x3x3 cube solver built from scratch.
// Method: Kociemba two-phase search. Phase 1 drives the cube into the
// subgroup G1 (all corners and edges oriented, slice edges in the slice);
// phase 2 solves inside G1 with half-turns on R/L/F/B and any turn on
// U/D. Coordinates are searched with iterative deepening A* over
// pruning tables generated at startup, under a fixed node budget per
// cube (never the wall clock, so two runs write identical bytes).
//
// Cube model: corners 0=URF 1=UFL 2=ULB 3=UBR 4=DFR 5=DLF 6=DBL 7=DRB,
// edges 0=UR 1=UF 2=UL 3=UB 4=DR 5=DF 6=DL 7=DB 8=FR 9=FL 10=BL 11=BR.
// A move is face*3 + power, face 0=U 1=R 2=F 3=D 4=L 5=B, power
// 0 = quarter turn, 1 = half turn, 2 = counter-quarter turn.
// A move cube M acts as: newCp[to] = cp[M.cp[to]],
// newCo[to] = (co[M.cp[to]] + M.co[to]) mod 3 (same for edges mod 2).

import * as fs from "node:fs";
import * as path from "node:path";

export const FACES = "URFDLB";
export const MOVE_NAMES = ["U", "U2", "U'", "R", "R2", "R'", "F", "F2", "F'", "D", "D2", "D'", "L", "L2", "L'", "B", "B2", "B'"];

// The six face turns as cubie permutations and orientation changes.
// cp/co index corners, ep/eo index edges, in the order above.
const BASIC = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];

// A cube is four flat arrays: cp[8], co[8], ep[12], eo[12].
type Cube = { cp: number[]; co: number[]; ep: number[]; eo: number[] };

function solvedCube(): Cube {
  return { cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] };
}

function cloneCube(c: Cube): Cube {
  return { cp: c.cp.slice(), co: c.co.slice(), ep: c.ep.slice(), eo: c.eo.slice() };
}

// Multiply cube c by a BASIC face turn, in place (c = c * face).
function applyFace(c: Cube, face: number): void {
  const m = BASIC[face];
  const ncp = new Array<number>(8);
  const nco = new Array<number>(8);
  for (let to = 0; to < 8; to++) {
    const from = m.cp[to];
    ncp[to] = c.cp[from];
    nco[to] = (c.co[from] + m.co[to]) % 3;
  }
  const nep = new Array<number>(12);
  const neo = new Array<number>(12);
  for (let to = 0; to < 12; to++) {
    const from = m.ep[to];
    nep[to] = c.ep[from];
    neo[to] = (c.eo[from] + m.eo[to]) % 2;
  }
  c.cp = ncp; c.co = nco; c.ep = nep; c.eo = neo;
}

// Apply move number m (face*3 + power) to cube c, in place.
function applyMove(c: Cube, m: number): void {
  const face = (m / 3) | 0;
  const times = (m % 3) + 1;
  for (let k = 0; k < times; k++) applyFace(c, face);
}

function applyMoves(c: Cube, moves: number[]): void {
  for (const m of moves) applyMove(c, m);
}

// ---- Facelet parsing (Kociemba order: faces U R F D L B, 9 each) ----
// Facelet index of a face letter position: face offset 9*idx + (n-1).
const F = (face: string, n: number): number => 9 * FACES.indexOf(face) + n - 1;
const CORNER_FACELET = [
  [F("U", 9), F("R", 1), F("F", 3)], [F("U", 7), F("F", 1), F("L", 3)],
  [F("U", 1), F("L", 1), F("B", 3)], [F("U", 3), F("B", 1), F("R", 3)],
  [F("D", 3), F("F", 9), F("R", 7)], [F("D", 1), F("L", 9), F("F", 7)],
  [F("D", 7), F("B", 9), F("L", 7)], [F("D", 9), F("R", 9), F("B", 7)],
];
const EDGE_FACELET = [
  [F("U", 6), F("R", 2)], [F("U", 8), F("F", 2)], [F("U", 4), F("L", 2)], [F("U", 2), F("B", 2)],
  [F("D", 6), F("R", 8)], [F("D", 2), F("F", 8)], [F("D", 4), F("L", 8)], [F("D", 8), F("B", 8)],
  [F("F", 6), F("R", 4)], [F("F", 4), F("L", 6)], [F("B", 6), F("L", 4)], [F("B", 4), F("R", 6)],
];
const CORNER_COLOR = ["URF", "UFL", "ULB", "UBR", "DFR", "DLF", "DBL", "DRB"];
const EDGE_COLOR = ["UR", "UF", "UL", "UB", "DR", "DF", "DL", "DB", "FR", "FL", "BL", "BR"];

// Parse a 54-letter facelet string into a cube, or null if invalid.
function cubeFromFacelets(s: string): Cube | null {
  if (!/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const c = solvedCube();
  const seenC = new Set<number>();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== "U" && s[CORNER_FACELET[i][ori]] !== "D") ori++;
    if (ori === 3) return null;
    const col1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const col2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex((cc) => cc[0] === s[CORNER_FACELET[i][ori]] && cc[1] === col1 && cc[2] === col2);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    c.cp[i] = j;
    c.co[i] = ori;
  }
  const seenE = new Set<number>();
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]];
    const b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) {
      j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a);
      o = 1;
    }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    c.ep[i] = j;
    c.eo[i] = o;
  }
  return c;
}

// ---- Small combinatorics helpers ----
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
const POW3 = [1, 3, 9, 27, 81, 243, 729, 2187];
const POW2 = [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 2048];

function binom(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1);
  return r;
}

// Lehmer code (factorial number system) of a permutation of 0..n-1.
function permToIndex(p: number[]): number {
  let idx = 0;
  const n = p.length;
  for (let i = 0; i < n; i++) {
    let smaller = 0;
    for (let j = i + 1; j < n; j++) if (p[j] < p[i]) smaller++;
    idx += smaller * FACT[n - 1 - i];
  }
  return idx;
}

function indexToPerm(idx: number, n: number): number[] {
  const pool = [];
  for (let i = 0; i < n; i++) pool.push(i);
  const out = new Array<number>(n);
  let rest = idx;
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const q = (rest / f) | 0;
    rest -= q * f;
    out[i] = pool.splice(q, 1)[0];
  }
  return out;
}

// ---- Coordinates (all read off a cube) ----
// twist: corner orientation, 0..2186 (base-3 over the first 7 corners).
function twistOf(c: Cube): number {
  let t = 0;
  for (let i = 0; i < 7; i++) t += c.co[i] * POW3[6 - i];
  return t;
}
// flip: edge orientation, 0..2047 (bits over the first 11 edges).
function flipOf(c: Cube): number {
  let f = 0;
  for (let i = 0; i < 11; i++) f += c.eo[i] * POW2[10 - i];
  return f;
}
// slice: combination index of the positions of the 4 slice edges
// (FR, FL, BL, BR, edge numbers 8..11) among the 12 edge slots, 0..494.
// Solved cube: positions {8,9,10,11} -> 494.
function sliceOf(c: Cube): number {
  const pos: number[] = [];
  for (let i = 0; i < 12; i++) if (c.ep[i] >= 8) pos.push(i);
  let idx = 0;
  for (let k = 0; k < 4; k++) idx += binom(pos[k], k + 1);
  return idx;
}
// corner permutation index, 0..40319.
function cornerOf(c: Cube): number {
  return permToIndex(c.cp);
}
// edge permutation of the 8 U/D edges (edge numbers 0..7) in slots 0..7.
function edgeOf(c: Cube): number {
  return permToIndex(c.ep.slice(0, 8));
}
// slice permutation: order of the 4 slice edges in slots 8..11, 0..23.
function slicePermOf(c: Cube): number {
  return permToIndex([c.ep[8] - 8, c.ep[9] - 8, c.ep[10] - 8, c.ep[11] - 8]);
}

const SLICE_SOLVED = 494;

// ---- Move tables (generated once at startup) ----
// twist/flip/slice: phase-1 coordinates (2187 / 2048 / 495).
// corner/edge/slicePerm: phase-2 coordinates (40320 / 40320 / 24).
// A table entry [v*18 + m] is the coordinate after applying move m.
// The slice-perm table is only meaningful for phase-2 moves (other
// moves take slice edges out of the slice); unused entries stay 0.
const N_TWIST = 2187;
const N_FLIP = 2048;
const N_SLICE = 495;
const N_CORNER = 40320;
const N_EDGE = 40320;
const N_SPERM = 24;
const PHASE2_MOVES = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16];

let twistMove: Uint16Array;
let flipMove: Uint16Array;
let sliceMove: Uint16Array;
let cornerMove: Uint16Array;
let edgeMove: Uint16Array;
let spermMove: Uint16Array;

// Apply one face turn `times` times to array `arr` in place:
// new[i] = (arr[perm[i]] + add[i]) mod mod. Uses scratch `tmp`.
function turnArray(arr: number[], perm: number[], add: number[], mod: number, times: number, tmp: number[]): void {
  for (let k = 0; k < times; k++) {
    for (let i = 0; i < arr.length; i++) tmp[i] = (arr[perm[i]] + add[i]) % mod;
    for (let i = 0; i < arr.length; i++) arr[i] = tmp[i];
  }
}

function decodeTwist(v: number): number[] {
  const co = new Array<number>(8);
  let sum = 0;
  for (let i = 0; i < 7; i++) {
    co[i] = ((v / POW3[6 - i]) | 0) % 3;
    sum += co[i];
  }
  co[7] = (3 - (sum % 3)) % 3;
  return co;
}

function encodeTwist(co: number[]): number {
  let t = 0;
  for (let i = 0; i < 7; i++) t += co[i] * POW3[6 - i];
  return t;
}

function decodeFlip(v: number): number[] {
  const eo = new Array<number>(12);
  let sum = 0;
  for (let i = 0; i < 11; i++) {
    eo[i] = ((v / POW2[10 - i]) | 0) % 2;
    sum += eo[i];
  }
  eo[11] = sum % 2;
  return eo;
}

function encodeFlip(eo: number[]): number {
  let f = 0;
  for (let i = 0; i < 11; i++) f += eo[i] * POW2[10 - i];
  return f;
}

function decodeSlice(v: number): number[] {
  const pos: number[] = [];
  let rest = v;
  for (let k = 4; k >= 1; k--) {
    let p = k - 1;
    while (binom(p + 1, k) <= rest) p++;
    pos.push(p);
    rest -= binom(p, k);
  }
  pos.sort((a, b) => a - b);
  const ep = new Array<number>(12);
  const used = new Set(pos);
  let si = 0;
  let ui = 0;
  for (let i = 0; i < 12; i++) {
    if (used.has(i)) ep[i] = 8 + si++;
    else ep[i] = ui++;
  }
  return ep;
}

function encodeSlice(ep: number[]): number {
  const pos: number[] = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) pos.push(i);
  let idx = 0;
  for (let k = 0; k < 4; k++) idx += binom(pos[k], k + 1);
  return idx;
}

// UD edges in slot order, as a permutation of 0..7 (well defined for
// every cube: slice edges in a slot are simply skipped).
function encodeEdge(ep: number[]): number {
  const seq: number[] = [];
  for (let i = 0; i < 12; i++) if (ep[i] < 8) seq.push(ep[i]);
  return permToIndex(seq);
}

function buildMoveTables(): void {
  const tmp = new Array<number>(12);
  const zero12 = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const zero8 = [0, 0, 0, 0, 0, 0, 0, 0];

  twistMove = new Uint16Array(N_TWIST * 18);
  for (let v = 0; v < N_TWIST; v++) {
    const co = decodeTwist(v);
    for (let m = 0; m < 18; m++) {
      const mv = BASIC[(m / 3) | 0];
      const cur = co.slice();
      turnArray(cur, mv.cp, mv.co, 3, (m % 3) + 1, tmp);
      twistMove[v * 18 + m] = encodeTwist(cur);
    }
  }

  flipMove = new Uint16Array(N_FLIP * 18);
  for (let v = 0; v < N_FLIP; v++) {
    const eo = decodeFlip(v);
    for (let m = 0; m < 18; m++) {
      const mv = BASIC[(m / 3) | 0];
      const cur = eo.slice();
      turnArray(cur, mv.ep, mv.eo, 2, (m % 3) + 1, tmp);
      flipMove[v * 18 + m] = encodeFlip(cur);
    }
  }

  sliceMove = new Uint16Array(N_SLICE * 18);
  for (let v = 0; v < N_SLICE; v++) {
    const ep = decodeSlice(v);
    for (let m = 0; m < 18; m++) {
      const mv = BASIC[(m / 3) | 0];
      const cur = ep.slice();
      turnArray(cur, mv.ep, zero12, 12, (m % 3) + 1, tmp);
      sliceMove[v * 18 + m] = encodeSlice(cur);
    }
  }

  cornerMove = new Uint16Array(N_CORNER * 18);
  for (let v = 0; v < N_CORNER; v++) {
    const cp = indexToPerm(v, 8);
    for (let m = 0; m < 18; m++) {
      const mv = BASIC[(m / 3) | 0];
      const cur = cp.slice();
      turnArray(cur, mv.cp, zero8, 8, (m % 3) + 1, tmp);
      cornerMove[v * 18 + m] = permToIndex(cur);
    }
  }

  edgeMove = new Uint16Array(N_EDGE * 18);
  for (let v = 0; v < N_EDGE; v++) {
    const ep = new Array<number>(12);
    const p = indexToPerm(v, 8);
    for (let i = 0; i < 8; i++) ep[i] = p[i];
    for (let i = 8; i < 12; i++) ep[i] = i;
    for (let m = 0; m < 18; m++) {
      const mv = BASIC[(m / 3) | 0];
      const cur = ep.slice();
      turnArray(cur, mv.ep, zero12, 12, (m % 3) + 1, tmp);
      edgeMove[v * 18 + m] = encodeEdge(cur);
    }
  }

  spermMove = new Uint16Array(N_SPERM * 18);
  for (let v = 0; v < N_SPERM; v++) {
    const ep = new Array<number>(12);
    for (let i = 0; i < 8; i++) ep[i] = i;
    const p = indexToPerm(v, 4);
    for (let i = 0; i < 4; i++) ep[8 + i] = 8 + p[i];
    for (const m of PHASE2_MOVES) {
      const mv = BASIC[(m / 3) | 0];
      const cur = ep.slice();
      turnArray(cur, mv.ep, zero12, 12, (m % 3) + 1, tmp);
      spermMove[v * 18 + m] = permToIndex([cur[8] - 8, cur[9] - 8, cur[10] - 8, cur[11] - 8]);
    }
  }
}

// ---- Pruning tables (BFS distances from the goal coordinate) ----
let twistP: Int8Array;
let flipP: Int8Array;
let sliceP: Int8Array;
let cornerP: Int8Array;
let edgeP: Int8Array;
let spermP: Int8Array;
// Combined phase-2 tables: (corner perm, slice perm) and (edge perm,
// slice perm). They capture the interaction between the permutation
// and the slice arrangement, so their distances are much tighter
// lower bounds on the phase-2 depth than the separate tables' max.
let cornerSpermP: Int8Array;
let edgeSpermP: Int8Array;
// Combined phase-1 tables: (twist, slice) and (flip, slice). Same
// idea: the orientation/slice interaction is what makes the separate
// max a loose bound, so the combined tables cut the cost of proving
// the minimal phase-1 depth.
let twistSliceP: Int8Array;
let flipSliceP: Int8Array;

function buildPruning(table: Uint16Array, size: number, goal: number, moves: number[]): Int8Array {
  const depth = new Int8Array(size).fill(-1);
  depth[goal] = 0;
  const queue = [goal];
  let head = 0;
  while (head < queue.length) {
    const c = queue[head++];
    const d = depth[c];
    for (const m of moves) {
      const n = table[c * 18 + m];
      if (depth[n] < 0) {
        depth[n] = d + 1;
        queue.push(n);
      }
    }
  }
  return depth;
}

const ALL_MOVES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];

// Combined phase-2 pruning table over pairs (perm, slicePerm):
// index = perm * 24 + slicePerm. BFS from the solved pair (0, 0)
// following the phase-2 move tables of both coordinates. Pairs that
// no real cube reaches stay -1.
function buildCombinedPhase2(permMove: Uint16Array, size: number): Int8Array {
  const n = size * 24;
  const depth = new Int8Array(n).fill(-1);
  depth[0] = 0;
  const queue = [0];
  let head = 0;
  while (head < queue.length) {
    const c = queue[head++];
    const d = depth[c];
    const perm = (c / 24) | 0;
    const sp = c % 24;
    for (const m of PHASE2_MOVES) {
      const np = permMove[perm * 18 + m];
      const ns = spermMove[sp * 18 + m];
      const w = np * 24 + ns;
      if (depth[w] < 0) {
        depth[w] = d + 1;
        queue.push(w);
      }
    }
  }
  return depth;
}

function buildPruningTables(): void {
  twistP = buildPruning(twistMove, N_TWIST, 0, ALL_MOVES);
  flipP = buildPruning(flipMove, N_FLIP, 0, ALL_MOVES);
  sliceP = buildPruning(sliceMove, N_SLICE, SLICE_SOLVED, ALL_MOVES);
  cornerP = buildPruning(cornerMove, N_CORNER, 0, PHASE2_MOVES);
  edgeP = buildPruning(edgeMove, N_EDGE, 0, PHASE2_MOVES);
  spermP = buildPruning(spermMove, N_SPERM, 0, PHASE2_MOVES);
  cornerSpermP = buildCombinedPhase2(cornerMove, N_CORNER);
  edgeSpermP = buildCombinedPhase2(edgeMove, N_EDGE);
  twistSliceP = buildCombinedPhase1(twistMove, N_TWIST);
  flipSliceP = buildCombinedPhase1(flipMove, N_FLIP);
}

// Combined phase-1 pruning table over pairs (orient, slice):
// index = orient * 495 + slice. BFS from the solved pair
// (0, SLICE_SOLVED) following all 18 moves. Pairs no real cube
// reaches stay -1.
function buildCombinedPhase1(orientMove: Uint16Array, size: number): Int8Array {
  const n = size * N_SLICE;
  const depth = new Int8Array(n).fill(-1);
  depth[0 * N_SLICE + SLICE_SOLVED] = 0;
  const queue = [0 * N_SLICE + SLICE_SOLVED];
  let head = 0;
  while (head < queue.length) {
    const c = queue[head++];
    const d = depth[c];
    const orient = (c / N_SLICE) | 0;
    const sl = c % N_SLICE;
    for (let m = 0; m < 18; m++) {
      const no = orientMove[orient * 18 + m];
      const ns = sliceMove[sl * 18 + m];
      const w = no * N_SLICE + ns;
      if (depth[w] < 0) {
        depth[w] = d + 1;
        queue.push(w);
      }
    }
  }
  return depth;
}

// Tight phase-1 lower bound: max of the two combined tables (falls
// back to the separate tables for pairs no real cube reaches).
function phase1H(tw: number, fl: number, sl: number): number {
  const t = twistSliceP[tw * N_SLICE + sl];
  const f = flipSliceP[fl * N_SLICE + sl];
  let h = Math.max(twistP[tw], flipP[fl], sliceP[sl]);
  if (t >= 0 && t > h) h = t;
  if (f >= 0 && f > h) h = f;
  return h;
}

// ---- Search: iterative deepening A* over the coordinate tables ----
// Work is budgeted by nodes, never by the wall clock, so two runs of
// the program on the same set write identical bytes.
let nodesUsed = 0;
let nodeLimit = 0;
let globalAborted = false;
let callAborted = false;
let callLimit = 0;
let enumLimit = 0;

const NODES_PER_CUBE = 20000000;
const PHASE2_CALL_CAP = 500000;

// Phase-1 DFS: state (twist, flip, slice), all 18 moves. Collects up
// to `cap` solutions of length <= maxDepth into `sols`. Returns true
// when the caller should stop (enough solutions, or a node limit hit).
function dfs1(tw: number, fl: number, sl: number, depth: number, maxDepth: number, prevFace: number, moves: number[], sols: number[][], cap: number): boolean {
  if (++nodesUsed > nodeLimit) { globalAborted = true; return true; }
  if (nodesUsed > callLimit) { callAborted = true; return true; }
  const h = phase1H(tw, fl, sl);
  if (depth + h > maxDepth) return false;
  if (tw === 0 && fl === 0 && sl === SLICE_SOLVED) {
    sols.push(moves.slice());
    return sols.length >= cap;
  }
  if (depth === maxDepth) return false;
  for (let m = 0; m < 18; m++) {
    const face = (m / 3) | 0;
    if (face === prevFace) continue;
    moves.push(m);
    const stop = dfs1(twistMove[tw * 18 + m], flipMove[fl * 18 + m], sliceMove[sl * 18 + m], depth + 1, maxDepth, face, moves, sols, cap);
    moves.pop();
    if (stop) return true;
  }
  return false;
}

// Tight phase-2 lower bound: max of the two combined tables (falls
// back to the separate tables for pairs no real cube reaches).
function phase2H(cp: number, ep: number, sp: number): number {
  const c = cornerSpermP[cp * 24 + sp];
  const e = edgeSpermP[ep * 24 + sp];
  let h = Math.max(cornerP[cp], edgeP[ep], spermP[sp]);
  if (c >= 0 && c > h) h = c;
  if (e >= 0 && e > h) h = e;
  return h;
}

// Phase-2 DFS: state (corner, edge, slicePerm), phase-2 moves only.
function dfs2(cp: number, ep: number, sp: number, depth: number, maxDepth: number, prevFace: number, moves: number[], sols: number[][], cap: number): boolean {
  if (++nodesUsed > nodeLimit) { globalAborted = true; return true; }
  if (nodesUsed > callLimit) { callAborted = true; return true; }
  const h = phase2H(cp, ep, sp);
  if (depth + h > maxDepth) return false;
  if (cp === 0 && ep === 0 && sp === 0) {
    sols.push(moves.slice());
    return sols.length >= cap;
  }
  if (depth === maxDepth) return false;
  for (const m of PHASE2_MOVES) {
    const face = (m / 3) | 0;
    if (face === prevFace) continue;
    moves.push(m);
    const stop = dfs2(cornerMove[cp * 18 + m], edgeMove[ep * 18 + m], spermMove[sp * 18 + m], depth + 1, maxDepth, face, moves, sols, cap);
    moves.pop();
    if (stop) return true;
  }
  return false;
}

function phase1Search(tw: number, fl: number, sl: number, maxDepth: number, cap: number, perCall: number): number[][] {
  callAborted = false;
  callLimit = nodesUsed + perCall;
  const sols: number[][] = [];
  dfs1(tw, fl, sl, 0, maxDepth, -1, [], sols, cap);
  return sols;
}

// Phase-2 search with iterative deepening: tries increasing depths
// from the pruning lower bound, so the first solution found is the
// shortest phase-2 completion. Returns [] if the node cap for this
// call is hit before any depth yields a solution.
function phase2Search(cp: number, ep: number, sp: number, maxDepth: number, cap: number, perCall: number): number[][] {
  callAborted = false;
  callLimit = nodesUsed + perCall;
  const h0 = phase2H(cp, ep, sp);
  for (let d = h0; d <= maxDepth; d++) {
    const sols: number[][] = [];
    dfs2(cp, ep, sp, 0, d, -1, [], sols, cap);
    if (sols.length > 0) return sols;
    if (callAborted || globalAborted) return [];
  }
  return [];
}

// Last resort: first phase-1 solution at depth 12, then first phase-2.
function fallbackSolve(cube: Cube): number[] {
  nodesUsed = 0;
  nodeLimit = NODES_PER_CUBE;
  globalAborted = false;
  const tw0 = twistOf(cube);
  const fl0 = flipOf(cube);
  const sl0 = sliceOf(cube);
  const s1 = phase1Search(tw0, fl0, sl0, 12, 1, 1000000);
  if (s1.length === 0) return [0];
  const c2 = cloneCube(cube);
  applyMoves(c2, s1[0]);
  const s2 = phase2Search(cornerOf(c2), edgeOf(c2), slicePermOf(c2), 18, 1, 1000000);
  if (s2.length === 0) return s1[0].concat([0]);
  return s1[0].concat(s2[0]);
}

// Phase-1 enumeration DFS: like dfs1, but calls `onGoal` with the
// move list at every phase-1 goal state reached (length <= maxDepth).
// Moves are tried in `moveOrder` (a permutation of 0..17) so different
// orders sample different parts of the tree. Stops when onGoal returns
// true, when `goalCap` goal states have been visited, or when a node
// limit is hit. Returns the number of goal states visited.
function enumeratePhase1(tw: number, fl: number, sl: number, depth: number, maxDepth: number, prevFace: number, moves: number[], onGoal: (ep: number[]) => boolean, goalCap: number, seen: { n: number }, moveOrder: number[]): boolean {
  if (++nodesUsed > nodeLimit) { globalAborted = true; return true; }
  if (nodesUsed > enumLimit) { callAborted = true; return true; }
  const h = phase1H(tw, fl, sl);
  if (depth + h > maxDepth) return false;
  if (tw === 0 && fl === 0 && sl === SLICE_SOLVED) {
    seen.n++;
    if (onGoal(moves.slice())) return true;
    if (seen.n >= goalCap) return true;
    return false;
  }
  if (depth === maxDepth) return false;
  for (const m of moveOrder) {
    const face = (m / 3) | 0;
    if (face === prevFace) continue;
    moves.push(m);
    const stop = enumeratePhase1(twistMove[tw * 18 + m], flipMove[fl * 18 + m], sliceMove[sl * 18 + m], depth + 1, maxDepth, face, moves, onGoal, goalCap, seen, moveOrder);
    moves.pop();
    if (stop) return true;
  }
  return false;
}

// Solve one cube: minimal phase-1 depth by iterative deepening, then
// for the phase-1 endpoints at that depth and one and two deeper,
// the shortest phase-2 completion (also iterative deepening), keeping
// the shortest total found. Endpoints whose phase-2 lower bound
// cannot beat the current best are skipped without searching.
function solveCube(cube: Cube): number[] {
  nodesUsed = 0;
  nodeLimit = NODES_PER_CUBE;
  globalAborted = false;
  const tw0 = twistOf(cube);
  const fl0 = flipOf(cube);
  const sl0 = sliceOf(cube);
  let d1 = phase1H(tw0, fl0, sl0);
  let d1min = -1;
  while (d1 <= 12) {
    const s = phase1Search(tw0, fl0, sl0, d1, 1, 8000000);
    if (s.length > 0) { d1min = d1; break; }
    if (globalAborted) break;
    d1++;
  }
  if (d1min < 0 || globalAborted) return fallbackSolve(cube);
  let best: number[] | null = null;
  let bestLen = Infinity;
  // Two move orders per depth: the standard order and its reverse,
  // so the enumeration samples different parts of the phase-1 tree
  // (endpoints found in one order are clustered, and clustered
  // endpoints share similar phase-2 depths).
  const MOVE_ORDERS = [ALL_MOVES, ALL_MOVES.slice().reverse()];
  for (let d = d1min; d <= d1min + 3 && !globalAborted; d++) {
    if (bestLen <= 15) break;
    for (const order of MOVE_ORDERS) {
      if (globalAborted || bestLen <= 15) break;
      callAborted = false;
      enumLimit = nodesUsed + 3000000;
      const seen = { n: 0 };
      enumeratePhase1(tw0, fl0, sl0, 0, d, -1, [], (ep) => {
      if (globalAborted) return true;
      const c2 = cloneCube(cube);
      applyMoves(c2, ep);
      const cp2 = cornerOf(c2);
      const ed2 = edgeOf(c2);
      const sp2 = slicePermOf(c2);
      const h2 = phase2H(cp2, ed2, sp2);
      if (best !== null && ep.length + h2 >= bestLen) return false;
      const maxD2 = best === null ? 18 : Math.min(18, bestLen - ep.length - 1);
      if (maxD2 < h2) return false;
      const s2 = phase2Search(cp2, ed2, sp2, maxD2, 1, PHASE2_CALL_CAP);
      // A phase-2 abort must not stop the enumeration; only the
      // global budget does.
      callAborted = false;
      if (globalAborted) return true;
      if (s2.length > 0) {
        const total = ep.length + s2[0].length;
        if (total < bestLen) {
          bestLen = total;
          best = ep.concat(s2[0]);
          if (bestLen <= 15) return true;
        }
      }
      return false;
      }, 150, seen, order);
    }
    if (globalAborted) break;
  }
  if (best !== null) return best;
  return fallbackSolve(cube);
}

// The kit's process driver stands in for the container mounts with env vars;
// in the real grader container /input and /output exist as mounts, so the
// env vars are unset there and the defaults below apply unchanged.
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? "/input";
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
const IDS = ["i001", "i002", "i003", "i004", "i005", "i006", "i007", "i008", "i009", "i010"];

function main(): void {
  buildMoveTables();
  buildPruningTables();
  for (const id of IDS) {
    let moves: number[];
    try {
      const text = fs.readFileSync(path.join(INPUT_DIR, id, "cube.txt"), "utf8").trim();
      const cube = cubeFromFacelets(text);
      moves = cube === null ? [0] : solveCube(cube);
    } catch {
      moves = [0];
    }
    const outDir = path.join(OUTPUT_DIR, id);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, "solution.txt"), moves.map((m) => MOVE_NAMES[m]).join(" "), "utf8");
  }
}

main();
