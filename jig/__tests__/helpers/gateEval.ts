export type Value = string | number | boolean | null;

export const truthy = (v: Value) => !(v === "" || v === 0 || v === false || v === null || Number.isNaN(v));

/** Evaluates the subset of GitHub Actions expressions the graph's gates use, reading paths from `ctx`. */
export function evaluate(expression: string, ctx: Record<string, Value>, status: Record<string, boolean> = {}): Value {
  const src = expression.trim().replace(/^\$\{\{([\s\S]*)\}\}$/, "$1");
  const tokens = src.match(/'(?:[^']|'')*'|[A-Za-z_][\w.-]*|\d+(?:\.\d+)?|==|!=|<=|>=|&&|\|\||[!<>(),]|\S/g) ?? [];
  let i = 0;
  const peek = () => tokens[i];
  const take = (want?: string) => {
    const t = tokens[i++];
    if (want !== undefined && t !== want) throw new Error(`expected ${want}, got ${t} in ${src}`);
    return t;
  };
  const num = (v: Value) => (v === null ? 0 : typeof v === "boolean" ? Number(v) : typeof v === "number" ? v : v.trim() === "" ? 0 : Number(v));
  const equal = (a: Value, b: Value) => (typeof a === "string" && typeof b === "string" ? a.toLowerCase() === b.toLowerCase() : typeof a === typeof b ? a === b : num(a) === num(b));
  const call = (fn: string, args: Value[]): Value => {
    if (fn === "fromJSON") return JSON.parse(String(args[0])) as Value;
    if (fn in status) return status[fn];
    throw new Error(`unknown function ${fn}()`);
  };
  const primary = (): Value => {
    const t = take();
    if (t === "(") {
      const v = or();
      take(")");
      return v;
    }
    if (t === "!") return !truthy(primary());
    if (t.startsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
    if (/^\d/.test(t)) return Number(t);
    if (t === "true" || t === "false") return t === "true";
    if (t === "null") return null;
    if (peek() === "(") {
      take("(");
      const args: Value[] = [];
      while (peek() !== ")") {
        args.push(or());
        if (peek() === ",") take(",");
      }
      take(")");
      return call(t, args);
    }
    if (!(t in ctx)) throw new Error(`the test context has no ${t} (in ${src})`);
    return ctx[t];
  };
  const comparison = (): Value => {
    const left = primary();
    const op = peek();
    if (!["==", "!=", "<", "<=", ">", ">="].includes(op ?? "")) return left;
    take();
    const right = primary();
    if (op === "==") return equal(left, right);
    if (op === "!=") return !equal(left, right);
    const [a, b] = [num(left), num(right)];
    return op === "<" ? a < b : op === "<=" ? a <= b : op === ">" ? a > b : a >= b;
  };
  const and = (): Value => {
    let v = comparison();
    while (peek() === "&&") {
      take();
      const r = comparison();
      v = truthy(v) ? r : v;
    }
    return v;
  };
  const or = (): Value => {
    let v = and();
    while (peek() === "||") {
      take();
      const r = and();
      v = truthy(v) ? v : r;
    }
    return v;
  };
  const v = or();
  if (i !== tokens.length) throw new Error(`unparsed ${tokens.slice(i).join(" ")} in ${src}`);
  return v;
}

/** Whether a gate runs: a job or step `if:` with no status function is implicitly `success() && (…)`, as in Actions. */
export function runs(expression: string | undefined, ctx: Record<string, Value>, { succeeded = true } = {}) {
  const status = { cancelled: false, always: true, success: succeeded, failure: !succeeded };
  const expr = expression === undefined ? "true" : expression.trim().replace(/^\$\{\{([\s\S]*)\}\}$/, "$1");
  const implicit = /\b(?:success|failure|always|cancelled)\(\)/.test(expr) ? expr : `success() && (${expr})`;
  return truthy(evaluate(implicit, ctx, status));
}
