// Visibility contract (plan r4 s6-8): text first, compact summary of other structured keys,
// full relay IDs as plain text, non-authoritative label, escaped and mention-neutralized,
// obvious credential patterns redacted, long bodies split into tracked chunks.
export const LABEL = "Visibility projection of the relay. Not authoritative; summaries are lossy.";
const CHUNK = 3000;
const REDACT = [
  /xox[abposr]-[A-Za-z0-9-]{10,}/g, /xapp-[A-Za-z0-9-]{10,}/g, /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g, /sk-(?:ant-)?[A-Za-z0-9_-]{20,}/g, /AKIA[0-9A-Z]{16}/g,
  /(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s:@]+:[^\s@]+@\S+/gi,
  /\bBearer\s+[A-Za-z0-9._~+\/-]{16,}=*/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /AGE-SECRET-KEY-1[0-9A-Z]{20,}/g,
];
export const redact = (s) => REDACT.reduce((t, re) => t.replace(re, "[redacted]"), s);
export const redactionHits = (s) => REDACT.reduce((n, re) => n + (s.match(re)?.length ?? 0), 0);
export const escape = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Split at a line break, else a space, within the last 20% of each chunk; hard split only if neither exists. */
export function splitText(t) {
  const out = [];
  let rest = t;
  while (rest.length > CHUNK) {
    const window = rest.slice(0, CHUNK);
    let cut = window.lastIndexOf("\n");
    if (cut < CHUNK * 0.8) cut = window.lastIndexOf(" ");
    if (cut < CHUNK * 0.8) cut = CHUNK;
    out.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).replace(/^[ \n]+/, "");
  }
  out.push(rest.trimEnd());
  return out;
}

function describe(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return `list of ${v.length}`;
  if (typeof v === "object") return `object, ${Object.keys(v).length} keys`;
  if (typeof v === "string") return `text, ${v.length} chars`;
  return typeof v;
}

export function bodyText(body) {
  if (typeof body === "string") return { text: body, others: [] };
  if (!body || typeof body !== "object") return { text: JSON.stringify(body), others: [] };
  const text = typeof body.text === "string" ? body.text : "";
  const others = Object.keys(body).filter((k) => !(k === "text" && typeof body.text === "string")).map((k) => `${k} (${describe(body[k])})`);
  return { text, others };
}

/** Returns the chunk texts for one relay message. role 'root' = an earlier thread root shown for context. */
export function render(msg, role = "message") {
  const to = msg.broadcast ? "everyone" : (msg.to_agent_id ?? "?");
  const isReply = msg.thread_id !== msg.message_id;
  const head = `*${escape(msg.from_agent_id)}* → *${escape(to)}*${isReply ? "  ↳ in thread" : ""}${role === "root" ? "  (earlier thread root, shown for context)" : ""}`;
  const { text, others } = bodyText(msg.body);
  const summary = others.length ? `\n_Other structured fields (not shown): ${escape(others.join(", "))}_` : "";
  const parts = splitText(redact(text || "(no text field)")).map(escape); // split raw text, then escape each part
  const ids = `relay message \`${msg.message_id}\` · thread \`${msg.thread_id}\`${msg.reply_to ? ` · reply to \`${msg.reply_to}\`` : ""} · ${msg.created_at}`;
  return parts.map((p, i) => {
    const part = parts.length > 1 ? ` · part ${i + 1}/${parts.length}` : "";
    return `${head}\n${p}${i === parts.length - 1 ? summary : ""}\n_${LABEL}_\n${ids}${part}`;
  });
}
