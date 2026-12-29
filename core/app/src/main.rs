// The core process: joins the proved modules with files, stdin and stdout (docs/core-protocol.md).
// core/check.sh also compiles it with rustc on contract-stripped modules. State lives in --data/log.bin as core/store frames.
use json::Value::{self, Array, Bool, Number, Object, Text};
use std::io::{self, Read, Write};
use std::path::PathBuf;

macro_rules! obj {
    ($($key:literal => $v:expr),* $(,)?) => { Object(vec![$(($key.into(), $v)),*]) }
}

fn text(s: &str) -> Value { Text(s.to_owned()) }
fn num(n: usize) -> Value { Number(n.to_string()) }
fn field<'a>(v: &'a Value, key: &str) -> Option<&'a str> { v.get(key)?.text() }
fn list<'a>(v: &'a Value, key: &str) -> Option<&'a [Value]> {
    if let Array(a) = v.get(key)? { Some(a) } else { None }
}
fn nat(v: &Value, key: &str) -> Option<usize> {
    if let Number(n) = v.get(key)? {
        n.parse::<usize>().ok().filter(|n| *n <= 9007199254740991)
    } else { None }
}

fn emit(msg: Value) -> io::Result<()> {
    let wire = match json::serialize(&msg) {
        Ok(b) if b.len() < lines::MAX_LINE => b,
        _ => {
            let id = field(&msg, "id").filter(|s| s.len() < 4096);
            return error(id, None, "message_too_large");
        }
    };
    send_line(wire)
}

fn send_line(mut wire: Vec<u8>) -> io::Result<()> {
    wire.push(10);
    let mut stdout = io::stdout().lock();
    stdout.write_all(&wire)?;
    stdout.flush()
}

fn error(id: Option<&str>, model: Option<&str>, code: &str) -> io::Result<()> { error_with(id, model, code, code) }

fn error_with(id: Option<&str>, model: Option<&str>, code: &str, message: &str) -> io::Result<()> {
    let mut fields = vec![("t".into(), text("error")), ("code".into(), text(code)), ("message".into(), text(message))];
    if let Some(s) = id { fields.push(("id".into(), text(s))); }
    if let Some(s) = model { fields.push(("model".into(), text(s))); }
    emit(Object(fields))
}

// Index = router category number.
const CATEGORIES: [&str; 4] = ["chat", "coding", "writing", "analysis"];

fn tag_mask(model: &Value) -> u8 {
    let mut mask = 0;
    for tag in list(model, "tags").unwrap_or(&[]) {
        if let Some(i) = CATEGORIES.iter().position(|c| Some(*c) == tag.text()) { mask |= 1 << i; }
    }
    mask
}

// (input, output) micro-USD per 1,000,000 tokens. Absent: free. Checked once at startup.
fn price(model: &Value) -> Option<(u64, u64)> {
    let Some(p) = model.get("price") else { return Some((0, 0)); };
    let input = nat(p, "input")? as u64;
    let output = nat(p, "output")? as u64;
    (input <= budget::MAX_PRICE && output <= budget::MAX_PRICE).then_some((input, output))
}

// Bytes of a non-200 answer kept for the error message.
const MAX_REFUSAL: usize = 500;

fn clamp32(n: u64) -> u32 { n.min(u32::MAX as u64) as u32 }
fn micro(n: u64) -> Value { Number(n.to_string()) }

const SYSTEM: &str = "You are a helpful assistant. Answer in the user's language.";

struct Conversation {
    name: String,
    title: String,
    messages: Vec<Value>,
}

fn is_answer(msg: &Value) -> bool { field(msg, "role") == Some("assistant") }

fn rank(msg: &Value) -> u8 {
    let whole = if matches!(msg.get("partial"), Some(Bool(true))) { 0 } else { 2 };
    whole + if matches!(msg.get("primary"), Some(Bool(true))) { 1 } else { 0 }
}

// One answer per user message: in compare mode a whole answer beats an interrupted one, then the primary wins.
fn turns(messages: &[Value]) -> Vec<&Value> {
    let mut kept: Vec<&Value> = Vec::new();
    for msg in messages {
        let n = kept.len();
        if n == 0 || !is_answer(msg) || !is_answer(kept[n - 1]) {
            kept.push(msg);
        } else if rank(msg) > rank(kept[n - 1]) {
            kept[n - 1] = msg;
        }
    }
    kept
}

// None when the system prompt, latest message and output reserve do not fit.
fn context(c: &Conversation, latest: &str, window: usize) -> Option<Value> {
    let system = budget::tokens(SYSTEM.len());
    let last = budget::tokens(latest.len());
    let mut room = budget::room(window, system, last, budget::OUTPUT_RESERVE)?;
    let mut items = vec![obj!("role"=>text("user"), "content"=>text(latest))];
    for msg in turns(&c.messages).into_iter().rev().skip(1) {
        let role = field(msg, "role")?;
        let body = field(msg, "text")?;
        let cost = budget::tokens(body.len());
        if cost > room { break; }
        room -= cost;
        items.push(obj!("role"=>text(role), "content"=>text(body)));
    }
    items.push(obj!("role"=>text("system"), "content"=>text(SYSTEM)));
    items.reverse();
    Some(Array(items))
}

struct Core {
    models: Vec<Value>,
    pending: session::Session,
    conversations: Vec<Conversation>,
    next_conv: usize,
    log: PathBuf,
    limit: Option<u64>,
    spent: u64,
    held: u64,
    // Holds read from the log without a settle record.
    open: Vec<(String, u64)>,
}

impl Core {
    fn models(&self) -> Value {
        Array(self.models.iter().map(|m| obj!(
            "id"=>text(field(m, "id").unwrap_or("")),
            "label"=>text(field(m, "label").unwrap_or("")),
            "tags"=>Array(list(m, "tags").unwrap_or_default().to_vec())
        )).collect())
    }

    fn apply(&mut self, r: Value) {
        if let Some(req) = field(&r, "hold") {
            self.open.retain(|(q, _)| q != req);
            self.open.push((req.into(), nat(&r, "micro").unwrap_or(0) as u64));
            return;
        }
        if let Some(req) = field(&r, "settle") {
            self.open.retain(|(q, _)| q != req);
            self.spent = self.spent.saturating_add(nat(&r, "micro").unwrap_or(0) as u64);
            return;
        }
        let Some(name) = field(&r, "conv") else { return; };
        let pos = self.conversations.iter().position(|c| c.name == name);
        if let Some(title) = field(&r, "title") {
            self.next_conv += 1;
            self.conversations.push(Conversation { name: name.into(), title: title.into(), messages: Vec::new() });
        } else if let Some(i) = pos {
            let mut c = self.conversations.remove(i);
            if let Some(msg) = r.get("msg") {
                c.messages.push(msg.clone());
                self.conversations.push(c);
            }
        }
    }

    fn record(&mut self, mut r: Value) -> io::Result<()> {
        // Text may exceed one JSON line: it goes in the frame body, the rest in a small JSON header.
        let body = message_body(&mut r).map(std::mem::take).unwrap_or_default();
        let header = json::serialize(&r).map_err(|_| io::ErrorKind::InvalidData)?;
        let frame = store::encode(&header, body.as_bytes()).ok_or(io::ErrorKind::InvalidData)?;
        std::fs::OpenOptions::new().append(true).create(true).open(&self.log)?.write_all(&frame)?;
        if let Some(s) = message_body(&mut r) { *s = body; }
        self.apply(r);
        Ok(())
    }

    fn query(&mut self, kind: &str, id: &str, m: &Value) -> io::Result<()> {
        let mut budget: usize = 900 * 1024;
        let mut fit = |v: &Value| {
            let Ok(bytes) = json::serialize(v) else { return false; };
            let Some(rest) = budget.checked_sub(bytes.len() + 1) else { return false; };
            budget = rest;
            true
        };
        let data = match kind {
            "list_models" => obj!("models"=>self.models()),
            "list_conversations" => {
                let items: Vec<_> = self.conversations.iter().rev().map(|c|
                    obj!("conv"=>text(&c.name), "title"=>text(&c.title))
                ).take_while(&mut fit).collect();
                obj!("truncated"=>Bool(items.len() != self.conversations.len()), "conversations"=>Array(items))
            }
            _ => {
                let name = field(m, "conv").unwrap_or("");
                let Some(c) = self.conversations.iter().find(|c| c.name == name) else {
                    return error(Some(id), None, "not_found");
                };
                if kind == "delete_conversation" {
                    self.record(obj!("conv"=>text(name), "deleted"=>Bool(true)))?;
                    obj!("deleted"=>text(name))
                } else {
                    let mut msgs: Vec<_> = c.messages.iter().rev().take_while(|v| fit(v)).cloned().collect();
                    msgs.reverse();
                    obj!("conv"=>text(name), "title"=>text(&c.title), "truncated"=>Bool(msgs.len() != c.messages.len()), "messages"=>Array(msgs))
                }
            }
        };
        emit(obj!("t"=>text("result"), "id"=>text(id), "data"=>data))
    }

    fn chat(&mut self, id: &str, m: &Value) -> io::Result<()> {
        let latest = field(m, "text").unwrap_or("");
        let requested = list(m, "models").unwrap_or(&[]);
        let mut names = Vec::new();
        for item in requested {
            let Some(name) = item.text() else { return error(Some(id), None, "bad_message"); };
            if name.is_empty() || names.contains(&name) { return error(Some(id), None, "bad_message"); }
            names.push(name);
        }
        if latest.is_empty() || names.is_empty() || names.len() > 3 || names.len() > 1 && names.contains(&"auto") {
            return error(Some(id), None, "bad_message");
        }
        if self.pending.of_chat(id).is_some() { return error(Some(id), None, "duplicate_id"); }
        let conv = match m.get("conv") {
            None | Some(Value::Null) => {
                let name = format!("c{}", self.next_conv + 1);
                self.record(obj!("conv"=>text(&name), "title"=>Text(latest.chars().take(40).collect())))?;
                name
            }
            Some(Text(s)) if self.conversations.iter().any(|c| &c.name == s) => s.clone(),
            _ => return error(Some(id), None, "not_found"),
        };
        emit(obj!("t"=>text("accepted"), "id"=>text(id), "conv"=>text(&conv)))?;
        if names == ["auto"] && self.models.is_empty() { return error(Some(id), None, "no_model"); }
        self.record(obj!("conv"=>text(&conv), "msg"=>obj!("role"=>text("user"), "text"=>text(latest))))?;
        let last = self.conversations.last().ok_or(io::ErrorKind::InvalidData)?;
        let c = Conversation { name: last.name.clone(), title: String::new(), messages: last.messages.clone() };
        let mut picked: Vec<Value> = Vec::new();
        for name in names {
            let config = if name == "auto" {
                let cat = router::category(latest.as_bytes());
                let masks: Vec<u8> = self.models.iter().map(tag_mask).collect();
                let v = &self.models[router::pick(cat, &masks).ok_or(io::ErrorKind::InvalidData)?];
                emit(obj!("t"=>text("route"), "id"=>text(id), "model"=>text(field(v,"id").unwrap_or("")), "category"=>text(CATEGORIES[cat as usize])))?;
                v
            } else if let Some(v) = self.models.iter().find(|v| field(v, "id") == Some(name)) {
                v
            } else {
                error(Some(id), Some(name), "unknown_model")?;
                continue;
            };
            picked.push(config.clone());
        }
        for (ix, config) in picked.iter().enumerate() {
            let model = field(config, "id").ok_or(io::ErrorKind::InvalidData)?;
            let Some(messages) = context(&c, latest, nat(config, "context_window").unwrap_or(0)) else {
                error(Some(id), Some(model), "context_too_long")?;
                continue;
            };
            let body = obj!("model"=>text(field(config, "provider_model").unwrap_or("")),
                "messages"=>messages, "stream"=>Bool(true), "max_tokens"=>num(budget::OUTPUT_RESERVE),
                "stream_options"=>obj!("include_usage"=>Bool(true)));
            let Ok(bytes) = json::serialize(&body) else {
                error(Some(id), Some(model), "message_too_large")?;
                continue;
            };
            // Reserve one input token per JSON byte. Provider-added tokens can still exceed this hold.
            let price = price(config).ok_or(io::ErrorKind::InvalidData)?;
            assert!(price.0 <= budget::MAX_PRICE && price.1 <= budget::MAX_PRICE);
            let cost = budget::quote(bytes.len() as u32, budget::OUTPUT_RESERVE as u32, price.0, price.1);
            // A free request always runs, even after an overrun.
            if let (Some(limit), true) = (self.limit, cost > 0) {
                if !budget::reserve(limit, self.spent.saturating_add(self.held), cost) {
                    error(Some(id), Some(model), "budget_exceeded")?;
                    continue;
                }
            }
            let endpoint = field(config, "endpoint").unwrap_or("");
            let path = if endpoint == "ollama" { "/v1/chat/completions" } else { "/api/v1/chat/completions" };
            let req = format!("r{}", self.pending.next_req());
            self.held += cost;
            if cost > 0 { self.record(obj!("hold"=>text(&req), "micro"=>micro(cost)))?; }
            let b64 = String::from_utf8(base64::encode(&bytes)).map_err(|_| io::ErrorKind::InvalidData)?;
            let request = obj!("t"=>text("http_request"), "req"=>text(&req), "endpoint"=>text(endpoint),
                "path"=>text(path), "method"=>text("POST"), "body_b64"=>Text(b64),
                "headers"=>Array(vec![Array(vec![text("content-type"),text("application/json")]),
                                     Array(vec![text("accept"),text("text/event-stream")])]));
            match json::serialize(&request) {
                Ok(bytes) if bytes.len() < lines::MAX_LINE => send_line(bytes)?,
                _ => {
                    self.held -= cost;
                    if cost > 0 { self.record(obj!("settle"=>text(&req), "micro"=>micro(0)))?; }
                    error(Some(id), Some(model), "message_too_large")?;
                    continue;
                }
            }
            self.pending.add(session::Transfer { id: id.into(), req, model: model.into(), conv: conv.clone(),
                primary: ix == 0, status: 0, refusal: Vec::new(), reply: provider::Reply::new(), price, hold: cost });
        }
        Ok(())
    }

    fn finish(&mut self, i: usize, code: Option<&str>, abort: bool) -> io::Result<()> {
        self.finish_with(i, code, code.unwrap_or(""), abort)
    }

    fn finish_with(&mut self, i: usize, code: Option<&str>, message: &str, abort: bool) -> io::Result<()> {
        assert!(i < self.pending.len());
        let mut t = self.pending.take(i);
        // price() admits nothing above this, and budget::quote is proved only up to it.
        assert!(t.price.0 <= budget::MAX_PRICE && t.price.1 <= budget::MAX_PRICE);
        // Charge fails closed: nothing only when the provider answered with a non-200 status; the quoted
        // usage when done with usage; else (no usage, cancel, http_fail, stream error) the whole hold.
        let refused = t.status != 0 && t.status != 200;
        let usage = (t.reply.input_tokens, t.reply.output_tokens);
        let charge = match code {
            _ if refused => 0,
            None if usage != (0, 0) => budget::quote(clamp32(usage.0), clamp32(usage.1), t.price.0, t.price.1),
            _ => t.hold,
        };
        self.held -= t.hold;
        if t.hold > 0 || charge > 0 { self.record(obj!("settle"=>text(&t.req), "micro"=>micro(charge)))?; }
        if abort { emit(obj!("t"=>text("http_abort"), "req"=>text(&t.req)))?; }
        if !t.reply.text.is_empty() && self.conversations.iter().any(|c| c.name == t.conv) {
            self.record(obj!("conv"=>Text(t.conv), "msg"=>obj!("role"=>text("assistant"), "model"=>text(&t.model),
                "primary"=>Bool(t.primary), "partial"=>Bool(code.is_some()), "text"=>Text(std::mem::take(&mut t.reply.text)))))?;
        }
        if let Some(reason) = code { return error_with(Some(&t.id), Some(&t.model), reason, message); }
        emit(obj!("t"=>text("done"), "id"=>Text(t.id), "model"=>Text(t.model),
            "usage"=>obj!("input_tokens"=>num(t.reply.input_tokens as usize), "output_tokens"=>num(t.reply.output_tokens as usize))))
    }

    fn http(&mut self, kind: &str, m: &Value) -> io::Result<()> {
        let Some(req) = field(m, "req") else { return Ok(()); };
        let Some(i) = self.pending.find(req) else { return Ok(()); };
        let t = self.pending.get(i);
        let mut pieces = Vec::new();
        let result = match kind {
            "http_head" => { t.status = nat(m, "status").unwrap_or(0); return Ok(()); }
            "http_fail" => {
                let reason = field(m, "reason").unwrap_or("failed");
                return self.finish_with(i, Some("provider_unreachable"), reason, false);
            }
            "http_end" if t.status != 200 => {
                let code = format!("provider_http_{}", t.status);
                // The provider's own words tell a bad key from an empty balance.
                let message = String::from_utf8_lossy(&t.refusal).into_owned();
                return self.finish_with(i, Some(&code), &message, false);
            }
            "http_end" => t.reply.finish(&mut pieces),
            "http_chunk" if t.status == 200 => {
                let Some(b64) = field(m, "b64") else { return self.finish(i, Some("bad_message"), true); };
                t.reply.chunk(b64.as_bytes(), &mut pieces)
            }
            "http_chunk" => {
                if let Some(Ok(raw)) = field(m, "b64").map(|s| base64::decode(s.as_bytes())) {
                    for byte in raw {
                        if t.refusal.len() >= MAX_REFUSAL { break; }
                        t.refusal.push(byte);
                    }
                }
                return Ok(());
            }
            _ => return Ok(()),
        };
        for part in pieces {
            emit(obj!("t"=>text("delta"), "id"=>text(&t.id), "model"=>text(&t.model), "text"=>Text(part)))?;
        }
        match result {
            Err(e) => {
                let code = match e {
                    provider::Error::TooLarge => "response_too_large",
                    provider::Error::BadChunk => "bad_message",
                    provider::Error::Upstream => "provider_error",
                };
                self.finish(i, Some(code), kind != "http_end")
            }
            Ok(()) if kind == "http_end" => self.finish(i, None, false),
            Ok(()) => Ok(()),
        }
    }

    fn handle(&mut self, bytes: &[u8]) -> io::Result<()> {
        if bytes.iter().all(u8::is_ascii_whitespace) { return Ok(()); }
        let Ok(m) = json::parse(bytes) else { return error(None, None, "bad_json"); };
        let id = field(&m, "id");
        match field(&m, "t") {
            Some("hello") => emit(obj!("t"=>text("ready"), "version"=>text("0.2"), "models"=>self.models())),
            Some(t @ ("http_chunk"|"http_end"|"http_head"|"http_fail")) => self.http(t, &m),
            Some(t @ ("chat"|"cancel"|"list_models"|"list_conversations"|"get_conversation"|"delete_conversation")) => {
                let Some(id) = id else { return error(None, None, "bad_message"); };
                if t == "chat" { return self.chat(id, &m); }
                if t != "cancel" { return self.query(t, id, &m); }
                while let Some(i) = self.pending.of_chat(id) {
                    self.finish(i, Some("cancelled"), true)?;
                }
                Ok(())
            }
            Some(_) => error(id, None, "unknown_type"),
            None => error(id, None, "bad_message"),
        }
    }
}

fn message_body(v: &mut Value) -> Option<&mut String> {
    fn entry<'a>(v: &'a mut Value, key: &str) -> Option<&'a mut Value> {
        let Object(items) = v else { return None; };
        Some(&mut items.iter_mut().find(|(k,_)| k == key)?.1)
    }
    let Text(s) = entry(entry(v, "msg")?, "text")? else { return None; };
    Some(s)
}

// The final checksum can also fail on a complete, damaged record. Save the exact suffix
// before truncating, and never reuse the name of a previous recovery.
fn save_tail(dir: PathBuf, tail: &[u8]) -> io::Result<()> {
    std::fs::create_dir_all(&dir)?;
    let mut n = 0u64;
    loop {
        match std::fs::File::create_new(dir.join(format!("log.bin.{n}"))) {
            Ok(mut file) => {
                file.write_all(tail)?;
                return file.sync_all();
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => n = n.checked_add(1).ok_or(e)?,
            Err(e) => return Err(e),
        }
    }
}

// Leave the log untouched on corruption before the end or any backup failure.
fn replay(core: &mut Core) -> io::Result<()> {
    let log = std::fs::read(&core.log)?;
    let mut pos = 0;
    loop {
        match store::decode(&log, pos) {
            store::Frame::Record { header, header_len, body, body_len, next } => {
                let bad = || io::Error::new(io::ErrorKind::InvalidData, format!("log record at byte {pos} is not valid"));
                let mut r = json::parse(&log[header..header + header_len]).map_err(|_| bad())?;
                if let Some(s) = message_body(&mut r) {
                    *s = String::from_utf8(log[body..body + body_len].to_vec()).map_err(|_| bad())?;
                }
                core.apply(r);
                pos = next;
            }
            store::Frame::End => return Ok(()),
            // An interrupted append leaves nothing whole behind it. A whole record there means a damaged length.
            store::Frame::Torn if !store::resumes(&log, pos) => {
                save_tail(core.log.with_file_name("log-tails"), &log[pos..])?;
                std::fs::OpenOptions::new().write(true).open(&core.log)?.set_len(pos as u64)?;
                eprintln!("[core] cut an unfinished record off the log; the original bytes are in log-tails");
                return Ok(());
            }
            _ => {
                return Err(io::Error::new(io::ErrorKind::InvalidData, format!("log is damaged at byte {pos}")));
            }
        }
    }
}

// The TypeScript core keeps its own log here (JSON Lines). Its spending counts toward the same cap, and a
// hold without a settle counts in full. An unterminated tail is skipped: its request was never sent.
fn other_spending(path: PathBuf) -> io::Result<u64> {
    if !path.try_exists()? { return Ok(0); }
    let bad = || io::Error::new(io::ErrorKind::InvalidData, "reference-log.jsonl is damaged");
    let mut frames = Vec::new();
    lines::Lines::new().push(&std::fs::read(&path)?, &mut frames);
    let mut open: Vec<(String, u64)> = Vec::new();
    let mut total = 0u64;
    for frame in frames {
        // Only a long message passes the line limit; spending records are short.
        let Ok(line) = frame else { continue; };
        if line.is_empty() { continue; }
        let r = json::parse(&line).map_err(|_| bad())?;
        let kind = field(&r, "k").ok_or_else(bad)?;
        if kind != "hold" && kind != "settle" { continue; }
        let req = field(&r, "req").ok_or_else(bad)?;
        let amount = nat(&r, "micro").ok_or_else(bad)? as u64;
        open.retain(|(q, _)| q != req);
        if kind == "hold" { open.push((req.into(), amount)); } else { total = total.saturating_add(amount); }
    }
    for (_, amount) in open { total = total.saturating_add(amount); }
    Ok(total)
}

fn main() -> io::Result<()> {
    let arg = |name: &str| std::env::args_os().skip_while(|s| s != name).nth(1)
        .map(PathBuf::from).ok_or(io::ErrorKind::InvalidInput);
    let data = arg("--data")?;
    let config = json::parse(&std::fs::read(arg("--models")?)?).map_err(|_| io::ErrorKind::InvalidData)?;
    let models: Vec<Value> = list(&config, "models").ok_or(io::ErrorKind::InvalidData)?.iter()
        .filter(|v| matches!(v.get("enabled"), Some(Bool(true)))).cloned().collect();
    if models.iter().any(|m| price(m).is_none()) { return Err(io::Error::new(io::ErrorKind::InvalidData, "bad price")); }
    let limit = match config.get("spend_limit") {
        None | Some(Value::Null) => None,
        Some(_) => Some(nat(&config, "spend_limit").ok_or(io::Error::new(io::ErrorKind::InvalidData, "bad spend_limit"))? as u64),
    };
    // Under a cap, a forgotten price must not make a paid model look free.
    if limit.is_some() && models.iter().any(|m| field(m, "endpoint") != Some("ollama") && m.get("price").is_none()) {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "a model has no price"));
    }
    std::fs::create_dir_all(&data)?;
    let mut core = Core { models, pending: session::Session::new(), conversations: Vec::new(), next_conv: 0,
        log: data.join("log.bin"), limit, spent: 0, held: 0, open: Vec::new() };
    if core.log.try_exists()? { replay(&mut core)?; }
    if limit.is_some() {
        core.spent = core.spent.saturating_add(other_spending(data.join("reference-log.jsonl"))?);
    }
    // A request still open when the core stopped may have been billed: charge its whole hold.
    for (req, m) in std::mem::take(&mut core.open) {
        core.record(obj!("settle"=>text(&req), "micro"=>micro(m)))?;
    }
    let mut input = io::stdin().lock();
    let mut buf = [0; lines::CHUNK];
    let mut reader = lines::Lines::new();
    loop {
        let n = input.read(&mut buf)?;
        if n == 0 { return Ok(()); }
        let mut frames = Vec::new();
        reader.push(&buf[..n], &mut frames);
        for frame in frames {
            match frame {
                Ok(bytes) => core.handle(&bytes)?,
                Err(()) => error(None, None, "line_too_long")?,
            }
        }
    }
}
