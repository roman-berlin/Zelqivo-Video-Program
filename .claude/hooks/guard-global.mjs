#!/usr/bin/env node
/**
 * Roman's GLOBAL PreToolUse guard. His decision, 2026-12-28: nothing asks, except
 *   1. a merge or a push into production,
 *   2. a change to a production database, by any route this guard can read,
 *   3. production secrets, edge functions and Vercel production.
 * Development passes in silence: merges into dev, DEV databases (deletes too), files.
 *
 * A target that cannot be read asks: "could not look" must not read as "development".
 * Reads are free on every database, production included.
 *
 * Refused outright, never asked: `git push --mirror`, and a force-push or a delete of
 * a production branch.
 *
 * What it cannot see: the contents of a script that already exists and is run by name.
 *
 * Installed at ~/.claude/hooks (every local session) and copied into repos (their cloud
 * sessions, which never read ~/.claude). Every hook runs, the strictest answer wins.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/** Supabase projects that are development. A project on neither list asks. */
const DEV_REFS = new Set([]);
/** This repository is public, so no project is named here: every hosted project asks. */
const PROD_REFS = {};
const SUPABASE_REF = /^[a-z]{20}$/;

const PROD = /^(main|master|prod|production)$/i; // /i covers MAIN
const DEV_NAME = /^(dev|develop|development|staging)$/i;
const UNREADABLE = /[$`*?]/;

// ── answers ────────────────────────────────────────────────────────────────
class Refused extends Error {}
let asks = [];

/** Recorded, not thrown: a later part of the same command may still be refused. */
function ask(reason) {
  if (!asks.includes(reason)) asks.push(reason);
}
function deny(reason) {
  throw new Refused(reason);
}

const started = Date.now();

/** "" when it fails. 40 s in all: a hook that outlives its own timeout stops nothing. */
function read(cmd, args, cwd, env) {
  try {
    return execFileSync(cmd, args, {
      cwd: cwd ?? "/",
      env: { ...process.env, ...env },
      encoding: "utf8",
      timeout: Math.max(1, Math.min(15000, started + 40000 - Date.now())),
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

// ── production branches ────────────────────────────────────────────────────
const branchName = (ref) => ref.replace(/^refs\/heads\//, "");
const isProd = (ref) => PROD.test(branchName(ref));

function judgeBase(base, what, soleDefault) {
  if (!base) {
    ask(`${what}: could not read the target branch, so it may be production. Needs Roman's yes.`);
    return;
  }
  const name = branchName(base);
  if (isProd(name) || (!DEV_NAME.test(name) && soleDefault?.() === name)) {
    ask(`${what} into ${name}: this is a production release. Needs Roman's yes.`);
  }
}

/** The default branch on GitHub, when the repo has no main / master / prod beside it. */
function soleDefaultOnGitHub(repo, cwd, env) {
  const def = read("gh", ["api", `repos/${repo}`, "--jq", ".default_branch"], cwd, env);
  if (!def || isProd(def)) return "";
  const path = `repos/${repo}/branches?per_page=100`;
  const all = read("gh", ["api", path, "--jq", ".[].name"], cwd, env);
  return all.split("\n").some(isProd) ? "" : def;
}

/** The same, from the local clone: a push must not wait on the network. */
function soleDefaultLocally(dir) {
  const head = read("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], dir);
  const def = head.replace(/^origin\//, "");
  if (!def || isProd(def)) return "";
  const list = ["for-each-ref", "--format=%(refname:lstrip=3)", "refs/remotes/origin"];
  return read("git", list, dir).split("\n").some(isProd) ? "" : def;
}

// ── which database ─────────────────────────────────────────────────────────
const FREE = { free: true, label: "development" };
const UNKNOWN = { free: false, label: "a database this guard cannot identify" };
const LOCAL_HOST = /^(localhost|127(\.\d+){3}|::1|\[::1\]|0\.0\.0\.0|host\.docker\.internal)$/i;

function byRef(ref) {
  if (!SUPABASE_REF.test(ref ?? "")) return UNKNOWN;
  if (PROD_REFS[ref]) return { free: false, label: `${PROD_REFS[ref]} (${ref})` };
  if (DEV_REFS.has(ref)) return FREE;
  return { free: false, label: `a project not known as development (${ref})` };
}

function byHost(host, user = "") {
  if (!host || UNREADABLE.test(host)) return UNKNOWN;
  // One label and no dot is this machine's own network (a compose service), never a public host.
  if (LOCAL_HOST.test(host) || host.startsWith("/") || /^[\w-]+$/.test(host)) return FREE;
  const direct = /^(?:db\.)?([a-z]{20})\.supabase\.co$/i.exec(host);
  if (direct) return byRef(direct[1].toLowerCase());
  if (/\.pooler\.supabase\.com$/i.test(host)) return byRef(user.split(".")[1]);
  return { free: false, label: host };
}

/** A postgres:// URL or a "host=… user=…" string. The password is never put in a message. */
function byUrl(url) {
  if (/^postgres(ql)?:\/\//i.test(url)) {
    if (/[?&]host(addr)?=/i.test(url)) return UNKNOWN;
    const authority = url.replace(/^\w+:\/\//, "").split(/[/?]/)[0];
    const at = authority.lastIndexOf("@");
    const user = at < 0 ? "" : authority.slice(0, at).split(":")[0];
    const host = authority.slice(at + 1).replace(/:\d*$/, "");
    return host.includes(",") ? UNKNOWN : byHost(host || "localhost", user);
  }
  const hosts = [...url.matchAll(/\bhost(?:addr)?\s*=\s*'?([^\s']+)/gi)];
  if (hosts.length !== 1) return UNKNOWN;
  return byHost(hosts[0][1], /\buser\s*=\s*'?([^\s']+)/i.exec(url)?.[1]);
}

// ── does this SQL change anything ──────────────────────────────────────────
const READ_STATEMENT =
  /^\(*\s*(select|with|explain|show|values|table|begin|start\s+transaction|commit|rollback|abort|end|set|reset|declare|fetch|close|copy\b[\s\S]*\bto\s+stdout)\b/i;
const WRITE_ANYWHERE = [
  /\binsert\s+into\b/i,
  /\bupdate\s+(only\s+)?[a-z_"][\w".]*(\s+(as\s+)?[a-z_"][\w"]*)?\s+set\b/i,
  /\bdelete\s+from\b/i,
  /\bmerge\s+into\b/i,
  /\b(grant|revoke)\s+/i,
  /\btruncate\b/i,
  /\bdrop\s+(table|schema|database|function|policy|index|view|materialized|type|trigger|role|extension)\b/i,
  /\balter\s+(table|schema|function|policy|role|type|sequence|view|database)\b/i,
  /\bcreate\s+(or\s+replace\s+)?(table|schema|function|policy|index|view|type|trigger|role|extension)\b/i,
  /\bcomment\s+on\b/i,
  /\bselect\s+[\s\S]*?\binto\s+/i,
  /\bdo\s*\$/i,
  // Writes that hide behind a SELECT.
  /\bcron\s*\.\s*(schedule|unschedule|alter_job|schedule_in_database)\s*\(/i,
  /\bvault\s*\.\s*(create_secret|update_secret|delete_secret)\b/i,
  /\bnet\s*\.\s*http_(post|get|delete)\s*\(/i,
  /\b(setval|nextval|pg_terminate_backend|pg_cancel_backend|lo_unlink|dblink_exec)\s*\(/i,
];

/**
 * Comments and string literals out, in ONE pass, so a quote inside a comment and a
 * "--" inside a string cannot hide what follows. Dollar-quoted bodies stay: a
 * DO $$ … $$ block is how migrations are written.
 */
const codeOf = (sql) =>
  sql.replace(
    /--[^\n]*|\/\*[\s\S]*?\*\/|\be'(?:[^'\\]|\\[\s\S]|'')*'|'(?:[^']|'')*'|"(?:[^"]|"")*"/gi,
    (m) => (m[0] === '"' ? m : " "),
  );

function changesData(sql) {
  const code = codeOf(sql)
    // psql's own commands that only look.
    .replace(
      /^[ \t]*\\(d\S*|l\+?|x|a|t|q|z|sf\S*|sv\S*|timing|pset|echo|conninfo|set)\b[^\n]*/gm,
      "",
    );
  const statements = code
    .split(";")
    // EXPLAIN ANALYZE runs what it explains, so judge the statement behind it.
    .map((s) => s.trim().replace(/^explain\s+(\([^)]*\)\s*)?((analy[sz]e|verbose)\s+)*/i, ""))
    .filter(Boolean);
  if (statements.some((s) => !READ_STATEMENT.test(s))) return true;
  return WRITE_ANYWHERE.some((re) => re.test(code));
}

/** `sqls` holds null for SQL that exists and could not be read. */
function judgeSql(target, sqls, what) {
  if (target.free) return;
  if (!sqls.length || sqls.includes(null)) {
    ask(`${what}: could not read the SQL, and it runs on ${target.label}. Needs Roman's yes.`);
  } else if (sqls.some(changesData)) {
    ask(`${what} changes ${target.label}. Needs Roman's yes.`);
  } else if (sqls.some((s) => /\bvault\s*\.\s*decrypted_secrets\b/i.test(codeOf(s)))) {
    ask(`${what} reads DECRYPTED secrets of ${target.label} into the chat. Needs Roman's yes.`);
  }
}

// ── reading a shell command ────────────────────────────────────────────────
/**
 * Heredoc bodies are text, unless a shell reads them. Each is replaced by a marker, so
 * that psql or python can still find the one that belongs to it.
 */
function pullHeredocs(cmd) {
  const lines = cmd.split("\n");
  const bodies = [];
  const written = {};
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    let last = i;
    if (!shellReads(line)) {
      line = line.replace(/(?<!<)<<(?!<)(-?)\s*(['"]?)(\w+)\2/g, (whole, _dash, _q, word) => {
        const end = lines.findIndex((l, j) => j > last && l.trim() === word);
        if (end < 0) return whole;
        bodies.push(lines.slice(last + 1, end).join("\n"));
        last = end;
        return `<<__HD${bodies.length - 1}__`;
      });
      const to = /(?:>>?|\btee(?:\s+-a)?)\s*["']?([^\s"'<>|;&]+)/.exec(line);
      if (to && last > i) written[basename(to[1])] = bodies[bodies.length - 1];
    }
    out.push(line);
    i = last;
  }
  return { text: out.join("\n"), bodies, written };
}

/** Does a shell run this line's heredoc? A shell named in quoted text (a PR title) does not. */
function shellReads(line) {
  const bare = line.replace(/'[^']*'|"[^"]*"/g, (q, at) =>
    /<<-?\s*$/.test(line.slice(0, at)) ? "X" : "",
  );
  const shell = "(?<![\\w.-])(?:bash|sh|zsh|eval|ssh)(?![\\w.-])";
  return new RegExp(`${shell}[^;&|]*<<|<<[^;&]*\\|[^;&]*${shell}`).test(bare);
}

/** The index of the ")" that closes a "$(" whose inside starts at `from`, or -1. */
function closing(cmd, from) {
  let depth = 1;
  for (let i = from; i < cmd.length; i++) {
    const c = cmd[i];
    if (c === "\\") i++;
    else if (c === "'") {
      i = cmd.indexOf("'", i + 1);
      if (i < 0) return -1;
    } else if (c === '"') {
      for (i++; i < cmd.length && cmd[i] !== '"'; i++) {
        if (cmd[i] === "\\") i++;
        else if (cmd[i] === "$" && cmd[i + 1] === "(") {
          i = closing(cmd, i + 2);
          if (i < 0) return -1;
        }
      }
    } else if (c === "#" && /\s/.test(cmd[i - 1])) {
      while (i + 1 < cmd.length && cmd[i + 1] !== "\n") i++;
    } else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return -1;
}

/**
 * Shell words, with quotes resolved, plus the operators that separate commands.
 * `unclosed` on the result: a quote never ended, so what follows it was not read.
 */
function lex(cmd) {
  const out = [];
  let word = null;
  let ticked = false;
  let live = ""; // the part of the word where `…` and $( … ) still run: double quotes only
  const flush = () => {
    if (word !== null) out.push({ w: word, live });
    word = null;
    live = "";
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (c === "'") {
      const end = cmd.indexOf("'", i + 1);
      const stop = end < 0 ? cmd.length : end;
      if (end < 0) out.unclosed = true;
      word = (word ?? "") + cmd.slice(i + 1, stop);
      i = stop;
    } else if (c === '"') {
      word = word ?? "";
      for (i++; i < cmd.length && cmd[i] !== '"'; i++) {
        if (cmd[i] === "$" && cmd[i + 1] === "(") {
          // Its quotes are its own: "$(printf "it's")" does not end at the second one.
          const end = closing(cmd, i + 2);
          if (end > 0) {
            word += cmd.slice(i, end + 1);
            live += cmd.slice(i, end + 1);
            i = end;
            continue;
          }
          out.unclosed = true;
        }
        if (cmd[i] === "\\" && /["\\$`]/.test(cmd[i + 1] ?? "")) i++;
        else live += cmd[i];
        word += cmd[i];
      }
      if (i >= cmd.length) out.unclosed = true;
    } else if (c === "$" && cmd[i + 1] === "'") {
      word = word ?? ""; // $'it\'s'
      for (i += 2; i < cmd.length && cmd[i] !== "'"; i++) {
        if (cmd[i] === "\\") i++;
        word += cmd[i];
      }
      if (i >= cmd.length) out.unclosed = true;
    } else if (c === "\\") {
      if (cmd[i + 1] !== "\n") word = (word ?? "") + (cmd[i + 1] ?? "");
      i++;
    } else if (c === "#" && word === null) {
      while (i + 1 < cmd.length && cmd[i + 1] !== "\n") i++;
    } else if (c === "&" && (cmd[i - 1] === ">" || cmd[i - 1] === "<" || cmd[i + 1] === ">")) {
      word = (word ?? "") + c; // 2>&1, &>file
    } else if (c === "$" && cmd[i + 1] === "(") {
      word = (word ?? "") + "$"; // keep the marker, then read the inside as a command
      flush();
    } else if (c === "`") {
      if (!ticked) word = (word ?? "") + "$"; // the same thing, spelled the old way
      flush();
      out.push({ op: ticked ? ")" : "(" });
      ticked = !ticked;
    } else if (/[;&|\n()]/.test(c)) {
      flush();
      out.push({ op: c });
    } else if (/\s/.test(c)) flush();
    else word = (word ?? "") + c;
  }
  flush();
  return out;
}

/** Options, positionals and stdin of one command. `takes` names the flags with a value. */
function parseArgs(args, takes) {
  const p = { opts: {}, pos: [], stdin: [] };
  const add = (k, v) => (p.opts[k] ??= []).push(v);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    let m;
    if ((m = /^<<__HD(\d+)__$/.exec(a))) p.stdin.push({ heredoc: Number(m[1]) });
    else if ((m = /^<<<([\s\S]*)$/.exec(a))) p.stdin.push({ text: m[1] || (args[++i] ?? "") });
    else if ((m = /^<([\s\S]*)$/.exec(a))) p.stdin.push({ file: m[1] || (args[++i] ?? "") });
    else if ((m = /^(?:\d*|&)>{1,2}([\s\S]*)$/.exec(a))) {
      if (!m[1]) i++;
    } else if (a === "--") {
      p.pos.push(...args.slice(i + 1));
      break;
    } else if (/^--./.test(a)) {
      const eq = a.indexOf("=");
      if (eq > 0) add(a.slice(0, eq), a.slice(eq + 1));
      else add(a, takes.has(a) ? (args[++i] ?? "") : true);
    } else if (/^-./.test(a)) {
      for (let j = 1; j < a.length; j++) {
        const f = `-${a[j]}`;
        if (!takes.has(f)) add(f, true);
        else {
          add(f, a.slice(j + 1).replace(/^=/, "") || (args[++i] ?? ""));
          break;
        }
      }
    } else p.pos.push(a);
  }
  return p;
}

/** `name() { … }` at this token: its name, its body and where it ends. */
function functionAt(tokens, i) {
  const start = tokens[i].w === "function" ? i + 1 : i;
  const name = tokens[start]?.w;
  if (!/^[A-Za-z_][\w-]*$/.test(name ?? "")) return null;
  const parens = tokens[start + 1]?.op === "(" && tokens[start + 2]?.op === ")";
  if (!parens && start === i) return null;
  let open = start + (parens ? 3 : 1);
  while (tokens[open]?.op === "\n") open++;
  if (tokens[open]?.w !== "{") return null;
  for (let j = open, level = 0; j < tokens.length; j++) {
    if (tokens[j].w === "{") level++;
    if (tokens[j].w === "}" && --level === 0)
      return { name, body: tokens.slice(open + 1, j), end: j };
  }
  return null;
}

/** A function's or a script's body with the call's arguments in place of $@ and $1. */
const withArgs = (tokens, args) => {
  const fill = (text) =>
    text.replace(/\$(?:\{(\d)\}|(\d))/g, (_, a, b) => args[(a ?? b) - 1] ?? "");
  return tokens.flatMap((t) => {
    if (t.w === undefined) return [t];
    if (t.w === "$@" || t.w === "$*") return args.map((w) => ({ w }));
    return [{ w: fill(t.w), live: fill(t.live ?? "") }];
  });
};

const set = (words) => new Set(words.split(" "));
const SHELL_WORDS = set(
  "then do else elif if while until ! { time command sudo nohup exec builtin",
);
const PSQL_TAKES = set(
  "-h --host -p --port -U --username -d --dbname -c --command -f --file -v --set --variable -F --field-separator -P --pset -R --record-separator -T --table-attr -L --log-file -o --output",
);
const PG_TOOL_TAKES = set(
  "-h --host -p --port -U --username -d --dbname -f --file -t --table -n --schema -j --jobs",
);
const SUPABASE_TAKES = set(
  "--project-ref --workdir --db-url --profile --output -o --network-id --dns-resolver --password -p --file -f --log-level --output-format --agent --env-file --import-map --status --version",
);
const SUPABASE_GROUPS = set(
  "backups branches config db domains encryption functions link migration migrations network-bans network-restrictions postgres-config projects secrets seed ssl-enforcement sso storage vanity-subdomains",
);
/** Writes that go to the linked project unless told otherwise, and those that stay local. */
const SUPABASE_REMOTE =
  /^(db push|migrations? repair|functions (deploy|delete)|secrets (set|unset)|branches (create|update|pause|unpause|delete)|config push|backups restore|storage (cp|mv|rm)|projects (create|delete)|(domains|encryption|network-bans|network-restrictions|postgres-config|ssl-enforcement|sso|vanity-subdomains) (create|activate|delete|remove|update|add|reverify|update-root-key))$/;
const SUPABASE_LOCAL = /^(db reset|migrations? (up|down|squash)|seed buckets)$/;
const RUNS_CODE = /^(node|bun|deno|tsx|ts-node|python[\d.]*|ruby|perl|php|npm|pnpm|yarn|make)$/;
/** Migration tools: they apply to whatever DATABASE_URL names. */
const MIGRATES =
  /^(alembic (upgrade|downgrade|stamp)|prisma (migrate (deploy|reset|resolve|dev)|db (push|execute))|drizzle-kit (push|migrate)|knex migrate|dbmate (up|down|drop|migrate|rollback))/;
const CONNECTS =
  /createClient|create_client|psycopg|asyncpg|create_engine|\bnew\s+(pg\.)?(Client|Pool)\b|\bconnect\(|\bfetch\(|\brequests\.|\bhttpx\b|urlopen|\bpostgres\(/;
const CLIENT_WRITE = /\.\s*(insert|update|upsert|delete|rpc)\s*\(/;

function scanCommand(raw, startCwd) {
  const { text, bodies, written } = pullHeredocs(raw);
  const functions = {};
  let newBase; // the command itself moves a pull request to this base
  const switched = new Map(); // folder -> { now, was }: branches the command itself moves to
  const tokens = lex(text);
  scan(tokens, startCwd, {}, 0, false);
  // A quote that never ends hides the commands after it: read every line by itself too.
  if (tokens.unclosed) for (const line of text.split("\n")) scan(lex(line), null, {}, 0, false);

  /** SQL in a file: from this very command if it writes one, else from disk. */
  function sqlFile(path, cwd) {
    if (written[basename(path)] !== undefined) return written[basename(path)];
    if (UNREADABLE.test(path) || cwd === null) return null;
    if (text.split(basename(path)).length > 2) return null; // this command also touches it
    try {
      const full = resolve(cwd, path);
      return statSync(full).size < 2e6 ? readFileSync(full, "utf8") : null;
    } catch {
      return null;
    }
  }

  function scan(tokens, inCwd, inEnv, depth, remote) {
    let cwd = inCwd; // null = somewhere this guard cannot name
    const env = { ...inEnv }; // a value of null = set, and not knowable
    const exported = new Set(Object.keys(inEnv));
    const loops = {}; // for X in a b c
    const stack = [];
    let words = [];
    let ops = "";
    let linked = null;
    let vercelProject = null;
    let previous = null;

    const assign = (name, value) => {
      env[name] = name in env && env[name] !== value ? null : value;
      delete loops[name];
    };
    const expand = (word) =>
      word.replace(/\$(?:\{(\w+)\}|([A-Za-z_]\w*))/g, (whole, a, b) => env[a ?? b] ?? whole);
    const inner = (code, where = cwd, vars = env, far = remote) => {
      if (depth < 5) scan(typeof code === "string" ? lex(code) : code, where, vars, depth + 1, far);
    };

    const end = () => {
      if (words.length) judge(words, /^\|\n*$/.test(ops));
      if (words.length) ops = "";
      words = [];
    };

    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      const fn = words.length ? null : functionAt(tokens, i);
      if (fn) {
        functions[fn.name] = fn.body; // judged when it is called
        i = fn.end;
        continue;
      }
      if (tok.w !== undefined) {
        words.push(tok.w);
        // `…` and "$(…)" inside a word are commands too.
        const code = tok.live ?? "";
        for (const tick of code.matchAll(/`([^`]+)`/g)) inner(tick[1]);
        for (let at = code.indexOf("$("); at >= 0; ) {
          const end = closing(code, at + 2);
          inner(code.slice(at + 2, end < 0 ? undefined : end));
          at = end < 0 ? -1 : code.indexOf("$(", end);
        }
        continue;
      }
      end();
      ops += tok.op;
      if (tok.op === "(") stack.push(cwd);
      if (tok.op === ")" && stack.length) cwd = stack.pop();
    }
    end();

    function judge(rawWords, piped) {
      const loop = Object.keys(loops).find((v) =>
        rawWords.some((w) => new RegExp(`\\$(\\{${v}\\}|${v}\\b)`).test(w)),
      );
      if (loop) {
        const values = loops[loop];
        delete loops[loop];
        for (const value of values) {
          env[loop] = value;
          judge(rawWords, piped);
        }
        env[loop] = null;
        loops[loop] = values;
        return;
      }
      let t = [...rawWords];
      const local = {};
      for (;;) {
        const m = /^([A-Za-z_]\w*)(\+?)=([\s\S]*)$/.exec(t[0] ?? "");
        if (m) {
          const value = m[2] ? null : expand(m[3]);
          if (t.length === 1) assign(m[1], value);
          else local[m[1]] = value;
          t.shift();
        } else if (SHELL_WORDS.has(t[0])) t.shift();
        else if (t[0] === "env") {
          t.shift();
          while (/^-/.test(t[0] ?? "")) t.splice(0, t[0] === "-u" ? 2 : 1);
        } else if (/^(g?timeout|nice|caffeinate|stdbuf)$/.test(t[0] ?? "")) {
          t.shift();
          while (/^(-|\d+[smhd]?$)/.test(t[0] ?? "")) t.shift();
        } else if (/^(npx|bunx|pnpx)$/.test(t[0] ?? "")) {
          t.shift();
          while (/^-/.test(t[0] ?? "")) t.splice(0, /^(-p|--package)$/.test(t[0]) ? 2 : 1);
        } else if (/^(npm|pnpm|yarn|bun)$/.test(t[0] ?? "") && /^(dlx|exec|x)$/.test(t[1] ?? "")) {
          t = t.slice(2).filter((w, i) => !(i === 0 && w === "--"));
        } else if (
          /^(npm|pnpm|yarn|bun)$/.test(t[0] ?? "") &&
          /^(supabase|vercel|prisma|drizzle-kit)$/.test(t[1] ?? "")
        ) {
          t.shift();
        } else if (
          /^(doppler|op|infisical|dotenvx?|aws-vault)$/.test(t[0] ?? "") &&
          t.includes("--")
        ) {
          t = t.slice(t.indexOf("--") + 1);
        } else break;
      }
      if (!t.length) return;
      t = t.map(expand);
      const name = t[0]
        .split("/")
        .pop()
        .replace(/(?<=.)@[\w.^~-]+$/, "");
      const args = t.slice(1);
      const seen = { ...env, ...local };
      const childEnv = () => {
        const vars = { ...local };
        for (const k of exported) if (!(k in vars)) vars[k] = env[k];
        return vars;
      };

      if (/^(export|declare|local|typeset|readonly)$/.test(name)) {
        for (const a of args) {
          const m = /^(\w+)=([\s\S]*)$/.exec(a);
          if (m) assign(m[1], m[2]);
          if (name === "export") exported.add(m ? m[1] : a);
        }
      } else if (/^(for|select)$/.test(name)) {
        assign(args[0], null);
        env[args[0]] = null;
        const values = args.slice(2);
        if (
          args[1] === "in" &&
          values.length &&
          values.length <= 50 &&
          !/[$`*?{[]/.test(values.join(""))
        )
          loops[args[0]] = values;
      } else if (/^(read|mapfile|readarray|unset|getopts)$/.test(name)) {
        for (const a of args) {
          if (/^\w+$/.test(a)) env[a] = null;
          delete loops[a];
        }
      } else if (name === "source" || name === ".") {
        for (const k of Object.keys(env)) env[k] = null;
      } else if (name === "cd") {
        const to = args.find((a) => a !== "--" && a !== "-P" && a !== "-L") ?? process.env.HOME;
        if ((cwd === null && !/^[/~]/.test(to)) || to === "-" || UNREADABLE.test(to)) cwd = null;
        else cwd = resolve(cwd ?? "/", to.replace(/^~(?=\/|$)/, process.env.HOME));
      } else if (name === "pushd" || name === "popd") cwd = null;
      else if (/^(bash|sh|zsh)$/.test(name)) {
        const i = args.findIndex((a) => /^-\w*c$/.test(a));
        if (i >= 0 && args[i + 1]) inner(args[i + 1], cwd, childEnv());
        else {
          const at = args.findIndex((a) => !a.startsWith("-"));
          const script = at < 0 ? undefined : written[basename(args[at])];
          if (script !== undefined)
            inner(withArgs(lex(script), args.slice(at + 1)), cwd, childEnv());
        }
      } else if (Object.hasOwn(functions, t[0])) {
        inner(withArgs(functions[t[0]], args));
      } else if (t[0].includes("/") && written[basename(t[0])] !== undefined) {
        inner(withArgs(lex(written[basename(t[0])]), args), cwd, childEnv());
      } else if (name === "eval") inner(args.join(" "));
      else if (name === "ssh") {
        const rest = args.filter((a) => !a.startsWith("-")).slice(1);
        if (rest.length) inner(rest.join(" "), null, {}, true);
      } else if (/^(docker|podman|kubectl|docker-compose)$/.test(name)) container(args);
      else if (name === "xargs" || name === "find") {
        const s = args.join(" ");
        if (/\bgh\s+pr\s+merge\b|\bgit\s+push\b/.test(s))
          judgeBase("", `${name} running a merge or push`);
        if (/\b(psql|dropdb)\b|\bsupabase\s+(db|functions|secrets|migration)\b/.test(s)) {
          ask(
            `${name} running a database command: cannot tell on which database. Needs Roman's yes.`,
          );
        }
      } else if (name === "gh") gh(args, seen);
      else if (name === "git") git(args);
      else if (name === "curl") curl(args, seen);
      else if (name === "supabase") supabase(args, seen);
      else if (name === "vercel" || name === "vc") vercel(args);
      else if (/^(psql|pgcli|pg_restore|dropdb|createdb|vacuumdb|reindexdb)$/.test(name)) {
        postgres(name, args, seen, piped);
      } else if (RUNS_CODE.test(name)) code(name, args, local);
      else if (MIGRATES.test([name, ...args].join(" "))) {
        const url = args.find((a) => /^postgres(ql)?:\/\//i.test(a)) ?? seen.DATABASE_URL;
        const target = url ? byUrl(url) : UNKNOWN;
        if (!target.free) ask(`${name} ${args[0]} changes ${target.label}. Needs Roman's yes.`);
      } else if (name === "wrangler" && args[0] === "d1" && args.includes("--remote")) {
        const sql = args.flatMap((a, i) => (args[i - 1] === "--command" ? [a] : []));
        judgeSql(UNKNOWN, sql, "wrangler d1");
      }
      previous = { name, args };
    }

    // ── GitHub ──
    function pullBase(repo, number, vars) {
      const slug = (repo ?? "{owner}/{repo}").replace(/^github\.com\//, "");
      const known =
        !/[$`*?]/.test(`${slug}${number}${vars.GH_HOST ?? ""}${vars.GH_REPO ?? ""}`) &&
        /^[^/]+\/[^/]+$/.test(slug) &&
        (cwd !== null || !slug.includes("{"));
      if (!known) return ["", undefined];
      const where = slug.includes("{") ? cwd : "/";
      return [
        read("gh", ["api", `repos/${slug}/pulls/${number}`, "--jq", ".base.ref"], where, vars),
        () => soleDefaultOnGitHub(slug, where, vars),
      ];
    }

    function gh(args, vars) {
      const shell = Object.fromEntries(Object.entries(vars).filter(([, v]) => v !== null));
      let repo =
        vars.GH_HOST === null ? "$" : "GH_REPO" in vars ? (vars.GH_REPO ?? "$") : undefined;
      const rest = [];
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === "-R" || a === "--repo") repo = args[++i];
        else if (a.startsWith("--repo=")) repo = a.slice(7);
        else if (/^-R./.test(a)) repo = a.slice(2);
        else rest.push(a);
      }
      if (rest[0] === "pr" && rest[1] === "merge") {
        const takes = set(
          "-b --body -F --body-file -t --subject -A --author-email --match-head-commit",
        );
        const { pos, opts } = parseArgs(rest.slice(2), takes);
        if (opts["--disable-auto"] || opts["--help"]) return;
        const here = switched.get(cwd);
        const target = pos[0] ?? (here && (here.now || "$"));
        const what = `gh pr merge ${target ?? ""}`.trim();
        // GitHub still shows the old base: judge the one it is about to have.
        if (newBase !== undefined) judgeBase(UNREADABLE.test(newBase) ? "" : newBase, what);
        const url = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(target ?? "");
        if (url || /^#?\d+$/.test(target ?? "")) {
          const number = url ? url[2] : target.replace("#", "");
          const [base, sole] = pullBase(url ? url[1] : repo, number, shell);
          return judgeBase(base, what, sole);
        }
        const known = cwd !== null && !UNREADABLE.test(`${target ?? ""}${repo ?? ""}`);
        const view = ["pr", "view", ...(target ? [target] : []), "--json", "baseRefName"];
        view.push("--jq", ".baseRefName", ...(repo ? ["--repo", repo] : []));
        const slug = repo ?? "{owner}/{repo}";
        return judgeBase(known ? read("gh", view, cwd, shell) : "", what, () =>
          soleDefaultOnGitHub(slug, cwd, shell),
        );
      }
      if (rest[0] === "pr" && rest[1] === "edit") {
        const { opts } = parseArgs(
          rest.slice(2),
          set("-B --base -b --body -F --body-file -t --title -m --milestone"),
        );
        newBase = (opts["--base"] ?? opts["-B"])?.at(-1) ?? newBase;
        return;
      }
      if (rest[0] === "pr" && rest[1] === "checkout") {
        const pr = rest.slice(2).find((a) => !a.startsWith("-"));
        const known = cwd !== null && pr && !UNREADABLE.test(`${pr}${repo ?? ""}`);
        const view = ["pr", "view", pr, "--json", "headRefName", "--jq", ".headRefName"];
        moveTo(cwd, known ? read("gh", repo ? [...view, "--repo", repo] : view, cwd, shell) : "");
        return;
      }
      if (rest[0] === "workflow" && rest[1] === "run") {
        if (rest.slice(2).some((a) => isProd(a.split("=").pop()) || /deploy-prod/i.test(a)))
          ask("gh workflow run on production. Needs Roman's yes.");
        return;
      }
      if (rest[0] === "api") {
        const s = rest.join(" ");
        const explicit = /(?:^|\s)(?:-X|--method)[=\s]*(\w+)/.exec(s)?.[1];
        const hasBody = /(?:^|\s)(-f|-F|--field|--raw-field|--input)\b/.test(s);
        const endpoint = rest
          .slice(1)
          .find((a) => /^\/?(repos\/|graphql$)|api\.github\.com/.test(a));
        const path = (endpoint ?? "").replace(/^.*api\.github\.com\//, "");
        githubApi(path, explicit ?? (hasBody ? "POST" : "GET"), rest, shell);
      }
    }

    function githubApi(path, method, args, vars) {
      const p = path.replace(/^\//, "");
      const all = args.join(" ");
      if (/^graphql/.test(p)) {
        if (
          /mergePullRequest|enablePullRequestAutoMerge|mergeBranch|updateRef|enqueuePullRequest/.test(
            all,
          )
        )
          judgeBase("", "GitHub GraphQL merge");
        else if (/updatePullRequest\b/.test(all) && /baseRefName/.test(all)) newBase = "";
        return;
      }
      if (/^GET$/i.test(method)) return;
      if (/^repos\/[^/]+\/[^/]+\/pulls\/[^/]+$/.test(p)) {
        const to = /(?:^|[\s"'{,])base["']?\s*[=:]\s*["']?([\w./$-]+)/.exec(all)?.[1];
        if (to || /--input|(?:^|\s)(?:-d|--data)/.test(all)) newBase = to ?? "";
      }
      let m = /^repos\/([^/]+\/[^/]+)\/pulls\/([^/]+)\/merge/.exec(p);
      if (m) {
        const repo = /[{:]/.test(m[1]) ? undefined : m[1];
        const [base, sole] = pullBase(repo, m[2], vars);
        judgeBase(base, `API merge of pull request ${m[2]}`, sole);
      } else if ((m = /^repos\/([^/]+\/[^/]+)\/merges\b/.exec(p))) {
        const base = /(?:^|[\s"'{,])base["']?\s*[=:]\s*["']?([\w./-]+)/.exec(all)?.[1];
        judgeBase(base ?? "", "API branch merge", () => soleDefaultOnGitHub(m[1], cwd, vars));
      } else if ((m = /^repos\/([^/]+\/[^/]+)\/git\/refs\/heads\/([^\s?]+)/.exec(p))) {
        const ref = UNREADABLE.test(m[2]) ? "" : m[2];
        judgeBase(ref, "API branch update", () => soleDefaultOnGitHub(m[1], cwd, vars));
      }
    }

    /** The branch this folder is on once the command so far has run. "" = cannot tell. */
    function currentBranch(dir) {
      if (switched.has(dir)) return switched.get(dir).now;
      return dir === null ? "" : read("git", ["symbolic-ref", "--short", "HEAD"], dir);
    }
    function moveTo(dir, name) {
      switched.set(dir, { now: UNREADABLE.test(name) ? "" : name, was: currentBranch(dir) });
    }

    /** `git checkout main && git merge dev && git push` pushes main, whatever HEAD is now. */
    function switchBranch(verb, args, dir) {
      if (verb === "checkout" && args.includes("--")) return; // files, not a branch
      const { opts, pos } = parseArgs(
        args,
        set(verb === "branch" ? "" : "-b -B -c -C --create --force-create --orphan --conflict"),
      );
      if (verb === "branch") {
        if (opts["-m"] || opts["-M"] || opts["--move"]) moveTo(dir, pos.at(-1) ?? "");
        return;
      }
      const made = ["-b", "-B", "-c", "-C", "--create", "--force-create", "--orphan"]
        .map((k) => opts[k]?.at(-1))
        .find((v) => typeof v === "string");
      if (made !== undefined) return moveTo(dir, made);
      const name = pos[0];
      if (name === undefined) return;
      if (name === "-" || name === "@{-1}") {
        const was = switched.has(dir)
          ? switched.get(dir).was
          : dir === null
            ? ""
            : read("git", ["rev-parse", "--abbrev-ref", "@{-1}"], dir);
        return moveTo(dir, was);
      }
      if (verb === "checkout" && dir !== null && existsSync(resolve(dir, name))) return; // a file
      moveTo(dir, opts["-t"] || opts["--track"] ? name.replace(/^[^/]+\//, "") : name);
    }

    function git(args) {
      let dir = cwd;
      let i = 0;
      for (; i < args.length && args[i].startsWith("-"); i++) {
        if (args[i] === "-C") {
          const to = args[++i] ?? "";
          const lost = UNREADABLE.test(to) || (dir === null && !to.startsWith("/"));
          dir = lost ? null : resolve(dir ?? "/", to);
        } else if (["-c", "--git-dir", "--work-tree", "--exec-path"].includes(args[i])) i++;
      }
      if (/^(checkout|switch|branch)$/.test(args[i])) switchBranch(args[i], args.slice(i + 1), dir);
      if (args[i] !== "push") return;
      const { opts, pos } = parseArgs(
        args.slice(i + 1),
        set("-o --push-option --receive-pack --exec --repo"),
      );
      if (opts["--dry-run"] || opts["-n"]) return;
      if (opts["--mirror"]) {
        deny(
          "git push --mirror rewrites and deletes every branch, production included. Never allowed.",
        );
      }
      if (opts["--all"] || opts["--branches"]) {
        ask("git push of every branch includes production. Needs Roman's yes.");
      }
      const rewrites =
        opts["-f"] ||
        opts["--force"] ||
        opts["--force-with-lease"] ||
        opts["-d"] ||
        opts["--delete"];
      const sole = () => (dir === null ? "" : soleDefaultLocally(dir));
      const current = () => currentBranch(dir);
      const land = (dst, forced) => {
        if (forced && dst && isProd(dst)) {
          deny(`Force-pushing or deleting ${branchName(dst)} is never allowed: it is production.`);
        }
        judgeBase(dst, "git push", sole);
      };
      const refs = pos.slice(1);
      if (!refs.length) {
        if (opts["--tags"] || opts["--all"] || opts["--branches"]) return;
        land(current(), rewrites);
        const on = switched.has(dir) ? switched.get(dir).now : "";
        const target = dir && read("git", ["rev-parse", "--abbrev-ref", `${on}@{push}`], dir);
        if (target) land(target.replace(/^[^/]+\//, ""), rewrites);
        return;
      }
      for (const r of refs) {
        const dst = r.replace(/^\+/, "").split(":").pop();
        const forced = rewrites || r.startsWith("+") || r.startsWith(":");
        if (UNREADABLE.test(dst)) land("", forced);
        else land(dst === "HEAD" || dst === "@" ? current() : dst, forced);
      }
    }

    // ── databases ──
    function linkedRef(from) {
      for (let dir = from; dir; dir = dirname(dir)) {
        const file = join(dir, "supabase", ".temp", "project-ref");
        if (existsSync(file)) return readFileSync(file, "utf8").trim();
        if (existsSync(join(dir, "supabase", "config.toml")) || dirname(dir) === dir) return "";
      }
      return "";
    }

    function stdinSql(stdin, piped) {
      const sqls = stdin.map((s) => {
        if (s.heredoc !== undefined) return bodies[s.heredoc];
        return s.file !== undefined ? sqlFile(s.file, cwd) : s.text;
      });
      if (piped && !sqls.length) {
        if (/^(echo|printf)$/.test(previous?.name)) sqls.push(previous.args.join(" "));
        else if (previous?.name === "cat" && previous.args.length === 1) {
          const hd = /^<<__HD(\d+)__$/.exec(previous.args[0]);
          sqls.push(hd ? bodies[Number(hd[1])] : sqlFile(previous.args[0], cwd));
        } else sqls.push(null);
      }
      return sqls;
    }

    function supabase(args, vars) {
      const { opts, pos, stdin } = parseArgs(args, SUPABASE_TAKES);
      if (opts["--help"] || opts["-h"] || opts["--dry-run"]) return;
      const at = pos.findIndex((p) => SUPABASE_GROUPS.has(p));
      if (at < 0) return;
      const what = `${pos[at]} ${pos[at + 1] ?? ""}`.trim();
      const flagRef = opts["--project-ref"]?.at(-1);
      if (pos[at] === "link") {
        linked = flagRef ?? "?";
        return;
      }
      const isQuery = what === "db query";
      const remoteByDefault = SUPABASE_REMOTE.test(what);
      if (!isQuery && !remoteByDefault && !SUPABASE_LOCAL.test(what)) return;

      let target = FREE;
      if (opts["--db-url"]) target = byUrl(opts["--db-url"].at(-1));
      else if (opts["--local"]) target = FREE;
      else if (what === "projects delete") target = byRef(pos[at + 2]);
      else if (opts["--linked"] || flagRef || remoteByDefault) {
        const dir = opts["--workdir"]
          ? cwd !== null && resolve(cwd, opts["--workdir"].at(-1))
          : cwd;
        const named = flagRef ?? vars.SUPABASE_PROJECT_ID ?? process.env.SUPABASE_PROJECT_ID;
        target = byRef(named ?? linked ?? (dir ? linkedRef(dir) : ""));
      }
      if (isQuery) {
        const files = [...(opts["--file"] ?? []), ...(opts["-f"] ?? [])].map((f) =>
          sqlFile(f, cwd),
        );
        judgeSql(
          target,
          [...pos.slice(at + 2), ...files, ...stdinSql(stdin, false)],
          "supabase db query",
        );
      } else if (!target.free) {
        ask(`supabase ${what} changes ${target.label}. Needs Roman's yes.`);
      }
    }

    function postgres(name, args, vars, piped) {
      const shell = /^(psql|pgcli)$/.test(name);
      const { opts, pos, stdin } = parseArgs(args, shell ? PSQL_TAKES : PG_TOOL_TAKES);
      if (opts["--help"] || opts["--version"] || opts["-V"] || opts["-l"] || opts["--list"]) return;
      const last = (...names) => names.flatMap((n) => opts[n] ?? []).at(-1);
      const first = pos.find((p) => !/^\$[@*]$/.test(p));
      const get = (k) => (k in vars ? (vars[k] ?? "$") : process.env[k]);
      const db = last("-d", "--dbname") ?? (shell ? first : undefined);
      if (name === "pg_restore" && db === undefined) return; // prints, does not restore

      const targets = [];
      if (db && (/^postgres(ql)?:\/\/|=/i.test(db) || UNREADABLE.test(db))) targets.push(byUrl(db));
      const host = last("-h", "--host") ?? (targets.length ? undefined : get("PGHOST"));
      if (host !== undefined) targets.push(byHost(host, last("-U", "--username") ?? get("PGUSER")));
      if (!targets.length) targets.push(get("PGSERVICE") || get("PGHOSTADDR") ? UNKNOWN : FREE);
      if (remote) targets.push(UNKNOWN); // over ssh, "localhost" is someone else's machine
      const target = targets.find((x) => !x.free) ?? FREE;

      if (!shell) {
        if (!target.free) ask(`${name} changes ${target.label}. Needs Roman's yes.`);
        return;
      }
      const inline = [...(opts["-c"] ?? []), ...(opts["--command"] ?? [])];
      const files = [...(opts["-f"] ?? []), ...(opts["--file"] ?? [])].map((f) => sqlFile(f, cwd));
      const known = [
        ...inline,
        ...files,
        ...stdinSql(stdin, piped && !inline.length && !files.length),
      ];
      judgeSql(target, known, "psql");
    }

    /** docker exec … psql …: judge what runs inside. */
    function container(args) {
      const i = args.findIndex((a) =>
        /^(.*\/)?(psql|pg_restore|dropdb|createdb|supabase|bash|sh)$/.test(a),
      );
      if (i >= 0) judge(args.slice(i), false);
    }

    /** Code that names a database that is not development, and writes. */
    function code(name, args, local) {
      const { stdin } = parseArgs(args, new Set());
      const body = [...args, ...stdin.flatMap((s) => bodies[s.heredoc] ?? [])].join("\n");
      const aimed = Object.values(local)
        .filter((v) => /^postgres(ql)?:\/\//i.test(v ?? ""))
        .map(byUrl)
        .find((x) => !x.free);
      if (aimed) ask(`${name} runs with a connection to ${aimed.label}. Needs Roman's yes.`);
      const refs = [
        ...[...body.matchAll(/\b([a-z]{20})\.supabase\.co\b/g)].map((m) => m[1]),
        ...[...body.matchAll(/postgres\.([a-z]{20})\b/g)].map((m) => m[1]),
        ...Object.keys(PROD_REFS).filter((ref) => body.includes(ref)),
      ];
      const target = refs.map(byRef).find((x) => !x.free);
      if (!target || !CONNECTS.test(body)) return;
      if (CLIENT_WRITE.test(body) || WRITE_ANYWHERE.some((re) => re.test(body))) {
        ask(`${name} code that writes, aimed at ${target.label}. Needs Roman's yes.`);
      }
    }

    // ── curl ──
    function curl(args, vars) {
      const takes = set(
        "-X --request -d --data --data-raw --data-binary --data-urlencode --json -F --form --form-string -T --upload-file -H --header -o --output -u --user -A --user-agent -b --cookie -c --cookie-jar -e --referer -m --max-time -w --write-out --connect-timeout --retry -K --config --url -x --proxy -r --range",
      );
      const { opts, pos } = parseArgs(args, takes);
      const has = (...names) => names.some((n) => opts[n]);
      const sends = has(
        ..."-d --data --data-raw --data-binary --data-urlencode --json -F --form --form-string -T --upload-file".split(
          " ",
        ),
      );
      const method = String(
        [...(opts["-X"] ?? []), ...(opts["--request"] ?? [])].at(-1) ??
          (sends && !has("-G", "--get") ? "POST" : "GET"),
      ).toUpperCase();
      if (/^(GET|HEAD|OPTIONS)$/.test(method)) return;
      const shell = Object.fromEntries(Object.entries(vars).filter(([, v]) => v !== null));
      for (const url of [...pos, ...(opts["--url"] ?? [])]) {
        const m = /^(?:https?:\/\/)?([^/?#]*)([^?#]*)/i.exec(url);
        const host = m[1].replace(/^.*@/, "").replace(/:\d*$/, "").toLowerCase();
        const path = m[2];
        if (host === "api.github.com") githubApi(path, method, args, shell);
        else if (host === "api.supabase.com") {
          const target = byRef(/\/projects\/([^/]+)/.exec(path)?.[1]);
          if (!target.free)
            ask(`curl ${method} to the Supabase API changes ${target.label}. Needs Roman's yes.`);
        } else if (/\.supabase\.co$/.test(host)) {
          const target = byHost(host);
          if (!target.free) ask(`curl ${method} to ${target.label}. Needs Roman's yes.`);
        } else if (
          /\$/.test(host) &&
          /\/rest\/v1\/|\/database\/query|\/auth\/v1\/admin/.test(path)
        ) {
          ask(`curl ${method} to a database whose address could not be read. Needs Roman's yes.`);
        }
      }
    }

    function vercel(args) {
      const { opts, pos } = parseArgs(
        args,
        set("--target --cwd --scope -S --token -t --build-env -b --env -e --meta -m --project -p"),
      );
      if (opts["--help"] || opts["-h"]) return;
      if (pos[0] === "link") {
        vercelProject = opts["--project"]?.at(-1) ?? null;
        return;
      }
      const deploys =
        !/^(build|pull|env|ls|list|logs|inspect|link|dev|whoami|project|projects|domains|dns|certs|alias|teams|switch|login|logout|open|git)$/.test(
          pos[0] ?? "",
        );
      const production = opts["--prod"] || opts["--target"]?.at(-1) === "production";
      if (!/^(promote|rollback)$/.test(pos[0] ?? "") && !(deploys && production)) return;
      let project = vercelProject;
      if (!project && cwd !== null) {
        const at = resolve(cwd, opts["--cwd"]?.at(-1) ?? ".", ".vercel", "project.json");
        try {
          project = JSON.parse(readFileSync(at, "utf8")).projectName;
        } catch {
          // Not linked here: the project is unknown, so it asks.
        }
      }
      if (/-dev$/i.test(project ?? "")) return;
      ask(
        `This changes what Vercel serves in PRODUCTION (${project ?? "project unknown"}). Needs Roman's yes.`,
      );
    }
  }
}

// ── MCP tools ──────────────────────────────────────────────────────────────
/**
 * The Supabase MCP is mounted under several server names, one of them generated, so it is
 * recognised by the tool's name or by a project ref in the call, never by the server alone.
 */
const SUPABASE_TOOLS = set(
  "execute_sql apply_migration deploy_edge_function delete_branch merge_branch rebase_branch reset_branch pause_project restore_project run_notebook",
);
const SUPABASE_READS =
  /^(list_|get_|search_)|^(query_logs|generate_typescript_types|confirm_cost|submit_feedback)$/;

function judgeMcp(tool, ti, cwd) {
  const name = tool.slice(tool.lastIndexOf("__") + 2).toLowerCase();

  if (name === "merge_pull_request") {
    const n = String(ti.pull_number ?? ti.pullNumber ?? "");
    const repo = `${ti.owner}/${ti.repo}`;
    const known = /^[\w.-]+\/[\w.-]+$/.test(repo) && /^\d+$/.test(n) && ti.owner && ti.repo;
    const base = known ? read("gh", ["api", `repos/${repo}/pulls/${n}`, "--jq", ".base.ref"]) : "";
    return judgeBase(base, `GitHub merge of pull request ${n}`, () => soleDefaultOnGitHub(repo));
  }
  if (/^(push_files|create_or_update_file|delete_file)$/.test(name) && ti.owner && ti.repo) {
    return judgeBase(String(ti.branch ?? ""), `GitHub ${name}`);
  }
  if (typeof ti.command === "string" && /terminal|shell|exec|command|process/.test(name)) {
    return scanCommand(ti.command, ti.cwd ?? cwd);
  }
  const sql = [ti.query ?? ti.sql].filter((s) => typeof s === "string");
  if (/^(d1_database_query|query_render_postgres)$/.test(name)) return judgeSql(UNKNOWN, sql, name);

  const ref = String(ti.project_id ?? "");
  const supabase =
    /supabase/i.test(tool.slice(0, tool.lastIndexOf("__"))) ||
    SUPABASE_TOOLS.has(name) ||
    SUPABASE_REF.test(ref);
  if (!supabase || SUPABASE_READS.test(name)) return;
  const target = byRef(ref);
  if (name === "execute_sql") {
    if (sql.join("").trim()) judgeSql(target, sql, "This SQL");
  } else if (!target.free) ask(`${name} changes ${target.label}. Needs Roman's yes.`);
}

// ── entry ──────────────────────────────────────────────────────────────────
export function decide(data) {
  asks = [];
  const tool = String(data?.tool_name ?? "");
  const ti = data?.tool_input ?? {};
  const command = String(ti.command ?? "");
  try {
    if (tool === "Bash" || tool === "Monitor") {
      if (
        /\b(gh|git|curl|psql|pgcli|pg_restore|dropdb|createdb|supabase|vercel|vc|alembic|prisma|drizzle-kit|knex|dbmate|wrangler)\b|postgres/.test(
          `${command}\n${command.replace(/["'\\]/g, "")}`,
        )
      )
        scanCommand(command, data.cwd || process.cwd());
    } else if (tool.startsWith("mcp__")) judgeMcp(tool, ti, data.cwd || process.cwd());
  } catch (e) {
    if (e instanceof Refused) return { decision: "deny", reason: e.message };
    // A broken guard must not wave a release through, nor stop unrelated work.
    if (
      /\bmerges?\b|\bpush\b|\bpsql\b|\bsupabase\b|--prod\b/.test(command) ||
      /merge|sql|migration/.test(tool)
    )
      ask("The production guard failed on this call, so it may be production. Needs Roman's yes.");
  }
  return asks.length ? { decision: "ask", reason: asks.slice(0, 3).join(" ") } : null;
}

if (!globalThis.GUARD_AS_LIBRARY) {
  let data = null;
  let raw = "";
  let answer = null;
  try {
    raw = readFileSync(0, "utf8");
    data = JSON.parse(raw);
  } catch {
    if (/\bmerges?\b|\bpush\b/.test(raw))
      answer = {
        decision: "ask",
        reason: "The production guard could not read this call. Needs Roman's yes.",
      };
  }
  answer ??= data && decide(data);
  if (answer) {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: answer.decision,
          permissionDecisionReason: answer.reason,
        },
      }),
    );
  }
}
