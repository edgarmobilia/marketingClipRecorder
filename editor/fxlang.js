'use strict';

// --- FX expressions ---
// Effects, transitions and sounds that Claude (or anyone) creates are JSON
// recipes whose numbers may be math expressions: "1 + 0.05*sin(t*6)",
// "-k*W", "u < 0.5 ? 0 : 1". Extension pages may not eval code, and recipes
// should never be able to run arbitrary code anyway, so this is a tiny
// parser that compiles an expression to a closure over a whitelist of
// variables and functions.

const FX_FUNCS = {
  sin: Math.sin, cos: Math.cos, tan: Math.tan, asin: Math.asin, acos: Math.acos, atan: Math.atan, atan2: Math.atan2,
  abs: Math.abs, min: Math.min, max: Math.max, floor: Math.floor, ceil: Math.ceil, round: Math.round,
  sqrt: Math.sqrt, pow: Math.pow, exp: Math.exp, log: Math.log, sign: Math.sign,
  clamp: (x, a = 0, b = 1) => Math.min(b, Math.max(a, x)),
  lerp: (a, b, t) => a + (b - a) * t,
  step: (e, x) => (x < e ? 0 : 1),
  smoothstep: (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / ((b - a) || 1))); return t * t * (3 - 2 * t); },
  ease: t => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2),
  easeIn: t => t * t * t,
  easeOut: t => 1 - Math.pow(1 - t, 3),
  // Overshoots a little and settles: "pop" motion
  back: t => { const c = 1.70158; return 1 + (c + 1) * Math.pow(t - 1, 3) + c * Math.pow(t - 1, 2); },
  // Smooth deterministic noise in [-1, 1] (value noise), and a hash in [0, 1)
  noise: x => {
    const i = Math.floor(x), f = x - i;
    const h = n => { const s = Math.sin(n * 127.1) * 43758.5453; return (s - Math.floor(s)) * 2 - 1; };
    const u = f * f * (3 - 2 * f);
    return h(i) * (1 - u) + h(i + 1) * u;
  },
  rand: x => { const s = Math.sin(x * 12.9898) * 43758.5453; return s - Math.floor(s); },
  // Triangle / square waves of period 1
  tri: x => 1 - 4 * Math.abs(Math.round(x) - x),
  square: x => (x - Math.floor(x) < 0.5 ? 1 : -1),
};
const FX_CONSTS = { PI: Math.PI, TAU: Math.PI * 2, E: Math.E };

class FxSyntaxError extends Error {}

function fxTokenize(src) {
  const toks = [];
  const re = /\s*(?:(\d+\.?\d*(?:e[+-]?\d+)?|\.\d+(?:e[+-]?\d+)?)|([A-Za-z_][A-Za-z_0-9]*)|(<=|>=|==|!=|&&|\|\||[-+*/%^(),?:<>!]))/y;
  let m;
  re.lastIndex = 0;
  while (re.lastIndex < src.length) {
    const at = re.lastIndex;
    m = re.exec(src);
    if (!m) {
      if (/^\s*$/.test(src.slice(at))) break;
      throw new FxSyntaxError(`Unexpected "${src.slice(at, at + 8)}" in "${src}"`);
    }
    if (m[1] !== undefined) toks.push({ t: 'num', v: parseFloat(m[1]) });
    else if (m[2] !== undefined) toks.push({ t: 'id', v: m[2] });
    else toks.push({ t: 'op', v: m[3] });
  }
  return toks;
}

// Pratt parser → closure (vars) => number
function fxCompileString(src) {
  const toks = fxTokenize(src);
  let i = 0;
  const peek = () => toks[i];
  const take = (v) => {
    const tk = toks[i];
    if (!tk || (v && tk.v !== v)) throw new FxSyntaxError(`Expected "${v || 'a value'}" in "${src}"`);
    i++;
    return tk;
  };
  const BIN = {
    '||': [1, (a, b) => (a || b ? 1 : 0)], '&&': [2, (a, b) => (a && b ? 1 : 0)],
    '==': [3, (a, b) => (a === b ? 1 : 0)], '!=': [3, (a, b) => (a !== b ? 1 : 0)],
    '<': [4, (a, b) => (a < b ? 1 : 0)], '>': [4, (a, b) => (a > b ? 1 : 0)],
    '<=': [4, (a, b) => (a <= b ? 1 : 0)], '>=': [4, (a, b) => (a >= b ? 1 : 0)],
    '+': [5, (a, b) => a + b], '-': [5, (a, b) => a - b],
    '*': [6, (a, b) => a * b], '/': [6, (a, b) => a / b], '%': [6, (a, b) => a % b],
    '^': [8, (a, b) => Math.pow(a, b)],
  };
  function primary() {
    const tk = take();
    if (tk.t === 'num') { const v = tk.v; return () => v; }
    if (tk.t === 'op' && tk.v === '(') { const e = expr(0); take(')'); return e; }
    if (tk.t === 'op' && tk.v === '-') { const e = unaryOperand(); return v => -e(v); }
    if (tk.t === 'op' && tk.v === '+') return unaryOperand();
    if (tk.t === 'op' && tk.v === '!') { const e = unaryOperand(); return v => (e(v) ? 0 : 1); }
    if (tk.t === 'id') {
      const name = tk.v;
      if (peek() && peek().v === '(') {
        const fn = FX_FUNCS[name];
        if (!fn) throw new FxSyntaxError(`Unknown function "${name}" (use ${Object.keys(FX_FUNCS).join(', ')})`);
        take('(');
        const args = [];
        if (!(peek() && peek().v === ')')) {
          args.push(expr(0));
          while (peek() && peek().v === ',') { take(','); args.push(expr(0)); }
        }
        take(')');
        return v => fn(...args.map(a => a(v)));
      }
      if (name in FX_CONSTS) { const c = FX_CONSTS[name]; return () => c; }
      return v => { const x = v[name]; return typeof x === 'number' ? x : 0; };
    }
    throw new FxSyntaxError(`Unexpected "${tk.v}" in "${src}"`);
  }
  // Unary minus binds looser than ^ (so -2^2 = -4, as in maths)
  function unaryOperand() { return expr(7); }
  function expr(minPrec) {
    let left = primary();
    for (;;) {
      const tk = peek();
      if (!tk || tk.t !== 'op') break;
      if (tk.v === '?' && minPrec === 0) {
        take('?');
        const a = expr(0); take(':'); const b = expr(0);
        const cond = left;
        left = v => (cond(v) ? a(v) : b(v));
        continue;
      }
      const op = BIN[tk.v];
      if (!op || op[0] < minPrec) break;
      take();
      const right = expr(tk.v === '^' ? op[0] : op[0] + 1);
      const l = left, f = op[1];
      left = v => f(l(v), right(v));
    }
    return left;
  }
  const out = expr(0);
  if (i < toks.length) throw new FxSyntaxError(`Unexpected "${toks[i].v}" in "${src}"`);
  return v => { const r = out(v); return Number.isFinite(r) ? r : 0; };
}

const fxCache = new Map();

// A recipe value: a number, a numeric string or an expression string
function fxCompile(x, def = 0) {
  if (x === undefined || x === null || x === '') return () => def;
  if (typeof x === 'number') return () => x;
  if (typeof x === 'boolean') return () => (x ? 1 : 0);
  const key = String(x);
  if (!fxCache.has(key)) fxCache.set(key, fxCompileString(key));
  return fxCache.get(key);
}

function fxEval(x, vars, def = 0) {
  return fxCompile(x, def)(vars);
}

// Checks every expression of a recipe (strings under the given keys), so a
// typo is reported when the recipe is created, not on some frame later
function fxValidate(obj, path = '') {
  if (Array.isArray(obj)) { obj.forEach((x, i) => fxValidate(x, `${path}[${i}]`)); return; }
  if (!obj || typeof obj !== 'object') return;
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string' && FX_EXPR_KEYS.has(k)) {
      try { fxCompile(v); } catch (err) { throw new Error(`${path}${path ? '.' : ''}${k}: ${err.message}`); }
    } else if (typeof v === 'object') fxValidate(v, `${path}${path ? '.' : ''}${k}`);
  }
}

// Keys whose string values are expressions (others are names / colours)
const FX_EXPR_KEYS = new Set([
  'x', 'y', 'scale', 'sx', 'sy', 'rotate', 'opacity', 'ax', 'ay',
  'blur', 'brightness', 'contrast', 'saturate', 'grayscale', 'sepia', 'hue', 'invert',
  'cx', 'cy', 'r', 'w', 'h', 'top', 'left', 'angle', 'progress', 'feather', 'count', 'amount', 'size', 'spacing',
  'freq', 'gain', 'q', 'pan', 'detune', 'mix', 'value',
]);
