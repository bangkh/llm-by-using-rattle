// Host-only protocol experiment. The parser modules are compiled from the .rt files.
// The harness uses Rust I/O and a separate, disposable store under --data.
use json::Value::{self, Array, Bool, Number, Object, Text};
use std::io::{self, BufRead, Read, Write};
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

fn error(id: Option<&str>, model: Option<&str>, code: &str) -> io::Result<()> {
    let mut fields = vec![("t".into(), text("error")), ("code".into(), text(code)), ("message".into(), text(code))];
    if let Some(s) = id { fields.push(("id".into(), text(s))); }
    if let Some(s) = model { fields.push(("model".into(), text(s))); }
    emit(Object(fields))
}

fn category(s: &str) -> &'static str {
    let lower = s.to_ascii_lowercase();
    let mut words = lower.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'));
    if words.any(|w| matches!(w, "function"|"class"|"def"|"import"|"error"|"exception"|"bug"|"stacktrace"|"compile"|"regex"|"sql"))
        || ["\u{60}\u{60}\u{60}", "stack trace", "코드", "함수", "에러", "오류", "버그", "컴파일", "디버그", "프로그래밍"].iter().any(|p| lower.contains(p)) {
        "coding"
    } else if ["작성", "써 줘", "써줘", "글을", "요약", "번역", "이메일", "메일", "문장", "교정", "보고서", "자기소개"].iter().any(|p| s.contains(p)) {
        "writing"
    } else if ["분석", "비교", "장단점", "왜", "원인", "추론", "계산", "증명", "전략"].iter().any(|p| s.contains(p)) {
        "analysis"
    } else { "chat" }
}

const SYSTEM: &str = "You are a helpful assistant. Answer in the user's language.";

struct Conversation {
    name: String,
    title: String,
    messages: Vec<Value>,
}

fn context(c: &Conversation, latest: &str, window: usize) -> Option<Value> {
    let mut room = window.checked_sub(2048 + SYSTEM.len().div_ceil(3) + latest.len().div_ceil(3))?;
    let mut items = vec![obj!("role"=>text("user"), "content"=>text(latest))];
    for msg in c.messages.iter().rev().skip(1) {
        let role = field(msg, "role")?;
        if role != "user" && !matches!(msg.get("primary"), Some(Bool(true))) { continue; }
        let body = field(msg, "text")?;
        let cost = body.len().div_ceil(3);
        if cost > room { break; }
        room -= cost;
        items.push(obj!("role"=>text(role), "content"=>text(body)));
    }
    items.push(obj!("role"=>text("system"), "content"=>text(SYSTEM)));
    items.reverse();
    Some(Array(items))
}

struct Transfer {
    id: String,
    req: String,
    model: String,
    conv: String,
    primary: bool,
    status: usize,
    reply: provider::Reply,
}

struct Core {
    models: Vec<Value>,
    pending: Vec<Transfer>,
    conversations: Vec<Conversation>,
    next_conv: usize,
    next_req: usize,
    log: PathBuf,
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
        let mut file = std::fs::OpenOptions::new().append(true).create(true).open(&self.log)?;
        // Text may exceed one JSON line. Store it after a small, length-delimited header.
        let body = message_body(&mut r).map(std::mem::take).unwrap_or_default();
        let bytes = json::serialize(&r).map_err(|_| io::ErrorKind::InvalidData)?;
        file.write_all(&bytes)?;
        file.write_all(b"\n")?;
        file.write_all(&(body.len() as u32).to_le_bytes())?;
        file.write_all(body.as_bytes())?;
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
        if self.pending.iter().any(|t| t.id == id) { return error(Some(id), None, "duplicate_id"); }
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
        let c = self.conversations.last().ok_or(io::ErrorKind::InvalidData)?;
        let mut picked = Vec::new();
        for name in names {
            let config = if name == "auto" {
                let cat = category(latest);
                let tagged = |tag: &str| self.models.iter().find(|v| {
                    list(v, "tags").unwrap_or(&[]).iter().any(|s| s.text() == Some(tag))
                });
                let v = tagged(cat).or_else(|| tagged("chat")).unwrap_or(&self.models[0]);
                emit(obj!("t"=>text("route"), "id"=>text(id), "model"=>text(field(v,"id").unwrap_or("")), "category"=>text(cat)))?;
                v
            } else if let Some(v) = self.models.iter().find(|v| field(v, "id") == Some(name)) {
                v
            } else {
                error(Some(id), Some(name), "unknown_model")?;
                continue;
            };
            picked.push(config);
        }
        for (ix, config) in picked.into_iter().enumerate() {
            let model = field(config, "id").ok_or(io::ErrorKind::InvalidData)?;
            let Some(messages) = context(c, latest, nat(config, "context_window").unwrap_or(0)) else {
                error(Some(id), Some(model), "context_too_long")?;
                continue;
            };
            let body = obj!("model"=>text(field(config, "provider_model").unwrap_or("")),
                "messages"=>messages, "stream"=>Bool(true), "max_tokens"=>num(2048),
                "stream_options"=>obj!("include_usage"=>Bool(true)));
            let Ok(bytes) = json::serialize(&body) else {
                error(Some(id), Some(model), "message_too_large")?;
                continue;
            };
            let endpoint = field(config, "endpoint").unwrap_or("");
            let path = if endpoint == "ollama" { "/v1/chat/completions" } else { "/api/v1/chat/completions" };
            self.next_req += 1;
            let req = format!("r{}", self.next_req);
            let b64 = String::from_utf8(base64::encode(&bytes)).map_err(|_| io::ErrorKind::InvalidData)?;
            let request = obj!("t"=>text("http_request"), "req"=>text(&req), "endpoint"=>text(endpoint),
                "path"=>text(path), "method"=>text("POST"), "body_b64"=>Text(b64),
                "headers"=>Array(vec![Array(vec![text("content-type"),text("application/json")]),
                                     Array(vec![text("accept"),text("text/event-stream")])]));
            match json::serialize(&request) {
                Ok(bytes) if bytes.len() < lines::MAX_LINE => send_line(bytes)?,
                _ => {
                    error(Some(id), Some(model), "message_too_large")?;
                    continue;
                }
            }
            self.pending.push(Transfer { id: id.into(), req, model: model.into(), conv: conv.clone(),
                primary: ix == 0, status: 0, reply: provider::Reply::new() });
        }
        Ok(())
    }

    fn finish(&mut self, i: usize, code: Option<&str>, abort: bool) -> io::Result<()> {
        let t = self.pending.remove(i);
        if abort { emit(obj!("t"=>text("http_abort"), "req"=>text(&t.req)))?; }
        if !t.reply.text.is_empty() && self.conversations.iter().any(|c| c.name == t.conv) {
            self.record(obj!("conv"=>Text(t.conv), "msg"=>obj!("role"=>text("assistant"), "model"=>text(&t.model),
                "primary"=>Bool(t.primary), "partial"=>Bool(code.is_some()), "text"=>Text(t.reply.text))))?;
        }
        if let Some(reason) = code { return error(Some(&t.id), Some(&t.model), reason); }
        emit(obj!("t"=>text("done"), "id"=>Text(t.id), "model"=>Text(t.model),
            "usage"=>obj!("input_tokens"=>num(t.reply.input_tokens as usize), "output_tokens"=>num(t.reply.output_tokens as usize))))
    }

    fn http(&mut self, kind: &str, m: &Value) -> io::Result<()> {
        let Some(i) = self.pending.iter().position(|t| Some(t.req.as_str()) == field(m, "req")) else { return Ok(()); };
        let t = &mut self.pending[i];
        let mut pieces = Vec::new();
        let result = match kind {
            "http_head" => { t.status = nat(m, "status").unwrap_or(0); return Ok(()); }
            "http_fail" => return self.finish(i, Some("provider_unreachable"), false),
            "http_end" if t.status != 200 => {
                let code = format!("provider_http_{}", t.status);
                return self.finish(i, Some(&code), false);
            }
            "http_end" => t.reply.finish(&mut pieces),
            "http_chunk" if t.status == 200 => {
                let Some(b64) = field(m, "b64") else { return self.finish(i, Some("bad_message"), true); };
                t.reply.chunk(b64.as_bytes(), &mut pieces)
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
                while let Some(i) = self.pending.iter().position(|r| r.id == id) {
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

fn replay(core: &mut Core) -> io::Result<()> {
    let mut file = io::BufReader::new(std::fs::File::open(&core.log)?);
    let mut header = Vec::new();
    loop {
        header.clear();
        if file.by_ref().take(lines::MAX_LINE as u64).read_until(10, &mut header)? == 0 { return Ok(()); }
        if header.last() != Some(&10) { return Err(io::ErrorKind::InvalidData.into()); }
        let mut r = json::parse(&header).map_err(|_| io::ErrorKind::InvalidData)?;
        let mut len = [0; 4];
        file.read_exact(&mut len)?;
        let size = u32::from_le_bytes(len) as usize;
        if size > provider::MAX_TEXT { return Err(io::ErrorKind::InvalidData.into()); }
        let mut body = vec![0; size];
        file.read_exact(&mut body)?;
        if let Some(s) = message_body(&mut r) {
            *s = String::from_utf8(body).map_err(|_| io::ErrorKind::InvalidData)?;
        }
        core.apply(r);
    }
}

fn main() -> io::Result<()> {
    let arg = |name: &str| std::env::args_os().skip_while(|s| s != name).nth(1)
        .map(PathBuf::from).ok_or(io::ErrorKind::InvalidInput);
    let data = arg("--data")?;
    let config = json::parse(&std::fs::read(arg("--models")?)?).map_err(|_| io::ErrorKind::InvalidData)?;
    let models = list(&config, "models").ok_or(io::ErrorKind::InvalidData)?.iter()
        .filter(|v| matches!(v.get("enabled"), Some(Bool(true)))).cloned().collect();
    std::fs::create_dir_all(&data)?;
    let mut core = Core { models, pending: Vec::new(), conversations: Vec::new(), next_conv: 0, next_req: 0,
        log: data.join("host-experiment.bin") };
    if core.log.try_exists()? { replay(&mut core)?; }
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
